/* Story page (/story/KEY): one Jira issue as a planning cockpit. The key comes from the address alone, so
 * an external launcher only needs the URL. Jira information is read-only. Related email imports
 * are stored separately in the local planner database.
 *
 *   StoryIssuePage        loads data, owns refresh and error states
 *   ├─ StoryHeader         key ↗ Jira, type, status, people, refresh
 *   ├─ StoryPlanningInfo   Candidate, Basket, stages, Dev Time, teams, labels (+ unapplied planner draft)
 *   ├─ StoryDetails        description, acceptance criteria, parent / children, linked issues
 *   ├─ OutlookSearch       outlook-panel.js, created once so refresh never re-runs or clears it
 *   ├─ StoryDependencies   the Story View's own rows (dependencies.js, story-indicators.js)
 *   └─ StoryCommentsSidebar Jira comments as a chat (read-only; composer slot kept for later)
 */
// Globals the Story View's dependency code reads (dependencies.js, story-indicators.js).
let data = { stories: [], dependencies: [] }, selected = '';
function current() { return null; }
function render() { window.StoryPage?.renderDependencies(); }

const StoryView = (() => {
  const JIRA = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const TEAM_PREFIX = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  const KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;
  const STAGE_FIELDS = ['Dev Stage', 'Analysis Stage', 'Test Stage'];

  /** The issue key from /story/<key>, upper-cased; '' when the path has none. */
  function keyFromPath(pathname) {
    const match = /^\/story\/([^/]*)\/?$/.exec(pathname || '');
    try { return decodeURIComponent(match?.[1] || '').trim().toUpperCase(); } catch { return ''; }
  }

  /** Records for the dependency rows: the planner's copies, replaced by live Jira records. A planned story
   *  with an unapplied stage draft keeps its local stages on top of Jira's (as the Story View shows it). */
  function mergeRecords(live, local) {
    const records = new Map();
    for (const record of [...(local?.dependencies || []), ...(local?.stories || [])]) records.set(key(record), { ...record });
    const planned = new Map((local?.stories || []).map(record => [key(record), record]));
    for (const record of live || []) {
      const merged = { ...record }, mine = planned.get(key(record));
      if (mine?.['Local Dev Stage']) {
        for (const field of STAGE_FIELDS) if (field in mine) merged[field] = mine[field];
        merged['Local Dev Stage'] = true; merged['Jira Dev Stage'] = record['Dev Stage'] || '';
      }
      records.set(key(record), merged);
    }
    return [...records.values()];
  }

  /** The planner's unapplied stage edit for this story, or null. */
  function plannerDraft(local, issueKey) {
    const mine = (local?.stories || []).find(record => key(record) === issueKey);
    return mine?.['Local Dev Stage'] ? { devStage: mine['Dev Stage'] || '', testStage: mine['Test Stage'] || '', analysisStage: mine['Analysis Stage'] || '', team: mine.Team || '', basket: mine.Basket || '' } : null;
  }

  function hue(text) { let h = 0; for (const ch of String(text || '')) h = (h * 31 + ch.codePointAt(0)) % 360; return h; }
  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    return ((parts[0]?.[0] || '?') + (parts.length > 1 ? parts.at(-1)[0] : '')).toUpperCase();
  }
  function dayKey(value) { const d = new Date(value); return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; }

  /** Comments in chat order with day separators; consecutive comments by one author on one day are grouped. */
  function commentItems(comments) {
    const items = []; let day = null, author = null;
    for (const comment of [...(comments || [])].sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')))) {
      const today = dayKey(comment.created), who = comment.author?.key || comment.author?.name || '';
      if (today !== day) { items.push({ type: 'day', created: comment.created }); day = today; author = null; }
      items.push({ type: 'comment', comment, first: who !== author });
      author = who;
    }
    return items;
  }

  /** Community posts that link this issue, with a link to share one about it. */
  function relatedExperiencesHtml(items, issueKey) {
    const esc = text => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const list = (items || []).map(item => `<li><a href="/community/${esc(item.number)}"><span class="sv-exp-num">${esc(item.number)}</span> ` +
      `<span dir="auto">${esc(item.title)}</span></a>${item.counts?.helped ? `<small>👍 ${item.counts.helped}</small>` : ''}</li>`).join('');
    return `<div class="sv-exp-head"><h2>Related experiences</h2><a class="sv-exp-share" href="/community?share=1&amp;issue=${encodeURIComponent(issueKey)}">` +
      `Share an experience about ${esc(issueKey)}</a></div>` + (list ? `<ul class="sv-exp-list">${list}</ul>` : '<p class="sv-empty">No shared experiences yet.</p>');
  }

  return { keyFromPath, mergeRecords, plannerDraft, hue, initials, commentItems, relatedExperiencesHtml, KEY_PATTERN, JIRA, TEAM_PREFIX };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = StoryView;

if (typeof document !== 'undefined' && document.getElementById('story-page')) (() => {
  const { keyFromPath, mergeRecords, plannerDraft, hue, initials, commentItems, KEY_PATTERN, JIRA, TEAM_PREFIX } = StoryView;
  const main = document.getElementById('sv-main'), sidebar = document.getElementById('sv-sidebar'), backdrop = document.getElementById('sv-backdrop');
  const state = { key: keyFromPath(location.pathname) || (new URLSearchParams(location.search).get('key') || '').trim().toUpperCase(), view: null, local: null, deps: null, depsError: '', depsLoading: false, refreshing: false, generation: 0, depsOpen: true, expanded: false };
  const issueUrl = issueKey => `${JIRA}/browse/${encodeURIComponent(issueKey)}`;
  const storyUrl = issueKey => `/story/${encodeURIComponent(issueKey)}`;
  let outlook = null;

  // ------------------------------------------------------------ data
  async function getJson(url, { timeout = 60000, ...options } = {}) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, { credentials: 'same-origin', signal: controller.signal, ...options });
      let body = {}; try { body = await response.json(); } catch { body = { error: 'The local server returned an unexpected response.' }; }
      return { ok: response.ok && body.success !== false, status: response.status, body };
    } catch (error) {
      return { ok: false, status: error.name === 'AbortError' ? 408 : 0, body: { error: error.name === 'AbortError' ? 'Jira took too long to answer.' : 'PI Planner’s local server can’t be reached. Check that it is still running.' } };
    } finally { clearTimeout(timer); }
  }

  async function load({ refresh = false } = {}) {
    if (!KEY_PATTERN.test(state.key)) return showProblem('invalid');
    const generation = ++state.generation;
    document.title = `${state.key} · PI Planner`;
    document.getElementById('sv-crumb').textContent = state.key;
    if (refresh) { state.refreshing = true; renderRefreshing(); } else renderSkeleton();
    // The issue first: both reads share the Jira session's lock, so the dependency graph waits its turn
    // and the page appears after one Jira call.
    const [view, local] = await Promise.all([getJson(`/api/issues/${encodeURIComponent(state.key)}/view`), getJson('/api/data')]);
    if (generation !== state.generation) return;
    state.refreshing = false;
    if (local.ok) state.local = local.body;
    if (!view.ok) {
      const code = view.body.code;
      if (view.status === 401 || code === 'JIRA_AUTH_REQUIRED') return showProblem('signin');
      if (view.status === 404 || code === 'JIRA_NOT_FOUND') return showProblem('missing', view.body.error);
      if (refresh && state.view) { renderPage(); return toast(`Couldn’t refresh: ${view.body.error || 'Jira did not answer.'}`); }
      return showProblem(view.status === 0 ? 'offline' : 'unavailable', view.body.error);
    }
    state.view = view.body;
    state.depsLoading = true; state.depsError = '';
    renderPage();
    await loadDependencies(generation);
  }

  async function loadDependencies(generation) {
    const result = await getJson(`/api/issues/${encodeURIComponent(state.key)}/dependencies`, { timeout: 120000 });
    if (generation !== state.generation) return;
    state.depsLoading = false;
    if (result.ok) state.deps = result.body;
    else { state.depsError = result.body.error || 'Jira did not answer.'; if (result.status === 401) state.deps = null; }
    buildDependencyData();
    renderDependencies();
  }

  function buildDependencyData() {
    const live = state.deps ? [state.deps.root, ...(state.deps.records || [])] : [];
    data = { stories: [], dependencies: mergeRecords(live, state.local), resources: state.local?.resources };
  }

  // ------------------------------------------------------------ formatting
  const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  function when(value, format = dateTime) { const d = new Date(value); return value && !Number.isNaN(d.getTime()) ? format.format(d) : ''; }
  function dayLabel(value) {
    const d = new Date(value), now = new Date(), yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
    if (Number.isNaN(d.getTime())) return '';
    if (d.toDateString() === now.toDateString()) return 'Today';
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return day.format(d);
  }
  function ago(value) {
    const d = new Date(value); if (!value || Number.isNaN(d.getTime())) return '';
    const minutes = Math.round((Date.now() - d.getTime()) / 60000);
    if (minutes < 1) return 'just now'; if (minutes < 60) return `${minutes} min ago`;
    const hoursAgo = Math.round(minutes / 60); if (hoursAgo < 24) return `${hoursAgo} h ago`;
    const days = Math.round(hoursAgo / 24); return days < 31 ? `${days} d ago` : when(value);
  }
  function avatar(person, size = 'md') {
    const name = person?.name || 'Unknown';
    const img = person?.avatar ? `<img class="sv-avatar-img" src="${esc(person.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '';
    return `<span class="sv-avatar sv-avatar-${size}" style="--author-hue:${hue(person?.key || name)}" aria-hidden="true">${esc(initials(name))}${img}</span>`;
  }
  // Jira-like pieces, so the page reads like the issue screen people already know.
  const TYPE_COLORS = { story: '#36b37e', bug: '#e5493a', change: '#6554c0', task: '#4bade8', 'sub-task': '#4bade8', subtask: '#4bade8', epic: '#904ee2' };
  function typeIcon(type) {
    const name = String(type || '').trim().toLowerCase(), color = TYPE_COLORS[name] || '#8993a4';
    const glyph = name === 'story' ? '<path d="M8.5 6.5h7v11l-3.5-2.4-3.5 2.4z" fill="#fff"/>'
      : name === 'bug' ? '<circle cx="12" cy="12" r="4.2" fill="#fff"/>'
      : name === 'change' ? '<path d="M7 9.5h9l-2.3-2.3M17 14.5H8l2.3 2.3" stroke="#fff" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/>'
      : '<path d="m7.8 12.3 2.8 2.8 5.6-6" stroke="#fff" stroke-width="2.1" fill="none" stroke-linecap="round" stroke-linejoin="round"/>';
    return `<svg class="sv-type-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="5" fill="${color}"/>${glyph}</svg>`;
  }
  function lozenge(status, category) { return statusTag(status || 'No status', category); }
  const NONE = '<span class="sv-none">None</span>';
  function field(label, value, wide = false) { return `<div class="sv-field${wide ? ' is-wide' : ''}" data-history-key="${esc(state.key)}" data-history-field="${esc(label)}"><dt>${label}:</dt><dd dir="auto">${value}</dd></div>`; }
  function personValue(person, empty = 'Unassigned') { return person ? `<span class="sv-person-value">${avatar(person, 'sm')}<span dir="auto">${esc(person.name)}</span></span>` : `<span class="sv-none">${empty}</span>`; }
  function objectChip(text, title, kind) {
    const icon = kind === 'team' ? '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>' : '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="m8 12.5 2.7 2.7L16 9.6"/>';
    return `<span class="sv-object" title="${esc(title || text)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg><span dir="auto">${esc(text)}</span></span>`;
  }
  // Collapsible sections (Jira's twisties); what is folded stays folded through refreshes.
  const folded = new Set();
  function module(id, title, body, extra = '') {
    const open = !folded.has(id);
    return `<section class="sv-module" data-module="${id}"><h2 class="sv-module-head"><button type="button" class="sv-twixi" data-twixi="${id}" aria-expanded="${open}">${spIcon('chevron', { size: 'sm' })}<span>${title}</span></button>${extra}</h2><div class="sv-module-body"${open ? '' : ' hidden'}>${body}</div></section>`;
  }
  function issueRow(item) {
    return `<li class="sv-issue-row">${item.type ? `<span class="sv-issue-type" title="${esc(item.type)}">${typeIcon(item.type)}</span>` : ''}<a class="sv-issue-key" href="${storyUrl(item.key)}" title="Open ${esc(item.key)} here" dir="ltr">${esc(item.key)}</a><span class="sv-issue-summary" dir="auto" title="${esc(item.summary || '')}">${esc(item.summary || '')}</span>${item.status ? lozenge(item.status, '') : ''}<a class="sv-jira-out" href="${issueUrl(item.key)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(item.key)} in Jira" title="Open in Jira">↗</a></li>`;
  }

  // ------------------------------------------------------------ page sections
  function header(view) {
    const parent = view.parents?.[0];
    const crumbs = `${parent ? `<a href="${storyUrl(parent.key)}" title="${esc(parent.summary || parent.key)}">${parent.type ? typeIcon(parent.type) : ''}${esc(parent.key)}</a><span class="sv-crumb-sep" aria-hidden="true">/</span>` : ''}<a class="sv-crumb-key" href="${issueUrl(view.key)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(view.key)} in Jira (new tab)">${typeIcon(view.type)}${esc(view.key)}<span aria-hidden="true"> ↗</span></a>`;
    return `<section class="sv-card sv-issue" aria-labelledby="sv-summary">
      <nav class="sv-crumbs" aria-label="Issue">${crumbs}</nav>
      <h1 id="sv-summary" class="sv-summary" dir="auto" data-history-key="${esc(view.key)}" data-history-field="Summary">${esc(view.summary || 'No summary')}</h1>
      <div class="sv-toolbar" role="toolbar" aria-label="Issue actions">
        <a class="sv-tool" href="${issueUrl(view.key)}" target="_blank" rel="noopener noreferrer">↗ Open in Jira</a>
        <button type="button" class="sv-tool" id="sv-outlook-toggle" data-needs="mail" aria-controls="sv-outlook" aria-expanded="${outlook?.isOpen() ? 'true' : 'false'}" title="Find emails in your mailbox about ${esc(view.key)}. Runs only when you search."><span aria-hidden="true">✉</span> Search Outlook</button>
        <button type="button" class="sv-tool sv-ask-ai" id="sv-ask-ai" data-ai-open${window.PIPlannerAI?.ready ? '' : ' hidden'} title="Ask the company AI about ${esc(view.key)}"><span class="ai-spark" aria-hidden="true">✦</span> Ask AI</button>
        <button type="button" class="sv-tool sv-comments-toggle" id="sv-comments-open" aria-controls="sv-sidebar" aria-expanded="false">Comments <b>${view.comments.length}</b></button>
        <span class="sv-toolbar-gap"></span>
        ${view.updated ? `<span class="sv-updated" title="${esc(when(view.updated))}">Updated ${esc(ago(view.updated))}</span>` : ''}
        <button type="button" class="sv-tool" id="sv-refresh" title="Reload from Jira (Outlook results are kept)"><span class="sv-refresh-icon" aria-hidden="true">↻</span> Refresh</button>
      </div>
      ${module('details', 'Details', detailFields(view))}
      ${module('planning', 'Planning', planningFields(view), '<small class="sv-module-note">PI Planner fields</small>')}
    </section>`;
  }

  function detailFields(view) {
    const labels = view.planning?.labels?.length ? view.planning.labels.map(l => `<span class="sv-label" dir="auto">${esc(l)}</span>`).join('') : NONE;
    const left = [field('Type', `<span class="sv-type">${typeIcon(view.type)}${esc(view.type || 'Unknown')}</span>`),
      field('Priority', view.priority ? esc(view.priority) : NONE), field('Labels', labels)];
    const right = [field('Status', lozenge(view.status, view.statusCategory)), field('Assignee', personValue(view.assignee)),
      field('Reporter', personValue(view.reporter, 'None')),
      field('Created', view.created ? `<span title="${esc(view.created)}">${esc(when(view.created))}</span>` : NONE),
      field('Updated', view.updated ? `<span title="${esc(view.updated)}">${esc(when(view.updated))}</span> <span class="sv-ago">(${esc(ago(view.updated))})</span>` : NONE)];
    return `<div class="sv-fields"><dl>${left.join('')}</dl><dl>${right.join('')}</dl></div>`;
  }

  function planningFields(view) {
    const p = view.planning || {}, story = /^story$/i.test(view.type || '');
    const draft = plannerDraft(state.local, view.key);
    const planned = (state.local?.stories || []).find(s => key(s) === view.key);
    // Stories always show their planning fields (None says what is missing); other types only what they have.
    const show = value => story || (value !== '' && value != null);
    const value = (text, html = esc(text)) => text === '' || text == null ? NONE : html;
    const stage = (jira, local) => `${value(jira, `<span class="sv-mono">${esc(jira)}</span>`)}${draft && local !== undefined && local !== jira ? `<span class="sv-draft-chip" title="Saved in PI Planner, not applied to Jira yet">Planner draft: <b>${esc(local || 'none')}</b></span>` : ''}`;
    const candidate = p.candidate == null ? null : p.candidate === 'Yes' ? `<span class="sv-lozenge tone-done sv-candidate">${spIcon('check', { size: 'sm' })}Yes</span>`
      : p.candidate === 'No' ? '<span class="sv-lozenge tone-new sv-candidate">No</span>' : esc(p.candidate);
    const left = [candidate !== null ? field('Candidate', candidate) : '',
      show(p.basket) ? field('Basket', value(p.basket, `<span class="sv-mono" title="${esc(p.basketLabel || p.basket)}">${esc(p.basket)}</span>`)) : '',
      show(p.devTime) ? field('Dev Time', value(p.devTime, `<span class="sv-mono">${esc(hours(p.devTime) || p.devTime)}</span>`)) : '',
      show(p.businessService) ? field('Business Service', value(p.businessService, objectChip(serviceName(p.businessService), p.businessService))) : ''];
    const right = [p.analysisStage || (draft?.analysisStage && draft.analysisStage !== p.analysisStage) ? field('Analysis Stage', stage(p.analysisStage, draft?.analysisStage)) : '',
      show(p.devStage) ? field('Dev Stage', stage(p.devStage, draft?.devStage)) : '',
      show(p.testStage) ? field('Test Stage', stage(p.testStage, draft?.testStage)) : '',
      (view.fieldsFound || []).includes('ProductionGroup') ? field('ProductionGroup', value(p.productionGroup, objectChip(p.productionGroup, p.productionGroup, 'team'))) : ''];
    const wide = [p.relatedTeams?.length ? field('Related Teams', p.relatedTeams.map(t => objectChip(t, t, 'team')).join(''), true) : '',
      planned ? field('In the planner', `<a href="/planner.html?${esc(new URLSearchParams({ team: planned.Team || '', basket: planned.Basket || '' }).toString())}">${esc(TEAM_PREFIX)}${esc(planned.Team)} · Basket ${esc(planned.Basket)} →</a>`, true) : ''];
    if (![...left, ...right, ...wide].some(Boolean)) return '<p class="sv-empty">No planning fields in Jira for this issue.</p>';
    return `<div class="sv-fields"><dl>${left.join('')}</dl><dl>${right.join('')}</dl></div>${wide.some(Boolean) ? `<dl class="sv-fields-wide">${wide.join('')}</dl>` : ''}`;
  }

  function details(view) {
    const list = items => `<ul class="sv-issue-list">${items.map(issueRow).join('')}</ul>`;
    const groups = {};
    for (const link of view.links || []) (groups[link.relation] ||= []).push(link);
    const linked = Object.entries(groups).map(([relation, items]) => `<div class="sv-link-group"><h3 dir="auto">${esc(relation)}</h3>${list(items)}</div>`).join('');
    const count = n => `<b class="sv-count">${n}</b>`;
    return `<section class="sv-card sv-content" aria-label="Description and links">
      ${module('description', 'Description', view.description ? `<div class="sv-markup">${JiraMarkup.render(view.description)}</div>` : '<p class="sv-empty">No description in Jira.</p>')}
      ${view.acceptanceCriteria ? module('criteria', 'Acceptance Criteria', `<div class="sv-markup">${JiraMarkup.render(view.acceptanceCriteria)}</div>`) : ''}
      ${view.parents?.length ? module('parent', view.parents.length > 1 ? 'Parents' : 'Parent', list(view.parents)) : ''}
      ${view.children?.length ? module('children', `Child Issues ${count(view.children.length)}`, list(view.children)) : ''}
      ${view.links?.length ? module('links', `Issue Links ${count(view.links.length)}`, linked) : ''}
      ${view.warnings?.length ? `<p class="sv-note">${view.warnings.map(esc).join(' ')}</p>` : ''}
    </section>`;
  }

  function dependencySection() {
    return `<section class="sv-card sv-dependencies" aria-labelledby="sv-deps-title">
      <div class="sv-deps-head"><button type="button" class="sv-collapse" id="sv-deps-toggle" aria-expanded="${state.depsOpen}" aria-controls="sv-deps-body">${spIcon('chevron', { size: 'sm' })}<h2 id="sv-deps-title" class="sv-section-title">Dependencies</h2></button><span id="sv-deps-counts" class="sv-deps-counts"></span></div>
      <div id="sv-deps-body" class="sv-deps-body" ${state.depsOpen ? '' : 'hidden'}></div>
    </section>`;
  }

  function centreRow(record) {
    return planningHierarchy().row(record, {
      selectedLabel:'This story',
      attributes:{class:`story-row current ${isCancelledStory(record)?'is-cancelled':''} ${predecessorsCleared(record)?'predecessors-ready':''}`,'data-key':null}
    });
  }
  dependencyOtherLinks = false; // this page lists other links itself, with the live Jira wording
  function predecessorsCleared(record) { return storyIndicators(record).predecessorsCleared; }

  // Every other Jira link (relates to, blocks, clones, …) shown under the predecessors and successors, labelled by
  // its own link name. Display only: dependency ordering still use predecessors and successors alone.
  function otherLinks(k) {
    const ordered = new Set(storyRelations(k).map(r => r.key));
    // Links to other stories only; bugs and other issue types stay in Issue Links above.
    return (state.view?.links || []).filter(link => link.key !== k && !ordered.has(link.key) && (/^story$/i.test(link.type || '') || !!dependencyRecord(link.key)));
  }
  function otherLinkRows(links) {
    if (!links.length) return '';
    const hierarchy=planningHierarchy();
    return links.map(link =>
      hierarchy.row(dependencyRecord(link.key) || {'Issue Key':link.key,Summary:link.summary,Status:link.status,'Issue Type':link.type,'Dependency Unavailable':true}, {
        key:link.key,kind:'related',relation:link.relation,trail:[state.key,link.key]
      })).join('');
  }

  function renderDependencies() {
    const body = document.getElementById('sv-deps-body'), counts = document.getElementById('sv-deps-counts');
    if (!body) return;
    PIPlannerStoryHierarchy.clearLayouts?.(body);
    const k = state.key;
    const record = typeof dependencyRecord === 'function' ? dependencyRecord(k) : null;
    if (!record) {
      body.innerHTML = state.depsLoading ? skeletonRows(4)
        : `<p class="sv-empty">${state.depsError ? `Dependencies couldn’t be loaded from Jira: ${esc(state.depsError)}` : 'No dependency information for this issue.'}</p>`;
      if (counts) counts.textContent = '';
      return;
    }
    if (!state.expanded) { expandedDependencies.add(dependencyPath('table', [k])); state.expanded = true; }
    const relations = storyRelations(k), before = relations.filter(r => r.kind === 'predecessor').length, after = relations.length - before, others = otherLinks(k);
    if (counts) counts.innerHTML = `${before} ${before === 1 ? 'predecessor' : 'predecessors'} · ${after} ${after === 1 ? 'successor' : 'successors'}${others.length ? ` · ${others.length} other ${others.length === 1 ? 'link' : 'links'}` : ''}${state.depsLoading ? ' · <span class="sv-loading-dot">updating</span>' : ''}`;
    const notes = [];
    if (state.depsError) notes.push(`Jira dependencies couldn’t be loaded (${esc(state.depsError)}). Showing the planner’s last refresh.`);
    else if (!state.deps && !state.depsLoading) notes.push('Showing the planner’s last refresh.');
    if (state.deps?.capped) notes.push(`Jira was read up to ${state.deps.limit} linked issues; further links use the planner’s last refresh.`);
    const warnings = state.deps?.warnings?.length ? `<details class="sv-warnings"><summary>${state.deps.warnings.length} note${state.deps.warnings.length === 1 ? '' : 's'} from Jira</summary><ul>${state.deps.warnings.map(w => `<li dir="auto">${esc(w)}</li>`).join('')}</ul></details>` : '';
    body.innerHTML = `${notes.map(n => `<p class="sv-note">${n}</p>`).join('')}${PIPlannerStoryHierarchy.table({label:'Story dependencies',body:dependencyTableRows(k,'table',[k],'predecessor')+centreRow(record)+dependencyTableRows(k,'table',[k],'successor')+otherLinkRows(others)})}${relations.length || others.length ? '' : '<p class="sv-empty">No linked stories.</p>'}${warnings}`;
    bindDependencies();
    bindStoryIndicators();
    PIPlannerStoryHierarchy.syncLayouts?.();
  }

  function comments(view) {
    const me = view.me?.displayName || '';
    const items = commentItems(view.comments).map(item => {
      if (item.type === 'day') return `<li class="sv-day" role="separator"><span>${esc(dayLabel(item.created))}</span></li>`;
      const c = item.comment, mine = !!me && c.author?.name === me, name = c.author?.name || 'Unknown';
      const edited = c.updated && c.created && c.updated !== c.created ? `<span class="sv-edited" title="Edited ${esc(when(c.updated))}">edited</span>` : '';
      return `<li class="sv-comment ${mine ? 'is-mine' : ''} ${item.first ? 'is-first' : 'is-continued'}" style="--author-hue:${hue(c.author?.key || name)}">
        ${item.first ? `<div class="sv-comment-head">${avatar(c.author)}<strong dir="auto">${esc(name)}</strong><time datetime="${esc(c.created || '')}" title="${esc(when(c.created))}">${esc(when(c.created, time))}</time></div>` : ''}
        <div class="sv-bubble" dir="auto">${JiraMarkup.render(c.body)}${item.first ? '' : `<time class="sv-bubble-time" datetime="${esc(c.created || '')}" title="${esc(when(c.created))}">${esc(when(c.created, time))}</time>`}${edited}</div>
      </li>`;
    }).join('');
    const more = view.commentTotal > view.comments.length ? `<p class="sv-note">Showing ${view.comments.length} of ${view.commentTotal} comments. <a href="${issueUrl(view.key)}" target="_blank" rel="noopener noreferrer">See all in Jira ↗</a></p>` : '';
    return `<div class="sv-sidebar-head"><h2>Comments <b class="sv-count">${view.commentTotal ?? view.comments.length}</b></h2><button type="button" class="sv-icon-button sv-drawer-close" id="sv-comments-close" aria-label="Close comments">×</button></div>
      <div class="sv-comment-scroll" id="sv-comment-scroll" tabindex="0" aria-label="Comment history">${more}${items ? `<ol class="sv-comments">${items}</ol>` : '<p class="sv-empty sv-no-comments">No comments yet.</p>'}</div>
      <div class="sv-composer" id="sv-composer"><span>Commenting from PI Planner isn’t available yet.</span><a href="${issueUrl(view.key)}" target="_blank" rel="noopener noreferrer">Reply in Jira ↗</a></div>`;
  }

  // ------------------------------------------------------------ render
  function renderPage() {
    const view = state.view;
    let outlookNode = document.getElementById('sv-outlook');
    outlookNode?.remove();
    main.innerHTML = header(view) + '<div id="sv-outlook-slot"></div>' + details(view) + dependencySection();
    if (!outlookNode) { outlookNode = document.createElement('section'); outlookNode.id = 'sv-outlook'; outlookNode.className = 'sv-card sv-outlook'; outlookNode.hidden = true; }
    document.getElementById('sv-outlook-slot').replaceWith(outlookNode);
    if (!outlook) outlook = new StoryOutlookPanel(outlookNode, { onToggle: open => { const b = document.getElementById('sv-outlook-toggle'); b?.setAttribute('aria-expanded', String(open)); } });
    outlook.setContext({ issueKey: view.key, keywords: view.keywords || [], relatedKeys: view.relatedKeys || [] });
    const scroll = document.getElementById('sv-comment-scroll'), keep = scroll ? scroll.scrollHeight - scroll.scrollTop : null;
    sidebar.innerHTML = comments(view);
    const emails = document.createElement('section');
    main.append(emails);
    if (!window.PIPlannerTemporary) {
      window.StoryRelatedEmails?.mount(emails, view.key);
      mountExperiences(view.key);
    } else emails.hidden = true;
    const fresh = document.getElementById('sv-comment-scroll');
    fresh.scrollTop = keep === null || keep <= fresh.clientHeight + 4 ? fresh.scrollHeight : fresh.scrollHeight - keep;
    buildDependencyData();
    renderDependencies();
    bind();
  }

  // Community posts about this issue. Shown only when the person can see Community; any failure hides it.
  async function mountExperiences(issueKey) {
    try {
      const response = await fetch('/api/community/related?issue=' + encodeURIComponent(issueKey));
      if (!response.ok || state.view?.key !== issueKey) return;
      const { items } = await response.json();
      const section = document.createElement('section');
      section.className = 'sv-card sv-experiences';
      section.innerHTML = StoryView.relatedExperiencesHtml(items, issueKey);
      document.querySelector('.sv-experiences')?.remove();
      main.append(section);
    } catch (_) { /* Community is optional on the story page */ }
  }

  function bind() {
    document.getElementById('sv-refresh')?.addEventListener('click', () => load({ refresh: true }));
    document.getElementById('sv-outlook-toggle')?.addEventListener('click', () => {
      outlook.toggle();
      if (outlook.isOpen()) document.getElementById('sv-outlook').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
    });
    for (const button of document.querySelectorAll('[data-twixi]')) button.addEventListener('click', () => {
      const id = button.dataset.twixi, open = folded.has(id);
      open ? folded.delete(id) : folded.add(id);
      button.setAttribute('aria-expanded', String(open));
      button.closest('.sv-module').querySelector('.sv-module-body').hidden = !open;
    });
    document.getElementById('sv-deps-toggle')?.addEventListener('click', event => {
      state.depsOpen = !state.depsOpen;
      event.currentTarget.setAttribute('aria-expanded', String(state.depsOpen));
      document.getElementById('sv-deps-body').hidden = !state.depsOpen;
    });
    document.getElementById('sv-ask-ai')?.addEventListener('click', event => {
      const key = state.view.key;
      window.PIPlannerAI?.open({ context: { issueKey: key, text: aiContext(state.view) }, opener: event.currentTarget,
        suggestions: [`Summarize ${key} and its comments`, 'What is unclear or missing in this issue?', 'Suggest acceptance criteria', 'What could block it?'] });
    });
    document.getElementById('sv-comments-open')?.addEventListener('click', () => drawer(true));
    document.getElementById('sv-comments-close')?.addEventListener('click', () => drawer(false));
    for (const img of document.querySelectorAll('.sv-avatar-img')) img.addEventListener('error', () => img.remove(), { once: true });
  }
  // What Ask AI may include about this issue: what the page shows, newest comments last.
  function aiContext(view) {
    const NEWLINE = '\n';
    const p = view.planning || {};
    const brief = item => `${item.key}${item.type ? ` (${item.type})` : ''}${item.summary ? ` ${item.summary}` : ''}${item.status ? ` [${item.status}]` : ''}`;
    const comments = (view.comments || []).slice(-10).map(c => `${c.author?.name || 'Someone'}${c.created ? ` (${c.created.slice(0, 10)})` : ''}: ${String(c.body || '').slice(0, 1500)}`);
    return window.PIPlannerAI.contextText([
      ['Issue', `${view.key}${view.type ? ` (${view.type})` : ''}`], ['Summary', view.summary], ['Status', view.status],
      ['Priority', view.priority], ['Assignee', view.assignee?.name], ['Reporter', view.reporter?.name],
      ['Created', view.created?.slice(0, 10)], ['Updated', view.updated?.slice(0, 10)], ['Labels', p.labels],
      ['Basket', p.basketLabel || p.basket], ['Dev Stage', p.devStage], ['Analysis Stage', p.analysisStage], ['Test Stage', p.testStage],
      ['Dev Time', p.devTime], ['Business Service', p.businessService], ['Related Teams', p.relatedTeams],
      ['Parent', (view.parents || []).map(brief)], ['Description', String(view.description || '').slice(0, 8000)],
      ['Acceptance Criteria', String(view.acceptanceCriteria || '').slice(0, 4000)],
      ['Child issues', (view.children || []).slice(0, 30).map(brief).join(NEWLINE)],
      ['Linked issues', (view.links || []).slice(0, 30).map(item => `${item.relation} ${brief(item)}`).join(NEWLINE)],
      [`Recent comments (${comments.length} of ${view.commentTotal ?? comments.length})`, comments.join(NEWLINE)]]);
  }
  function drawer(open) {
    sidebar.classList.toggle('is-open', open); backdrop.hidden = !open;
    document.getElementById('sv-comments-open')?.setAttribute('aria-expanded', String(open));
    if (open) document.getElementById('sv-comments-close')?.focus(); else document.getElementById('sv-comments-open')?.focus();
  }
  backdrop.addEventListener('click', () => drawer(false));
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && sidebar.classList.contains('is-open')) drawer(false); });

  function renderRefreshing() { document.querySelector('.sv-refresh-icon')?.classList.add('is-spinning'); document.getElementById('sv-refresh')?.setAttribute('aria-busy', 'true'); }

  function skeletonRows(n) { return `<div class="sv-skeleton-rows">${'<span class="sv-skeleton sv-line"></span>'.repeat(n)}</div>`; }
  function renderSkeleton() {
    const fields = n => `<dl>${'<div class="sv-field"><dt><span class="sv-skeleton sv-line"></span></dt><dd><span class="sv-skeleton sv-line"></span></dd></div>'.repeat(n)}</dl>`;
    main.innerHTML = `<section class="sv-card sv-issue" aria-busy="true" aria-label="Loading ${esc(state.key)}"><nav class="sv-crumbs"><span class="sv-crumb-key">${esc(state.key)}</span></nav><span class="sv-skeleton sv-title-skeleton"></span><div class="sv-toolbar">${'<span class="sv-skeleton sv-chip-skeleton"></span>'.repeat(3)}</div>
        <span class="sv-skeleton sv-label-skeleton"></span><div class="sv-fields">${fields(3)}${fields(4)}</div>
        <span class="sv-skeleton sv-label-skeleton"></span><div class="sv-fields">${fields(4)}${fields(3)}</div></section>
      <section class="sv-card"><span class="sv-skeleton sv-label-skeleton"></span>${skeletonRows(5)}</section>
      <section class="sv-card"><span class="sv-skeleton sv-label-skeleton"></span>${skeletonRows(4)}</section>`;
    sidebar.innerHTML = `<div class="sv-sidebar-head"><h2>Comments</h2></div><div class="sv-comment-scroll">${[1, 2, 3].map(i => `<div class="sv-comment-skeleton ${i === 2 ? 'is-mine' : ''}"><span class="sv-skeleton sv-avatar-skeleton"></span><span class="sv-skeleton sv-bubble-skeleton"></span></div>`).join('')}</div>`;
  }

  // ------------------------------------------------------------ problems
  function keyForm(label = 'Open another issue') {
    return `<form class="sv-key-form" id="sv-key-form"><label for="sv-key-input">${label}</label><div><input id="sv-key-input" name="key" placeholder="DEV-101" autocomplete="off" spellcheck="false" dir="ltr" value=""><button class="primary" type="submit">Open</button></div><p class="sv-form-error" role="alert"></p></form>`;
  }
  function showProblem(kind, detail = '') {
    const k = esc(state.key || '');
    const cards = {
      invalid: ['That isn’t a Jira issue key', state.key ? `“${k}” doesn’t look like an issue key such as DEV-101.` : 'Add an issue key to the address, such as /story/DEV-101.', keyForm('Issue key')],
      signin: ['Sign in to Jira to open this story', `PI Planner reads ${k} with your Jira account. Your password is sent to Jira only and isn’t saved.`, signInForm()],
      missing: [`${k} wasn’t found`, 'Jira has no issue with this key, or your account can’t see it.', `<p><a href="${issueUrl(state.key)}" target="_blank" rel="noopener noreferrer">Try it in Jira ↗</a></p>${keyForm()}`],
      unavailable: ['Jira is unavailable right now', esc(detail || 'Jira did not answer.'), '<button class="primary" type="button" id="sv-retry">Retry</button>'],
      offline: ['PI Planner isn’t reachable', esc(detail), '<button class="primary" type="button" id="sv-retry">Retry</button>'],
    };
    const [title, text, action] = cards[kind];
    main.innerHTML = `<section class="sv-card sv-problem" role="${kind === 'signin' ? 'region' : 'alert'}" aria-labelledby="sv-problem-title"><span class="sv-problem-icon" aria-hidden="true">${spIcon(kind === 'signin' ? 'link' : 'alert')}</span><h1 id="sv-problem-title">${title}</h1><p>${text}</p>${action}</section>`;
    sidebar.innerHTML = '';
    document.getElementById('sv-retry')?.addEventListener('click', () => load());
    const form = document.getElementById('sv-key-form');
    form?.addEventListener('submit', event => {
      event.preventDefault();
      const value = form.key.value.trim().toUpperCase();
      if (!KEY_PATTERN.test(value)) { form.querySelector('.sv-form-error').textContent = 'Enter a key like DEV-101.'; return; }
      location.assign(storyUrl(value));
    });
    const signin = document.getElementById('sv-signin');
    signin?.addEventListener('submit', signIn);
    (signin?.username || form?.key)?.focus();
    if (kind !== 'signin' && kind !== 'invalid') document.title = `${state.key} · PI Planner`;
  }
  function signInForm() {
    return `<form class="sv-signin" id="sv-signin" autocomplete="on"><label>Jira username<input name="username" autocomplete="username" required dir="ltr"></label><label>Password<input name="password" type="password" autocomplete="current-password" required dir="ltr"></label><p class="sv-form-error" role="alert"></p><button class="primary" type="submit">Sign in and open ${esc(state.key)}</button></form>`;
  }
  async function signIn(event) {
    event.preventDefault();
    const form = event.currentTarget, button = form.querySelector('button'), error = form.querySelector('.sv-form-error');
    const credentials = { username: form.username.value.trim(), password: form.password.value };
    button.disabled = true; error.textContent = '';
    const result = await getJson('/api/jira/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) });
    credentials.password = ''; form.password.value = '';
    button.disabled = false;
    if (!result.ok || result.body.connected !== true) { error.textContent = result.body.error || 'Jira could not verify your account.'; return; }
    load();
  }

  // ------------------------------------------------------------ toast
  const toastBox = document.createElement('div'); toastBox.className = 'sv-toast'; toastBox.setAttribute('role', 'status'); document.body.append(toastBox);
  let toastTimer;
  function toast(text) { clearTimeout(toastTimer); toastBox.textContent = text; toastTimer = setTimeout(() => { toastBox.textContent = ''; }, 4000); }

  window.StoryPage = { renderDependencies, toast, reload: () => load({ refresh: true }) };
  load();
})();
