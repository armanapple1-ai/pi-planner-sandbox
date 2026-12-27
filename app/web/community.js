// Community page: feed, search and post view over /api/community/. Markup comes from CommunityRender;
// writing posts from CommunityForm; file viewers from CommunityViewers. One page, routed by its address.
(() => {
  'use strict';
  const R = window.CommunityRender;
  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = R.escape, enc = encodeURIComponent;
  const main = $('#community-content'), left = $('#cm-left'), right = $('#cm-right');
  const state = { me: null, areas: [], post: null, view: 0, side: null, ai: null };
  let observer = null, picker = null, toastTimer = null;

  // ------------------------------------------------------------------ server
  async function api(method, path, body) {
    const options = { method, headers: {} };
    if (body !== undefined) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
    const response = await fetch('/api/community/' + path, options);
    let data = {};
    try { data = await response.json(); } catch (_) { /* not JSON */ }
    if (!response.ok) {
      const error = Object.assign(new Error(data.error || 'Something went wrong. Try again.'), { status: response.status, code: data.code, data });
      if (response.status === 401) signedOut();
      throw error;
    }
    return data;
  }

  function signedOut() {
    document.body.classList.add('cm-signed-out');
    window.ToolsSession?.handle({ code: 'TOOLS_AUTH_REQUIRED' });
  }

  function toast(text, bad = false) {
    const box = $('#cm-toast');
    box.textContent = text; box.classList.toggle('cm-bad', bad); box.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { box.hidden = true; }, 3500);
  }
  const fail = error => { if (error.status !== 401) toast(error.message, true); };

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) {
      const area = Object.assign(document.createElement('textarea'), { value: text });
      area.style.position = 'fixed'; area.style.opacity = '0'; document.body.append(area); area.select();
      const ok = document.execCommand('copy'); area.remove(); return ok;
    }
  }

  // ------------------------------------------------------------------ dialogs
  function dialog({ title, body, foot = '', small = false }) {
    const el = document.createElement('dialog');
    el.className = 'cm-dialog' + (small ? ' cm-small' : '');
    el.innerHTML = `<div class="cm-dialog-head"><h2>${esc(title)}</h2><button type="button" data-close aria-label="Close">✕</button></div>` +
      `<div class="cm-dialog-body">${body}</div>${foot ? `<div class="cm-dialog-foot">${foot}</div>` : ''}`;
    document.body.append(el);
    el.addEventListener('close', () => el.remove());
    el.addEventListener('click', event => { if (event.target.closest('[data-close]')) el.close(); });
    el.showModal();
    return el;
  }

  function confirmDialog(title, text, okText) {
    return new Promise(resolve => {
      const el = dialog({ title, small: true, body: `<p>${esc(text)}</p>`,
        foot: '<span class="cm-grow"></span><button type="button" class="cm-ghost" data-close>Cancel</button>' +
              `<button type="button" class="primary" data-ok>${esc(okText)}</button>` });
      let ok = false;
      el.querySelector('[data-ok]').onclick = () => { ok = true; el.close(); };
      el.addEventListener('close', () => resolve(ok));
    });
  }

  function reasonDialog(title, hint) {
    return new Promise(resolve => {
      const el = dialog({ title, small: true,
        body: `<p class="cm-muted">${esc(hint)}</p><label for="cm-reason">Reason</label><textarea id="cm-reason" rows="3" maxlength="500" required></textarea>`,
        foot: '<span class="cm-grow"></span><button type="button" class="cm-ghost" data-close>Cancel</button><button type="button" class="primary" data-ok>Hide</button>' });
      let value = null;
      el.querySelector('[data-ok]').onclick = () => {
        const text = el.querySelector('textarea').value.trim();
        if (!text) return el.querySelector('textarea').focus();
        value = text; el.close();
      };
      el.addEventListener('close', () => resolve(value));
    });
  }

  function teamDialog() {
    const el = dialog({ title: 'Your team', small: true,
      body: teamSelect('cm-team-dialog'),
      foot: '<span class="cm-grow"></span><button type="button" class="cm-ghost" data-close>Cancel</button><button type="button" class="primary" data-ok>Save</button>' });
    el.querySelector('[data-ok]').onclick = async () => {
      if (await saveTeam(el.querySelector('select').value)) el.close();
    };
  }

  function teamSelect(id) {
    const teams = state.me.teams.map(t => `<option${t === state.me.team ? ' selected' : ''}>${esc(t)}</option>`).join('');
    return `<select id="${id}" aria-label="Your team"><option value="">Choose your team…</option>${teams}</select>`;
  }

  async function saveTeam(team) {
    if (!team) { toast('Choose your team first.', true); return false; }
    try {
      const me = await api('PUT', 'me', { team });
      state.me.team = me.team; toast('Team saved.'); render(); return true;
    } catch (error) { fail(error); return false; }
  }

  async function areasDialog() {
    let areas;
    try { areas = (await api('GET', 'areas')).areas; } catch (error) { return fail(error); }
    const row = a => `<tr data-area="${a.id}"><td><input value="${esc(a.name)}" maxlength="60" aria-label="Area name"></td>` +
      `<td><input type="number" min="0" max="100000" value="${a.sort}" aria-label="Order" style="width:80px"></td>` +
      `<td><label style="margin:0;font-weight:400"><input type="checkbox"${a.archived ? ' checked' : ''}> Archived</label></td>` +
      `<td><button type="button" class="cm-ghost" data-save-area>Save</button></td></tr>`;
    const el = dialog({ title: 'Manage areas',
      body: `<table class="cm-compare"><tbody>${areas.map(row).join('')}</tbody></table>` +
        '<label for="cm-new-area">Add an area</label><div style="display:flex;gap:8px"><input id="cm-new-area" maxlength="60" placeholder="For example: Data platform">' +
        '<button type="button" class="primary" data-add-area>Add</button></div>' });
    el.addEventListener('click', async event => {
      const save = event.target.closest('[data-save-area]'), add = event.target.closest('[data-add-area]');
      try {
        if (save) {
          const tr = save.closest('tr'), [name, sort] = tr.querySelectorAll('input');
          await api('PUT', 'areas/' + tr.dataset.area, { name: name.value, sort: Number(sort.value), archived: tr.querySelector('[type=checkbox]').checked });
          toast('Area saved.');
        } else if (add) {
          const input = el.querySelector('#cm-new-area');
          await api('POST', 'areas', { name: input.value });
          el.close(); toast('Area added.'); areasDialog();
        } else return;
        state.areas = (await api('GET', 'areas')).areas; renderLeft();
      } catch (error) { fail(error); }
    });
  }

  async function compareDialog() {
    const versions = state.post.versions;
    const options = selected => versions.map(v => `<option value="${v.version}"${v.version === selected ? ' selected' : ''}>Version ${v.version} · ${esc(v.editor)}</option>`).join('');
    const el = dialog({ title: 'Compare versions',
      body: `<div style="display:flex;gap:8px;margin-bottom:12px"><select aria-label="Older version" data-a>${options(versions[1].version)}</select>` +
        `<select aria-label="Newer version" data-b>${options(versions[0].version)}</select></div><div data-result class="cm-muted">Loading…</div>` });
    const show = async () => {
      const [a, b] = [el.querySelector('[data-a]').value, el.querySelector('[data-b]').value].map(Number).sort((x, y) => x - y);
      try {
        const [older, newer] = await Promise.all([a, b].map(v => api('GET', `posts/${state.post.number}/versions/${v}`)));
        el.querySelector('[data-result]').innerHTML = R.compareHtml(older, newer);
      } catch (error) { fail(error); }
    };
    el.addEventListener('change', show);
    show();
  }

  // ------------------------------------------------------------------ routing
  function route() {
    const url = new URL(location.href);
    const match = /^\/community\/(EXP-\d+)\/?$/i.exec(url.pathname);
    return { number: match ? match[1].toUpperCase() : null, params: url.searchParams };
  }

  function go(href, replace = false) {
    if (window.PIPlannerDemo) {
      const url = new URL(href, location.href);
      url.searchParams.set('sandbox', '1');
      href = url.pathname + url.search + url.hash;
    }
    history[replace ? 'replaceState' : 'pushState']({}, '', href);
    render();
    window.scrollTo(0, 0);
  }

  document.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || link.target === '_blank') return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !/^\/community(\/|$)/i.test(url.pathname)) return;
    event.preventDefault();
    go(url.pathname + url.search + url.hash);
  });
  window.addEventListener('popstate', render);

  function render() {
    if (!state.me) return;
    const { number, params } = route();
    observer?.disconnect();
    const tab = number ? '' : params.get('kind') === 'question' ? 'questions' : params.get('sort') === 'helpful' ? 'helpful' : params.get('q') ? '' : 'feed';
    document.querySelectorAll('.cm-tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
    $('#cm-search input').value = params.get('q') || '';
    renderLeft();
    if (number) return showPost(number);
    document.title = 'Community · PI Planner';
    if (params.get('q')) return showSearch(params);
    return showFeed(params);
  }

  // ------------------------------------------------------------------ left and right columns
  function renderLeft() {
    const { number, params } = route();
    const me = state.me;
    const plain = !number && ![...params.keys()].length;
    const link = (href, icon, text, on, count) => `<a href="${href}"${on ? ' class="on" aria-current="page"' : ''}>` +
      `<span class="cm-ic" aria-hidden="true">${icon}</span><span dir="auto">${esc(text)}</span>` +
      `${count ? `<span class="cm-count">${count}</span>` : ''}</a>`;
    left.innerHTML = `<div class="cm-profile">${R.avatar(me.name)}<div><b dir="auto">${esc(me.name)}</b>` +
      `<small>${me.team ? esc(me.team) : 'No team yet'} · </small><button type="button" data-action="team">${me.team ? 'Change' : 'Choose team'}</button></div></div>` +
      '<nav class="cm-nav" aria-label="Community shortcuts">' +
      link('/community', '🏠', 'Feed', plain) +
      link('/community?author=me', '📝', 'My posts', params.get('author') === 'me') +
      link('/community?unanswered=1', '❓', 'Unanswered questions', params.get('unanswered') === '1') +
      (me.team ? link('/community?team=' + enc(me.team), '👥', 'My team', params.get('team') === me.team) : '') +
      '<h6>Areas</h6>' +
      state.areas.filter(a => !a.archived).map(a => link('/community?area=' + a.id, esc(Array.from(a.name)[0] || '•'), a.name,
        params.get('area') === String(a.id), a.posts)).join('') +
      (me.canModerate ? '<button type="button" data-action="areas"><span class="cm-ic" aria-hidden="true">⚙</span><span>Manage areas</span></button>' : '') +
      '</nav><div class="cm-left-foot"><a href="/confluence.html">All tools</a><a href="/planner.html">Planning</a></div>';
    picker = picker || document.querySelector('.site-theme-picker');
    if (picker) { picker.classList.remove('floating'); picker.classList.add('cm-theme'); left.append(picker); }
  }

  async function renderFeedSide() {
    if (!state.side || Date.now() - state.side.at > 60000) {
      const [trending, tags] = await Promise.all([api('GET', 'trending'), api('GET', 'tags/popular')]).catch(() => [{ trending: [] }, { tags: [] }]);
      state.side = { at: Date.now(), html: R.trendingHtml(trending.trending) + R.tagsHtml(tags.tags) };
    }
    if (!route().number) right.innerHTML = aiBox() + state.side.html;
  }

  const askOn = () => !!(state.ai && state.ai.ready && state.ai.communityContext);
  function aiBox() { return askOn() ? R.askBoxHtml({ post: null }) : ''; }

  // ------------------------------------------------------------------ feed and search
  const KIND_FILTERS = [['', 'All'], ['problem', 'Problems'], ['lesson', 'Lessons'], ['howto', 'How-to'], ['question', 'Questions']];

  function hrefWith(params, changes) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) { if (value) next.set(key, value); else next.delete(key); }
    const text = next.toString();
    return '/community' + (text ? '?' + text : '');
  }

  function composer() {
    if (window.PIPlannerDemo) return '';
    return `<div class="cm-compose">${R.avatar(state.me.name)}<button type="button" class="cm-compose-in" data-action="share">Share what you solved or learned…</button>` +
      '<button type="button" class="primary" data-action="share">Share</button></div>';
  }

  function teamPicker() {
    if (state.me.team) return '';
    return '<div class="cm-team-pick"><p><b>Which team are you in?</b> It is shown on your posts, so colleagues know whom to ask.</p>' +
      `${teamSelect('cm-team')}<button type="button" class="primary" data-action="save-team">Save</button></div>`;
  }

  function filterRow(params) {
    const kinds = KIND_FILTERS.map(([kind, label]) => `<a href="${hrefWith(params, { kind })}"${(params.get('kind') || '') === kind ? ' class="on"' : ''}>${label}</a>`).join('');
    const sort = params.get('sort') === 'helpful' ? 'helpful' : 'new';
    return `<div class="cm-filter">${kinds}<select data-action="sort" aria-label="Sort"><option value="new"${sort === 'new' ? ' selected' : ''}>Newest</option>` +
      `<option value="helpful"${sort === 'helpful' ? ' selected' : ''}>Most helpful</option></select></div>`;
  }

  function chips(params) {
    const area = state.areas.find(a => String(a.id) === params.get('area'));
    const labels = { area: area && 'Area: ' + area.name, team: params.get('team') && 'Team: ' + params.get('team'),
      tag: params.get('tag') && '#' + params.get('tag').replace(/^#/, ''), author: params.get('author') === 'me' && 'My posts',
      unanswered: params.get('unanswered') === '1' && 'Unanswered questions' };
    const items = Object.entries(labels).filter(([, label]) => label)
      .map(([key, label]) => `<span class="cm-chip" dir="auto">${esc(label)}<a href="${hrefWith(params, { [key]: '' })}" aria-label="Remove filter">✕</a></span>`);
    return items.length ? `<div class="cm-chips">${items.join('')}</div>` : '';
  }

  function showFeed(params) {
    const query = new URLSearchParams();
    for (const key of ['kind', 'area', 'team', 'tag', 'sort', 'author', 'unanswered']) if (params.get(key)) query.set(key, params.get(key));
    main.innerHTML = teamPicker() + composer() + filterRow(params) + chips(params) +
      '<div class="cm-cards" id="cm-cards"></div><div class="cm-sentinel" id="cm-sentinel"></div>';
    const filtered = [...query.keys()].some(k => k !== 'sort');
    list('feed', query, window.PIPlannerDemo ? '<div class="cm-empty"><b>No sample posts match these filters.</b>Try removing a filter.</div>' : `<div class="cm-empty"><b>${filtered ? 'No posts match these filters.' : 'No posts yet.'}</b>` +
      `${filtered ? 'Try removing a filter.' : 'Be the first to share something you solved or learned.'}</div>`);
    renderFeedSide();
  }

  function showSearch(params) {
    const q = params.get('q');
    main.innerHTML = `<p class="cm-results">Results for “<span dir="auto">${esc(q)}</span>”</p>` +
      '<div class="cm-cards" id="cm-cards"></div><div class="cm-sentinel" id="cm-sentinel"></div>';
    list('search', new URLSearchParams({ q }), `<div class="cm-empty"><b>Nothing found for “${esc(q)}”.</b>` +
      'Try other words or an error code, or ask your colleagues.<br><button type="button" class="primary" data-action="ask-question" ' +
      'style="margin-top:10px">Ask a question</button></div>');
    renderFeedSide();
  }

  // Cards in pages of 20; the next page loads when the end of the list comes into view.
  function list(path, query, emptyHtml) {
    const token = ++state.view;
    const box = $('#cm-cards'), sentinel = $('#cm-sentinel');
    let after = null, done = false, busy = false, count = 0;
    async function next() {
      if (busy || done) return;
      busy = true;
      try {
        const q = new URLSearchParams(query);
        if (after) q.set('after', after);
        const data = await api('GET', `${path}?${q}`);
        if (token !== state.view) return;
        if (data.jump) return go('/community/' + data.jump, true);
        box.insertAdjacentHTML('beforeend', data.items.map(card => R.cardHtml(card)).join(''));
        count += data.items.length; after = data.after; done = !after;
        if (!count) box.innerHTML = emptyHtml;
      } catch (error) {
        done = true;
        if (token === state.view) box.innerHTML = `<div class="cm-empty">${esc(error.status === 401 ? 'Sign in to see Community.' : error.message)}</div>`;
      } finally { busy = false; }
      if (!done && token === state.view && sentinel.getBoundingClientRect().top < innerHeight + 400) next();
    }
    observer = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) next(); }, { rootMargin: '400px' });
    observer.observe(sentinel);
    next();
  }

  // ------------------------------------------------------------------ post
  async function showPost(number) {
    const token = ++state.view;
    main.innerHTML = '<p class="cm-muted">Loading…</p>'; right.innerHTML = '';
    try {
      const post = await api('GET', 'posts/' + number);
      if (token !== state.view) return;
      state.post = post;
      paintPost();
      const target = location.hash && document.getElementById(location.hash.slice(1));
      if (target) target.scrollIntoView({ block: 'center' });
    } catch (error) {
      if (token !== state.view) return;
      main.innerHTML = '<a class="cm-back" href="/community">← Back to feed</a>' +
        `<div class="cm-empty"><b>${esc(error.status === 404 ? 'This post is not available.' : error.message)}</b>` +
        `${error.status === 404 ? 'It may have been deleted or hidden.' : ''}</div>`;
    }
  }

  // Re-render the post, keeping anything typed in comment boxes.
  function paintPost(post = state.post) {
    const drafts = [...main.querySelectorAll('form.cm-write')].map(f => [f.dataset.parent, f.elements.text.value]);
    state.post = post;
    main.innerHTML = '<a class="cm-back" href="/community">← Back to feed</a>' + R.postHtml(post);
    if (window.PIPlannerDemo) {
      main.querySelectorAll('form.cm-write, [data-action="reply"]').forEach(el => el.remove());
      main.querySelectorAll('[data-react]').forEach(el => { el.disabled = true; el.title = 'Read-only sandbox sample'; });
    }
    for (const [parent, text] of drafts) {
      if (!text) continue;
      if (parent) openReply(Number(parent));
      const form = main.querySelector(`form.cm-write[data-parent="${parent}"]`);
      if (form) form.elements.text.value = text;
    }
    right.innerHTML = (askOn() ? R.askBoxHtml({ post: post.number }) : '') + R.postSideHtml(post);
    document.title = `${post.number} · ${post.title} · Community`;
    enhance(main);
  }

  function enhance(root) {
    root.querySelectorAll('.cm-toolbar-host').forEach(host => {
      if (window.CommunityForm && !host.childElementCount) window.CommunityForm.toolbar(host.closest('form').elements.text, host);
    });
    // Comments can carry up to 5 files: attach, drop or paste a screenshot into the comment box.
    root.querySelectorAll('form.cm-write').forEach(form => {
      if (form.cmFiles || !window.CommunityViewers) return;
      const holder = document.createElement('div');
      holder.className = 'cm-write-files';
      form.querySelector('.cm-write-bar').before(holder);
      form.cmFiles = window.CommunityViewers.formFiles(holder, [], { limit: 5, compact: true, pasteTarget: form });
    });
    if (window.CommunityViewers && state.post) window.CommunityViewers.mountAll(root, state.post);
  }

  function openReply(parent) {
    const existing = main.querySelector(`form.cm-write[data-parent="${parent}"]`);
    if (existing) return existing.elements.text.focus();
    const comment = document.getElementById('comment-' + parent);
    if (!comment) return;
    let last = comment;
    while (last.nextElementSibling && last.nextElementSibling.classList.contains('cm-reply')) last = last.nextElementSibling;
    last.insertAdjacentHTML('afterend', R.writeHtml(String(parent)).replace('class="cm-write"', 'class="cm-write cm-reply-form"'));
    const form = last.nextElementSibling;
    enhance(form);
    form.elements.text.focus();
  }

  function editComment(id) {
    const comment = state.post.comments.find(c => c.id === id);
    const holder = document.querySelector(`#comment-${id} .cm-md`);
    if (!comment || !holder) return;
    holder.outerHTML = `<form class="cm-edit" data-comment="${id}"><textarea name="text" rows="3" maxlength="10000" dir="auto" required>${esc(comment.body)}</textarea>` +
      '<div class="cm-write-bar"><span class="cm-toolbar-host"></span><span><button type="button" class="cm-ghost" data-action="cancel-edit">Cancel</button> ' +
      '<button type="submit" class="primary">Save</button></span></div></form>';
    const form = document.querySelector(`form.cm-edit[data-comment="${id}"]`);
    enhance(form);
    form.elements.text.focus();
  }

  async function postAction(method, path, body, message) {
    try {
      const post = await api(method, path, body);
      paintPost(post);
      if (message) toast(message);
      return true;
    } catch (error) { fail(error); return false; }
  }

  async function olderComments() {
    const tops = state.post.comments.filter(c => !c.parentId);
    try {
      const page = await api('GET', `posts/${state.post.number}/comments?before=${tops[0].id}`);
      paintPost({ ...state.post, comments: page.comments.concat(state.post.comments), moreComments: page.moreComments });
    } catch (error) { fail(error); }
  }

  // ------------------------------------------------------------------ actions
  function openForm(options = {}) {
    if (!state.me.team) { toast('Choose your team first: it is shown on your posts.', true); $('#cm-team')?.focus(); if (!$('#cm-team')) teamDialog(); return; }
    if (!window.CommunityForm) return toast('The writing form did not load. Reload the page.', true);
    window.CommunityForm.open({ ...options, me: state.me, areas: state.areas, api }).then(result => {
      if (!result) return;
      state.side = null;
      toast(options.post ? 'Saved as a new version.' : 'Shared. Thank you!');
      go('/community/' + result.number, !!options.post);
    }, fail);
  }

  document.addEventListener('click', async event => {
    const copy = event.target.closest('.cm-copy');
    if (copy) {
      const lines = [...copy.closest('figure').querySelectorAll('.cm-line')].map(line => line.textContent);
      if (await copyText(lines.join('\n'))) { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); }
      return;
    }
    const react = event.target.closest('[data-react]');
    if (react && state.post) {
      react.disabled = true;
      return postAction(react.getAttribute('aria-pressed') === 'true' ? 'DELETE' : 'PUT', `posts/${state.post.number}/reactions/${react.dataset.react}`);
    }
    const target = event.target.closest('[data-action]');
    if (!target || target.tagName === 'SELECT') return;
    const action = target.dataset.action;
    const commentId = Number(target.closest('[data-comment]')?.dataset.comment);
    const post = state.post && state.post.number;
    switch (action) {
      case 'share': return openForm();
      case 'ask-question': return openForm({ prefill: { kind: 'question', title: route().params.get('q') || '' } });
      case 'save-team': return saveTeam($('#cm-team').value);
      case 'team': return teamDialog();
      case 'areas': return areasDialog();
      case 'copy-link':
        if (await copyText(`${location.origin}/community/${post}`)) toast('Link copied. Paste it into Jira or an email.');
        return;
      case 'edit': return openForm({ post: state.post });
      case 'delete':
        if (await confirmDialog('Delete this post?', 'The post and its versions are removed. Its number is never reused.', 'Delete')) {
          try { await api('DELETE', 'posts/' + post); state.side = null; toast('Post deleted.'); go('/community'); } catch (error) { fail(error); }
        }
        return;
      case 'hide': {
        const reason = await reasonDialog('Hide this post', 'Everyone except the author and moderators stops seeing it. The author sees your reason. Nothing is deleted.');
        if (reason) postAction('POST', `posts/${post}/hidden`, { reason }, 'Post hidden.');
        return;
      }
      case 'unhide': return postAction('DELETE', `posts/${post}/hidden`, undefined, 'Post visible again.');
      case 'reply': return openReply(commentId);
      case 'edit-comment': return editComment(commentId);
      case 'cancel-edit': return paintPost();
      case 'delete-comment':
        if (await confirmDialog('Delete this comment?', 'Replies stay; the comment shows as removed.', 'Delete')) postAction('DELETE', 'comments/' + commentId);
        return;
      case 'answer': return postAction('POST', `posts/${post}/answer`, { commentId }, 'Marked as the answer.');
      case 'unanswer': return postAction('DELETE', `posts/${post}/answer`);
      case 'hide-comment': {
        const reason = await reasonDialog('Hide this comment', 'Everyone except its author and moderators stops seeing it. Nothing is deleted.');
        if (reason) postAction('POST', `comments/${commentId}/hidden`, { reason }, 'Comment hidden.');
        return;
      }
      case 'unhide-comment': return postAction('DELETE', `comments/${commentId}/hidden`);
      case 'older-comments': return olderComments();
      case 'compare': return compareDialog();
      default: return undefined;
    }
  });

  document.addEventListener('change', event => {
    if (event.target.matches('select[data-action="sort"]'))
      go(hrefWith(route().params, { sort: event.target.value === 'helpful' ? 'helpful' : '' }));
  });

  document.addEventListener('submit', async event => {
    const form = event.target;
    if (form.matches('.cm-ask-form')) {
      event.preventDefault();
      const question = form.elements.question.value.trim(), box = form.nextElementSibling, button = form.querySelector('[type=submit]');
      if (!question) return form.elements.question.focus();
      button.disabled = true;
      box.innerHTML = '<p class="cm-muted">Thinking… the company AI is reading the matching posts.</p>';
      try {
        const result = await api('POST', 'ask', form.dataset.post ? { question, post: form.dataset.post } : { question });
        box.innerHTML = R.answerHtml(result, result.posts);
      } catch (error) {
        box.innerHTML = R.answerHtml({ error: error.message, fallback: (error.data && error.data.fallback) || [] }, []);
      } finally { button.disabled = false; }
      return;
    }
    if (form.id === 'cm-search') {
      event.preventDefault();
      const q = form.elements.q.value.trim();
      return go(q ? '/community?q=' + enc(q) : '/community');
    }
    if (!form.matches('.cm-write, .cm-edit') || !state.post) return;
    event.preventDefault();
    const text = form.elements.text.value;
    if (!text.trim()) return form.elements.text.focus();
    if (form.cmFiles && form.cmFiles.busy()) return toast('Wait for the files to finish uploading.', true);
    const button = form.querySelector('[type=submit]');
    button.disabled = true;
    const attached = form.cmFiles ? form.cmFiles.ids() : [];
    const ok = form.matches('.cm-edit')
      ? await postAction('PATCH', 'comments/' + form.dataset.comment, { text })
      : await postAction('POST', `posts/${state.post.number}/comments`, { text, files: attached, ...(form.dataset.parent ? { parentId: Number(form.dataset.parent) } : {}) });
    if (ok && form.matches('.cm-write')) {
      main.querySelectorAll(`form.cm-write[data-parent="${form.dataset.parent}"] textarea`).forEach(t => { t.value = ''; });
    } else button.disabled = false;
  });

  // Ctrl+Enter (or Cmd+Enter) sends a comment.
  document.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && event.target.matches('.cm-write textarea, .cm-edit textarea'))
      event.target.form.requestSubmit();
  });

  // ------------------------------------------------------------------ start
  async function start() {
    try { await window.ToolsSession?.ready; } catch (_) { document.body.classList.add('cm-signed-out'); return; }
    try {
      const [me, areas, ai] = await Promise.all([api('GET', 'me'), api('GET', 'areas'),
        window.PIPlannerDemo ? Promise.resolve(null) : fetch('/api/ai/status').then(r => r.ok ? r.json() : null).catch(() => null)]);
      state.me = me; state.areas = areas.areas; state.ai = ai;
    } catch (error) {
      if (error.status !== 401) main.innerHTML = `<div class="cm-empty"><b>${esc(error.message)}</b></div>`;
      return;
    }
    $('#cm-me').innerHTML = R.avatar(state.me.name) + `<span dir="auto">${esc(state.me.name)}</span>`;
    window.CommunityPage = { api, state, reload: render, toast, go };
    const params = route().params;
    if (params.get('share') === '1') {
      const issue = params.get('issue');
      history.replaceState({}, '', '/community');
      render();
      openForm({ prefill: issue ? { jiraKeys: [issue] } : {} });
    } else render();
  }
  start();
})();
