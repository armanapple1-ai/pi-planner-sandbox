/* Runs in Chrome's isolated content-script world on the configured Jira host. */
(() => {
  'use strict';
  const C = globalThis.PIStoryCore;
  let host, shadow, shell, current = null, controller, generation = 0, lastHref = '', auto = true, opened = false;
  let fieldCatalog, view, comments = [], commentTotal = 0, commentsLoading = false;
  const originals = new Map();
  const date = value => {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
  };
  const href = key => `${current.base}/browse/${encodeURIComponent(key)}`;
  const issueLink = key => `<a class="sv-key" href="${C.esc(href(key))}">${C.esc(key)}</a>`;
  const badge = (label, category = '') => `<span class="sv-badge ${['done','indeterminate'].includes(category) ? category : ''}">${C.esc(label)}</span>`;
  const field = (label, value) => `<div class="sv-field"><dt>${C.esc(label)}</dt><dd dir="auto">${C.esc(value || 'None')}</dd></div>`;
  const section = (label, body, open = true) => `<details class="sv-module"${open ? ' open' : ''}><summary>${C.esc(label)}</summary><div class="sv-module-body">${body}</div></details>`;

  function ensureHost() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'pi-planner-story-extension';
    // Important declarations keep Jira's page styles from repositioning the overlay host.
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;display:block!important;';
    shadow = host.attachShadow({ mode:'closed' });
    const style = document.createElement('style'); style.textContent = globalThis.PIStoryStyles;
    shell = document.createElement('div'); shell.className = 'story-cockpit';
    shadow.append(style, shell); document.body.append(host);
    shadow.addEventListener('click', event => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const action = button.dataset.action;
      if (action === 'native') close();
      if (action === 'open') open();
      if (action === 'refresh') open();
      if (action === 'comments') shadow.getElementById('ext-comments')?.scrollIntoView({ behavior:'smooth' });
      if (action === 'more') loadMore();
    });
    shadow.addEventListener('change', async event => {
      if (event.target.id !== 'ext-auto') return;
      auto = event.target.checked;
      try { await chrome.storage.local.set({ autoEnable:auto }); }
      catch { shadow.getElementById('ext-status').textContent = 'Could not save automatic view preference.'; }
    });
    shadow.addEventListener('keydown', event => { if (event.key === 'Escape' && opened) close(); });
  }

  function isolate(active) {
    if (!active) {
      for (const [element, wasInert] of originals) element.inert = wasInert;
      originals.clear(); return;
    }
    for (const child of document.body.children) {
      if (child === host || originals.has(child)) continue;
      originals.set(child, child.inert); child.inert = true;
    }
  }
  function bar() {
    return `<header class="sv-appbar"><span class="sv-brand">◇ PI Planner</span><span class="sv-appbar-title">/ ${C.esc(current.key)}</span><span class="sv-appbar-gap"></span><label><input type="checkbox" id="ext-auto"${auto ? ' checked' : ''}>Automatically use this view</label><button class="sv-tool" data-action="native">Normal Jira</button></header>`;
  }
  function layout(main, sidebar = '') {
    shell.innerHTML = bar() + `<div id="ext-status" role="status"></div><div class="sv-page"><main class="sv-main" aria-live="polite">${main}</main><aside class="sv-sidebar" id="ext-comments" aria-label="Jira comments">${sidebar}</aside></div>`;
    host.classList.remove('native'); isolate(true);
  }
  function close() {
    opened = false; ++generation; controller?.abort(); commentsLoading = false; isolate(false);
    if (!current) { host?.remove(); host = null; return; }
    ensureHost(); host.classList.add('native');
    shell.innerHTML = '<button class="sv-native-launcher" data-action="open">◇ Planner story view</button>';
    shadow.querySelector('button')?.focus({ preventScroll:true });
  }

  async function get(path, signal) {
    const response = await fetch(`${current.base}/rest/api/2/${path}`, {
      method:'GET', credentials:'same-origin', redirect:'error', headers:{ Accept:'application/json' },
      signal:AbortSignal.any([signal, AbortSignal.timeout(25000)])
    });
    if (!response.ok) {
      const messages = {401:'Sign in to Jira in the normal view, then try again.',403:'Your Jira account cannot read this issue or API. Open Normal Jira to check your access.',404:'This issue was not found or is not visible to your Jira account.',429:'Jira is limiting requests. Wait a little before refreshing.'};
      throw new Error(messages[response.status] || `Jira could not load this information (HTTP ${response.status}).`);
    }
    if (!(response.headers.get('content-type') || '').includes('application/json')) throw new Error('Jira did not return issue data. Sign in using Normal Jira, then try again.');
    return response.json();
  }
  async function open() {
    if (!current) return;
    ensureHost(); opened = true; controller?.abort(); controller = new AbortController();
    const signal = controller.signal, token = ++generation;
    commentsLoading = false; view = null; comments = []; commentTotal = 0;
    layout('<section class="sv-card" aria-busy="true"><h1 class="sv-summary">Loading story…</h1><div class="sv-skeleton sv-line"></div><p class="sv-notice">Reading Jira using your current browser session.</p></section>');
    shadow.querySelector('[data-action="native"]')?.focus({ preventScroll:true });
    try {
      let catalog, warnings = [];
      try { catalog = fieldCatalog || await get('field', signal); if (Array.isArray(catalog)) fieldCatalog = catalog; }
      catch (error) {
        if (signal.aborted) throw error;
        catalog = []; warnings.push('Planning field definitions could not be read. Refresh to try again.');
      }
      if (signal.aborted || token !== generation) return;
      const resolved = C.resolveFields(Array.isArray(catalog) ? catalog : []);
      const ids = ['summary','description','status','assignee','reporter','priority','issuetype','labels','created','updated','issuelinks','subtasks','parent',...Object.values(resolved.mapping)];
      const [issue, commentResult] = await Promise.allSettled([
        get(`issue/${encodeURIComponent(current.key)}?fields=${ids.join(',')}`, signal),
        get(`issue/${encodeURIComponent(current.key)}/comment?startAt=0&maxResults=50`, signal)
      ]);
      if (signal.aborted || token !== generation) return;
      if (issue.status === 'rejected') throw issue.reason;
      view = C.adapt(issue.value, resolved.mapping);
      if (commentResult.status === 'fulfilled') {
        comments = commentResult.value.comments || [];
        commentTotal = commentResult.value.total ?? comments.length;
      } else warnings.push(`Comments: ${commentResult.reason.message}`);
      render([...warnings, ...resolved.warnings]);
    } catch (error) {
      if (signal.aborted || token !== generation) return;
      const message = error.name === 'TimeoutError' ? 'Jira took too long to answer. Try refreshing.' : error instanceof TypeError ? 'Jira could not be reached. Check your connection and sign-in.' : error.message;
      layout(`<section class="sv-card sv-error" role="alert"><h1 class="sv-summary">Could not open ${C.esc(current.key)}</h1><p>${C.esc(message)}</p><button class="sv-tool" data-action="refresh">Try again</button> <button class="sv-tool" data-action="native">Normal Jira</button></section>`);
    }
  }

  function render(warnings) {
    const details = [['Type',view.type],['Priority',view.priority],['Status',view.status],['Assignee',view.assignee],['Reporter',view.reporter],['Created',date(view.created)],['Updated',date(view.updated)],['Labels',view.labels.join(', ')]];
    const grid = entries => `<div class="sv-fields"><dl>${entries.slice(0,Math.ceil(entries.length/2)).map(([label,value]) => field(label,value)).join('')}</dl><dl>${entries.slice(Math.ceil(entries.length/2)).map(([label,value]) => field(label,value)).join('')}</dl></div>`;
    const planning = Object.entries(view.planning).filter(([label]) => label !== 'Acceptance Criteria');
    const list = items => `<ul class="sv-issue-list">${items.map(item => `<li class="sv-issue-row">${issueLink(item.key)} <span class="sv-issue-summary" dir="auto">${C.esc(item.summary)}</span> ${badge(item.status)}</li>`).join('')}</ul>`;
    const groups = new Map();
    for (const item of view.links) { if (!groups.has(item.relation)) groups.set(item.relation,[]); groups.get(item.relation).push(item); }
    const linked = [...groups].map(([relation,items]) => `<h3>${C.esc(relation)}</h3>${list(items)}`).join('');
    const row = (item, relation, centre = false) => `<tr${centre ? ' class="current"' : ''}><td>${C.esc(relation)}</td><td>${issueLink(item.key)}</td><td dir="auto">${C.esc(item.summary)}</td><td>${badge(item.status, centre ? view.category : '')}</td></tr>`;
    const relations = view.links.filter(item => /block|depend|predecessor|successor/i.test(item.relation));
    const before = relations.filter(item => /blocked by|depends on|predecessor/i.test(item.relation));
    const after = relations.filter(item => !before.includes(item));
    layout(`<section class="sv-card sv-issue"><nav class="sv-crumbs" aria-label="Issue">${view.parent ? `${issueLink(view.parent.key)} / ` : ''}${issueLink(view.key)} ${badge(view.type)} ${badge(view.status,view.category)}</nav>
      <h1 class="sv-summary" dir="auto">${C.esc(view.summary || 'No summary')}</h1><div class="sv-toolbar"><button class="sv-tool" data-action="native">↗ Open in Jira</button><button class="sv-tool" data-action="refresh">↻ Refresh</button><button class="sv-tool sv-comments-toggle" data-action="comments">Comments (${commentTotal})</button><span class="sv-toolbar-gap"></span><span class="sv-updated">Updated ${C.esc(date(view.updated))}</span></div>
      ${section('Details',grid(details))}${section('Planning',planning.length ? grid(planning) : '<p class="sv-empty">No planning fields available.</p>')}</section>
      <section class="sv-card sv-content">${section('Description',`<div class="sv-markup">${JiraMarkup.render(view.description || 'No description in Jira.')}</div>`)}
      ${view.acceptance ? section('Acceptance Criteria',`<div class="sv-markup">${JiraMarkup.render(view.acceptance)}</div>`) : ''}
      ${view.parent ? section('Parent',list([view.parent])) : ''}${view.children.length ? section('Child issues',list(view.children)) : ''}${linked ? section('Linked issues',linked) : ''}</section>
      <section class="sv-card">${section('Dependencies',`<div class="sv-scroll"><table class="sv-relations"><thead><tr><th>Relationship</th><th>Issue</th><th>Summary</th><th>Status</th></tr></thead><tbody>${before.map(item => row(item,item.relation)).join('')}${row(view,'This issue',true)}${after.map(item => row(item,item.relation)).join('')}</tbody></table></div><p class="sv-notice">Direct Jira dependency links only. Planner drafts, stage calculations and transitive dependencies require PI Planner.</p>`)}</section>
      ${warnings.length ? `<section class="sv-card">${section('Unavailable fields or data',`<ul>${warnings.map(message => `<li>${C.esc(message)}</li>`).join('')}</ul>`,false)}</section>` : ''}
      <p class="sv-notice">Read-only Jira view · No PI Planner server required.</p>`,
      '<div class="sv-sidebar-head"><h2>Comments</h2><button class="sv-tool" data-action="native">Reply in Jira</button></div><div class="sv-comment-scroll"><ol class="sv-comments" id="ext-comment-list"></ol><div id="ext-comment-footer"></div></div>');
    renderComments(); repairLinks();
  }
  function renderComments() {
    const sorted = [...comments].sort((a,b) => String(a.created || '').localeCompare(String(b.created || '')));
    let day = '';
    shadow.getElementById('ext-comment-list').innerHTML = sorted.map(comment => {
      const name = C.display(comment.author) || 'Unknown', stamp = date(comment.created), thisDay = stamp ? new Date(comment.created).toLocaleDateString() : '';
      const separator = thisDay !== day ? `<li class="sv-day"><span>${C.esc(thisDay)}</span></li>` : ''; day = thisDay;
      const hue = [...name].reduce((sum,ch) => (sum * 31 + ch.codePointAt(0)) % 360,0);
      return `${separator}<li class="sv-comment is-first" style="--author-hue:${hue}"><div class="sv-comment-head"><strong dir="auto">${C.esc(name)}</strong><time>${C.esc(stamp)}</time></div><div class="sv-bubble sv-markup" dir="auto">${JiraMarkup.render(C.text(comment.body))}</div></li>`;
    }).join('') || '<li class="sv-empty">No comments loaded.</li>';
    shadow.getElementById('ext-comment-footer').innerHTML = `<p class="sv-notice">${comments.length} of ${commentTotal} comments</p>${comments.length < commentTotal ? `<button class="sv-tool" data-action="more"${commentsLoading ? ' disabled' : ''}>${commentsLoading ? 'Loading…' : 'Load more comments'}</button>` : ''}<p id="ext-comment-error" role="status"></p>`;
    repairLinks();
  }
  function repairLinks() {
    // The shared wiki renderer links to planner routes. Rewrite those into this Jira's issue URLs.
    for (const anchor of shadow.querySelectorAll('a.jm-issue')) {
      const key = anchor.getAttribute('href')?.split('/').at(-1);
      if (C.KEY.test(key || '')) { anchor.href = href(key); anchor.title = `Open ${key}`; }
    }
  }
  async function loadMore() {
    if (!view || commentsLoading || !opened) return;
    commentsLoading = true; renderComments();
    const token = generation, signal = controller.signal;
    try {
      const block = await get(`issue/${encodeURIComponent(current.key)}/comment?startAt=${comments.length}&maxResults=50`,signal);
      if (token !== generation) return;
      const incoming = block.comments || [];
      if (!incoming.length && comments.length < (block.total ?? commentTotal)) throw new Error('Jira returned no more comments. Refresh to reload the conversation.');
      comments.push(...incoming); commentTotal = block.total ?? comments.length;
      commentsLoading = false; renderComments();
    } catch (error) {
      if (token !== generation) return;
      commentsLoading = false; renderComments(); shadow.getElementById('ext-comment-error').textContent = error.message;
    }
  }
  function checkLocation() {
    if (location.href === lastHref) { if (opened) isolate(true); return; }
    lastHref = location.href;
    const next = C.issueLocation(lastHref);
    if (next?.key === current?.key && next?.base === current?.base) return;
    controller?.abort(); ++generation; isolate(false); current = next;
    if (!current) { opened = false; host?.remove(); host = null; return; }
    if (auto) open(); else close();
  }
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message.type !== 'toggle-story-view') return;
    if (current) { if (opened) close(); else open(); }
    respond({ issue:current?.key || null });
  });
  chrome.storage.local.get({ autoEnable:true }).then(prefs => { auto = prefs.autoEnable !== false; }).catch(() => {}).finally(() => {
    checkLocation(); setInterval(checkLocation,500);
  });
})();
