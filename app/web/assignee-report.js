/* Report tab: Assignee Performance Report for the header's team and basket, read live from Jira
 * (POST /api/jira/report, assignee_report.py). Per current Assignee: Stories, total Dev Time, the hours that
 * person logged on those Stories and on their subtasks assigned to them (other people's worklogs are left out),
 * how often the Stories were reopened, the linked Bugs whose Related Teams
 * include the team (each Bug once per person), and how the Stories spread over Jira's statuses.
 * Assignee and status filters are applied here, so every total is recomputed from the same Stories.
 * Click a name for that person's Stories, Dev Time values, worklogs, Bugs and status counts.
 * "Last 3 baskets" (POST /api/jira/report {period: 'baskets'}) reads the same report for the 3 baskets before the
 * header's basket and the basket itself: the whole period as one report (each Story once, in its latest basket),
 * or, with Compare baskets, the same metrics with one column per basket plus a Total.
 */
(() => {
  'use strict';
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const TEAM_PREFIX = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  const UNASSIGNED = '';
  const PERIOD_KEY = 'pi-planner:report-period';
  const SEGMENT_KEY = 'pi-planner:report-segment';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const say = text => (typeof message === 'function' ? message(text) : null);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // ---- Pure helpers (tested in tests/assignee-report.test.cjs) ----------------------------------

  /** 12 · 7.5 · 0.25 hours, without float noise. */
  function fmtHours(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return String(Math.round(v * 100) / 100);
  }
  /** Share of a total as a whole-number percentage (one decimal under 10%). */
  function percent(n, total) {
    if (!total) return 0;
    const p = n / total * 100;
    return p < 10 ? Math.round(p * 10) / 10 : Math.round(p);
  }
  const assigneeId = story => (story && story.assignee && story.assignee.id) || UNASSIGNED;
  const assigneeName = story => (story && story.assignee && story.assignee.name) || 'Unassigned';

  /** The report's Stories, each once (by key), whatever Jira or a join repeated. */
  function uniqueStories(report) {
    const seen = new Set();
    return ((report && report.stories) || []).filter(s => s && s.key && !seen.has(s.key) && seen.add(s.key));
  }

  /** Everyone with Stories in the report, by name; Unassigned last. */
  function people(report) {
    const found = new Map();
    for (const story of uniqueStories(report)) {
      const id = assigneeId(story);
      if (!found.has(id)) found.set(id, { id, name: assigneeName(story), count: 0 });
      found.get(id).count++;
    }
    return [...found.values()].sort((a, b) => (a.id === UNASSIGNED) - (b.id === UNASSIGNED) || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  }

  /** Statuses to show, Jira's list first (workflow order) then any others the Stories carry, each with its count. */
  function statusList(report) {
    const counts = new Map();
    for (const story of uniqueStories(report)) counts.set(story.status || '', (counts.get(story.status || '') || 0) + 1);
    const list = [], seen = new Set();
    for (const status of (report && report.statuses) || []) {
      if (!status || !status.name || seen.has(status.name)) continue;
      seen.add(status.name);
      list.push({ name: status.name, category: status.category || '', count: counts.get(status.name) || 0 });
    }
    for (const [name, count] of counts) if (!seen.has(name)) { seen.add(name); list.push({ name, category: '', count }); }
    return list;
  }

  const PALETTES = {
    new: ['#64748b', '#94a3b8', '#475569', '#7c8aa0'],
    indeterminate: ['#2563eb', '#f59e0b', '#7c3aed', '#0891b2', '#db2777', '#ea580c', '#4f46e5', '#0d9488'],
    done: ['#16a34a', '#15803d', '#65a30d', '#059669'],
    stopped: ['#dc2626', '#b91c1c', '#e11d48', '#9f1239'],
  };
  /** One color per status, the same whatever the filters: picked from its category's family by its place in
   *  the full status list. Cancelled and Rejected statuses get reds. */
  function statusColors(statuses) {
    const used = { new: 0, indeterminate: 0, done: 0, stopped: 0 }, colors = {};
    for (const status of statuses || []) {
      if (!status || colors[status.name] !== undefined) continue;
      const family = /cancel|reject|declin|won.?t|abandon/i.test(status.name) ? 'stopped'
        : PALETTES[status.category] ? status.category : 'indeterminate';
      const palette = PALETTES[family];
      colors[status.name] = palette[used[family]++ % palette.length];
    }
    return colors;
  }

  /** Rows per Assignee and totals, for the Stories that pass the filters.
   *  filters.assignees / filters.statuses: Set of ids / names to keep, or null for all. */
  function summarize(report, filters = {}) {
    const isSet = value => !!value && typeof value.has === 'function';
    const keepPerson = isSet(filters.assignees) ? id => filters.assignees.has(id) : () => true;
    const keepStatus = isSet(filters.statuses) ? name => filters.statuses.has(name) : () => true;
    const bugs = (report && report.bugs) || {};
    const rows = new Map(), allBugs = new Set();
    const totals = { storyCount: 0, devTime: 0, missingDev: 0, logged: 0, storyHours: 0, subtaskHours: 0, bugs: 0, reopens: 0, reopenedStories: 0, reopenUnknown: 0, statuses: {} };
    for (const story of uniqueStories(report)) {
      const id = assigneeId(story), status = story.status || '';
      if (!keepPerson(id) || !keepStatus(status)) continue;
      if (!rows.has(id)) rows.set(id, { id, name: assigneeName(story), stories: [], storyCount: 0, devTime: 0, missingDev: 0,
        logged: 0, storyHours: 0, subtaskHours: 0, bugKeys: new Set(), reopens: 0, reopenedStories: 0, reopenUnknown: 0, statuses: {} });
      const row = rows.get(id);
      row.stories.push(story);
      row.storyCount++;
      const dev = story.devTime;
      if (typeof dev === 'number' && Number.isFinite(dev)) row.devTime += dev; else row.missingDev++;
      const logged = Number(story.loggedHours);
      if (Number.isFinite(logged)) row.logged += logged;
      for (const key of story.bugs || []) if (bugs[key]) { row.bugKeys.add(key); allBugs.add(key); }
      row.statuses[status] = (row.statuses[status] || 0) + 1;
      // Hours logged on the Story itself and on its subtasks assigned to this person (assignee_report.py).
      const direct = Number(story.storyHours), sub = Number(story.subtaskHours);
      row.storyHours += story.storyHours != null && Number.isFinite(direct) ? direct : Number.isFinite(logged) ? logged : 0;
      if (story.subtaskHours != null && Number.isFinite(sub)) row.subtaskHours += sub;
      const reopen = story.reopenCount;
      if (typeof reopen === 'number' && Number.isFinite(reopen)) { row.reopens += reopen; if (reopen > 0) row.reopenedStories++; }
      else row.reopenUnknown++;
    }
    const round = n => Math.round(n * 10000) / 10000;
    // Bug reopens: how often the person's linked Bugs (each once) were moved to Reopen; unknown counts kept apart.
    const bugReopens = keys => {
      const out = { bugReopens: 0, reopenedBugs: 0, bugReopenUnknown: 0 };
      for (const key of keys) {
        const n = bugs[key] && bugs[key].reopenCount;
        if (typeof n === 'number' && Number.isFinite(n)) { out.bugReopens += n; if (n > 0) out.reopenedBugs++; } else out.bugReopenUnknown++;
      }
      return out;
    };
    const list = [...rows.values()].map(row => ({ ...row, bugs: row.bugKeys.size, devTime: round(row.devTime), storyHours: round(row.storyHours), subtaskHours: round(row.subtaskHours),
      logged: Math.round(row.logged * 10000) / 10000, ...bugReopens(row.bugKeys) }));
    for (const row of list) {
      totals.storyCount += row.storyCount; totals.devTime += row.devTime; totals.missingDev += row.missingDev;
      totals.logged += row.logged; totals.bugs += row.bugs; totals.storyHours += row.storyHours; totals.subtaskHours += row.subtaskHours;
      totals.reopens += row.reopens; totals.reopenedStories += row.reopenedStories; totals.reopenUnknown += row.reopenUnknown;
      for (const [name, n] of Object.entries(row.statuses)) totals.statuses[name] = (totals.statuses[name] || 0) + n;
    }
    // Per person a Bug counts once; across people the total counts each Bug once too.
    totals.uniqueBugs = allBugs.size;
    Object.assign(totals, bugReopens(allBugs));
    totals.devTime = Math.round(totals.devTime * 10000) / 10000;
    totals.logged = round(totals.logged); totals.storyHours = round(totals.storyHours); totals.subtaskHours = round(totals.subtaskHours);
    return { rows: list, totals };
  }

  const SORTS = { name: r => r.name.toLocaleLowerCase(), storyCount: r => r.storyCount, devTime: r => r.devTime,
    logged: r => r.logged, bugs: r => r.bugs, reopens: r => r.reopens, bugReopens: r => r.bugReopens };
  /** Rows sorted by a column; ties by name. Unassigned stays last when sorting by name. */
  function sortRows(rows, key = 'storyCount', dir = 'desc') {
    const value = SORTS[key] || SORTS.storyCount, sign = dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      if (key === 'name' && (a.id === UNASSIGNED) !== (b.id === UNASSIGNED)) return a.id === UNASSIGNED ? 1 : -1;
      const x = value(a), y = value(b);
      const order = typeof x === 'string' ? x.localeCompare(y) : x - y;
      return order * sign || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
    });
  }

  /** The "Last 3 baskets" table: summarize() for each basket, and for the Total over all of them. A Story in more than
   *  one basket counts once in the Total, as it stands in its latest basket. people: everyone, by Total stories. */
  function basketColumns(payload) {
    const baskets = ((payload && payload.baskets) || []).map(b => ({ basket: b.basket, label: b.label || '', missing: !!b.missing,
      summary: summarize({ stories: b.stories || [], bugs: b.bugs || {} }) }));
    const latest = new Map(), bugs = {};
    for (const b of (payload && payload.baskets) || []) {
      for (const story of b.stories || []) if (story && story.key) { latest.delete(story.key); latest.set(story.key, story); }
      Object.assign(bugs, b.bugs || {});
    }
    const total = summarize({ stories: [...latest.values()], bugs });
    const people = new Map();
    for (const col of [...baskets.map(b => b.summary), total]) for (const row of col.rows) if (!people.has(row.id)) people.set(row.id, { id: row.id, name: row.name });
    const byTotal = new Map(total.rows.map(r => [r.id, r]));
    const list = [...people.values()].sort((a, b) => (a.id === UNASSIGNED) - (b.id === UNASSIGNED)
      || ((byTotal.get(b.id) || {}).storyCount || 0) - ((byTotal.get(a.id) || {}).storyCount || 0) || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    return { baskets, total, people: list, repeated: baskets.reduce((a, b) => a + b.summary.totals.storyCount, 0) - total.totals.storyCount };
  }

  // "Split by" above the overview chart: the people table's metrics for another segment of the same Stories.
  const SEGMENTS = [{ id: 'person', label: 'Assignee' }, { id: 'change', label: 'Change' }, { id: 'status', label: 'Status group' }];
  const STATUS_GROUPS = [['new', 'To do'], ['indeterminate', 'In progress'], ['done', 'Done'], ['stopped', 'Cancelled or rejected']];
  /** summarize() with each Story grouped by 'change' (its parent Change, No Change last, then by Story count) or by
   *  'status' (Jira's status category, Cancelled and Rejected apart as in statusColors, in workflow order). */
  function segmentRows(stories, bugs, by) {
    const groupOf = story => {
      if (by === 'change') return story.change ? { id: story.change, name: story.changeSummary ? `${story.change} · ${story.changeSummary}` : story.change } : { id: UNASSIGNED, name: 'No Change' };
      const family = /cancel|reject|declin|won.?t|abandon/i.test(story.status || '') ? 'stopped'
        : STATUS_GROUPS.some(([id]) => id === story.statusCategory) ? story.statusCategory : 'indeterminate';
      return { id: family, name: STATUS_GROUPS.find(([id]) => id === family)[1] };
    };
    const { rows, totals } = summarize({ stories: (stories || []).map(s => ({ ...s, assignee: groupOf(s) })), bugs: bugs || {} });
    const rank = r => STATUS_GROUPS.findIndex(([id]) => id === r.id);
    rows.sort((a, b) => (by === 'status' ? rank(a) - rank(b)
      : (a.id === UNASSIGNED) - (b.id === UNASSIGNED) || b.storyCount - a.storyCount || a.id.localeCompare(b.id)));
    return { rows, totals };
  }

  // The metrics of the "Last 3 baskets" view, as the By assignee table shows them.
  const PERIOD_METRICS = [
    { id: 'storyCount', label: 'Stories', cell: r => String(r.storyCount), team: t => String(t.storyCount) },
    { id: 'devTime', label: 'Dev Time (h)', cell: r => fmtHours(r.devTime) + (r.missingDev ? ` <small class="ar-missing" title="${plural(r.missingDev, 'story has', 'stories have')} no Dev Time">+${r.missingDev}?</small>` : ''),
      team: t => fmtHours(t.devTime) + (t.missingDev ? ` <small class="ar-missing" title="${plural(t.missingDev, 'story has', 'stories have')} no Dev Time">+${t.missingDev}?</small>` : '') },
    { id: 'logged', label: 'Logged Work (h)', cell: r => fmtHours(r.logged), team: t => fmtHours(t.logged) },
    { id: 'bugs', label: 'Linked Bugs', cell: r => String(r.bugs), team: t => String(t.uniqueBugs) },
    { id: 'reopens', label: 'Story Reopens', cell: r => (r.reopenUnknown === r.storyCount ? '—' : String(r.reopens)), team: t => (t.reopenUnknown === t.storyCount ? '—' : String(t.reopens)) },
    { id: 'bugReopens', label: 'Bug Reopens', cell: r => bugReopenCell(r, r.bugs), team: t => bugReopenCell(t, t.uniqueBugs) },
  ];

  // ---- Screen -----------------------------------------------------------------------------------

  const state = { host: null, root: null, tip: null, team: '', basket: '', cache: new Map(), loading: false, error: '',
    assignees: null, statuses: null, sort: 'storyCount', dir: 'desc', selected: null, request: 0, wlCollapsed: new Set(), wlPerson: null, wlFilters: new Map(), wlSort: null, wlRows: [],
    mode: 'people', combo: null, wsort: 'logged', wdir: 'desc', metric: 'storyCount', periodView: 'whole', exporting: '',
    period: (() => { try { return localStorage.getItem(PERIOD_KEY) === 'baskets' ? 'baskets' : 'basket'; } catch { return 'basket'; } })(),
    segment: (() => { try { const v = localStorage.getItem(SEGMENT_KEY); return SEGMENTS.some(s => s.id === v) ? v : 'person'; } catch { return 'person'; } })() };
  const scopeKey = () => `${state.team}|${state.basket}${state.period === 'baskets' ? '|baskets' : ''}`;
  const current = () => state.cache.get(scopeKey()) || null;
  const openSections = new Set(), deferredSections = new Map();
  let globalEvents = null;
  const sectionKey = id => state.mode + ':' + id;
  // Report responses are immutable in the UI; a reload supplies a new object.
  // Keep the unfiltered result plus only the latest filtered result per response.
  const worklogViews = new WeakMap();
  function worklogView(report, filters = {}) {
    let cached = worklogViews.get(report);
    if (!cached) { cached = {}; worklogViews.set(report, cached); }
    const values = set => set ? [...set].sort() : null;
    const key = JSON.stringify([values(filters.people), values(filters.statuses)]);
    const slot = !filters.people && !filters.statuses ? 'base' : 'filtered';
    if (cached[slot]?.key !== key) {
      const summary = worklogSummary(report, filters);
      cached[slot] = { key, summary, performanceTotals: summarize({ ...report, stories: summary.stories.map(r => r.story) }).totals };
    }
    return cached[slot];
  }
  function worklogPeople(report) {
    // Share the same response lifetime as the derived summaries.
    let cached = worklogViews.get(report);
    if (!cached) { cached = {}; worklogViews.set(report, cached); }
    return cached.people || (cached.people = workPeople(report));
  }

  // Optional rows use the shared hierarchy, built only when the section is opened.
  function deferredSection(id, title, render, forceOpen = false) {
    const open = forceOpen || (id === 'story-tree' && !!state.exporting) || openSections.has(sectionKey(id));
    deferredSections.set(id, render);
    return `<details class="hierarchy-context" data-report-section="${esc(id)}"${open ? ' open' : ''}><summary>${esc(title)}</summary><div data-report-section-body${open ? ' data-ready' : ''}>${open ? render() : ''}</div></details>`;
  }

  function storyTree(render) {
    return deferredSection('story-tree', 'Show stories and bugs', () => `<div class="ar-tree-head">${wlTools()}</div>${render()}`);
  }

  function unmount() {
    globalEvents?.abort(); globalEvents = null;
    closeWlMenu();
    if (state.root) PIPlannerStoryHierarchy.clearLayouts?.(state.root);
    state.host = state.root = state.tip = null;
    deferredSections.clear();
  }

  function bar(statuses, total, colors, label) {
    if (!total) return '<span class="ar-muted">—</span>';
    const parts = Object.entries(statuses).filter(([, n]) => n > 0);
    const order = new Map(Object.keys(colors).map((name, i) => [name, i]));
    parts.sort(([a], [b]) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
    const words = parts.map(([name, n]) => `${name || 'No status'} ${n} (${percent(n, total)}%)`).join(', ');
    return `<div class="ar-bar" role="img" aria-label="${esc(label)}: ${esc(words)}">${parts.map(([name, n]) =>
      `<span class="ar-seg" style="flex-grow:${n};background:${esc(colors[name] || '#94a3b8')}" data-tip="${esc(`${name || 'No status'}: ${n} of ${total} stories (${percent(n, total)}%)`)}"></span>`).join('')}</div>`;
  }

  function picker(kind, label, options, chosen) {
    const all = chosen === null;
    const count = all ? 'All' : `${chosen.size} of ${options.length}`;
    return `<details class="ar-pick" data-pick="${kind}"><summary>${esc(label)}: <strong>${esc(count)}</strong></summary>
      <div class="ar-pick-menu"><div class="ar-pick-actions"><button type="button" data-pick-all="${kind}">All</button><button type="button" data-pick-none="${kind}">None</button></div>
      ${options.map(o => `<label><input type="checkbox" data-pick-item="${kind}" value="${esc(o.value)}"${all || chosen.has(o.value) ? ' checked' : ''}>
        ${o.color ? `<i class="ar-swatch" style="background:${esc(o.color)}" aria-hidden="true"></i>` : ''}<span>${esc(o.label)}</span><small>${o.count}</small></label>`).join('')}</div></details>`;
  }

  /** "4 reopens across 2 bugs", with any unknown counts; '' when there are no linked Bugs. */
  function bugReopenText(row) {
    if (!row.bugs && !row.uniqueBugs) return '';
    const n = row.bugs || row.uniqueBugs || 0;
    if (row.bugReopenUnknown === n) return 'bug reopens unknown';
    return `${plural(row.bugReopens, 'bug reopen', 'bug reopens')}${row.bugReopens ? ` across ${plural(row.reopenedBugs, 'bug', 'bugs')}` : ''}${row.bugReopenUnknown ? ` (${row.bugReopenUnknown} unknown)` : ''}`;
  }
  /** The Bug reopens cell: '—' when unknown, else the count (0 with no linked Bugs). */
  const bugReopenCell = (row, count) => (count && row.bugReopenUnknown === count ? '—' : String(row.bugReopens || 0));
  /** "3 reopens across 2 stories", with any unknown counts. */
  function reopenText(row) {
    const known = row.storyCount - row.reopenUnknown;
    if (!known) return 'reopens unknown';
    return `${plural(row.reopens, 'reopen', 'reopens')}${row.reopens ? ` across ${plural(row.reopenedStories, 'story', 'stories')}` : ''}${row.reopenUnknown ? ` (${row.reopenUnknown} unknown)` : ''}`;
  }

  /** Badge tone for a link's wording: blocking, relating, duplicating, causing, or other. */
  function linkTone(wording) {
    const w = String(wording || '').toLowerCase();
    if (/block/.test(w)) return 'block';
    if (/duplicat|clone/.test(w)) return 'dup';
    if (/caus|introduc|defect|found/.test(w)) return 'cause';
    if (/relat/.test(w)) return 'relate';
    return 'other';
  }

  /** A Story's children: its subtasks, then its counted Bugs, each Bug once with every link type it has. */
  function storyChildren(story, bugs = {}) {
    const subtasks = ((story && story.subtasks) || []).map(t => ({ type: 'subtask', ...t }));
    const byBug = new Map();
    const links = story && Array.isArray(story.bugLinks) && story.bugLinks.length ? story.bugLinks
      : ((story && story.bugs) || []).map(key => ({ key, link: '' }));
    for (const { key, link } of links) {
      if (!bugs[key]) continue;
      if (!byBug.has(key)) byBug.set(key, { type: 'bug', ...bugs[key], key, links: [] });
      if (link && !byBug.get(key).links.includes(link)) byBug.get(key).links.push(link);
    }
    return [...subtasks, ...[...byBug.values()].sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }))];
  }

  function detail(row, report, colors) {
    if (!row) return '';
    const logs = row.stories.flatMap(s => (s.worklogs || []).map(w => ({ ...w, story: s.key, source: w.source || s.key }))).sort((a, b) => String(a.started).localeCompare(String(b.started)));
    const statuses = Object.entries(row.statuses).sort(([a], [b]) => (Object.keys(colors).indexOf(a) - Object.keys(colors).indexOf(b)));
    const link = key => `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener">${esc(key)}</a>`;
    const other = row.stories.reduce((sum, s) => sum + (Number(s.otherHours) || 0), 0);
    return `<section class="panel ar-detail" aria-labelledby="ar-detail-title">
      <div class="ar-detail-head"><h2 id="ar-detail-title" tabindex="-1">${esc(row.name)}</h2><button type="button" data-act="close-detail" aria-label="Close details">×</button></div>
      <div class="ar-chips">${statuses.map(([name, n]) => `<span class="ar-chip"><i class="ar-swatch" style="background:${esc(colors[name] || '#94a3b8')}" aria-hidden="true"></i>${esc(name || 'No status')} <strong>${n}</strong> <small>${percent(n, row.storyCount)}%</small></span>`).join('')}</div>
      ${bugSection(row, report)}
      <div class="ar-tree-head"><h3>Changes, stories and bugs</h3></div>
      ${storyTree(() => wlTreeTable(worklogView(report, { statuses: state.statuses }).summary.stories.filter(r => row.stories.some(s => s.key === r.story.key)), report))}
      <h3>Worklogs by ${esc(row.name)}</h3>
      ${logs.length ? `<div class="ar-scroll"><table class="ar-table ar-small"><thead><tr><th scope="col">Date</th><th scope="col">Story</th><th scope="col">Logged on</th><th scope="col" class="num">Hours</th><th scope="col">Comment</th></tr></thead>
      <tbody>${logs.map(w => `<tr><td>${esc(String(w.started).slice(0, 10))}</td><td>${link(w.story)}</td><td>${w.source === w.story ? 'Story' : `Subtask ${link(w.source)}`}</td><td class="num">${fmtHours(w.hours)}</td><td dir="auto">${esc(w.comment)}</td></tr>`).join('')}</tbody></table></div>`
        : `<p class="ar-muted">${row.id === UNASSIGNED ? 'Unassigned stories have no assignee to log work.' : 'No worklogs by this person on these stories.'}</p>`}
      ${other > 0 ? `<p class="ar-muted">${fmtHours(other)} h logged by other people, or on subtasks assigned to someone else, is not counted.</p>` : ''}
    </section>`;
  }

  // ---- Worklog mode: every Story of the basket with everyone who logged on it ------------------

  const authorKey = w => (w && (w.authorId || (w.author ? `name:${w.author}` : ''))) || 'unknown';
  /** Whether a worklog author is one of the selected team's people (report.teamMembers, assignee_report.py).
   *  Worklog mode counts only them; a report without the list counts everyone. */
  function teamMember(report) {
    const people = report && report.teamMembers && Array.isArray(report.teamMembers.people) ? report.teamMembers.people : null;
    if (!people) return () => true;
    const ids = new Set(people.map(p => String(p.id || '').trim().toLowerCase()).filter(Boolean));
    return id => ids.has(String(id || '').trim().toLowerCase());
  }

  /** Everyone who is an Assignee or logged work in the report, by name; Unassigned last. */
  function workPeople(report) {
    const found = new Map(people(report).map(p => [p.id, { ...p, count: 0 }])), isMember = teamMember(report);
    for (const story of uniqueStories(report)) {
      const ids = new Set([assigneeId(story)]);
      for (const w of story.allWorklogs || []) {
        const id = authorKey(w);
        if (!isMember(id)) continue;
        if (!found.has(id)) found.set(id, { id, name: w.author || 'Unknown', count: 0 });
        ids.add(id);
      }
      for (const id of ids) if (found.has(id)) found.get(id).count++;
    }
    return [...found.values()].filter(p => p.count).sort((a, b) => (a.id === UNASSIGNED) - (b.id === UNASSIGNED) || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  }

  /** Per Story: who logged how much (on the Story and on its subtasks, whoever the subtask is assigned to),
   *  grouped into contributor combinations ("Ali + Sara"), with totals and linked Bugs in total and for the team.
   *  filters.people keeps Stories whose Assignee or any contributor is chosen; filters.statuses as summarize. */
  function worklogSummary(report, filters = {}) {
    const isSet = value => !!value && typeof value.has === 'function';
    const keepStatus = isSet(filters.statuses) ? name => filters.statuses.has(name) : () => true;
    const round = n => Math.round(n * 10000) / 10000;
    const teamBugs = (report && report.bugs) || {};
    const stories = [], combos = new Map(), allBugs = new Set(), allTeamBugs = new Set();
    const totals = { storyCount: 0, devTime: 0, missingDev: 0, logged: 0, storyHours: 0, subtaskHours: 0, solo: 0, shared: 0, none: 0, people: 0, outsideHours: 0 };
    const everyone = new Set(), outside = new Set(), isMember = teamMember(report);
    for (const story of uniqueStories(report)) {
      if (!keepStatus(story.status || '')) continue;
      const people = new Map();
      for (const w of story.allWorklogs || []) {
        const id = authorKey(w), hours = Number(w.hours);
        if (!Number.isFinite(hours) || hours <= 0) continue;
        // Only the selected team's people count; hours from anyone else are totalled apart.
        if (!isMember(id)) { totals.outsideHours += hours; outside.add(id); continue; }
        if (!people.has(id)) people.set(id, { id, name: w.author || 'Unknown', hours: 0, storyHours: 0, subtaskHours: 0 });
        const p = people.get(id);
        p.hours += hours;
        if (w.on === 'subtask') p.subtaskHours += hours; else p.storyHours += hours;
      }
      if (isSet(filters.people) && !filters.people.has(assigneeId(story)) && ![...people.keys()].some(id => filters.people.has(id))) continue;
      const contributors = [...people.values()].map(p => ({ ...p, hours: round(p.hours), storyHours: round(p.storyHours), subtaskHours: round(p.subtaskHours) }))
        .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));
      const logged = round(contributors.reduce((sum, p) => sum + p.hours, 0));
      const storyHours = round(contributors.reduce((sum, p) => sum + p.storyHours, 0));
      const subtaskHours = round(contributors.reduce((sum, p) => sum + p.subtaskHours, 0));
      const byName = [...contributors].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
      const comboKey = byName.map(p => p.id).join('|');
      const comboName = byName.map(p => p.name).join(' + ') || 'No worklogs';
      const linked = [...new Set(story.allBugs || story.bugs || [])];
      const team = [...new Set((story.bugs || []).filter(k => teamBugs[k]))];
      linked.forEach(k => allBugs.add(k)); team.forEach(k => allTeamBugs.add(k));
      const row = { story, contributors, logged, storyHours, subtaskHours, comboKey, comboName, bugsTotal: linked, bugsTeam: team };
      stories.push(row);
      if (!combos.has(comboKey)) combos.set(comboKey, { key: comboKey, name: comboName, size: contributors.length, stories: [], storyCount: 0,
        devTime: 0, missingDev: 0, logged: 0, statuses: {}, perPerson: new Map(), bugsTotal: new Set(), bugsTeam: new Set() });
      const combo = combos.get(comboKey);
      combo.stories.push(row); combo.storyCount++; combo.logged += logged;
      const status = story.status || '';
      combo.statuses[status] = (combo.statuses[status] || 0) + 1;
      if (typeof story.devTime === 'number' && Number.isFinite(story.devTime)) combo.devTime += story.devTime; else combo.missingDev++;
      for (const p of contributors) {
        if (!combo.perPerson.has(p.id)) combo.perPerson.set(p.id, { id: p.id, name: p.name, hours: 0 });
        combo.perPerson.get(p.id).hours += p.hours;
        everyone.add(p.id);
      }
      linked.forEach(k => combo.bugsTotal.add(k)); team.forEach(k => combo.bugsTeam.add(k));
      totals.storyCount++; totals.logged += logged; totals.storyHours += storyHours; totals.subtaskHours += subtaskHours;
      if (typeof story.devTime === 'number' && Number.isFinite(story.devTime)) totals.devTime += story.devTime; else totals.missingDev++;
      if (contributors.length > 1) totals.shared++; else if (contributors.length) totals.solo++; else totals.none++;
    }
    const comboList = [...combos.values()].map(c => {
      const logged = round(c.logged);
      const split = [...c.perPerson.values()].map(p => ({ ...p, hours: round(p.hours), share: logged ? percent(p.hours, c.logged) : 0 }))
        .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));
      return { key: c.key, name: c.name, size: c.size, stories: c.stories, statuses: c.statuses, storyCount: c.storyCount, devTime: round(c.devTime), missingDev: c.missingDev,
        logged, split, perStory: c.storyCount ? round(c.logged / c.storyCount) : 0, ofDev: c.devTime ? percent(c.logged, c.devTime) : null,
        bugsTotal: c.bugsTotal.size, bugsTeam: c.bugsTeam.size,
        // Reopens: of the group's Stories, and of its team Bugs (each once), from Jira history.
        storyReopens: c.stories.reduce((a, r) => a + (typeof r.story.reopenCount === 'number' ? r.story.reopenCount : 0), 0),
        bugReopens: [...c.bugsTeam].reduce((a, k) => a + (teamBugs[k] && typeof teamBugs[k].reopenCount === 'number' ? teamBugs[k].reopenCount : 0), 0) };
    }).sort((a, b) => b.size - a.size || b.logged - a.logged || a.name.localeCompare(b.name));
    for (const name of ['devTime', 'logged', 'storyHours', 'subtaskHours']) totals[name] = round(totals[name]);
    totals.people = everyone.size;
    totals.outsidePeople = outside.size;
    totals.outsideHours = round(totals.outsideHours);
    totals.bugsTotal = allBugs.size;
    totals.bugsTeam = allTeamBugs.size;
    totals.ofDev = totals.devTime ? percent(totals.logged, totals.devTime) : null;
    return { stories, combos: comboList, totals };
  }

  /** Story reopens and the team's Bug reopens (each Bug once) over Worklog mode's Stories. */
  function worklogReopens(rows, report) {
    const out = { stories: 0, reopenedStories: 0, bugs: 0, reopenedBugs: 0 }, bugs = (report && report.bugs) || {}, seen = new Set();
    for (const row of rows || []) {
      const n = row.story && row.story.reopenCount;
      if (typeof n === 'number' && n > 0) { out.stories += n; out.reopenedStories++; }
      for (const key of row.bugsTeam || []) {
        if (seen.has(key)) continue;
        seen.add(key);
        const b = bugs[key] && bugs[key].reopenCount;
        if (typeof b === 'number' && b > 0) { out.bugs += b; out.reopenedBugs++; }
      }
    }
    return out;
  }

  const WORK_SORTS = { key: r => r.story.key, logged: r => r.logged, dev: r => (typeof r.story.devTime === 'number' ? r.story.devTime : -1),
    people: r => r.contributors.length, bugs: r => r.bugsTotal.length };
  function sortWork(rows, key = 'logged', dir = 'desc') {
    const value = WORK_SORTS[key] || WORK_SORTS.logged, sign = dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = value(a), y = value(b);
      return (typeof x === 'string' ? x.localeCompare(y, 'en', { numeric: true }) : x - y) * sign || a.story.key.localeCompare(b.story.key, 'en', { numeric: true });
    });
  }

  /** Worklog mode's tree: Changes (No Change last), each with its Stories in key order and the hours logged under it. */
  function worklogTree(rows, compare = null) {
    const groups = new Map();
    for (const row of rows || []) {
      const change = (row.story && row.story.change) || '';
      if (!groups.has(change)) groups.set(change, { change, summary: (row.story && row.story.changeSummary) || '', stories: [], logged: 0 });
      const group = groups.get(change);
      if (!group.summary && row.story && row.story.changeSummary) group.summary = row.story.changeSummary;
      group.stories.push(row);
      group.logged = Math.round((group.logged + (Number(row.logged) || 0)) * 10000) / 10000;
    }
    const byKey = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });
    return [...groups.values()].map(g => ({ ...g, stories: [...g.stories].sort((a, b) => (compare ? compare(a, b) : 0) || byKey(a.story.key, b.story.key)) }))
      .sort((a, b) => (a.change === '') - (b.change === '') || byKey(a.change, b.change));
  }

  /** Move the visible tree one level, keeping unrelated/filtered branches untouched. */
  function stepWorklogTree(entries, collapsed, expand) {
    const next = new Set(collapsed);
    const changePath = e => 'change:' + (e.row.story.change || '');
    if (expand) {
      const closedChanges = new Set(entries.map(changePath).filter(path => next.has(path)));
      if (closedChanges.size) {
        for (const e of entries) if (closedChanges.has(changePath(e)) && e.children.length) next.add(e.row.story.key);
        for (const path of closedChanges) next.delete(path);
      } else {
        for (const e of entries) next.delete(e.row.story.key);
      }
    } else if (entries.some(e => e.children.length && !next.has(changePath(e)) && !next.has(e.row.story.key))) {
      for (const e of entries) if (e.children.length) next.add(e.row.story.key);
    } else {
      for (const e of entries) next.add(changePath(e));
    }
    return next;
  }

  /** Who logged on one issue (the Story itself or one subtask), most hours first. */
  function loggedOn(story, source, isMember = () => true) {
    const people = new Map();
    for (const w of (story && story.allWorklogs) || []) {
      if ((w.source || story.key) !== source || !isMember(authorKey(w))) continue;
      const hours = Number(w.hours);
      if (!Number.isFinite(hours) || hours <= 0) continue;
      const id = authorKey(w);
      if (!people.has(id)) people.set(id, { id, name: w.author || 'Unknown', hours: 0 });
      people.get(id).hours += hours;
    }
    return [...people.values()].map(p => ({ ...p, hours: Math.round(p.hours * 10000) / 10000 }))
      .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));
  }

  // Worklog tree rows, drawn like the bug view (bug-mode.js) with the planner's shared tags (dependencies.js,
  // status-tags.js, story-indicators.js). Presentation and column tools come from the hierarchy framework.
  const g = (name, fallback) => (typeof window[name] === 'function' ? window[name] : fallback);
  function wlCells(name) {
    const jiraLinkF = g('jiraLink', key => `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener">${esc(key)}</a>`);
    return {
      link: jiraLinkF,
      type: g('issueTypeTag', type => `<span class="ar-kind">${esc(type)}</span>`),
      status: (status, category) => g('statusTag', s => esc(s || '—'))(status, category || '', '', '—'),
      reopen: g('reopenCountTag', n => (n ? `<span class="ar-reopen">${n}×</span>` : '')),
      icon: g('treeIcon', () => ''),
      chevron: g('spIcon', () => '▸'),
      people: list => list.length ? `<div class="ar-people">${list.map(p => `<span class="ar-person"><strong>${esc(p.name)}</strong> ${fmtHours(p.hours)} h</span>`).join('')}</div>` : '<span class="muted">—</span>',
      name,
    };
  }
  const wlToggle = (path, closed, label, count = 0) => PIPlannerStoryHierarchy.toggle({path,open:!closed,label,count,attribute:'data-wl-toggle'});
  // Collapse all / Expand all, the Story view's group tools (app.js #collapse-story-groups) with its icons.
  const wlTools = () => {
    const icon = name => (typeof spIcon === 'function' ? spIcon(name) : '');
    return `<span class="story-floating-actions" role="group" aria-label="Tree controls"><button type="button" data-wl-all="close" aria-label="Collapse one level" data-action-tooltip="Collapse one level">${icon('collapse-all')}</button><button type="button" data-wl-all="open" aria-label="Expand one level" data-action-tooltip="Expand one level">${icon('expand-all')}</button></span>`;
  };

  // ---- Worklog tree column filters and sort, as in the bug view (bug-mode.js) --------------------

  const WL_BLANK = '(Blanks)';
  /** Filterable columns. `story` reads a Story row, `child` a subtask or Bug row; each gives one or more values. */
  const WL_COLUMNS = {
    key: { label: 'Issue Key', story: r => r.story.key, child: n => n.key },
    summary: { label: 'Summary', story: r => r.story.summary, child: n => n.summary },
    link: { label: 'Link', child: n => (n.kind === 'bug' ? n.link : 'subtask') },
    status: { label: 'Status', story: r => r.story.status, child: n => n.status },
    who: { label: 'Who logged', story: r => r.contributors.map(p => p.name), child: n => n.people.map(p => p.name) },
    assignee: { label: 'Assignee', story: r => assigneeName(r.story), child: n => n.assignee },
  };
  /** A column's values for one row, blanks as "(Blanks)". */
  function wlValues(column, target, item) {
    const spec = WL_COLUMNS[column];
    const read = target === 'stories' ? spec && spec.story : spec && spec.child;
    if (!read) return [WL_BLANK];
    const raw = read(item);
    const list = (Array.isArray(raw) ? raw : [raw]).map(v => String(v ?? '').trim()).filter(Boolean);
    return list.length ? [...new Set(list)] : [WL_BLANK];
  }

  /** A Story's children in the tree: its subtasks (with who logged on each), then your team's Bugs with their link types. */
  function wlChildren(story, report) {
    const bugs = storyChildren({ bugLinks: story.bugLinks, bugs: story.bugs }, (report && report.bugs) || {});
    return [
      ...(story.subtasks || []).map(t => ({ kind: 'subtask', key: t.key, summary: t.summary || '', status: t.status || '', category: t.statusCategory || '',
        people: loggedOn(story, t.key, teamMember(report)), assignee: t.assignee || '', link: [] })),
      ...bugs.map(b => ({ kind: 'bug', key: b.key, summary: b.summary || '', status: b.status || '', category: b.statusCategory || '', people: [], reopenCount: b.reopenCount,
        assignee: b.assignee || '', link: b.links.length ? b.links : ['linked'] })),
    ];
  }

  /** Rows with their children after the column filters and sort. filters: [{column, target: 'stories'|'children', values: Set}].
   *  A Story filter keeps matching Stories with all their children; a children filter keeps matching children and only
   *  the Stories that still have one. A row matches when any of its values is chosen. */
  function filterWorklogRows(rows, report, filters = [], sort = null) {
    const passes = (target, item) => filters.filter(f => f.target === target)
      .every(f => wlValues(f.column, target, item).some(v => f.values.has(v)));
    const childFilters = filters.some(f => f.target === 'children');
    const text = v => String(v ?? '').trim();
    const compare = (read, a, b) => {
      const x = text([].concat(read(a))[0]), y = text([].concat(read(b))[0]);
      if (!x || !y) return (!x) - (!y);
      return sort.dir * x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' });
    };
    const spec = sort && WL_COLUMNS[sort.column];
    const out = [];
    for (const row of rows || []) {
      if (!passes('stories', row)) continue;
      const all = wlChildren(row.story, report);
      let children = all.filter(n => passes('children', n));
      if (childFilters && !children.length) continue;
      if (spec && spec.child) children = [...children].sort((a, b) => compare(spec.child, a, b));
      out.push({ row, children, all });
    }
    return out;
  }
  const wlStoryCompare = sort => {
    const spec = sort && WL_COLUMNS[sort.column];
    if (!spec || !spec.story) return null;
    return (a, b) => {
      const x = String([].concat(spec.story(a))[0] ?? '').trim(), y = String([].concat(spec.story(b))[0] ?? '').trim();
      if (!x || !y) return (!x) - (!y);
      return sort.dir * x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' });
    };
  };

  function wlFilterTh(column, extraClass = '') {
    const spec = WL_COLUMNS[column], on = state.wlFilters.has(column), sorted = state.wlSort && state.wlSort.column === column ? state.wlSort.dir : 0;
    const icon = (name, size = 'xs') => (typeof spIcon === 'function' ? spIcon(name, { size }) : '');
    return `<th class="bug-filter-th${on ? ' is-filtered' : ''}${extraClass}"${sorted ? ` aria-sort="${sorted > 0 ? 'ascending' : 'descending'}"` : ''}>${esc(spec.label)}<button type="button" class="bug-filter-btn" data-wl-filter="${column}" aria-haspopup="dialog" aria-label="Filter ${esc(spec.label)}${on ? ' (filtered)' : ''}" title="Filter ${esc(spec.label)}">${icon('filter') || '▽'}</button>${sorted ? `<span class="col-sort-mark" aria-hidden="true">${icon(sorted > 0 ? 'sort-up' : 'sort-down')}</span>` : ''}</th>`;
  }

  /** How many Stories or children hold each value of a column. */
  function wlFilterCounts(column, target, rows, report) {
    const counts = new Map(), add = v => counts.set(v, (counts.get(v) || 0) + 1);
    for (const row of rows) {
      if (target === 'stories') wlValues(column, 'stories', row).forEach(add);
      else wlChildren(row.story, report).forEach(n => wlValues(column, 'children', n).forEach(add));
    }
    return counts;
  }

  let wlMenu = null;
  function closeWlMenu() { if (wlMenu) wlMenu.remove(); wlMenu = null; }
  function openWlMenu(btn, rows, report) {
    closeWlMenu();
    const column = btn.dataset.wlFilter, spec = WL_COLUMNS[column];
    if (!spec) return;
    const both = !!(spec.story && spec.child);
    let target = (state.wlFilters.get(column) || {}).target || (spec.story ? 'stories' : 'children');
    const menu = document.createElement('div');
    menu.className = 'col-filter-menu bug-filter-menu';
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-label', `Filter ${spec.label}`);
    menu.dataset.for = column;
    const boxes = () => [...menu.querySelectorAll('.col-filter-item:not(.col-filter-all):not([hidden]) input')];
    const syncAll = () => { const all = menu.querySelector('[data-all]'), b = boxes(), n = b.filter(x => x.checked).length; all.checked = n === b.length && n > 0; all.indeterminate = n > 0 && n < b.length; };
    const icon = name => (typeof spIcon === 'function' ? spIcon(name, { size: 'sm' }) : '');
    const paint = () => {
      const current = state.wlFilters.get(column), active = current && current.target === target ? current.values : null;
      const counts = wlFilterCounts(column, target, rows, report);
      (active ? [...active] : []).forEach(v => { if (!counts.has(v)) counts.set(v, 0); });
      const values = [...counts.keys()].sort((a, b) => (a === WL_BLANK ? 1 : b === WL_BLANK ? -1 : a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })));
      const on = dir => (state.wlSort && state.wlSort.column === column && state.wlSort.dir === dir ? ' is-on' : '');
      menu.innerHTML = `<div class="col-filter-head"><strong>${esc(spec.label)}</strong></div>
        <button type="button" class="col-filter-sort${on(1)}" data-wl-sort="1">${icon('sort-up')}Sort A to Z</button><button type="button" class="col-filter-sort${on(-1)}" data-wl-sort="-1">${icon('sort-down')}Sort Z to A</button>${state.wlSort && state.wlSort.column === column ? '<button type="button" class="col-filter-sort" data-wl-sort="0">Remove sort</button>' : ''}<div class="col-filter-sep"></div>
        ${both ? `<div class="bug-filter-targets" role="radiogroup" aria-label="What to filter">${[['stories', 'Filter stories'], ['children', 'Filter bugs and subtasks']].map(([v, l]) => `<label><input type="radio" name="wl-filter-target" value="${v}" ${target === v ? 'checked' : ''}> ${l}</label>`).join('')}</div><div class="col-filter-sep"></div>` : ''}
        <input type="search" class="col-filter-search" placeholder="Search values" aria-label="Search ${esc(spec.label)} values" dir="auto">
        <div class="col-filter-list" role="group" aria-label="${esc(spec.label)} values"><label class="col-filter-item col-filter-all"><input type="checkbox" data-all><span>(Select all)</span></label>${values.map(v => `<label class="col-filter-item" data-value="${esc(v.toLowerCase())}"><input type="checkbox" value="${esc(v)}" ${!active || active.has(v) ? 'checked' : ''}><span dir="auto" title="${esc(v)}">${esc(v)}</span><small>${counts.get(v)}</small></label>`).join('')}</div>
        <div class="col-filter-actions">${current ? '<button type="button" data-act="clear">Clear filter</button>' : ''}<span></span><button type="button" data-act="cancel">Cancel</button><button type="button" class="primary" data-act="ok">OK</button></div>`;
      syncAll();
    };
    paint();
    document.body.append(menu);
    wlMenu = menu;
    const r = btn.getBoundingClientRect(), w = menu.offsetWidth;
    menu.style.top = `${r.bottom + window.scrollY + 6}px`;
    menu.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + window.scrollX}px`;
    menu.querySelector('.col-filter-search')?.focus();
    const done = () => { closeWlMenu(); draw(); state.root.querySelector(`[data-wl-filter="${column}"]`)?.focus(); };
    menu.addEventListener('change', e => {
      if (e.target.name === 'wl-filter-target') { target = e.target.value; paint(); return; }
      if (e.target.matches('[data-all]')) boxes().forEach(b => { b.checked = e.target.checked; });
      syncAll();
    });
    menu.addEventListener('input', e => {
      if (!e.target.matches('.col-filter-search')) return;
      const q = e.target.value.trim().toLowerCase();
      menu.querySelectorAll('.col-filter-item:not(.col-filter-all)').forEach(item => { item.hidden = !!q && !item.dataset.value.includes(q); });
      if (q) menu.querySelectorAll('.col-filter-item:not(.col-filter-all) input').forEach(b => { b.checked = !b.closest('[hidden]'); });
      syncAll();
    });
    menu.addEventListener('click', e => {
      e.stopPropagation();
      const sort = e.target.closest('[data-wl-sort]')?.dataset.wlSort;
      if (sort !== undefined) { state.wlSort = sort === '0' ? null : { column, dir: Number(sort) }; return done(); }
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'cancel') { closeWlMenu(); btn.isConnected && btn.focus(); }
      if (act === 'clear') { state.wlFilters.delete(column); done(); }
      if (act === 'ok') {
        const every = [...menu.querySelectorAll('.col-filter-item:not(.col-filter-all) input')], chosen = every.filter(b => b.checked).map(b => b.value);
        if (chosen.length === every.length && !menu.querySelector('.col-filter-search').value.trim()) state.wlFilters.delete(column);
        else state.wlFilters.set(column, { target, values: new Set(chosen) });
        done();
      }
    });
    menu.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); closeWlMenu(); btn.isConnected && btn.focus(); }
      if (e.key === 'Enter' && e.target.matches('.col-filter-search')) { e.preventDefault(); menu.querySelector('[data-act="ok"]').click(); }
    });
  }

  function wlHierarchyRecord(story) {
    const saved=typeof dependencyRecord==='function'?dependencyRecord(story.key):null;
    return {...saved,...story,'Issue Key':story.key,Summary:story.summary||saved?.Summary||'','Issue Type':'Story',Status:story.status||saved?.Status||'',
      'Status Category':story.statusCategory||saved?.['Status Category']||'','Dev Time':story.devTime??story['Dev Time']??saved?.['Dev Time']??null,'Dev Stage':story.devStage||story['Dev Stage']||saved?.['Dev Stage']||'',
      'Business Service':story.businessService||story['Business Service']||saved?.['Business Service']||'',Description:story.description||saved?.Description||'',Assignee:assigneeName(story),'Reopen Count':story.reopenCount};
  }
  function wlTreeTable(rows, report) {
    const c=wlCells(),scope=`worklog:${state.team}:${state.basket}`;
    state.wlRows=rows;
    const filters=[...state.wlFilters].map(([column,f])=>({column,...f}));
    const entries=filterWorklogRows(rows,report,filters,state.wlSort);
    const groups=worklogTree(entries.map(e=>e.row),wlStoryCompare(state.wlSort));
    const filtered=filters.length?`<p class="col-filter-summary bug-filter-summary">Filtered: ${esc(filters.map(f=>WL_COLUMNS[f.column].label).join(', '))}<button type="button" class="bug-filter-clear" data-wl-filter-clear>Clear filters</button></p>`:'';
    if(!groups.length)return `${filtered}<p class="ar-muted">No stories match these filters.</p>`;
    const records=[],byKey=new Map(),expanded=new Set();
    for(const entry of entries){
      const record=wlHierarchyRecord(entry.row.story);
      record['Hierarchy Children']=entry.children.map(n=>({key:n.key,relation:n.kind==='subtask'?'Sub-task':n.link.join(', ')||'Bug'}));
      records.push(record);byKey.set(record['Issue Key'],record);
      if(!state.wlCollapsed.has(record['Issue Key']))expanded.add(PIPlannerStoryHierarchy.path(scope,[record['Issue Key']]));
      records.push(...entry.children.map(n=>({...((typeof dependencyRecord==='function'&&dependencyRecord(n.key))||{}),'Issue Key':n.key,Summary:n.summary,'Issue Type':n.kind==='subtask'?'Sub-task':'Bug',Status:n.status,'Status Category':n.category,Assignee:n.assignee,'Reopen Count':n.reopenCount})));
    }
    const model=storyHierarchyProfile({scope,records,expanded,toggleAttribute:'data-wl-toggle'});
    const body=groups.map(grp=>{
      const shut=state.wlCollapsed.has('change:'+grp.change);
      return storyHierarchyGroup({key:grp.change,records:grp.stories.map(row=>byKey.get(row.story.key)),open:!shut,attribute:'data-wl-toggle',label:grp.summary,identity:'change:'+grp.change})+
        (shut?'':model.rows(grp.stories.map(row=>byKey.get(row.story.key))));
    }).join('');
    const details=()=>entries.flatMap(({row,children})=>[
      `<tr><td>${c.link(row.story.key)}</td><td dir="auto">${esc(row.story.summary)}</td><td>Story</td><td>${c.status(row.story.status,row.story.statusCategory)}</td><td>${fmtHours(row.logged)}</td><td>${c.people(row.contributors)}</td><td>${esc(assigneeName(row.story))}</td></tr>`,
      ...children.map(n=>`<tr><td>${c.link(n.key)}</td><td dir="auto">${esc(n.summary)}</td><td>${esc(n.kind==='subtask'?'subtask':n.link.join(', '))}</td><td>${c.status(n.status,n.category)}</td><td>${n.kind==='subtask'?fmtHours(n.people.reduce((sum,p)=>sum+p.hours,0)):'—'}</td><td>${c.people(n.people)}</td><td>${esc(n.assignee||'—')}</td></tr>`)
    ]).join('');
    return `${filtered}${PIPlannerStoryHierarchy.table({body,label:'Worklog hierarchy',scope})}
      ${deferredSection('worklog-details', 'Worklog details and filters', () => `<div class="table-scroll"><table><thead><tr>${wlFilterTh('key')}${wlFilterTh('summary')}${wlFilterTh('link')}${wlFilterTh('status')}<th>Logged (h)</th>${wlFilterTh('who')}${wlFilterTh('assignee')}</tr></thead><tbody>${details()}</tbody></table></div>`, !!filters.length)}`;
  }

  // ---- Charts: horizontal bar charts in plain HTML (responsive, RTL-safe names, hover via .ar-seg) --------

  /** A round axis maximum at or above the largest value: 1, 2, 2.5 or 5 times a power of ten. */
  function niceMax(value) {
    const v = Number(value);
    if (!(v > 0) || !Number.isFinite(v)) return 1;
    const power = 10 ** Math.floor(Math.log10(v)), n = v / power;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * power;
  }

  /** Per team member in Worklog mode: hours on Stories only they logged on, and on Stories shared with others. */
  function personHours(stories) {
    const found = new Map();
    for (const row of stories || []) {
      const shared = row.contributors.length > 1;
      for (const p of row.contributors) {
        if (!found.has(p.id)) found.set(p.id, { id: p.id, name: p.name, solo: 0, shared: 0, total: 0, stories: 0 });
        const person = found.get(p.id);
        person[shared ? 'shared' : 'solo'] += p.hours;
        person.total += p.hours;
        person.stories++;
      }
    }
    const round = n => Math.round(n * 100) / 100;
    return [...found.values()].map(p => ({ ...p, solo: round(p.solo), shared: round(p.shared), total: round(p.total) }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  }

  /** A horizontal bar chart. rows: [{label, values: [..], note?}]; series: [{name, slot}] (slot = palette slot 1..3).
   *  stacked: one bar per row split by series; otherwise one thin bar per series, side by side. */
  function barChart({ id, title, note, rows, series, stacked = false, unit = 'h', empty = 'Nothing to chart yet.' }) {
    const max = niceMax(Math.max(0, ...rows.map(r => (stacked ? r.values.reduce((a, b) => a + (b || 0), 0) : Math.max(0, ...r.values.map(v => v || 0))))));
    const pct = v => `${Math.max(0, Math.min(100, (v || 0) / max * 100))}%`;
    const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => f * max);
    const legend = series.length > 1 ? `<div class="ar-chart-legend">${series.map(s => `<span><i class="ar-swatch" style="background:var(--ar-s${s.slot})" aria-hidden="true"></i>${esc(s.name)}</span>`).join('')}</div>` : '';
    const words = rows.map(r => `${r.label}: ${series.map((s, i) => `${s.name} ${fmtHours(r.values[i] || 0)} ${unit}`).join(', ')}`).join('; ');
    const body = rows.length ? rows.map(r => {
      const total = r.values.reduce((a, b) => a + (b || 0), 0);
      const tip = (s, v) => `${r.label} · ${s.name}: ${fmtHours(v || 0)} ${unit}${stacked && total ? ` (${percent(v || 0, total)}%)` : ''}`;
      const bars = stacked
        ? `<div class="ar-chart-bar"><div class="ar-chart-stack" style="width:${pct(total)}">${series.map((s, i) => (r.values[i] > 0 ? `<span class="ar-seg ar-chart-fill" style="flex-grow:${r.values[i]};background:var(--ar-s${s.slot})" data-tip="${esc(tip(s, r.values[i]))}"></span>` : '')).join('')}</div><span class="ar-chart-value">${fmtHours(total)}</span></div>`
        : series.map((s, i) => `<div class="ar-chart-bar is-thin"><span class="ar-seg ar-chart-fill" style="width:${pct(r.values[i])};background:var(--ar-s${s.slot})" data-tip="${esc(tip(s, r.values[i]))}"></span><span class="ar-chart-value">${fmtHours(r.values[i] || 0)}</span></div>`).join('');
      const label = r.pick ? `<button type="button" class="ar-chart-label ar-chart-pick" dir="auto" title="${esc(r.pick.title)}" ${r.pick.attr}="${esc(r.pick.value)}" aria-pressed="${!!r.pick.on}">${esc(r.label)}</button>` : `<span class="ar-chart-label" dir="auto" title="${esc(r.label)}">${esc(r.label)}</span>`;
      return `<div class="ar-chart-row${r.pick && r.pick.on ? ' is-picked' : ''}">${label}<div class="ar-chart-track">${bars}</div>${r.note ? `<span class="ar-chart-note">${r.note}</span>` : '<span class="ar-chart-note"></span>'}</div>`;
    }).join('') : `<p class="ar-muted">${esc(empty)}</p>`;
    return `<figure class="ar-chart" aria-labelledby="${id}-title">
      <figcaption><h3 id="${id}-title">${esc(title)}</h3>${note ? `<p class="ar-muted">${note}</p>` : ''}${legend}</figcaption>
      ${rows.length ? `<div class="ar-chart-axis" aria-hidden="true"><span></span><div class="ar-chart-ticks">${ticks.map(t => `<span style="left:${t / max * 100}%">${fmtHours(t)}</span>`).join('')}</div><span></span></div>` : ''}
      <div class="ar-chart-rows"${rows.some(r => r.pick) ? '' : ` role="img" aria-label="${esc(title)}: ${esc(words)}"`}>${body}</div>
    </figure>`;
  }

  /** By assignee: overview cards and the estimated vs logged chart, in the table's order, or, split by Change or
   *  status group, the chart and a table of the same metrics per segment. */
  function peopleOverview(rows, totals, sorted, bugs, colors) {
    const card = (label, value, note) => `<div class="ar-card"><span>${esc(label)}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ''}</div>`;
    const ofDev = totals.devTime ? percent(totals.logged, totals.devTime) : null;
    const over = rows.filter(r => r.devTime > 0 && r.logged > r.devTime).length;
    return `<section class="panel ar-overview">
      <div class="ar-cards">
        ${card('People', rows.length, `${plural(totals.storyCount, 'story', 'stories')} assigned`)}
        ${card('Dev Time', `${fmtHours(totals.devTime)} h`)}
        ${card('Logged by assignees', `${fmtHours(totals.logged)} h`, ofDev === null ? 'no estimates to compare' : `${ofDev}% of Dev Time${over ? ` · ${plural(over, 'person', 'people')} over estimate` : ''}`)}
        ${card('Linked bugs', totals.uniqueBugs, `for ${esc(TEAM_PREFIX)}${esc(state.team)}`)}
        ${card('Story reopens', totals.reopenUnknown === totals.storyCount ? '—' : totals.reopens, totals.reopenedStories ? `${plural(totals.reopenedStories, 'story', 'stories')} reopened` : 'no story reopened')}
        ${card('Bug reopens', bugReopenCell(totals, totals.uniqueBugs), totals.reopenedBugs ? `${plural(totals.reopenedBugs, 'linked bug', 'linked bugs')} reopened` : 'no linked bug reopened')}
      </div>
      ${segmentView(rows, sorted, bugs, colors)}
    </section>`;
  }

  function segmentView(rows, sorted, bugs, colors) {
    const by = SEGMENTS.find(s => s.id === state.segment) || SEGMENTS[0];
    const share = r => (r.devTime > 0 ? `<span class="${r.logged > r.devTime ? 'ar-over' : ''}" title="Logged as a share of Dev Time">${percent(r.logged, r.devTime)}%</span>` : '');
    const switcher = `<div class="ar-tree-head ar-segment-head"><h3>Split by</h3><div class="ar-modes" role="group" aria-label="Split the chart by">${SEGMENTS.map(s => `<button type="button" data-segment="${s.id}" aria-pressed="${s.id === by.id}">${esc(s.label)}</button>`).join('')}</div></div>`;
    const chart = list => barChart({ id: 'ar-chart-est', title: by.id === 'person' ? 'Estimated vs logged' : `Estimated vs logged by ${by.label.toLowerCase()}`,
      rows: list.map(r => ({ label: r.name, values: [r.devTime, r.logged], note: share(r) })),
      series: [{ name: 'Dev Time', slot: 1 }, { name: 'Logged', slot: 2 }] });
    if (by.id === 'person') return switcher + chart(sorted);
    const { rows: segments, totals } = segmentRows(rows.flatMap(r => r.stories), bugs, by.id);
    const label = by.id === 'change' ? 'Change' : 'Status group';
    return `${switcher}${chart(segments)}
      <div class="ar-scroll"><table class="ar-table ar-segments" aria-label="Metrics by ${esc(label.toLowerCase())}">
        <thead><tr><th scope="col">${label}</th>${PERIOD_METRICS.map(m => `<th scope="col" class="num">${esc(m.label)}</th>`).join('')}<th scope="col" class="num">Share of stories</th><th scope="col" class="ar-dist-col">Status Distribution</th></tr></thead>
        <tbody>${segments.map(r => `<tr><th scope="row" dir="auto">${by.id === 'change' && r.id ? `<a href="${JIRA_BASE}/browse/${encodeURIComponent(r.id)}" target="_blank" rel="noopener">${esc(r.id)}</a>${r.name !== r.id ? ` <span class="ar-muted-inline" dir="auto">${esc(r.name.slice(r.id.length + 3))}</span>` : ''}` : esc(r.name)}</th>
          ${PERIOD_METRICS.map(m => `<td class="num">${m.cell(r)}</td>`).join('')}<td class="num">${percent(r.storyCount, totals.storyCount)}%</td><td>${bar(r.statuses, r.storyCount, colors, r.name)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><th scope="row">Total</th>${PERIOD_METRICS.map(m => `<td class="num">${m.team(totals)}</td>`).join('')}<td class="num">100%</td><td>${bar(totals.statuses, totals.storyCount, colors, 'All stories')}</td></tr></tfoot>
      </table></div>`;
  }

  // ---- Worklog mode: one team member's breakdown (click a name in Hours by team member) -----------

  const SEVERITY_ORDER = ['blocker', 'critical', 'major', 'minor', 'trivial'];
  const PRIORITY_ORDER = ['highest', 'urgent', 'high', 'medium', 'normal', 'low', 'lowest'];
  /** Counts as [{label, count, share}] in a fixed order (unlisted values after, blanks last as `blank`). */
  function tally(values, order = [], blank = 'Not set') {
    const counts = new Map();
    for (const raw of values) {
      const label = String(raw ?? '').trim() || blank;
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    const total = values.length;
    const rank = label => { const i = order.indexOf(label.toLowerCase()); return label === blank ? 1e6 : i < 0 ? 1e3 : i; };
    return [...counts].map(([label, count]) => ({ label, count, share: percent(count, total) }))
      .sort((a, b) => rank(a.label) - rank(b.label) || b.count - a.count || a.label.localeCompare(b.label));
  }

  /** Everything about one person's Stories in Worklog mode: their hours, how often those Stories were reopened,
   *  and the team's Bugs linked to them by Severity, Priority, status and reopens. Each Bug once. */
  function personBreakdown(rows, report, personId) {
    const mine = (rows || []).filter(r => r.contributors.some(p => p.id === personId));
    const name = (mine[0] && mine[0].contributors.find(p => p.id === personId) || {}).name || '';
    const bugs = new Map(), teamBugs = (report && report.bugs) || {};
    const stories = mine.map(r => {
      const me = r.contributors.find(p => p.id === personId);
      const linked = [...new Set(r.bugsTeam || [])].filter(k => teamBugs[k]).map(k => teamBugs[k]);
      linked.forEach(b => bugs.set(b.key, b));
      return { story: r.story, hours: me.hours, storyHours: me.storyHours, subtaskHours: me.subtaskHours, logged: r.logged,
        shared: r.contributors.length > 1, reopenCount: r.story.reopenCount, bugs: linked };
    });
    const reopenBucket = n => (typeof n !== 'number' ? 'Unknown' : n === 0 ? 'Never reopened' : n === 1 ? 'Reopened once' : n === 2 ? 'Reopened twice' : 'Reopened 3+ times');
    const bugList = [...bugs.values()];
    const known = stories.filter(s => typeof s.reopenCount === 'number');
    const severityKnown = bugList.some(b => b.severity !== null && b.severity !== undefined);
    return {
      id: personId, name, stories, hours: Math.round(stories.reduce((a, s) => a + s.hours, 0) * 100) / 100,
      shared: stories.filter(s => s.shared).length,
      reopens: known.reduce((a, s) => a + s.reopenCount, 0), reopenedStories: known.filter(s => s.reopenCount > 0).length,
      storyReopens: tally(stories.map(s => reopenBucket(s.reopenCount)), ['never reopened', 'reopened once', 'reopened twice', 'reopened 3+ times'], 'Unknown'),
      bugCount: bugList.length,
      severity: severityKnown ? tally(bugList.map(b => b.severity), SEVERITY_ORDER) : tally(bugList.map(() => 'Unknown'), [], 'Unknown'),
      priority: tally(bugList.map(b => b.priority), PRIORITY_ORDER),
      bugStatus: tally(bugList.map(b => (b.statusCategory === 'done' ? 'Done' : 'Open')), ['open', 'done']),
      bugReopens: tally(bugList.map(b => reopenBucket(b.reopenCount)), ['never reopened', 'reopened once', 'reopened twice', 'reopened 3+ times'], 'Unknown'),
    };
  }

  function breakdownTable(title, list, unit) {
    const tone = label => (/blocker|critical|highest|urgent|cancel|reject|declin/i.test(label) ? 'ar-tone-bad' : /major|high\b|3\+|twice/i.test(label) ? 'ar-tone-warn' : /once/i.test(label) ? 'ar-tone-mid' : '');
    return `<div class="ar-breakdown"><h4>${esc(title)}</h4>${list.length ? `<table class="ar-table ar-small"><thead><tr><th scope="col">${esc(unit)}</th><th scope="col" class="num">Count</th><th scope="col" class="num">Share</th></tr></thead>
      <tbody>${list.map(x => `<tr><td><span class="ar-dot ${tone(x.label)}" aria-hidden="true"></span>${esc(x.label)}</td><td class="num">${x.count}</td>
        <td class="num"><span class="ar-share"><span style="width:${x.share}%"></span></span>${x.share}%</td></tr>`).join('')}</tbody></table>` : '<p class="ar-muted">None.</p>'}</div>`;
  }

  const bugFamily = b => (/cancel|reject|declin|won.?t|abandon|duplicate/i.test(b.status || '') ? 'stopped' : b.statusCategory === 'done' ? 'done' : 'open');
  /** By assignee person details: the person's linked Bugs for the team (each once, as Linked Bugs counts them) with
   *  the Stories they are linked to, by Severity, Priority, Jira status and reopens, and how many are still open,
   *  done, cancelled or rejected (Cancelled, Rejected, Declined, Won't fix, Abandoned and Duplicate are kept apart). */
  function personBugs(row, report) {
    const teamBugs = (report && report.bugs) || {}, found = new Map();
    for (const story of (row && row.stories) || []) for (const key of story.bugs || []) {
      if (!teamBugs[key]) continue;
      if (!found.has(key)) found.set(key, { ...teamBugs[key], stories: [] });
      found.get(key).stories.push(story.key);
    }
    const reopenBucket = n => (typeof n !== 'number' ? 'Unknown' : n === 0 ? 'Never reopened' : n === 1 ? 'Reopened once' : n === 2 ? 'Reopened twice' : 'Reopened 3+ times');
    const rank = { open: 0, done: 1, stopped: 2 };
    const bugs = [...found.values()].sort((a, b) => rank[bugFamily(a)] - rank[bugFamily(b)] || a.key.localeCompare(b.key, 'en', { numeric: true }));
    const statusOrder = [...new Set(bugs.map(b => String(b.status || '').trim().toLowerCase()).filter(Boolean))];
    const severityKnown = bugs.some(b => b.severity !== null && b.severity !== undefined);
    const count = test => bugs.filter(test).length;
    return {
      bugs, total: bugs.length,
      open: count(b => bugFamily(b) === 'open'), done: count(b => bugFamily(b) === 'done'),
      cancelled: count(b => /cancel|abandon/i.test(b.status || '')), rejected: count(b => /reject|declin|won.?t/i.test(b.status || '')),
      duplicate: count(b => /duplicate/i.test(b.status || '')), reopened: count(b => b.reopenCount > 0),
      severity: severityKnown ? tally(bugs.map(b => b.severity), SEVERITY_ORDER) : tally(bugs.map(() => 'Unknown'), [], 'Unknown'),
      priority: tally(bugs.map(b => b.priority), PRIORITY_ORDER),
      status: tally(bugs.map(b => b.status), statusOrder, 'No status'),
      reopens: tally(bugs.map(b => reopenBucket(b.reopenCount)), ['never reopened', 'reopened once', 'reopened twice', 'reopened 3+ times'], 'Unknown'),
    };
  }

  function bugSection(row, report) {
    const p = personBugs(row, report);
    const head = `<h3>Linked bugs for ${esc(TEAM_PREFIX)}${esc(state.team)}</h3>`;
    if (!p.total) return `${head}<p class="ar-muted">No linked bugs for ${esc(TEAM_PREFIX)}${esc(state.team)} on ${esc(row.name)}’s stories.</p>`;
    const c = wlCells();
    const sev = g('severityTag', v => esc(v || '—')), pri = g('priorityTag', v => esc(v || '—'));
    const card = (label, value, note) => `<div class="ar-card"><span>${esc(label)}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ''}</div>`;
    return `${head}
      <div class="ar-cards">
        ${card('Linked bugs', p.total, 'each bug once')}
        ${card('Still open', p.open, `${percent(p.open, p.total)}% of them`)}
        ${card('Done', p.done, 'closed or resolved')}
        ${card('Cancelled', p.cancelled, p.duplicate ? `${p.duplicate} duplicate` : '')}
        ${card('Rejected', p.rejected)}
        ${card('Reopened', p.reopened, `${plural(p.reopened, 'bug', 'bugs')} moved back to Reopen`)}
      </div>
      <div class="ar-breakdowns">
        ${breakdownTable('Severity', p.severity, 'Severity')}
        ${breakdownTable('Priority', p.priority, 'Priority')}
        ${breakdownTable('Status', p.status, 'Status')}
        ${breakdownTable('Reopened bugs', p.reopens, 'Bugs')}
      </div>
      <div class="ar-scroll"><table class="ar-table ar-small ar-bug-table" aria-label="${esc(row.name)}’s linked bugs"><thead><tr><th scope="col">Bug</th><th scope="col">Severity</th><th scope="col">Priority</th><th scope="col">Status</th><th scope="col" class="num">Reopened</th><th scope="col">Linked to</th><th scope="col">Bug assignee</th></tr></thead>
      <tbody>${p.bugs.map(b => `<tr><td>${c.link(b.key)}<div class="ar-muted-inline" dir="auto">${esc(b.summary)}</div></td>
        <td>${b.severity ? sev(b.severity) : '<span class="muted">—</span>'}</td><td>${b.priority ? pri(b.priority) : '<span class="muted">—</span>'}</td>
        <td class="ar-status-cell">${c.status(b.status, b.statusCategory)}</td>
        <td class="num">${typeof b.reopenCount === 'number' ? (b.reopenCount ? `<span class="ar-reopen">${b.reopenCount}×</span>` : '0') : '—'}</td>
        <td>${b.stories.map(k => c.link(k)).join(' ')}</td><td dir="auto">${esc(b.assignee || 'Unassigned')}</td></tr>`).join('')}</tbody></table></div>`;
  }

  function personPanel(rows, report) {
    if (state.wlPerson === null) return '';
    const p = personBreakdown(rows, report, state.wlPerson);
    if (!p.stories.length) return '';
    const c = wlCells();
    const sev = g('severityTag', v => esc(v || '—')), pri = g('priorityTag', v => esc(v || '—'));
    const card = (label, value, note) => `<div class="ar-card"><span>${esc(label)}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ''}</div>`;
    return `<section class="ar-person-panel" aria-labelledby="ar-person-title">
      <div class="ar-detail-head"><h3 id="ar-person-title" tabindex="-1">${esc(p.name)}</h3><button type="button" data-wl-person-close aria-label="Close ${esc(p.name)}'s breakdown">×</button></div>
      <div class="ar-cards">
        ${card('Stories logged on', p.stories.length, `${p.shared} shared with teammates`)}
        ${card('Hours logged', `${fmtHours(p.hours)} h`, 'on these stories and their subtasks')}
        ${card('Reopens', p.reopens, `${plural(p.reopenedStories, 'story', 'stories')} reopened`)}
      </div>
      <div class="ar-breakdowns">
        ${breakdownTable('Reopened stories', p.storyReopens, 'Stories')}
      </div>
      ${bugSection({ name: p.name, stories: p.stories.map(s => s.story) }, report)}
      <h4>Stories</h4>
      <div class="ar-scroll"><table class="ar-table ar-small"><thead><tr><th scope="col">Story</th><th scope="col">Status</th><th scope="col" class="num">${esc(p.name)} (h)</th><th scope="col" class="num">Everyone (h)</th><th scope="col" class="num">Reopened</th><th scope="col">Bugs (severity · priority)</th></tr></thead>
      <tbody>${p.stories.map(s => `<tr><td>${c.link(s.story.key)}<div class="ar-muted-inline" dir="auto">${esc(s.story.summary)}</div></td>
        <td class="ar-status-cell">${c.status(s.story.status, s.story.statusCategory)}</td>
        <td class="num" title="${fmtHours(s.storyHours)} h on the story, ${fmtHours(s.subtaskHours)} h on subtasks">${fmtHours(s.hours)}</td><td class="num">${fmtHours(s.logged)}${s.shared ? ' <span class="ar-badge ar-badge-relate">shared</span>' : ''}</td>
        <td class="num">${typeof s.reopenCount === 'number' ? (s.reopenCount ? `<span class="ar-reopen">${s.reopenCount}×</span>` : '0') : '—'}</td>
        <td>${s.bugs.length ? `<div class="ar-bug-list">${s.bugs.map(b => `<span class="ar-bug-item">${c.link(b.key)} ${b.severity ? sev(b.severity) : '<span class="muted">severity —</span>'} ${b.priority ? pri(b.priority) : ''} ${c.status(b.status, b.statusCategory)}${b.reopenCount ? ` <span class="ar-reopen">${b.reopenCount}×</span>` : ''}</span>`).join('')}</div>` : '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table></div>
    </section>`;
  }

  function drawWorklog(report, head, filters) {
    const statuses = statusList(report), colors = statusColors(statuses);
    const { summary: { stories, combos, totals }, performanceTotals } = worklogView(report, { people: state.assignees, statuses: state.statuses });
    const shown = sortWork(state.combo === null ? stories : stories.filter(r => r.comboKey === state.combo), state.wsort, state.wdir);
    const activeCombo = combos.find(c => c.key === state.combo) || null;
    const link = key => `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener">${esc(key)}</a>`;
    const th = (key, label, num) => {
      const on = state.wsort === key;
      return `<th scope="col" class="${num ? 'num' : ''}" aria-sort="${on ? (state.wdir === 'asc' ? 'ascending' : 'descending') : 'none'}"><button type="button" data-wsort="${key}">${esc(label)}<span aria-hidden="true">${on ? (state.wdir === 'asc' ? ' ▲' : ' ▼') : ''}</span></button></th>`;
    };
    const split = list => list.map(p => `<span class="ar-person"><strong>${esc(p.name)}</strong> ${fmtHours(p.hours)} h${p.share !== undefined ? ` <small>${p.share}%</small>` : ''}</span>`).join('');
    const bugCell = (all, team) => `<span title="${all} linked in total, ${team} for ${esc(TEAM_PREFIX)}${esc(state.team)}">${all} <small class="ar-muted-inline">/ ${team} team</small></span>`;
    const card = (label, value, note) => `<div class="ar-card"><span>${esc(label)}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ''}</div>`;
    state.root.innerHTML = `${head}${filters}</section>
      <section class="panel ar-main">
        <div class="ar-cards">
          ${card('Stories', totals.storyCount, `${totals.shared} shared · ${totals.solo} by one person · ${totals.none} with no worklogs`)}
          ${card('Logged', `${fmtHours(totals.logged)} h`, `${fmtHours(totals.storyHours)} h on stories + ${fmtHours(totals.subtaskHours)} h on subtasks`)}
          ${card('Dev Time', `${fmtHours(totals.devTime)} h`, `${totals.ofDev === null ? 'no estimates' : `logged is ${totals.ofDev}% of it`}${totals.missingDev ? ` · ${totals.missingDev} without an estimate` : ''}`)}
          ${card(`${TEAM_PREFIX}${state.team} people logging`, totals.people, `${totals.outsideHours ? `${fmtHours(totals.outsideHours)} h by ${plural(totals.outsidePeople, 'person', 'people')} outside the team not counted` : 'nobody outside the team logged here'}`)}
          ${card('Linked bugs', totals.bugsTotal, `${totals.bugsTeam} for ${esc(TEAM_PREFIX)}${esc(state.team)} · ${totals.bugsTotal - totals.bugsTeam} other teams or unreadable`)}
          ${(() => { const r = worklogReopens(stories, report); return card('Reopens', `${r.stories} story · ${r.bugs} bug`, `${plural(r.reopenedStories, 'story', 'stories')} and ${plural(r.reopenedBugs, 'bug', 'bugs')} for ${esc(TEAM_PREFIX)}${esc(state.team)} reopened`); })()}
        </div>
        ${barChart({ id: 'ar-chart-team', title: 'Hours by team member', stacked: true,
          note: `Hours each ${esc(TEAM_PREFIX)}${esc(state.team)} person logged, on stories they worked on alone and on stories they shared with teammates. <strong>Click a name</strong> to see their stories, reopens and bugs by severity.`,
          rows: personHours(stories).map(p => ({ label: p.name, values: [p.solo, p.shared], note: `<span title="Stories this person logged on">${plural(p.stories, 'story', 'stories')}</span>`,
            pick: { attr: 'data-wl-person', value: p.id, on: state.wlPerson === p.id, title: `Show ${p.name}'s stories, reopens and bugs` } })),
          series: [{ name: 'Alone', slot: 1 }, { name: 'With teammates', slot: 3 }], empty: 'Nobody from the team has logged work on these stories.' })}
        ${personPanel(stories, report)}
        <h3>Who worked together</h3>
        <div class="ar-legend" aria-label="Status colors">${statuses.filter(s => stories.some(r => (r.story.status || '') === s.name)).map(s => `<span><i class="ar-swatch" style="background:${esc(colors[s.name])}" aria-hidden="true"></i>${esc(s.name || 'No status')}</span>`).join('')}</div>
        ${combos.length ? `<div class="ar-scroll"><table class="ar-table ar-collaboration" aria-label="Collaboration" data-cups>
          <thead><tr><th scope="col">People</th><th scope="col" class="num">Story Count</th><th scope="col" class="num">Total Dev Time (h)</th><th scope="col" class="num">Logged Work (h)</th><th scope="col">Split</th><th scope="col" class="num">Linked Bugs</th><th scope="col" class="num">Story Reopens</th><th scope="col" class="num">Bug Reopens</th><th scope="col" class="ar-dist-col">Status Distribution</th></tr></thead>
          <tbody>${combos.map(c => `<tr class="${c.key === state.combo ? 'is-selected' : ''}"${c.size ? '' : ' data-no-cup'}>
            <th scope="row"><button type="button" class="ar-name" data-combo="${esc(c.key)}" aria-pressed="${c.key === state.combo}">${esc(c.name)}</button>${c.size > 1 ? ' <span class="ar-badge ar-badge-relate">together</span>' : ''}</th>
            <td class="num">${c.storyCount}</td><td class="num">${fmtHours(c.devTime)}${c.missingDev ? ` <small class="ar-missing">+${c.missingDev}?</small>` : ''}</td>
            <td class="num">${fmtHours(c.logged)}</td>
            <td>${c.split.length > 1 ? `<div class="ar-split"><div class="ar-split-bar" aria-hidden="true">${c.split.map((p, i) => `<span style="flex-grow:${p.hours || 0.0001};background:var(--ar-s${i % 3 + 1})"></span>`).join('')}</div>${split(c.split)}</div>` : ''}</td>
            <td class="num">${bugCell(c.bugsTotal, c.bugsTeam)}</td><td class="num">${c.storyReopens}</td><td class="num">${c.bugReopens}</td><td>${bar(c.statuses, c.storyCount, colors, c.name)}</td></tr>`).join('')}</tbody>
          <tfoot><tr><th scope="row">Total</th><td class="num">${totals.storyCount}</td><td class="num">${fmtHours(totals.devTime)}${totals.missingDev ? ` <small class="ar-missing">+${totals.missingDev}?</small>` : ''}</td><td class="num">${fmtHours(totals.logged)}</td><td></td><td class="num">${bugCell(totals.bugsTotal, totals.bugsTeam)}</td><td class="num">${performanceTotals.reopens}</td><td class="num">${bugReopenCell(performanceTotals, totals.bugsTeam)}</td><td>${bar(performanceTotals.statuses, totals.storyCount, colors, 'All contributors')}</td></tr></tfoot></table></div>` : '<p class="ar-muted">No stories match these filters.</p>'}
      </section>
      <section class="panel">
        <div class="ar-tree-head"><h3>${activeCombo ? `Stories: ${esc(activeCombo.name)}` : 'Changes, stories and bugs'}</h3><span>${activeCombo ? '<button type="button" data-combo-clear>Show all stories</button>' : ''}</span></div>
        ${storyTree(() => wlTreeTable(shown, report))}
      </section>`;
  }

  /** "Last 3 baskets": the whole period as one report (each Story once), or, with Compare baskets, team totals per
   *  basket and one metric per person per basket. */
  function drawPeriod(payload, head) {
    const { baskets, total, people: everyone, repeated } = basketColumns(payload);
    const compare = state.periodView === 'compare';
    const views = `<div class="ar-modes" role="group" aria-label="Period view"><button type="button" data-period-view="whole" aria-pressed="${!compare}">Whole period</button><button type="button" data-period-view="compare" aria-pressed="${compare}">Compare baskets</button></div>`;
    const rules = `The same rules as one basket’s report: each Story’s current Assignee, with the hours they logged on it and on their subtasks.${repeated > 0 ? ` ${plural(repeated, 'story is', 'stories are')} in more than one basket and ${repeated === 1 ? 'counts' : 'count'} once${compare ? ' in Total' : ''}, as in its latest basket.` : ''} Public holidays are not taken into account.`;
    if (!compare) {
      const colors = statusColors(payload.statuses || []);
      const sorted = sortRows(total.rows, state.sort, state.dir), totals = total.totals;
      const th = (key, label, num) => {
        const on = state.sort === key;
        return `<th scope="col" class="${num ? 'num' : ''}" aria-sort="${on ? (state.dir === 'asc' ? 'ascending' : 'descending') : 'none'}"><button type="button" data-sort="${key}">${esc(label)}<span aria-hidden="true">${on ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ''}</span></button></th>`;
      };
      state.root.innerHTML = `${head}
        <div class="ar-filters">${views}</div>
        ${(payload.warnings || []).map(w => `<p class="ar-warning">${esc(w)}</p>`).join('')}
        </section>
        ${total.rows.length ? peopleOverview(total.rows, totals, sorted, Object.assign({}, ...(payload.baskets || []).map(b => b.bugs || {})), colors) : ''}
        <section class="panel ar-main">
          ${total.rows.length ? `<div class="ar-scroll"><table class="ar-table" aria-label="Assignee performance over the whole period" data-cups data-avg>
          <thead><tr>${th('name', 'Assignee')}${th('storyCount', 'Story Count', 1)}${th('devTime', 'Total Dev Time (h)', 1)}${th('logged', 'Logged Work (h)', 1)}${th('bugs', 'Linked Bugs', 1)}${th('reopens', 'Story Reopens', 1)}${th('bugReopens', 'Bug Reopens', 1)}<th scope="col" class="ar-dist-col">Status Distribution</th></tr></thead>
          <tbody>${sorted.map(r => `<tr${r.id === UNASSIGNED ? ' data-no-cup' : ''}><th scope="row">${esc(r.name)}</th>${PERIOD_METRICS.map(m => `<td class="num">${m.cell(r)}</td>`).join('')}<td>${bar(r.statuses, r.storyCount, colors, r.name)}</td></tr>`).join('')}</tbody>
          <tfoot><tr><th scope="row">Total</th>${PERIOD_METRICS.map(m => `<td class="num">${m.team(totals)}</td>`).join('')}<td>${bar(totals.statuses, totals.storyCount, colors, 'All assignees')}</td></tr></tfoot></table></div>`
            : '<p class="ar-muted">No stories in these baskets.</p>'}
          <p class="ar-muted">${rules}</p>
        </section>`;
      return;
    }
    const metric = PERIOD_METRICS.find(m => m.id === state.metric) || PERIOD_METRICS[0];
    const dates = new Map(((payload && payload.dates) || []).map(d => [d.basket, d]));
    const colHead = b => { const d = dates.get(b.basket); return `<th scope="col" class="num">${esc(b.basket)}${d ? `<small class="ar-col-dates">${esc(d.start)} to ${esc(d.end)}</small>` : ''}</th>`; };
    const heads = `${baskets.map(colHead).join('')}<th scope="col" class="num">Total</th>`;
    const rowsOf = baskets.map(b => new Map(b.summary.rows.map(r => [r.id, r])));
    const totalRows = new Map(total.rows.map(r => [r.id, r]));
    const empty = '<span class="ar-muted">—</span>';
    state.root.innerHTML = `${head}
      <div class="ar-filters">${views}</div>
      ${(payload.warnings || []).map(w => `<p class="ar-warning">${esc(w)}</p>`).join('')}
      </section>
      <section class="panel ar-main">
        <h3>${esc(TEAM_PREFIX)}${esc(state.team)} per basket</h3>
        <div class="ar-scroll"><table class="ar-table ar-period" aria-label="Team totals per basket">
          <thead><tr><th scope="col">Metric</th>${heads}</tr></thead>
          <tbody>${PERIOD_METRICS.map(m => `<tr><th scope="row">${esc(m.label)}</th>${baskets.map(b => `<td class="num">${b.missing ? empty : m.team(b.summary.totals)}</td>`).join('')}<td class="num"><strong>${m.team(total.totals)}</strong></td></tr>`).join('')}
            <tr><th scope="row">People</th>${baskets.map(b => `<td class="num">${b.missing ? empty : b.summary.rows.filter(r => r.id !== UNASSIGNED).length}</td>`).join('')}<td class="num"><strong>${total.rows.filter(r => r.id !== UNASSIGNED).length}</strong></td></tr></tbody>
        </table></div>
        <p class="ar-muted">${rules}</p>
      </section>
      <section class="panel ar-main">
        <div class="ar-tree-head"><h3>Per person</h3><div class="ar-modes" role="group" aria-label="Metric">${PERIOD_METRICS.map(m => `<button type="button" data-metric="${m.id}" aria-pressed="${m.id === metric.id}">${esc(m.label)}</button>`).join('')}</div></div>
        ${everyone.length ? `<div class="ar-scroll"><table class="ar-table ar-period" aria-label="${esc(metric.label)} per person and basket" data-cups="${['bugs', 'reopens', 'bugReopens'].includes(metric.id) ? 'min' : 'max'}" data-avg="${['bugs', 'reopens', 'bugReopens'].includes(metric.id) ? 'min' : 'max'}">
          <thead><tr><th scope="col">Assignee</th>${heads}</tr></thead>
          <tbody>${everyone.map(p => `<tr${p.id === UNASSIGNED ? ' data-no-cup' : ''}><th scope="row">${esc(p.name)}</th>${rowsOf.map(rows => { const r = rows.get(p.id); return `<td class="num">${r ? metric.cell(r) : empty}</td>`; }).join('')}<td class="num"><strong>${totalRows.get(p.id) ? metric.cell(totalRows.get(p.id)) : empty}</strong></td></tr>`).join('')}</tbody>
          <tfoot><tr><th scope="row">Total</th>${baskets.map(b => `<td class="num">${b.missing ? empty : metric.team(b.summary.totals)}</td>`).join('')}<td class="num">${metric.team(total.totals)}</td></tr></tfoot>
        </table></div>` : '<p class="ar-muted">No stories in these baskets.</p>'}
      </section>`;
  }

  /** Indexes of the best values (every tie). 'max': the highest, none when it is not above 0. 'min' (fewer is better):
   *  the lowest, none when every value is the same. null values are skipped. */
  function championIndexes(values, mode = 'max') {
    const known = values.filter(v => typeof v === 'number' && Number.isFinite(v));
    if (!known.length) return [];
    const best = mode === 'min' ? Math.min(...known) : Math.max(...known);
    if (mode === 'min' ? best === Math.max(...known) : !(best > 0)) return [];
    return values.map((v, i) => (v === best ? i : -1)).filter(i => i >= 0);
  }

  /** The mean of the known values, or null when there are none. */
  function teamAverage(values) {
    const known = values.filter(v => typeof v === 'number' && Number.isFinite(v));
    return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
  }
  /** How far a value is from the team average: 'even' within 5% (black), 'good' more than 5% on the better side
   *  (green), 'warn' up to 20% on the worse side (orange), 'bad' beyond 20% (red). better: 'min' when fewer is
   *  better (bugs, reopens), 'max' when more is better. '' when either number is unknown. */
  function averageTone(value, average, better = 'min') {
    if (typeof value !== 'number' || !Number.isFinite(value) || typeof average !== 'number' || !Number.isFinite(average)) return '';
    const diff = average ? Math.round((value - average) / Math.abs(average) * 1e6) / 1e4 : value === 0 ? 0 : Math.sign(value) * Infinity;
    const worse = better === 'max' ? -diff : diff;
    if (Math.abs(diff) <= 5) return 'even';
    if (worse < 0) return 'good';
    return worse <= 20 ? 'warn' : 'bad';
  }
  // Champion badges, drawn in SVG so they look the same on every system (the 🏆 emoji did not): a gold trophy for
  // the highest value, a green shield with a check for the lowest where fewer is better (bugs, reopens).
  const CHAMPION_ICONS = {
    max: `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path class="ar-cup-handle" d="M7 5.5H5a1.5 1.5 0 0 0-1.5 1.5v.5A4 4 0 0 0 7.2 11.5M17 5.5h2a1.5 1.5 0 0 1 1.5 1.5v.5a4 4 0 0 1-3.7 4"/>
      <path class="ar-cup-body" d="M6.5 3h11v6a5.5 5.5 0 0 1-11 0z"/>
      <path class="ar-cup-foot" d="M10.6 14.2h2.8v3h-2.8zM7.5 17.5h9a1 1 0 0 1 1 1V21h-11v-2.5a1 1 0 0 1 1-1z"/>
      <path class="ar-cup-shine" d="M9.3 5.2v3.3"/>
    </svg>`,
    min: `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path class="ar-shield" d="M12 2.5 4.5 5.4v5.7c0 4.6 3.1 8.5 7.5 10.4 4.4-1.9 7.5-5.8 7.5-10.4V5.4z"/>
      <path class="ar-shield-check" d="m8.6 12.1 2.4 2.4 4.4-4.8"/>
    </svg>`,
  };
  /** A champion badge beside the best number in each numeric column of the people tables (data-cups), on every tied
   *  row: the highest (trophy), except Linked Bugs and reopen columns (and tables marked data-cups="min"), where the
   *  lowest wins (shield). The cell's first number counts ("56 +1?" is 56, "3 / 3 team" is 3); rows marked
   *  data-no-cup (Unassigned, No worklogs) and the Total row are left out. */
  function markChampions(root) {
    for (const table of root.querySelectorAll('table[data-cups]')) {
      const rows = [...table.tBodies[0]?.rows || []].filter(r => !r.hasAttribute('data-no-cup'));
      const width = Math.max(0, ...rows.map(r => r.cells.length)), heads = table.tHead ? [...table.tHead.rows[0].cells] : [];
      for (let col = 0; col < width; col++) {
        const mode = table.dataset.cups === 'min' || /linked bugs|reopens/i.test((heads[col] && heads[col].textContent) || '') ? 'min' : 'max';
        const cells = rows.map(r => r.cells[col]).filter(c => c && c.classList.contains('num'));
        if (cells.length < 2) continue;
        const values = cells.map(c => { const m = c.textContent.trim().match(/^-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; });
        const label = mode === 'min' ? 'Lowest in this column (fewer is better)' : 'Highest in this column';
        for (const i of championIndexes(values, mode)) cells[i].insertAdjacentHTML('afterbegin', `<span class="ar-cup is-${mode}" role="img" title="${label}" aria-label="${label}">${CHAMPION_ICONS[mode]}</span>`);
      }
    }
  }
  /** In the people tables (data-avg): a Team average row under Total, and each person's number colored by
   *  averageTone against its column's average. Fewer is better in Linked Bugs and reopen columns (and tables marked
   *  data-avg="min"), more is better elsewhere. Same cells as markChampions: the first number, without Unassigned. */
  function markAverages(root) {
    const fmt = v => String(Math.round(v * 10) / 10);
    for (const table of root.querySelectorAll('table[data-avg]')) {
      const rows = [...table.tBodies[0]?.rows || []].filter(r => !r.hasAttribute('data-no-cup'));
      const width = Math.max(0, ...rows.map(r => r.cells.length)), heads = table.tHead ? [...table.tHead.rows[0].cells] : [];
      if (!rows.length || !table.tFoot) continue;
      const averages = [];
      for (let col = 1; col < width; col++) {
        const better = table.dataset.avg === 'min' || /linked bugs|reopens/i.test((heads[col] && heads[col].textContent) || '') ? 'min' : 'max';
        const cells = rows.map(r => r.cells[col]).filter(c => c && c.classList.contains('num'));
        if (!cells.length) continue;
        const values = cells.map(c => { const m = c.textContent.trim().match(/^-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; });
        const average = teamAverage(values);
        if (average === null) continue;
        averages[col] = average;
        cells.forEach((c, i) => {
          const tone = averageTone(values[i], average, better);
          if (!tone) return;
          if (tone !== 'even') c.classList.add(`ar-avg-${tone}`);
          const diff = average ? Math.round(Math.abs(values[i] - average) / Math.abs(average) * 100) : null;
          const words = `Team average ${fmt(average)}${diff ? ` · ${diff}% ${values[i] > average ? 'above' : 'below'}` : ''}`;
          c.title = c.title ? `${c.title} · ${words}` : words;
        });
      }
      const cells = Array.from({ length: width - 1 }, (_, i) => (averages[i + 1] === undefined ? '<td></td>' : `<td class="num">${fmt(averages[i + 1])}</td>`));
      table.tFoot.insertAdjacentHTML('beforeend', `<tr class="ar-avg-row"><th scope="row" title="Per person, Unassigned left out">Team average</th>${cells.join('')}</tr>`);
    }
  }

  // ---- Export: a zip with one PDF per person, each a picture of their details as drawn on this page --------

  const EXPORT_LIBS = [['htmlToImage', 'vendor/html-to-image.js'], ['jspdf', 'vendor/jspdf.umd.min.js'], ['JSZip', 'vendor/jszip.min.js']];
  /** The capture, PDF and zip libraries, loaded only the first time an export runs. */
  function loadExportLibs() {
    return Promise.all(EXPORT_LIBS.map(([name, src]) => window[name] ? null : new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src; script.onload = resolve; script.onerror = () => reject(new Error(`${src} could not be loaded.`));
      document.head.append(script);
    })));
  }
  /** A file name for a person's PDF: their name without characters Windows refuses, unique within the zip. */
  function pdfName(name, used) {
    const base = (String(name || 'Unknown').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Unknown').slice(0, 80);
    let file = `${base}.pdf`;
    for (let n = 2; used.has(file.toLowerCase()); n++) file = `${base} (${n}).pdf`;
    used.add(file.toLowerCase());
    return file;
  }
  /** Fit a w×h px picture on PDF pages w px wide (in pt). One page when it fits the PDF limit, else pages cut at that height. */
  function pdfPages(width, height, maxPage = 14000) {
    const pt = 0.75, pageW = width * pt, total = height * pt;
    const count = Math.max(1, Math.ceil(total / maxPage));
    return Array.from({ length: count }, (_, i) => ({ width: pageW, height: Math.min(maxPage, total - i * maxPage), offset: i * maxPage, total }));
  }

  async function exportPdfs() {
    const report = current();
    if (!report || state.exporting) return;
    const people = sortRows(summarize(report, { assignees: state.assignees, statuses: state.statuses }).rows, state.sort, state.dir).filter(r => r.id !== UNASSIGNED);
    if (!people.length) return say('Nobody to export with these filters.');
    const before = state.selected, scrollY = window.scrollY;
    try {
      state.exporting = 'Preparing…'; draw();
      await loadExportLibs();
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      const zip = new window.JSZip(), used = new Set(), background = getComputedStyle(document.body).backgroundColor || '#fff';
      for (const [i, row] of people.entries()) {
        state.exporting = `Exporting ${i + 1} of ${people.length}…`;
        state.selected = row.id; draw();
        const panel = state.root.querySelector('.ar-detail');
        if (!panel) continue;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        // The copy keeps the panel's on-screen size, without its outer margin (which would push it off the picture).
        const box = panel.getBoundingClientRect();
        const canvas = await window.htmlToImage.toCanvas(panel, { pixelRatio: 2, backgroundColor: background, cacheBust: false,
          width: Math.ceil(box.width), height: Math.ceil(panel.scrollHeight),
          style: { margin: '0', width: `${Math.ceil(box.width)}px`, maxWidth: 'none', transform: 'none' },
          filter: node => !(node.dataset && (node.dataset.act === 'close-detail' || node.dataset.wlAll || node.dataset.wlFilter)) });
        const pages = pdfPages(canvas.width / 2, canvas.height / 2);
        // jsPDF turns a page to match its orientation, so a wide page must say landscape.
        const turn = page => (page.width > page.height ? 'landscape' : 'portrait');
        const pdf = new window.jspdf.jsPDF({ unit: 'pt', orientation: turn(pages[0]), format: [pages[0].width, pages[0].height], compress: true });
        pdf.setProperties({ title: `${row.name} · ${TEAM_PREFIX}${state.team} · Basket ${state.basket}`, creator: 'PI Planner' });
        const image = canvas.toDataURL('image/png');
        pages.forEach((page, n) => {
          if (n) pdf.addPage([page.width, page.height], turn(page));
          pdf.addImage(image, 'PNG', 0, -page.offset, page.width, page.total, undefined, 'FAST');
        });
        zip.file(pdfName(row.name, used), pdf.output('arraybuffer'));
      }
      state.exporting = 'Zipping…'; draw();
      const blob = await zip.generateAsync({ type: 'blob' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob); link.download = `Assignee report ${TEAM_PREFIX}${state.team} basket ${state.basket}.zip`;
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      say(`Exported ${plural(people.length, 'person’s report', 'people’s reports')} as PDFs in one zip.`);
    } catch (error) {
      say('The PDFs could not be made: ' + (error && error.message || error));
    } finally {
      state.exporting = ''; state.selected = before; draw(); window.scrollTo(0, scrollY);
    }
  }

  function draw() {
    if (!state.root) return;
    PIPlannerStoryHierarchy.clearLayouts?.(state.root);
    deferredSections.clear();
    drawView();
    if (state.root) { markAverages(state.root); markChampions(state.root); PIPlannerStoryHierarchy.syncLayouts?.(); }
  }

  function drawView() {
    if (!state.root) return;
    closeWlMenu();
    const report = current(), period = state.period === 'baskets';
    const head = `<section class="panel ar-head"><div class="ar-title"><div><h2>Assignee Performance</h2></div>
      <div class="ar-head-actions"><div class="ar-modes" role="group" aria-label="Period"><button type="button" data-period="basket" aria-pressed="${!period}">This basket</button><button type="button" data-period="baskets" aria-pressed="${period}">Last 3 baskets</button></div>
      ${period ? '' : `<div class="ar-modes" role="group" aria-label="Report mode"><button type="button" data-mode="people" aria-pressed="${state.mode !== 'worklog'}">By assignee</button><button type="button" data-mode="worklog" aria-pressed="${state.mode === 'worklog'}">Worklog mode</button></div>`}
      ${!period && state.mode !== 'worklog' && report ? `<button type="button" data-act="export-pdfs"${state.exporting ? ' disabled' : ''} title="One PDF per person, as their details look on this page">${state.exporting ? esc(state.exporting) : '↓ Export PDFs (zip)'}</button>` : ''}
      <button type="button" class="primary" data-act="load"${state.loading ? ' disabled' : ''}>${state.loading ? 'Loading…' : report ? '↻ Reload from Jira' : 'Load from Jira'}</button></div></div>`;
    if (!report) {
      const wait = period ? 'Reading four baskets of stories, worklogs and linked bugs from Jira. This can take a few minutes…' : 'Reading stories, worklogs and linked bugs from Jira…';
      state.root.innerHTML = `${head}${state.error ? `<p class="ar-error" role="alert">${esc(state.error)}</p>` : `<p class="ar-muted">${state.loading ? wait : period ? 'Load the report to read the last 3 baskets and this one from Jira.' : 'Load the report to read this basket’s stories from Jira.'}</p>`}</section>`;
      return;
    }
    if (period) return drawPeriod(report, head);
    const statuses = statusList(report), colors = statusColors(statuses), worklog = state.mode === 'worklog', everyone = worklog ? worklogPeople(report) : people(report);
    const filters = `
      <div class="ar-filters">
        ${picker('assignees', worklog ? 'People' : 'Assignees', everyone.map(p => ({ value: p.id, label: p.name, count: p.count })), state.assignees)}
        ${picker('statuses', 'Statuses', statuses.map(s => ({ value: s.name, label: s.name || 'No status', count: s.count, color: colors[s.name] })), state.statuses)}
        ${state.assignees || state.statuses ? '<button type="button" data-act="clear">Clear filters</button>' : ''}
      </div>
      ${(report.warnings || []).map(w => `<p class="ar-warning">${esc(w)}</p>`).join('')}
      ${report.excludedBugs && !worklog ? `<p class="ar-muted">${plural(report.excludedBugs, 'linked bug belongs', 'linked bugs belong')} only to other teams and ${report.excludedBugs === 1 ? 'is' : 'are'} not counted.</p>` : ''}`;
    if (worklog) return drawWorklog(report, head, filters);
    const { rows, totals } = summarize(report, { assignees: state.assignees, statuses: state.statuses });
    const sorted = sortRows(rows, state.sort, state.dir);
    const selected = rows.find(r => r.id === state.selected) || null;
    const th = (key, label, num) => {
      const on = state.sort === key;
      return `<th scope="col" class="${num ? 'num' : ''}" aria-sort="${on ? (state.dir === 'asc' ? 'ascending' : 'descending') : 'none'}"><button type="button" data-sort="${key}">${esc(label)}<span aria-hidden="true">${on ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ''}</span></button></th>`;
    };
    const shown = statuses.filter(s => s.count > 0);

    const visibleStoryKeys = new Set(rows.flatMap(person => person.stories.map(s => s.key)));
    state.root.innerHTML = `${head}${filters}
      </section>
      ${rows.length ? peopleOverview(rows, totals, sorted, report.bugs, colors) : ''}
      <section class="panel ar-main">
        <div class="ar-legend" aria-label="Status colors">${shown.map(s => `<span><i class="ar-swatch" style="background:${esc(colors[s.name])}" aria-hidden="true"></i>${esc(s.name || 'No status')}</span>`).join('')}</div>
        ${rows.length ? `<div class="ar-scroll"><table class="ar-table" aria-label="Assignee performance" data-cups data-avg>
        <thead><tr>${th('name', 'Assignee')}${th('storyCount', 'Story Count', 1)}${th('devTime', 'Total Dev Time (h)', 1)}${th('logged', 'Logged Work (h)', 1)}${th('bugs', 'Linked Bugs', 1)}${th('reopens', 'Story Reopens', 1)}${th('bugReopens', 'Bug Reopens', 1)}<th scope="col" class="ar-dist-col">Status Distribution</th></tr></thead>
        <tbody>${sorted.map(r => `<tr class="${r.id === state.selected ? 'is-selected' : ''}"${r.id === UNASSIGNED ? ' data-no-cup' : ''}>
          <th scope="row"><button type="button" class="ar-name" data-person="${esc(r.id)}" aria-expanded="${r.id === state.selected}">${esc(r.name)}</button></th>
          <td class="num">${r.storyCount}</td>
          <td class="num">${fmtHours(r.devTime)}${r.missingDev ? ` <small class="ar-missing" title="${plural(r.missingDev, 'story has', 'stories have')} no Dev Time">+${r.missingDev}?</small>` : ''}</td>
          <td class="num" title="${fmtHours(r.storyHours)} h on stories + ${fmtHours(r.subtaskHours)} h on their subtasks">${fmtHours(r.logged)}</td><td class="num">${r.bugs}</td>
          <td class="num" title="${esc(reopenText(r))}">${r.reopenUnknown === r.storyCount ? '—' : r.reopens}</td>
          <td class="num" title="${esc(bugReopenText(r) || 'No linked bugs')}">${bugReopenCell(r, r.bugs)}</td>
          <td>${bar(r.statuses, r.storyCount, colors, r.name)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><th scope="row">Total</th><td class="num">${totals.storyCount}</td><td class="num">${fmtHours(totals.devTime)}${totals.missingDev ? ` <small class="ar-missing" title="${plural(totals.missingDev, 'story has', 'stories have')} no Dev Time">+${totals.missingDev}?</small>` : ''}</td>
          <td class="num" title="${fmtHours(totals.storyHours)} h on stories + ${fmtHours(totals.subtaskHours)} h on their subtasks">${fmtHours(totals.logged)}</td><td class="num" title="Each bug once; a bug linked to two people's stories counts for each of them above">${totals.uniqueBugs}</td>
          <td class="num" title="${esc(reopenText(totals))}">${totals.reopenUnknown === totals.storyCount ? '—' : totals.reopens}</td>
          <td class="num" title="${esc(bugReopenText(totals) || 'No linked bugs')}">${bugReopenCell(totals, totals.uniqueBugs)}</td>
          <td>${bar(totals.statuses, totals.storyCount, colors, 'All assignees')}</td></tr></tfoot></table></div>`
          : '<p class="ar-muted">No stories match these filters.</p>'}
      </section>
      ${selected ? detail(selected, report, colors) : `<section class="panel">
        <div class="ar-tree-head"><h3>Changes, stories and bugs</h3></div>
        ${storyTree(() => wlTreeTable(worklogView(report, { statuses: state.statuses }).summary.stories.filter(r => visibleStoryKeys.has(r.story.key)), report))}
      </section>`}`;
  }

  async function load() {
    const ticket = ++state.request, key = scopeKey();
    state.loading = true; state.error = ''; draw();
    try {
      const report = await api('/api/jira/report', { team: state.team, basket: state.basket, ...(state.period === 'baskets' ? { period: 'baskets' } : {}) });
      if (ticket !== state.request) return;
      state.cache.set(key, report);
      if (report.message && state.root) say(report.message);
    } catch (error) {
      if (ticket !== state.request) return;
      state.error = error.message || 'The report could not be loaded.';
    } finally {
      if (ticket === state.request) { state.loading = false; draw(); }
    }
  }

  function toggle(kind, value, on) {
    const options = kind === 'assignees' ? (state.mode === 'worklog' ? worklogPeople(current()) : people(current())).map(p => p.id) : statusList(current()).map(s => s.name);
    const set = state[kind] === null ? new Set(options) : new Set(state[kind]);
    if (on) set.add(value); else set.delete(value);
    state[kind] = set.size === options.length ? null : set;
  }

  function openPicker() { return state.root.querySelector('details.ar-pick[open]')?.dataset.pick || ''; }
  function redraw(keepOpen) {
    draw();
    const kept = keepOpen && state.root.querySelector(`details[data-pick="${keepOpen}"]`);
    if (!kept) return;
    // A picker reopened after a redraw skips its open animation until the user closes it.
    kept.classList.add('is-kept-open');
    kept.addEventListener('toggle', () => { if (!kept.open) kept.classList.remove('is-kept-open'); });
    kept.setAttribute('open', '');
  }

  function bindOnce() {
    PIPlannerStoryHierarchy.bindGroups(state.root,{
      attribute:'data-wl-toggle',
      change:(ids,open)=>{for(const id of ids)open?state.wlCollapsed.delete(id):state.wlCollapsed.add(id);},
      redraw:draw
    });
    globalEvents?.abort();
    globalEvents = new AbortController();
    const signal = globalEvents.signal;
    state.root.addEventListener('toggle', event => {
      const section = event.target, id = section.dataset?.reportSection;
      if (!id) return;
      if (!state.exporting) {
        if (section.open) openSections.add(sectionKey(id)); else openSections.delete(sectionKey(id));
      }
      const body = section.querySelector('[data-report-section-body]');
      if (section.open && body && !body.hasAttribute('data-ready')) {
        const render = deferredSections.get(id);
        if (!render) return;
        body.innerHTML = render(); body.setAttribute('data-ready', '');
        PIPlannerStoryHierarchy.syncLayouts?.();
      }
    }, { capture: true, signal });

    state.root.addEventListener('click', event => {
      const target = event.target.closest('button');
      if (!target || !state.root.contains(target)) return;
      if (target.dataset.act === 'load') return load();
      if (target.dataset.act === 'export-pdfs') return exportPdfs();
      if (target.dataset.period) {
        if (state.period === target.dataset.period) return;
        state.period = target.dataset.period; state.error = ''; state.request++; state.loading = false;
        try { localStorage.setItem(PERIOD_KEY, state.period); } catch { /* not remembered */ }
        draw();
        if (!current() && state.team && /^\d+$/.test(state.basket)) load();
        return state.root.querySelector(`[data-period="${state.period}"]`)?.focus();
      }
      if (target.dataset.periodView) { state.periodView = target.dataset.periodView; draw(); return state.root.querySelector(`[data-period-view="${state.periodView}"]`)?.focus(); }
      if (target.dataset.segment) {
        state.segment = target.dataset.segment;
        try { localStorage.setItem(SEGMENT_KEY, state.segment); } catch { /* not remembered */ }
        draw(); return state.root.querySelector(`[data-segment="${state.segment}"]`)?.focus();
      }
      if (target.dataset.metric) { state.metric = target.dataset.metric; draw(); return state.root.querySelector(`[data-metric="${state.metric}"]`)?.focus(); }
      if (target.dataset.mode) {
        if (state.mode === target.dataset.mode) return;
        state.mode = target.dataset.mode; state.assignees = null; state.combo = null; state.wlPerson = null; draw();
        return state.root.querySelector(`[data-mode="${state.mode}"]`)?.focus();
      }
      if (target.dataset.combo !== undefined) {
        state.combo = state.combo === target.dataset.combo ? null : target.dataset.combo; draw();
        return state.root.querySelector(`[data-combo="${CSS.escape(target.dataset.combo)}"]`)?.focus();
      }
      if (target.hasAttribute('data-combo-clear')) { state.combo = null; return draw(); }
      if (target.dataset.wlPerson !== undefined) {
        state.wlPerson = state.wlPerson === target.dataset.wlPerson ? null : target.dataset.wlPerson; draw();
        return (state.wlPerson !== null ? state.root.querySelector('#ar-person-title') : state.root.querySelector(`[data-wl-person="${CSS.escape(target.dataset.wlPerson)}"]`))?.focus();
      }
      if (target.hasAttribute('data-wl-person-close')) {
        const id = state.wlPerson; state.wlPerson = null; draw();
        return state.root.querySelector(`[data-wl-person="${CSS.escape(id ?? '')}"]`)?.focus();
      }
      if (target.dataset.wlToggle !== undefined) {
        const redraw=()=>{
        const path = PIPlannerStoryHierarchy.trailOf(target.dataset.wlToggle)?.[0] || target.dataset.wlToggle;
        if (state.wlCollapsed.has(path)) state.wlCollapsed.delete(path); else state.wlCollapsed.add(path);
        draw();
        };
        if(PIPlannerStoryHierarchy.transition)return PIPlannerStoryHierarchy.transition(target,redraw);
        redraw();
        return state.root.querySelector(`[data-wl-toggle="${CSS.escape(target.dataset.wlToggle)}"]`)?.focus();
      }
      if (target.dataset.wlFilter) {
        event.stopPropagation();
        const same = wlMenu && wlMenu.dataset.for === target.dataset.wlFilter;
        closeWlMenu();
        if (!same) openWlMenu(target, state.wlRows, current());
        return;
      }
      if (target.hasAttribute('data-wl-filter-clear')) { state.wlFilters.clear(); return draw(); }
      if (target.dataset.wlAll) {
        const filters = [...state.wlFilters].map(([column, f]) => ({ column, ...f }));
        const entries = filterWorklogRows(state.wlRows, current(), filters, state.wlSort);
        state.wlCollapsed = stepWorklogTree(entries, state.wlCollapsed, target.dataset.wlAll === 'open');
        draw();
        return state.root.querySelector(`[data-wl-all="${target.dataset.wlAll}"]`)?.focus();
      }
      if (target.dataset.wsort) {
        const key = target.dataset.wsort;
        state.wdir = state.wsort === key ? (state.wdir === 'asc' ? 'desc' : 'asc') : key === 'key' ? 'asc' : 'desc';
        state.wsort = key; draw();
        return state.root.querySelector(`[data-wsort="${key}"]`)?.focus();
      }
      if (target.dataset.act === 'clear') { state.assignees = state.statuses = null; state.combo = null; return draw(); }
      if (target.dataset.act === 'close-detail') { const id = state.selected; state.selected = null; draw(); state.root.querySelector(`[data-person="${CSS.escape(id ?? '')}"]`)?.focus(); return; }
      if (target.dataset.sort) {
        const key = target.dataset.sort;
        state.dir = state.sort === key ? (state.dir === 'asc' ? 'desc' : 'asc') : key === 'name' ? 'asc' : 'desc';
        state.sort = key; draw();
        return state.root.querySelector(`[data-sort="${key}"]`)?.focus();
      }
      if (target.dataset.person !== undefined) {
        state.selected = state.selected === target.dataset.person ? null : target.dataset.person; draw();
        if (state.selected !== null) state.root.querySelector('#ar-detail-title')?.focus();
        return;
      }
      const kind = target.dataset.pickAll || target.dataset.pickNone;
      if (kind) { state[kind] = target.dataset.pickAll ? null : new Set(); redraw(kind); }
    });
    state.root.addEventListener('change', event => {
      const box = event.target.closest('[data-pick-item]');
      if (!box) return;
      toggle(box.dataset.pickItem, box.value, box.checked);
      redraw(box.dataset.pickItem);
      state.root.querySelector(`[data-pick-item="${box.dataset.pickItem}"][value="${CSS.escape(box.value)}"]`)?.focus();
    });
    // Hover or focus a bar segment for its breakdown.
    const show = event => {
      const seg = event.target.closest?.('.ar-seg');
      if (!seg) { state.tip.hidden = true; return; }
      state.tip.textContent = seg.dataset.tip; state.tip.hidden = false;
      const box = seg.getBoundingClientRect();
      state.tip.style.left = `${Math.max(8, Math.min(window.innerWidth - state.tip.offsetWidth - 8, box.left + box.width / 2 - state.tip.offsetWidth / 2))}px`;
      state.tip.style.top = `${Math.max(8, box.top - state.tip.offsetHeight - 6)}px`;
    };
    state.root.addEventListener('mouseover', show);
    state.root.addEventListener('mouseleave', () => { state.tip.hidden = true; });
    window.addEventListener('scroll', () => { if (state.tip) state.tip.hidden = true; }, { capture: true, signal });
    document.addEventListener('click', event => {
      if (wlMenu && !wlMenu.contains(event.target) && !event.target.closest?.('[data-wl-filter]')) closeWlMenu();
      const open = state.root?.querySelector('details.ar-pick[open]');
      if (open && !open.contains(event.target)) open.removeAttribute('open');
    }, { signal });
  }

  /** Show the report for a team and basket; loads from Jira the first time each pair is shown. */
  function mount(host, scope = {}) {
    if (!host) return;
    if (state.host !== host) {
      unmount();
      state.host = host;
      host.innerHTML = '<div class="ar"></div><div class="ar-tip" role="tooltip" hidden></div>';
      state.root = host.querySelector('.ar');
      state.tip = host.querySelector('.ar-tip');
      bindOnce();
    }
    const team = String(scope.team || ''), basket = String(scope.basket || '');
    if (team !== state.team || basket !== state.basket) {
      state.team = team; state.basket = basket; state.assignees = state.statuses = null; state.selected = null; state.error = ''; state.combo = null; state.wlFilters.clear(); state.wlSort = null; state.wlPerson = null;
      state.request++; state.loading = false;
    }
    draw();
    if (!current() && !state.loading && !state.error && team && /^\d+$/.test(basket)) load();
  }

  window.PIPlannerReport = { mount, unmount, summarize, segmentRows, personBugs, personBreakdown, tally, pdfName, pdfPages, championIndexes, teamAverage, averageTone, basketColumns, worklogReopens, niceMax, personHours, barChart, teamMember, filterWorklogRows, stepWorklogTree, wlChildren, wlValues, worklogTree, loggedOn, worklogSummary, workPeople, sortWork, storyChildren, linkTone, sortRows, statusColors, statusList, people, percent, fmtHours };
})();
