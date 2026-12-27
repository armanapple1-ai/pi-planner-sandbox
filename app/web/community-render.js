// Community page markup: feed cards, the post, comments and side panels. Pure functions over the API's
// JSON (no fetching, no DOM), so every string a person typed is escaped in one place and tested.
(function (root) {
  const M = root.CommunityMarkdown || (typeof require === 'function' ? require('./community-markdown.js') : null);
  const H = root.CommunityHighlight || (typeof require === 'function' ? require('./community-highlight.js') : null);
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const KINDS = { problem: 'Problem & solution', lesson: 'Lesson learned', howto: 'How-to', question: 'Question' };
  const OWN_POST = "You can't react to your own post";

  const kindLabel = kind => KINDS[kind] || 'Post';
  const codeLabel = lang => lang === 'code' ? 'Code' : (H ? H.label(lang) : String(lang).toUpperCase());
  const markdown = (text, opts = {}) => M.render(text, { highlight: H && H.highlight, label: H && H.label, ...opts });

  function relativeAge(iso, now = Date.now()) {
    const then = Date.parse(iso);
    if (!Number.isFinite(then)) return '';
    const seconds = Math.max(0, (now - then) / 1000);
    if (seconds < 60) return 'now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
    if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d`;
    const date = new Date(then), year = new Date(now).getUTCFullYear();
    return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}${date.getUTCFullYear() === year ? '' : ' ' + date.getUTCFullYear()}`;
  }

  function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    return parts.length ? parts.slice(0, 2).map(p => Array.from(p)[0].toUpperCase()).join('') : '?';
  }

  function hue(name) {
    let h = 0;
    for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
    return h;
  }

  const ago = age => age === 'now' ? 'just now' : /^\d+[mhd]$/.test(age) ? age + ' ago' : age;
  const avatar = name => `<span class="cm-avatar" style="--hue:${hue(name)}" aria-hidden="true">${esc(initials(name))}</span>`;
  const who = (person, extra = '') => `<b dir="auto">${esc(person.name)}</b>${person.team ? ' · ' + esc(person.team) : ''}${extra}`;
  const people = n => n === 1 ? '1 person' : `${n} people`;
  const list = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
  const hiddenNote = (reason, own) => `Hidden by a moderator: ${esc(String(reason || '').replace(/[.!?]+$/, ''))}.` +
    (own ? ' Only you and moderators can see it.' : '');

  function cardHtml(card, now) {
    const counts = card.counts || {};
    const foot = [
      card.answered ? '<span class="cm-answered">✓ Answered</span>' : '',
      card.hidden ? '<span class="cm-hidden-tag">Hidden</span>' : '',
      counts.helped ? `<span title="Helped">👍 ${counts.helped}</span>` : '',
      counts.hadToo ? `<span title="Had this too">🙋 ${counts.hadToo}</span>` : '',
      counts.comments ? `<span title="Comments">💬 ${counts.comments}</span>` : '',
      (card.codeLanguages || []).length ? `<span class="cm-mark">{ } ${esc(codeLabel(card.codeLanguages[0]))}</span>` : '',
      card.files ? `<span title="Files">📎 ${card.files}</span>` : '',
      `<span class="cm-where">${esc(card.area && card.area.name)} · ${esc(card.number)}</span>`].join('');
    return `<a class="cm-card" href="/community/${esc(card.number)}">` +
      `<div class="cm-by">${avatar(card.author.name)}<span class="cm-who">${who(card.author, ' · ' + relativeAge(card.created, now))}</span>` +
      `<span class="cm-kind">${esc(kindLabel(card.kind))}</span></div>` +
      `<h3 class="cm-title" dir="auto">${esc(card.title)}</h3>` +
      (card.excerpt ? `<p class="cm-excerpt" dir="auto">${esc(card.excerpt)}</p>` : '') +
      `<div class="cm-foot">${foot}</div></a>`;
  }

  const button = (action, text, extra = '') => `<button type="button" class="cm-ghost" data-action="${action}"${extra}>${text}</button>`;

  function reactionButton(post, kind, icon, text, count) {
    const on = kind === 'helped' ? post.mine.helped : post.mine.hadToo;
    const lock = post.isAuthor ? ` disabled title="${OWN_POST}"` : '';
    return `<button type="button" class="cm-rb${on ? ' on' : ''}" data-react="${kind}" aria-pressed="${on}"${lock}>` +
      `${icon} ${text}${count ? ' · ' + count : ''}</button>`;
  }

  function postHtml(post, opts = {}) {
    const now = opts.now || Date.now();
    const actions = [
      post.isAuthor ? button('edit', '✎ Edit') + button('delete', 'Delete') : '',
      post.canModerate ? (post.hidden ? button('unhide', 'Unhide') : button('hide', 'Hide')) : ''].join('');
    const updated = post.updated && post.updated !== post.created ? ` · updated ${ago(relativeAge(post.updated, now))}` : '';
    const meta = [`<span class="cm-num">${esc(post.number)}</span>`, `<span class="cm-kind">${esc(kindLabel(post.kind))}</span>`,
      `<span>${esc(post.area.name)}</span>`, post.businessService ? `<span>Business Service: ${esc(post.businessService)}</span>` : '',
      `<span>Version ${post.version}</span>`].join('');
    const sections = post.sections.map(s => `<section class="cm-section"><h2 dir="auto">${esc(s.heading)}</h2>` +
      `<div class="cm-md">${markdown(s.body)}</div></section>`).join('');
    const links = (post.tags || []).map(t => `<a class="cm-tag" href="/community?tag=${encodeURIComponent(t)}">#${esc(t)}</a>`)
      .concat((post.jiraKeys || []).map(k => `<a class="cm-issue" href="/story/${esc(k)}">${esc(k)}</a>`)).join('');
    const spread = post.counts.hadToo ? `<p class="cm-spread">${people(post.counts.hadToo)} had this too` +
      `${post.hadTooTeams.length ? ', from ' + esc(list(post.hadTooTeams)) : ''}.</p>` : '';
    const ctx = { now, isQuestion: post.kind === 'question', isQuestionAuthor: post.kind === 'question' && post.isAuthor,
      answerCommentId: post.answerCommentId, canModerate: post.canModerate };
    return `<article class="cm-post" data-number="${esc(post.number)}">` +
      (post.hidden ? `<div class="cm-banner" role="note">${hiddenNote(post.hidden.reason, true)}</div>` : '') +
      `<header class="cm-post-head">${avatar(post.author.name)}<div class="cm-who">${who(post.author)}` +
      `<small>Posted ${ago(relativeAge(post.created, now))}${updated}</small></div><div class="cm-actions">${actions}</div></header>` +
      `<h1 dir="auto">${esc(post.title)}</h1><div class="cm-meta">${meta}</div>${sections}` +
      ((post.files || []).length ? '<div class="cm-files"></div>' : '') +
      (links ? `<div class="cm-tags">${links}</div>` : '') +
      `<div class="cm-react">${reactionButton(post, 'helped', '👍', 'Helped me', post.counts.helped)}` +
      `${reactionButton(post, 'had_too', '🙋', 'I had this too', post.counts.hadToo)}` +
      '<button type="button" class="cm-rb cm-link" data-action="copy-link">🔗 Copy link</button></div>' + spread +
      `<section class="cm-comments"><h2 class="cm-comments-title">Comments${post.counts.comments ? ' · ' + post.counts.comments : ''}</h2>` +
      (post.moreComments ? '<button type="button" class="cm-more" data-action="older-comments">Show older comments</button>' : '') +
      `<div class="cm-thread">${post.comments.map(c => commentHtml(c, ctx)).join('')}</div>` +
      writeHtml('') + '</section></article>';
  }

  function writeHtml(parent) {
    return `<form class="cm-write" data-parent="${esc(parent)}"><textarea name="text" rows="2" maxlength="10000" dir="auto" ` +
      `placeholder="${parent ? 'Write a reply…' : 'Write a comment…'}" required></textarea>` +
      '<div class="cm-write-bar"><span class="cm-toolbar-host"></span><button type="submit" class="primary">' +
      `${parent ? 'Reply' : 'Comment'}</button></div></form>`;
  }

  function commentHtml(comment, ctx) {
    const classes = ['cm-comment', comment.parentId ? 'cm-reply' : '', comment.id === ctx.answerCommentId ? 'cm-answer' : ''].filter(Boolean).join(' ');
    const accepted = comment.id === ctx.answerCommentId ? ' · <span class="cm-accepted">✓ Accepted answer</span>' : '';
    const actions = comment.deleted ? '' : [
      comment.parentId ? '' : button('reply', 'Reply'),
      comment.mine ? button('edit-comment', 'Edit') + button('delete-comment', 'Delete') : '',
      ctx.isQuestionAuthor ? (comment.id === ctx.answerCommentId ? button('unanswer', 'Unmark answer') : button('answer', 'Mark as answer')) : '',
      ctx.canModerate ? (comment.hidden ? button('unhide-comment', 'Unhide') : button('hide-comment', 'Hide')) : ''].join('');
    const body = comment.deleted ? '<em>comment removed</em>' : `<div class="cm-md">${markdown(comment.body)}</div>`;
    return `<div class="${classes}" id="comment-${comment.id}" data-comment="${comment.id}">${avatar(comment.author.name)}` +
      `<div class="cm-cbody"><div class="cm-bubble"><div class="cm-cby">${who(comment.author, accepted)}</div>` +
      (comment.hidden ? `<p class="cm-banner">${hiddenNote(comment.hidden.reason, comment.mine)}</p>` : '') + body +
      ((comment.files || []).length ? '<div class="cm-files"></div>' : '') +
      `</div><div class="cm-cmeta">${relativeAge(comment.created, ctx.now)}${comment.edited && !comment.deleted ? ' · edited' : ''}${actions}</div></div></div>`;
  }

  const box = (title, inner) => `<section class="cm-box"><h3>${title}</h3>${inner}</section>`;

  function postSideHtml(post, now) {
    const parts = [];
    if ((post.jiraKeys || []).length)
      parts.push(box('Linked Jira', `<div class="cm-keys">${post.jiraKeys.map(k => `<a class="cm-issue" href="/story/${esc(k)}">${esc(k)}</a>`).join('')}</div>`));
    if ((post.related || []).length)
      parts.push(box('Related experiences', `<ul class="cm-list">${post.related.map(r =>
        `<li><a href="/community/${esc(r.number)}"><span class="cm-num">${esc(r.number)}</span> ${esc(r.title)}</a></li>`).join('')}</ul>`));
    if ((post.versions || []).length > 1)
      parts.push(box('Version history', `<ul class="cm-list">${post.versions.map(v =>
        `<li>v${v.version} · ${esc(v.editor)} <small>${relativeAge(v.created, now)}</small></li>`).join('')}</ul>` +
        button('compare', 'Compare versions')));
    return parts.join('');
  }

  function trendingHtml(items) {
    if (!items || !items.length) return '';
    return box('Trending problems', `<ol class="cm-list cm-trending">${items.map(t => `<li><a href="/community/${esc(t.number)}">` +
      `${esc(t.title)}</a><small>${t.hadToo ? `${t.hadToo} had this too` : `${t.helped} found it helpful`}</small></li>`).join('')}</ol>`);
  }

  function tagsHtml(items) {
    if (!items || !items.length) return '';
    return box('Popular tags', `<div class="cm-tags">${items.map(t =>
      `<a class="cm-tag" href="/community?tag=${encodeURIComponent(t.tag)}">#${esc(t.tag)}</a>`).join('')}</div>`);
  }

  function compareHtml(older, newer) {
    const row = (a, b) => `<tr class="cm-changed"><td dir="auto">${esc(a)}</td><td dir="auto">${esc(b)}</td></tr>`;
    const head = text => `<tr><th colspan="2">${esc(text)}</th></tr>`;
    const rows = [older.title === newer.title ? head('Title · unchanged') : head('Title') + row(older.title, newer.title)];
    const before = new Map(older.sections.map(s => [s.heading, s.body]));
    const after = new Map(newer.sections.map(s => [s.heading, s.body]));
    const headings = [...after.keys(), ...[...before.keys()].filter(h => !after.has(h))];
    for (const heading of headings) {
      const a = before.get(heading) || '', b = after.get(heading) || '';
      rows.push(a === b ? head(`${heading} · unchanged`) : head(heading) + row(a, b));
    }
    return `<table class="cm-compare"><thead><tr><th>Version ${older.version}</th><th>Version ${newer.version}</th></tr></thead>` +
      `<tbody>${rows.join('')}</tbody></table>`;
  }

  function askBoxHtml({ post }) {
    return `<section class="cm-box cm-ask"><h3>✦ ${post ? 'Ask AI about this post' : 'Ask the community'}</h3>` +
      `<small>${post ? 'Explain it, or adapt it to your case.' : 'AI answers from shared posts and names them.'}</small>` +
      `<form class="cm-ask-form" data-post="${esc(post || '')}"><textarea name="question" rows="2" maxlength="2000" dir="auto" required ` +
      `placeholder="${post ? 'How would this apply to…' : 'How did teams fix Kafka consumer lag?'}"></textarea>` +
      '<button type="submit" class="primary">Ask</button></form><div class="cm-answer" aria-live="polite"></div></section>';
  }

  const postLinks = (numbers, cards) => numbers.map(n => {
    const found = (cards || []).find(c => c.number === n);
    return `<a href="/community/${esc(n)}">${esc(n)}${found ? ' · ' + esc(found.title) : ''}</a>`;
  }).join(', ');

  // The AI's answer as plain text: nothing it says becomes markup except links to the posts it names.
  function answerHtml(result, cards) {
    if (result.error) {
      const help = (result.fallback || []).length ? `<p class="cm-sources">Posts that may help: ${postLinks(result.fallback.map(c => c.number), result.fallback)}</p>` : '';
      return `<p class="cm-error">${esc(result.error)}</p>${help}`;
    }
    const text = esc(result.reply).replace(/EXP-\d+/g, n => `<a href="/community/${n}">${n}</a>`).replace(/\n/g, '<br>');
    return `<div class="cm-answer-text" dir="auto">${text}</div>` +
      ((result.sources || []).length ? `<p class="cm-sources">Sources: ${postLinks(result.sources, cards)}</p>` : '');
  }

  const api = { relativeAge, initials, avatar, kindLabel, codeLabel, askBoxHtml, answerHtml, cardHtml, postHtml, commentHtml, writeHtml, postSideHtml,
    trendingHtml, tagsHtml, compareHtml, markdown, escape: esc, KINDS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CommunityRender = api;
})(typeof window !== 'undefined' ? window : globalThis);
