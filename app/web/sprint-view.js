/* Sprint tab: a guided sprint meeting for one sprint (a stage of the header's basket). Start the meeting, walk
 * five steps in order (Delayed, Next sprints, Issue types, Work log, Wrap-up), going through each step's real items
 * one by one (every delayed Story with its root cause, every next-sprint Story, every issue type, every person with
 * missing work logs with the root cause), then end it; meetings are kept per sprint (POST /api/sprint-meetings,
 * sprint_meetings.py). Without a meeting the steps can be browsed freely.
 * Delayed and Next sprints come from the planner's own Stories (the Delayed rule is storyDelay in
 * sprint-calendar.js, judged against the chosen sprint). Issue types and Work log are read live from Jira
 * (POST /api/jira/sprint, sprint_view.py): every worklog the team's people wrote during the sprint's dates.
 * Working days are the sprint's days without Thursdays and Fridays. Nothing is written to Jira.
 */
(() => {
  'use strict';
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const STEPS = [['delayed', 'Delayed'], ['next', 'Next sprints'], ['types', 'Issue types'], ['worklog', 'Work log'], ['wrapup', 'Wrap-up']];
  // What the meeting goes through at each step, item by item. A step is done when every item is; items that need a
  // root cause are done only once one is written.
  const REVIEW = {
    delayed: { noun: 'delayed Stories', action: 'Reviewed', cause: true, hint: 'Why is it late, and what is the new plan?' },
    next: { noun: 'Stories in the next sprint', action: 'Ready', cause: false },
    types: { noun: 'issue types', action: 'Reviewed', cause: false },
    worklog: { noun: 'people with missing work logs', action: 'Reviewed', cause: true, hint: 'Why were these days not logged?' },
  };
  const TAB_KEY = 'pi-planner:sprint-tab';
  const PERIOD_KEY = 'pi-planner:sprint-period';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // ---- Pure helpers (tested in tests/sprint-view.test.cjs) --------------------------------------

  /** 12 · 7.5 · 0.25 hours, without float noise. */
  function fmtHours(n) {
    const v = Number(n);
    return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '—';
  }
  function localDay(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
  const text = v => String(v ?? '').trim();
  const cancelled = story => /^(cancelled|canceled)$/i.test(text(story && story.Status));
  const closed = story => /^(closed|done|resolved|cancelled|canceled|rejected)$/i.test(text(story && story.Status));
  const devTime = story => {
    const v = text(story && story['Dev Time']);
    return v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
  };

  /** The calendar row of a stage as {stage, start, end, sprintDay, workingDays}, or {stage} when it has no dates. */
  function sprintOf(schedule, stage) {
    const row = (schedule || []).find(s => s && s.stage === stage && s.gregorianStart && s.gregorianEnd);
    return row ? { stage, start: row.gregorianStart, end: row.gregorianEnd, sprintDay: row.gregorianSprintDay || '', workingDays: row.workingDays ?? null } : { stage };
  }
  /** 'current' · 'finished' · 'upcoming', or '' without dates. */
  function phase(sprint, today = localDay()) {
    if (!sprint || !sprint.start) return '';
    return today < sprint.start ? 'upcoming' : today > (sprint.sprintDay || sprint.end) ? 'finished' : 'current';
  }
  /** The sprint to open first: the current one, else the next to start, else the first. */
  function defaultStage(stages, schedule, today = localDay()) {
    const known = stages.map(s => sprintOf(schedule, s)).filter(s => s.start);
    return (known.find(s => phase(s, today) === 'current') || known.find(s => s.start > today) || { stage: stages[0] || '' }).stage;
  }
  /** Working days between two dates: every day but Thursday and Friday. [{day, weekday, working}] */
  function sprintDays(start, end) {
    const out = [];
    if (!start || !end) return out;
    for (let d = new Date(`${start}T00:00:00Z`); d.toISOString().slice(0, 10) <= end && out.length < 63; d.setUTCDate(d.getUTCDate() + 1)) {
      const wd = d.getUTCDay();
      out.push({ day: d.toISOString().slice(0, 10), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][wd], working: wd !== 4 && wd !== 5 });
    }
    return out;
  }

  /** Delayed Stories for a sprint by the planner's Delayed rule, with the day they are judged on.
   *  `delay(story, sprint, today)` is storyDelay (sprint-calendar.js). Today is held inside the sprint's dates. */
  function delayedStories(stories, sprint, today = localDay(), delay = typeof storyDelay === 'function' ? storyDelay : null) {
    if (!delay || !sprint || !sprint.stage) return { asOf: '', rows: [] };
    let asOf = today;
    if (sprint.start && asOf < sprint.start) asOf = sprint.start;
    const last = sprint.sprintDay || sprint.end;
    if (last && asOf > last) asOf = last;
    const judged = { stage: sprint.stage, start: sprint.start || asOf, end: sprint.end };
    const rows = [];
    for (const story of stories || []) {
      if (cancelled(story)) continue;
      const result = delay(story, judged, asOf);
      if (result && result.delayed) rows.push({ story, reason: result.reason });
    }
    rows.sort((a, b) => text(a.story.Assignee).localeCompare(text(b.story.Assignee)) || text(a.story['Issue Key']).localeCompare(text(b.story['Issue Key']), 'en', { numeric: true }));
    return { asOf, rows };
  }

  /** Stories planned after a sprint, grouped by Dev Stage in stage order, then open Stories with no Dev Stage. */
  function nextSprintGroups(stories, stage, stages, schedule) {
    const later = (stages || []).filter(s => s > stage);
    const groups = later.map(s => ({ stage: s, sprint: sprintOf(schedule, s), stories: [] }));
    const byStage = new Map(groups.map(g => [g.stage, g]));
    const unplanned = { stage: '', sprint: null, stories: [] };
    for (const story of stories || []) {
      if (cancelled(story)) continue;
      const dev = text(story['Dev Stage']);
      if (byStage.has(dev)) byStage.get(dev).stories.push(story);
      else if (!dev && !closed(story)) unplanned.stories.push(story);
    }
    const sortKey = (a, b) => text(a['Issue Key']).localeCompare(text(b['Issue Key']), 'en', { numeric: true });
    for (const g of [...groups, unplanned]) {
      g.stories.sort(sortKey);
      g.devTime = Math.round(g.stories.reduce((a, s) => a + (devTime(s) ?? 0), 0) * 100) / 100;
      g.missingDev = g.stories.filter(s => devTime(s) === null).length;
    }
    return { groups, unplanned };
  }

  /** Compare shared current estimates with dated Jira work logs; subtask logs roll up once. */
  function sprintComparison(stories, stage, payload) {
    const planned = (stories || []).filter(s => !cancelled(s) && text(s['Dev Stage']) === stage);
    const keys = new Set(planned.map(s => text(s['Issue Key']))), hours = new Map();
    let otherHours = 0;
    for (const log of payload?.worklogs || []) {
      let key = log.issue;
      const seen = new Set();
      while (!keys.has(key) && payload?.issues?.[key]?.parent && !seen.has(key)) {
        seen.add(key); key = payload.issues[key].parent;
      }
      const h = Number(log.hours) || 0;
      if (keys.has(key)) hours.set(key, (hours.get(key) || 0) + h);
      else otherHours += h;
    }
    const rows = planned.map(story => ({story, planned: devTime(story),
      actual: payload ? hours.get(text(story['Issue Key'])) || 0 : null,
      done: payload?.issues?.[text(story['Issue Key'])]?.statusCategory === 'done' || closed(story)}));
    return {rows, planned: rows.reduce((n,r) => n + (r.planned ?? 0), 0),
      actual: payload ? rows.reduce((n,r) => n + r.actual, 0) : null,
      missing: rows.filter(r => r.planned === null).length, done: rows.filter(r => r.done).length,
      otherHours: payload ? otherHours : null};
  }
  function futureStages(stages, schedule, today = localDay()) {
    return stages.filter(stage => { const info = sprintOf(schedule, stage); return info.start && phase(info, today) === 'upcoming'; });
  }

  /** Issue types of the issues worked on in the sprint: issues, hours, share, and for sub-tasks their parents' types. */
  function typeDistribution(payload) {
    const issues = (payload && payload.issues) || {};
    const hoursOf = new Map(), whoOf = new Map();
    for (const log of (payload && payload.worklogs) || []) {
      if (!issues[log.issue]) continue;
      hoursOf.set(log.issue, (hoursOf.get(log.issue) || 0) + (Number(log.hours) || 0));
      if (!whoOf.has(log.issue)) whoOf.set(log.issue, new Set());
      whoOf.get(log.issue).add(log.person);
    }
    const types = new Map();
    let total = 0;
    for (const [key, hours] of hoursOf) {
      const issue = issues[key], name = issue.type || 'Unknown';
      if (!types.has(name)) types.set(name, { type: name, issues: [], hours: 0, parents: {} });
      const row = types.get(name);
      row.issues.push({ ...issue, hours: Math.round(hours * 10000) / 10000, people: [...whoOf.get(key)] });
      row.hours += hours; total += hours;
      if (issue.parent) { const p = issue.parentType || 'Unknown'; row.parents[p] = (row.parents[p] || 0) + 1; }
    }
    const rows = [...types.values()].map(r => ({ ...r, count: r.issues.length, hours: Math.round(r.hours * 100) / 100,
      share: total ? Math.round(r.hours / total * 1000) / 10 : 0, issues: r.issues.sort((a, b) => b.hours - a.hours || a.key.localeCompare(b.key, 'en', { numeric: true })) }))
      .sort((a, b) => b.hours - a.hours || a.type.localeCompare(b.type));
    return { rows, total: Math.round(total * 100) / 100, issueCount: hoursOf.size };
  }

  /** Person × day hours. A working day before today with nothing logged is missing; today and later days are not counted yet. */
  function dayGrid(payload, today = localDay()) {
    const days = (payload && payload.days) || [];
    const working = days.filter(d => d.working);
    const weekend = new Set(days.filter(d => !d.working).map(d => d.day));
    const people = ((payload && payload.people) || []).map(p => ({ id: p.id, name: p.name, cells: {}, weekend: 0, total: 0, missing: [] }));
    const byId = new Map(people.map(p => [p.id, p]));
    for (const log of (payload && payload.worklogs) || []) {
      const row = byId.get(log.person);
      if (!row) continue;
      const hours = Number(log.hours) || 0;
      if (weekend.has(log.day)) row.weekend += hours;
      else { if (!row.cells[log.day]) row.cells[log.day] = { hours: 0, logs: [] }; row.cells[log.day].hours += hours; row.cells[log.day].logs.push(log); }
      row.total += hours;
    }
    const due = working.filter(d => d.day < today).map(d => d.day);
    const dayTotals = {};
    for (const row of people) {
      row.missing = due.filter(day => !(row.cells[day] && row.cells[day].hours > 0));
      for (const [day, cell] of Object.entries(row.cells)) { cell.hours = Math.round(cell.hours * 100) / 100; dayTotals[day] = (dayTotals[day] || 0) + cell.hours; }
      row.total = Math.round(row.total * 100) / 100; row.weekend = Math.round(row.weekend * 100) / 100;
    }
    people.sort((a, b) => b.missing.length - a.missing.length || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    return { days: working, due, people, dayTotals, hasWeekend: people.some(p => p.weekend > 0),
      missing: people.reduce((a, p) => a + p.missing.length, 0), total: Math.round(people.reduce((a, p) => a + p.total, 0) * 100) / 100 };
  }


  /** Hours by basket for a longer period (the "Last 3 baskets" view): per issue type and per person, with the working
   *  days each person logged nothing on (before today; public holidays the planner does not know count as missing). */
  function basketStats(payload, today = localDay()) {
    const baskets = ((payload && payload.sprint && payload.sprint.baskets) || []).map(b => ({ ...b }));
    const basketOf = day => (baskets.find(b => b.start <= day && day <= b.end) || {}).basket || '';
    const issues = (payload && payload.issues) || {};
    const types = new Map(), people = ((payload && payload.people) || []).map(p => ({ id: p.id, name: p.name, byBasket: {}, hours: 0, days: new Set(), missing: 0 }));
    const byId = new Map(people.map(p => [p.id, p]));
    const round = n => Math.round(n * 100) / 100;
    let total = 0;
    for (const log of (payload && payload.worklogs) || []) {
      const b = basketOf(log.day), hours = Number(log.hours) || 0;
      if (!b) continue;
      const issue = issues[log.issue] || {}, name = issue.type || 'Unknown';
      if (!types.has(name)) types.set(name, { type: name, byBasket: {}, hours: 0, keys: new Set() });
      const t = types.get(name);
      t.byBasket[b] = (t.byBasket[b] || 0) + hours; t.hours += hours; t.keys.add(log.issue); total += hours;
      const row = byId.get(log.person);
      if (row) { row.byBasket[b] = row.byBasket[b] || { hours: 0, missing: 0 }; row.byBasket[b].hours += hours; row.hours += hours; if (hours > 0) row.days.add(log.day); }
    }
    const working = ((payload && payload.days) || []).filter(d => d.working && d.day < today);
    for (const b of baskets) b.workingDays = working.filter(d => basketOf(d.day) === b.basket).length;
    for (const row of people) {
      for (const b of baskets) {
        const cell = row.byBasket[b.basket] = row.byBasket[b.basket] || { hours: 0, missing: 0 };
        cell.hours = round(cell.hours);
        cell.missing = working.filter(d => basketOf(d.day) === b.basket && !row.days.has(d.day)).length;
        row.missing += cell.missing;
      }
      row.logged = working.filter(d => row.days.has(d.day)).length; row.hours = round(row.hours); delete row.days;
    }
    people.sort((a, b) => b.missing - a.missing || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    const rows = [...types.values()].map(t => ({ type: t.type, count: t.keys.size, hours: round(t.hours), share: total ? Math.round(t.hours / total * 1000) / 10 : 0,
      byBasket: Object.fromEntries(Object.entries(t.byBasket).map(([k, v]) => [k, round(v)])) })).sort((a, b) => b.hours - a.hours || a.type.localeCompare(b.type));
    const basketTotals = Object.fromEntries(baskets.map(b => [b.basket, round(rows.reduce((a, r) => a + (r.byBasket[b.basket] || 0), 0))]));
    return { baskets, types: rows, people, total: round(total), basketTotals, issueCount: Object.keys(issues).length, workingDays: working.length };
  }

  /** The items a step reviews, each {id, title, text, meta}, or null while its data is still loading.
   *  ctx: {delayed, next, dist, grid, jiraDone} as the screen computes them. */
  function reviewItems(step, ctx) {
    const story = s => ({ id: text(s['Issue Key']), title: text(s['Issue Key']), text: text(s.Summary) });
    if (step === 'delayed') return ctx.delayed.rows.map(r => ({ ...story(r.story), meta: `${text(r.story.Assignee) || 'Unassigned'} · ${text(r.story.Status)} · ${r.reason.replace(/^Delayed: /, '')}` }));
    if (step === 'next') {
      const group = ctx.next.groups[0];
      return group ? group.stories.map(s => ({ ...story(s), meta: `${text(s.Assignee) || 'Unassigned'} · ${text(s.Status)} · ${devTime(s) === null ? 'no Dev Time' : `${fmtHours(devTime(s))} h Dev Time`}` })) : [];
    }
    if (step === 'types') return ctx.dist ? ctx.dist.rows.map(r => ({ id: 'type:' + r.type, title: r.type, text: '', meta: `${r.count} issue${r.count === 1 ? '' : 's'} · ${fmtHours(r.hours)} h · ${r.share}% of the hours` })) : ctx.jiraDone ? [] : null;
    if (step === 'worklog') return ctx.grid ? ctx.grid.people.filter(p => p.missing.length).map(p => ({ id: 'person:' + p.id, title: p.name, text: '',
      meta: `No work logged on ${p.missing.map(d => d.slice(5)).join(', ')} (${p.missing.length} day${p.missing.length === 1 ? '' : 's'})` })) : ctx.jiraDone ? [] : null;
    return [];
  }
  /** Whether one item is reviewed: marked, and with a root cause where the step asks for one. */
  function itemDone(meeting, step, id) {
    const item = meeting && meeting.steps && meeting.steps[step] && meeting.steps[step].items && meeting.steps[step].items[id];
    return !!(item && item.done && (!(REVIEW[step] && REVIEW[step].cause) || text(item.cause)));
  }
  /** Whether a step is finished: its data is known and every item is reviewed. Wrap-up is always finished. */
  function stepDone(meeting, step, items) {
    if (step === 'wrapup') return true;
    return Array.isArray(items) && items.every(item => itemDone(meeting, step, item.id));
  }
  /** {done, total} items reviewed, and the furthest step index the meeting may open (steps unlock in order).
   *  itemsByStep: {step: items or null}. A meeting already ended counts the items it saved. */
  function meetingProgress(meeting, itemsByStep = null) {
    let done = 0, total = 0, reachable = 0;
    STEPS.forEach(([id], i) => {
      const items = itemsByStep ? itemsByStep[id] : Object.keys((meeting && meeting.steps && meeting.steps[id] && meeting.steps[id].items) || {}).map(k => ({ id: k }));
      for (const item of items || []) { total++; if (itemDone(meeting, id, item.id)) done++; }
      if (i === reachable && stepDone(meeting, id, items) && i < STEPS.length - 1) reachable = i + 1;
    });
    return { done, total, reachable };
  }

  // ---- Screen -----------------------------------------------------------------------------------

  const state = { mode: 'review', planData: null, planList: [], planSprint: '', planRequest: 0, planLoading: false, planError: '', planStage: '', planBusy: false, host: null, root: null, team: '', basket: '', stage: '', stages: [], schedule: [], stories: [],
    tab: (() => { try { return localStorage.getItem(TAB_KEY) || 'delayed'; } catch { return 'delayed'; } })(),
    cache: new Map(), loading: false, error: '', request: 0, open: new Set(), cell: null, type: '',
    meetings: [], meeting: null, ended: null, busy: false, saving: false, saveError: '',
    period: (() => { try { return localStorage.getItem(PERIOD_KEY) === 'baskets' ? 'baskets' : 'sprint'; } catch { return 'sprint'; } })() };

  const link = key => typeof jiraLink === 'function' ? jiraLink(key)
    : `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener">${esc(key)}</a>`;
  const cacheKey = () => `${state.team}|${state.basket}|${state.period === 'baskets' ? 'baskets' : state.stage}`;
  const current = () => state.cache.get(cacheKey());
  const sprint = () => sprintOf(state.schedule, state.stage);

  // The hierarchy view is fixed. Sprint context is data displayed outside the shared table.
  const hierarchyInstances = new Map(), hierarchyExpansion = new Map();
  function clearHierarchyLayouts(){if(state.root)PIPlannerStoryHierarchy.clearLayouts?.(state.root);}
  function sprintHierarchy(scope, items, extra) {
    const namespace=`sprint:${state.team}:${state.basket}:${state.stage}:${scope}`;
    if (!hierarchyExpansion.has(namespace)) hierarchyExpansion.set(namespace,new Set());
    const roots=items.map(item=>item.story||item);
    const instance=storyHierarchyProfile({scope:namespace,records:[...(state.records||[]),...state.stories,...roots],
      expanded:hierarchyExpansion.get(namespace)});
    hierarchyInstances.set(namespace,instance);
    return instance;
  }
  function storyTable(items, scope, extra) {
    const hierarchy=sprintHierarchy(scope,items,extra);
    return PIPlannerStoryHierarchy.table({body:hierarchy.rows(items.map(item=>item.story||item)),label:'Sprint stories',scope:hierarchy.scope}) + (extra?`<details class="hierarchy-context"><summary>Delay details</summary><dl>${items.map(item=>`<div><dt>${link(text((item.story||item)['Issue Key']))}</dt><dd dir="auto">${esc(extra(item))}</dd></div>`).join('')}</dl></details>`:'');
  }

  function delayedPanel(delayed, info) {
    if (typeof storyDelay !== 'function') return '<p class="sv-muted">The Delayed rule is not loaded on this page.</p>';
    if (!delayed.rows.length) return `<p class="sv-empty">No delayed Stories in ${esc(state.stage)}.</p>`;
    const groups = new Map();
    for (const row of delayed.rows) { const who = text(row.story.Assignee) || 'Unassigned'; if (!groups.has(who)) groups.set(who, []); groups.get(who).push(row); }
    const chips = [...groups].map(([who, rows]) => `<span class="sv-chip">${esc(who)} <b>${rows.length}</b></span>`).join('');
    return `<div class="sv-chips">${chips}</div>` + [...groups].map(([who,rows])=>
      `<section class="sv-hierarchy-group"><h3>${esc(who)} <small>${plural(rows.length,'Story','Stories')}</small></h3>${storyTable(rows,'delayed:'+who,r=>r.reason.replace(/^Delayed: /,''))}</section>`).join('');
  }

  function groupBlock(id, title, sub, stories) {
    const open = state.open.has(id);
    return `<section class="sv-fold${open ? ' is-open' : ''}"><button type="button" class="sv-fold-head" data-fold="${esc(id)}" aria-expanded="${open}">`
      + `<span class="sv-caret" aria-hidden="true">${open ? '▾' : '▸'}</span><strong>${title}</strong><span class="sv-muted">${sub}</span></button>`
      + (open ? (stories.length ? storyTable(stories,'next:'+id) : '<p class="sv-empty">No Stories.</p>') : '')
      + '</section>';
  }
  function nextPanel(next) {
    const devText = g => `${fmtHours(g.devTime)} h Dev Time${g.missingDev ? ` <span class="sv-flag" title="Stories without Dev Time">+${g.missingDev}?</span>` : ''}`;
    if (!next.groups.length && !next.unplanned.stories.length) return `<p class="sv-empty">${esc(state.stage)} is the last sprint of basket ${esc(state.basket)}.</p>`;
    return next.groups.map(g => groupBlock(g.stage, `Sprint ${esc(g.stage)}`, `${g.sprint && g.sprint.start ? `${esc(g.sprint.start)} to ${esc(g.sprint.end)} · ` : ''}${plural(g.stories.length, 'Story', 'Stories')} · ${devText(g)}`, g.stories)).join('')
      + groupBlock('unplanned', 'No Dev Stage', `open Stories not planned in any sprint · ${plural(next.unplanned.stories.length, 'Story', 'Stories')} · ${devText(next.unplanned)}`, next.unplanned.stories);
  }

  const modeBar = () => `<section class="panel sv-mode-head"><div class="sv-switch" role="group" aria-label="Sprint workspace">${[['review','Sprint review'],['planning','Sprint Planning']].map(([id,label]) => `<button type="button" data-mode="${id}" aria-pressed="${state.mode === id}">${label}</button>`).join('')}</div><p class="sv-muted">${state.mode === 'review' ? 'Compare actual work with the plan, then review the sprint with your team.' : 'Plan any Jira sprint using assigned stories and bugs, with team and person capacity.'}</p></section>`;

  function comparisonPanel(payload) {
    const c = sprintComparison(state.stories, state.stage, payload);
    return `<section class="panel" aria-label="Actual vs planned"><h2 class="sv-step-title">Actual vs planned · ${esc(state.stage)}</h2>
      <p class="sv-muted">Current shared plan, excluding private drafts. No sprint-start snapshot is available. Logged hours cover this sprint’s dates and the people included in the Jira read; they are effort, not completion.</p>
      <div class="sv-metrics"><div><span>Planned effort</span><strong>${fmtHours(c.planned)} h</strong><small>${c.missing} missing estimates</small></div><div><span>Logged on planned stories</span><strong>${c.actual === null ? '—' : fmtHours(c.actual) + ' h'}</strong><small>${c.actual === null ? 'Awaiting Jira work logs' : 'Includes their subtasks'}</small></div><div><span>Logged − planned</span><strong>${c.actual === null || c.missing ? '—' : fmtHours(c.actual - c.planned) + ' h'}</strong><small>Estimate comparison, not remaining work</small></div><div><span>Completed stories</span><strong>${c.done} / ${c.rows.length}</strong><small>Latest known status</small></div></div>
      ${!payload ? `<p class="sv-muted" role="status">${state.error ? esc(state.error) : state.loading ? 'Reading actual work from Jira…' : 'Actual work is unavailable. Check sprint dates and reload.'}</p>` : `<p class="sv-muted">${fmtHours(c.otherHours)} h logged on work outside the selected sprint plan.</p>${(payload.warnings || []).map(w => `<p class="sv-warning">${esc(w)}</p>`).join('')}`}
      ${c.rows.length ? `<details><summary>Compare each planned story</summary><dl class="sv-comparison">${c.rows.map(r => `<div><dt>${link(text(r.story['Issue Key']))}</dt><dd>Planned ${r.planned === null ? 'unknown' : fmtHours(r.planned) + ' h'} · Logged ${r.actual === null ? 'unavailable' : fmtHours(r.actual) + ' h'} · ${esc(r.story.Status || 'Unknown status')}</dd></div>`).join('')}</dl>${storyTable(c.rows.map(r => r.story), 'comparison')}</details>` : '<p class="sv-empty">No stories in the current shared plan for this sprint.</p>'}</section>`;
  }
  function capacityBalance(used, capacity) {
    if (capacity === null || capacity === undefined) return {text:'Capacity unknown', tone:'unknown', percent:null, width:0};
    const left=capacity-used, percent=capacity>0?Math.round(used/capacity*100):used>0?null:0;
    return {text:left<0?`${fmtHours(-left)} h over`:`${fmtHours(left)} h available`,
      tone:left<0?'over':left===0?'full':'available',percent,width:capacity>0?Math.min(100,used/capacity*100):used>0?100:0};
  }
  function capacityBar(row, name) {
    const b=capacityBalance(row.planned,row.capacity);
    return `<div class="sv-load-track is-${b.tone}" role="img" aria-label="${esc(name)}: ${fmtHours(row.planned)} planned hours; ${row.capacity==null?'capacity unknown':fmtHours(row.capacity)+' capacity hours'}"><span style="width:${b.width}%"></span></div>`;
  }
  function planningCapacityPanel(c) {
    if (!c) return '<p class="sv-warning">Capacity data is unavailable. Reload the workspace to read configured resources.</p>';
    const b=capacityBalance(c.planned,c.capacity),people=c.people||[],over=people.filter(p=>p.capacity!==null&&p.planned>p.capacity).length;
    const budget=v=>v==null?'Unknown':fmtHours(v)+' h';
    const utilization=row=>{const v=capacityBalance(row.planned,row.capacity);return v.percent===null?(v.tone==='over'?'Over capacity':'—'):v.percent+'%';};
    return `<section class="sv-capacity-overview" aria-label="Team capacity and plan"><div class="sv-capacity-heading"><div><span class="sv-eyebrow">TEAM OVERVIEW</span><h3>${esc(c.team)} <span>· ${esc(c.fields?.label||'Development')}</span></h3></div><span class="sv-balance is-${b.tone}">${esc(b.text)}</span></div>
      <div class="sv-capacity-kpis"><div><span>Sprint capacity</span><strong>${budget(c.capacity)}</strong><small>${c.automatic?'From configured Jira resources':'Configured manually'}</small></div><div><span>Planned effort</span><strong>${fmtHours(c.planned)} h</strong><small>${plural(c.stories,'story','stories')} + ${plural(c.bugs,'bug','bugs')}</small></div><div><span>Utilization</span><strong>${utilization(c)}</strong><small>Known estimates / team capacity</small></div><div><span>People over capacity</span><strong>${over}<small> / ${people.length}</small></strong><small>${people.filter(p=>p.capacity===null).length} with unknown budget</small></div></div>
      ${capacityBar(c,c.team)}
      ${c.pools?.length>1?`<div class="sv-capacity-pools">${c.pools.map(p=>{const v=capacityBalance(p.planned,p.capacity);return `<article><div><strong>${esc(p.name)}</strong><span class="sv-balance is-${v.tone}">${esc(v.text)}</span></div><p><b>${fmtHours(p.planned)} h</b> planned <span>/ ${budget(p.capacity)} capacity</span></p>${capacityBar(p,p.name)}<small>${plural(p.stories,'story','stories')} (${fmtHours(p.storyHours)} h) · ${plural(p.bugs,'bug','bugs')} (${fmtHours(p.bugHours)} h) · ${utilization(p)}</small></article>`;}).join('')}</div>`:''}
      ${c.missing?`<p class="sv-warning">${c.missing} planned ${c.missing===1?'story has':'stories have'} no ${esc(c.fields?.time)} estimate. Planned hours and utilization are lower bounds; available hours may be overstated.</p>`:''}
      ${c.unclassified?`<p class="sv-warning">${c.unclassified} issues need Java/.NET label review. Included in team effort, excluded from pool effort.</p>`:''}
      ${c.defaults?`<p class="sv-muted">${plural(c.defaults,'bug has','bugs have')} no Dev Time; ${fmtHours(c.defaults*4)} h included using the 4 h default.</p>`:''}
      ${(c.warnings||[]).map(w=>`<p class="sv-warning">${esc(w)}</p>`).join('')}
      <p class="sv-muted">${c.importedAt?'Resources read '+esc(c.importedAt)+'. ':''}Capacity follows Planning’s configured sprint working days. This is a Jira read; unpublished draft values are excluded. Bugs with no Dev Time count as 4 h; an explicit 0 h stays 0 h. Person budgets and technology pools are calculated independently; their totals can differ.</p>
    </section><section class="sv-person-overview" aria-label="Plan by person"><div class="sv-capacity-heading"><div><span class="sv-eyebrow">PEOPLE</span><h3>Who is planning what</h3></div><span class="sv-muted">${people.length} people</span></div>
      <p class="sv-muted">Each issue counts once for its Jira assignee: Story Dev Time + Bug Dev Time (4 h if absent). Only issues whose Sprint field contains the selected Jira sprint are included, across all statuses. Unassigned issues keep an unknown budget. Person budgets require automatic resource capacity.</p>
      ${people.length?`<div class="sv-scroll"><table class="sv-table sv-person-plan"><thead><tr><th>Person / issues</th><th class="num">Planned</th><th class="num">Capacity</th><th>Balance</th><th>Utilization</th><th><span class="sv-muted">Details</span></th></tr></thead><tbody>${people.map((p,i)=>{const v=capacityBalance(p.planned,p.capacity);return `<tr><th><span dir="auto">${esc(p.name)}</span><small>${plural(p.stories,'story','stories')} (${fmtHours(p.storyHours)} h) · ${plural(p.bugs,'bug','bugs')} (${fmtHours(p.bugHours)} h)${p.missing?' · '+p.missing+' missing estimates':''}</small></th><td class="num">${fmtHours(p.planned)} h</td><td class="num">${budget(p.capacity)}</td><td><span class="sv-balance is-${v.tone}">${esc(v.text)}</span></td><td class="sv-person-util">${capacityBar(p,p.name)}<small>${utilization(p)}</small></td><td><button type="button" class="sv-quiet" data-plan-person="${i}" aria-expanded="${state.planPerson===String(i)}" ${p.count?'':'disabled'} aria-label="Show planned issues for ${esc(p.name)}">${state.planPerson===String(i)?'Hide':'Issues'}</button></td></tr>`;}).join('')}</tbody></table></div>`:'<p class="sv-empty">No people available. Import team resources or assign stories to team members.</p>'}
    </section>`;
  }
  function effortDetails(rows) {
    return `<details class="sv-effort-details"><summary>Planned effort by issue</summary><dl class="sv-comparison">${rows.map(row=>{
      const estimate=devTime(row),bug=String(row['Issue Type']).toLowerCase()==='bug';
      return `<div><dt>${link(text(row['Issue Key']))}</dt><dd>${estimate===null?(bug?'4 h · default for a bug with no Dev Time':'Unknown · Story Dev Time is missing'):`${fmtHours(estimate)} h · Dev Time`} · ${esc(row.Assignee||'Unassigned')}</dd></div>`;
    }).join('')}</dl></details>`;
  }
  function matchingCapacityStage(selected, schedule) {
    const start=String(selected?.startDate||'').slice(0,10),end=String(selected?.endDate||'').slice(0,10);
    const matches=(schedule||[]).filter(s=>start&&end&&s.gregorianStart===start&&s.gregorianEnd===end);
    return matches.length===1?matches[0].stage:'';
  }
  async function loadPlan(wanted=state.planSprint, fresh=false) {
    const id=++state.planRequest;
    state.planLoading=true;state.planError='';state.planPerson=undefined;draw();
    try {
      const result=await call('/api/jira/sprint-plan',{team:state.team,basket:state.basket,
        ...(wanted?{sprint:wanted}:{}),...(fresh?{refresh:true}:{})});
      if(id!==state.planRequest)return;
      state.planData=result;state.planList=result.sprints||[];
      state.planSprint=String(result.selectedSprint?.id||'');
    } catch(error) { if(id!==state.planRequest)return;state.planError=error.message||'Could not read the Jira sprint plan.'; }
    state.planLoading=false;draw();
  }
  function drawPlanning() {
    if(!state.planData&&!state.planLoading&&!state.planError){loadPlan();return;}
    const selected=state.planData?.selectedSprint;
    const payload=!state.planLoading&&!state.planError&&String(selected?.id||'')===state.planSprint?state.planData:null;
    const stage=payload?matchingCapacityStage(selected,state.schedule):'';
    state.planStage=stage;
    const capacity=payload&&selected?state.capacity?.(stage,payload.issues||[],selected.id):null;
    const planned=capacity?.rows||[],records=state.planningStories||[];
    const allowed=state.canPlan?.()&&!state.planBusy;
    const candidates=records.filter(s=>!closed(s));
    const options=(state.planList||[]).map(s=>`<option value="${s.id}" ${String(s.id)===state.planSprint?'selected':''}>${esc(s.name||'Sprint '+s.id)} · ${esc(s.state)}${s.boardName?' · '+esc(s.boardName):''} (#${s.id})</option>`).join('');
    let content='';
    if(state.planLoading)content='<p class="sv-muted" role="status">Reading stories and bugs from Jira by their Sprint field…</p>';
    else if(state.planError)content=`<p class="sv-error" role="alert">${esc(state.planError)} <button type="button" data-plan-reload>Retry</button></p>`;
    else if(!selected)content='<p class="sv-empty">No Jira sprints were found for this team. Reload the list after checking the team’s Jira boards.</p>';
    else {
      const savedStories=state.stories,savedRecords=state.records;
      // Jira roots are the source of membership, assignee and Dev Time; no draft overlay alters this read.
      state.stories=payload.issues||[];state.records=payload.issues||[];
      const person=capacity?.people?.[Number(state.planPerson)];
      const personTable=state.planPerson!==undefined&&person?.rows?.length?`<section class="sv-person-stories"><h3>${esc(person.name)} · Planned issues</h3><p class="sv-muted">${plural(person.stories,'story','stories')}: ${fmtHours(person.storyHours)} h · ${plural(person.bugs,'bug','bugs')}: ${fmtHours(person.bugHours)} h · ${person.defaults} using the 4 h bug default</p>${effortDetails(person.rows)}${storyTable(person.rows,'person:'+state.planSprint+':'+state.planPerson)}</section>`:'';
      const table=planned.length?storyTable(planned,'jira-plan:'+state.planSprint):'<p class="sv-empty">No stories or bugs in this Jira sprint.</p>';
      state.stories=savedStories;state.records=savedRecords;
      content=`<p class="sv-muted">${esc(String(selected.startDate||'').slice(0,10)||'No start date')} to ${esc(String(selected.endDate||'').slice(0,10)||'No end date')} · ${esc(selected.state)} · ${planned.length} issues</p>
        ${!stage?'<p class="sv-warning">This Jira sprint does not exactly match a configured sprint calendar interval in the selected basket. Team and person capacity are unknown; issue effort is still shown.</p>':''}
        ${(payload.warnings||[]).map(w=>`<p class="sv-warning">${esc(w)}</p>`).join('')}
        ${planningCapacityPanel(capacity)}${personTable}<h3>Stories and bugs in the selected Jira sprint</h3><p class="sv-muted">The Dev Time column shows Jira’s original estimate. Planned totals include the 4 h bug default separately.</p>${effortDetails(planned)}${table}
        ${stage?`<details class="sv-stage-drafts"><summary>Dev Stage drafts · ${esc(stage)}</summary><p class="sv-muted">These controls edit your private Dev Stage draft. They do not change an issue’s Jira Sprint field or add it to this sprint’s workload. Change Sprint membership in Jira, then reload this plan.</p><div class="sv-plan-form"><label>Story<select data-plan-story aria-label="Story to plan" ${allowed?'':'disabled'}>${candidates.map(s=>`<option value="${esc(s['Issue Key'])}">${esc(s['Issue Key'])} · ${esc(s.Summary)} · ${esc(s['Dev Stage']||'Unplanned')}</option>`).join('')}</select></label><button type="button" class="primary" data-plan-save ${allowed&&candidates.length?'':'disabled'}>${state.planBusy?'Saving…':'Draft Dev Stage '+esc(stage)}</button><button type="button" data-plan-remove ${allowed&&candidates.length?'':'disabled'}>Clear Dev Stage draft</button></div><p class="sv-muted">Review and apply drafts from Planning → Pending.</p></details>`:''}`;
    }
    state.root.innerHTML=modeBar()+`<section class="panel"><h2 class="sv-step-title">Sprint Planning</h2><div class="sv-title"><label class="sv-pick">Jira sprint <select data-plan-stage aria-label="Jira sprint" ${state.planLoading?'disabled':''}>${options||'<option>Loading sprint list…</option>'}</select></label><button type="button" class="sv-quiet" data-plan-reload ${state.planLoading?'disabled':''}>Reload Jira plan</button></div><p class="sv-muted">Choose any active, future or closed sprint. Planned work uses the Jira Sprint field, not Dev Stage. ${payload?.fetchedAt?'Read '+esc(payload.fetchedAt.slice(11,16))+' UTC.':''}</p>${content}</section>`;
    PIPlannerStoryHierarchy.syncLayouts?.();
    if(typeof bindStoryIndicators==='function')bindStoryIndicators();
  }

  const PALETTE = ['#2563eb', '#16a34a', '#dc2626', '#f59e0b', '#7c3aed', '#0891b2', '#db2777', '#64748b', '#ea580c', '#0d9488'];
  function typesPanel(dist, payload) {
    if (!dist.rows.length) return '<p class="sv-empty">Nobody in the team logged work in this sprint yet.</p>';
    const names = Object.fromEntries((payload.people || []).map(p => [p.id, p.name]));
    const bar = `<div class="sv-bar" role="img" aria-label="Hours by issue type">${dist.rows.map((r, i) => `<span style="width:${Math.max(r.share, 0.5)}%;background:${PALETTE[i % PALETTE.length]}" title="${esc(r.type)}: ${fmtHours(r.hours)} h, ${r.share}%"></span>`).join('')}</div>`;
    const parents = r => Object.entries(r.parents).map(([t, n]) => `${n} ${esc(n === 1 ? t : t.endsWith('y') ? t.slice(0, -1) + 'ies' : t + 's')}`).join(', ');
    const rows = dist.rows.map((r, i) => {
      const open = state.type === r.type;
      return `<tr class="${open ? 'is-selected' : ''}"><td><button type="button" class="sv-link" data-type="${esc(r.type)}" aria-expanded="${open}"><span class="sv-swatch" style="background:${PALETTE[i % PALETTE.length]}"></span>${esc(r.type)}</button>${Object.keys(r.parents).length ? `<small class="sv-muted"> under ${parents(r)}</small>` : ''}</td>`
        + `<td class="num">${r.count}</td><td class="num">${fmtHours(r.hours)}</td><td class="num">${r.share}%</td><td class="sv-share"><span style="width:${r.share}%;background:${PALETTE[i % PALETTE.length]}"></span></td></tr>`
        + (open ? `<tr class="sv-sub"><td colspan="5"><table class="sv-table sv-inner"><thead><tr><th>Issue</th><th>Summary</th><th>Status</th><th>Parent</th><th>Who logged</th><th class="num">Hours</th></tr></thead><tbody>${r.issues.map(x => `<tr><td class="sv-key">${link(x.key)}</td><td dir="auto">${esc(x.summary)}</td><td>${esc(x.status)}</td><td>${x.parent ? link(x.parent) : ''}</td><td>${esc(x.people.map(p => names[p] || p).join(', '))}</td><td class="num">${fmtHours(x.hours)}</td></tr>`).join('')}</tbody></table></td></tr>` : '');
    }).join('');
    return `${bar}`
      + `<div class="sv-scroll"><table class="sv-table"><thead><tr><th>Issue type</th><th class="num">Issues</th><th class="num">Hours</th><th class="num">Share</th><th class="sv-share-col"></th></tr></thead><tbody>${rows}</tbody>`
      + `<tfoot><tr><th>Total</th><td class="num">${dist.issueCount}</td><td class="num">${fmtHours(dist.total)}</td><td class="num">100%</td><td></td></tr></tfoot></table></div>`;
  }

  function worklogPanel(grid, payload, today) {
    if (!grid.people.length) return '<p class="sv-empty">No team people to show. Import the team\'s resources in Settings, or nobody logged work yet.</p>';
    const head = grid.days.map(d => `<th class="sv-day${d.day === today ? ' is-today' : ''}${d.day > today ? ' is-future' : ''}"><span>${esc(d.weekday)}</span>${esc(d.day.slice(5))}</th>`).join('');
    const cell = (row, d) => {
      const c = row.cells[d.day], picked = state.cell === `${row.id}|${d.day}`;
      if (d.day > today) return `<td class="sv-cell is-future">${c ? fmtHours(c.hours) : ''}</td>`;
      if (d.day === today && !(c && c.hours > 0)) return `<td class="sv-cell is-pending" title="Nothing logged yet today">not yet</td>`;
      if (!c || !(c.hours > 0)) return `<td class="sv-cell is-missing" title="${esc(row.name)} logged no work on ${esc(d.day)}">missing</td>`;
      return `<td class="sv-cell"><button type="button" class="sv-hours${picked ? ' is-picked' : ''}" data-cell="${esc(row.id)}|${esc(d.day)}" title="${c.logs.length} work log${c.logs.length === 1 ? '' : 's'}">${fmtHours(c.hours)}</button></td>`;
    };
    const body = grid.people.map(row => `<tr><th class="sv-person">${esc(row.name)}${row.missing.length ? ` <span class="sv-miss-count" title="Working days with no work logged">${row.missing.length} missing</span>` : ' <span class="sv-ok" title="Logged work every working day so far">✓</span>'}</th>`
      + grid.days.map(d => cell(row, d)).join('') + (grid.hasWeekend ? `<td class="num sv-weekend">${row.weekend ? fmtHours(row.weekend) : ''}</td>` : '') + `<td class="num"><b>${fmtHours(row.total)}</b></td></tr>`).join('');
    const foot = `<tr><th>Total</th>${grid.days.map(d => `<td class="sv-cell">${grid.dayTotals[d.day] ? fmtHours(grid.dayTotals[d.day]) : ''}</td>`).join('')}${grid.hasWeekend ? `<td class="num">${fmtHours(grid.people.reduce((a, p) => a + p.weekend, 0))}</td>` : ''}<td class="num">${fmtHours(grid.total)}</td></tr>`;
    let detail = '';
    if (state.cell) {
      const [id, day] = state.cell.split('|'), row = grid.people.find(p => p.id === id), c = row && row.cells[day];
      if (c) detail = `<div class="sv-detail"><div class="sv-detail-head"><strong>${esc(row.name)} · ${esc(day)} · ${fmtHours(c.hours)} h</strong><button type="button" data-cell-close aria-label="Close">×</button></div>`
        + `<table class="sv-table sv-inner"><thead><tr><th>Issue</th><th>Summary</th><th>Type</th><th class="num">Hours</th><th>Comment</th></tr></thead><tbody>${c.logs.map(l => { const x = payload.issues[l.issue] || {}; return `<tr><td class="sv-key">${link(l.issue)}</td><td dir="auto">${esc(x.summary)}</td><td>${esc(x.type)}</td><td class="num">${fmtHours(l.hours)}</td><td dir="auto">${esc(l.comment)}</td></tr>`; }).join('')}</tbody></table></div>`;
    }
    return `<div class="sv-scroll"><table class="sv-table sv-grid"><thead><tr><th>Person</th>${head}${grid.hasWeekend ? '<th class="num">Weekend</th>' : ''}<th class="num">Total (h)</th></tr></thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>${detail}`;
  }


  function minutes(from, to) {
    const ms = Date.parse(to) - Date.parse(from);
    if (!Number.isFinite(ms) || ms < 0) return '';
    const m = Math.round(ms / 60000);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  }
  const clock = iso => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? `${localDay(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ''; };

  const stepState = step => (state.meeting.steps[step] = state.meeting.steps[step] || { items: {} });
  /** Keep every item a step shows in the meeting, with its label, so the wrap-up and past meetings can list them. */
  function remember(step, items) {
    if (!state.meeting || !Array.isArray(items) || !REVIEW[step]) return false;
    const saved = stepState(step).items;
    let added = false;
    for (const item of items) {
      const label = `${item.title}${item.text ? ' · ' + item.text : ''}`.slice(0, 300);
      if (!saved[item.id]) { saved[item.id] = { done: false, cause: '', label }; added = true; }
      else saved[item.id].label = label;
    }
    return added;
  }
  function reviewList(step, items) {
    const rule = REVIEW[step];
    if (!rule) return '';
    if (items === null) return '<p class="sv-muted">Waiting for Jira data before this step can be reviewed…</p>';
    if (!items.length) return `<p class="sv-review-empty">✓ No ${esc(rule.noun)} to go through.</p>`;
    const saved = stepState(step).items, left = items.filter(item => !itemDone(state.meeting, step, item.id)).length;
    const rows = items.map((item, i) => {
      const s = saved[item.id] || {}, done = itemDone(state.meeting, step, item.id), first = !done && items.findIndex(x => !itemDone(state.meeting, step, x.id)) === i;
      return `<li class="sv-item${done ? ' is-done' : ''}${first ? ' is-next' : ''}"><span class="sv-item-no">${done ? '✓' : i + 1}</span>`
        + `<div class="sv-item-main"><div><strong>${item.id.includes(':') ? esc(item.title) : link(item.title)}</strong>${item.text ? ` <span dir="auto">${esc(item.text)}</span>` : ''}</div><small>${esc(item.meta)}</small>`
        + (rule.cause ? `<label class="sv-cause">Root cause<textarea data-cause="${esc(item.id)}" rows="2" maxlength="1000" placeholder="${esc(rule.hint)}" dir="auto">${esc(s.cause || '')}</textarea></label>` : '')
        + `</div><button type="button" class="${done ? 'sv-quiet' : 'primary'}" data-done="${esc(item.id)}" ${!done && rule.cause && !text(s.cause) ? 'disabled title="Write the root cause first"' : ''}>${done ? 'Undo' : esc(rule.action)}</button></li>`;
    }).join('');
    return `<div class="sv-review"><div class="sv-review-head"><strong>Go through each of the ${items.length} ${esc(rule.noun)}</strong><span class="sv-muted">${left ? `${left} left` : 'All done'}</span></div><ol class="sv-items">${rows}</ol></div>`;
  }
  function wrapupPanel(m = state.meeting) {
    const blocks = STEPS.filter(([id]) => REVIEW[id]).map(([id, label]) => {
      const items = Object.values((m && m.steps[id] && m.steps[id].items) || {});
      const done = items.filter(item => item.done).length;
      const causes = REVIEW[id].cause ? items.filter(item => text(item.cause)) : [];
      return `<tr><th>${esc(label)}</th><td class="num">${done} / ${items.length}</td><td>${causes.length ? `<ul class="sv-causes">${causes.map(item => `<li><strong>${esc(item.label)}</strong><span dir="auto" class="sv-pre">${esc(item.cause)}</span></li>`).join('')}</ul>` : `<span class="sv-muted">${REVIEW[id].cause ? 'No root causes' : '—'}</span>`}</td></tr>`;
    }).join('');
    return `<table class="sv-table sv-wrap"><thead><tr><th>Step</th><th class="num">Reviewed</th><th>Root causes</th></tr></thead><tbody>${blocks}</tbody></table>`;
  }
  function history() {
    const past = state.meetings.filter(m => m.endedAt);
    if (!past.length) return '<p class="sv-muted">No meetings recorded for this sprint yet.</p>';
    return `<div class="sv-history">${past.map(m => { const p = meetingProgress(m); return `<details><summary><strong>${esc(clock(m.startedAt))}</strong> · ${esc(minutes(m.startedAt, m.endedAt))} · ${p.done} of ${p.total} items reviewed${m.startedBy ? ` · ${esc(m.startedBy)}` : ''}</summary>${wrapupPanel(m)}</details>`; }).join('')}</div>`;
  }

  const switcher = locked => `<span class="sv-switch" role="group" aria-label="Period">${[['sprint', 'This sprint'], ['baskets', 'Last 3 baskets']].map(([id, label]) =>
    `<button type="button" data-period="${id}" aria-pressed="${state.period === id}" ${locked ? 'disabled title="End or discard the meeting first"' : ''}>${label}</button>`).join('')}</span>`;

  function periodPanel(stats, payload) {
    const cols = stats.baskets;
    const head = cols.map(b => `<th class="num" title="${esc(b.start)} to ${esc(b.end)}">${esc(b.basket)}<span class="sv-sub-head">${esc(b.start.slice(5))} – ${esc(b.end.slice(5))}</span></th>`).join('');
    const bar = `<div class="sv-bar" role="img" aria-label="Hours by issue type">${stats.types.map((r, i) => `<span style="width:${Math.max(r.share, 0.5)}%;background:${PALETTE[i % PALETTE.length]}" title="${esc(r.type)}: ${fmtHours(r.hours)} h, ${r.share}%"></span>`).join('')}</div>`;
    const types = stats.types.length ? `${bar}<div class="sv-scroll"><table class="sv-table"><thead><tr><th>Issue type</th>${head}<th class="num">Total (h)</th><th class="num">Share</th><th class="num">Issues</th></tr></thead><tbody>`
      + stats.types.map((r, i) => `<tr><td><span class="sv-swatch" style="background:${PALETTE[i % PALETTE.length]}"></span>${esc(r.type)}</td>${cols.map(b => `<td class="num">${r.byBasket[b.basket] ? fmtHours(r.byBasket[b.basket]) : ''}</td>`).join('')}<td class="num"><b>${fmtHours(r.hours)}</b></td><td class="num">${r.share}%</td><td class="num">${r.count}</td></tr>`).join('')
      + `</tbody><tfoot><tr><th>Total</th>${cols.map(b => `<td class="num">${fmtHours(stats.basketTotals[b.basket])}</td>`).join('')}<td class="num">${fmtHours(stats.total)}</td><td class="num">100%</td><td class="num">${stats.issueCount}</td></tr></tfoot></table></div>`
      : '<p class="sv-empty">Nobody in the team logged work in these baskets.</p>';
    const people = stats.people.length ? `<div class="sv-scroll"><table class="sv-table"><thead><tr><th>Person</th>${head}<th class="num">Total (h)</th><th class="num">Days logged</th><th class="num">Missing days</th></tr></thead><tbody>`
      + stats.people.map(p => `<tr><th class="sv-person">${esc(p.name)}</th>${cols.map(b => { const c = p.byBasket[b.basket]; return `<td class="num">${c.hours ? fmtHours(c.hours) : '–'}${c.missing ? ` <span class="sv-miss-count" title="Working days in ${esc(b.basket)} with no work logged">${c.missing}</span>` : ''}</td>`; }).join('')}`
        + `<td class="num"><b>${fmtHours(p.hours)}</b></td><td class="num">${p.logged} / ${stats.workingDays}</td><td class="num">${p.missing ? `<span class="sv-miss-count">${p.missing}</span>` : '<span class="sv-ok">✓</span>'}</td></tr>`).join('')
      + `</tbody><tfoot><tr><th>Total</th>${cols.map(b => `<td class="num">${fmtHours(stats.basketTotals[b.basket])}</td>`).join('')}<td class="num">${fmtHours(stats.people.reduce((a, p) => a + p.hours, 0))}</td><td></td><td class="num">${stats.people.reduce((a, p) => a + p.missing, 0)}</td></tr></tfoot></table></div>`
      : '<p class="sv-empty">No team people to show. Import the team\'s resources in Settings.</p>';
    return `<section class="panel sv-body" aria-label="Issue types"><h2 class="sv-step-title">Issue types</h2>${types}</section>`
      + `<section class="panel sv-body" aria-label="Work log"><h2 class="sv-step-title">Work log</h2>${people}</section>`;
  }

  function drawPeriod() {
    const payload = current(), stats = payload ? basketStats(payload) : null;
    const range = payload ? `${esc(payload.sprint.stage)} · ${esc(payload.sprint.start)} to ${esc(payload.sprint.end)} · ${stats.workingDays} working days` : 'The 3 baskets before this one, and this one until today';
    let body;
    if (state.loading && !payload) body = '<section class="panel"><p class="sv-muted">Reading the work logs of 4 baskets from Jira… This can take a few minutes.</p></section>';
    else if (state.error && !payload) body = `<section class="panel"><p class="sv-error" role="alert">${esc(state.error)} <button type="button" data-reload>Try again</button></p></section>`;
    else if (!payload) body = '<section class="panel"><p class="sv-muted">Not loaded yet.</p></section>';
    else body = periodPanel(stats, payload);
    const warnings = payload ? (payload.warnings || []).map(w => `<p class="sv-warning">${esc(w)}</p>`).join('') : '';
    const summary = payload ? `<p class="sv-muted">${fmtHours(stats.total)} h · ${stats.issueCount} issues · ${stats.people.length} people</p>` : '';
    const fetched = payload && payload.fetchedAt ? `Jira read ${esc(payload.fetchedAt.slice(11, 16))} UTC` : '';
    state.root.innerHTML = modeBar() + `<section class="panel sv-head"><div class="sv-title"><div>${switcher(false)} <span class="sv-muted">${range}</span></div>`
      + `<div class="sv-actions"><span class="sv-muted">${fetched}</span><button type="button" class="sv-quiet" data-reload ${state.loading ? 'disabled' : ''}>${state.loading ? 'Loading…' : '↻ Reload'}</button></div></div>${warnings}${summary}</section>` + body;
  }

  function draw() {
    if (!state.root) return;
    clearHierarchyLayouts();
    hierarchyInstances.clear();
    if (state.mode === 'planning') { drawPlanning(); return; }
    if (state.period === 'baskets') { drawPeriod(); return; }
    hierarchyInstances.clear();
    const focus = document.activeElement && state.root.contains(document.activeElement) ? document.activeElement.dataset : null;
    const today = localDay(), info = sprint(), when = phase(info, today), m = state.meeting;
    const delayed = delayedStories(state.stories, info, today);
    const next = nextSprintGroups(state.stories, state.stage, state.stages, state.schedule);
    const payload = current();
    const dist = payload ? typeDistribution(payload) : null, grid = payload ? dayGrid(payload, today) : null;
    const dayNo = when === 'current' ? sprintDays(info.start, today).filter(d => d.working).length : 0;
    const total = info.start ? sprintDays(info.start, info.end).filter(d => d.working).length : 0;
    const dates = info.start ? `${esc(info.start)} to ${esc(info.end)} · ${when === 'current' ? `working day ${dayNo} of ${total}` : `${total} working days`}` : 'No dates in the basket calendar';
    const jira = !info.start ? '–' : state.loading && !payload ? '…' : '';
    const counts = { delayed: delayed.rows.length, next: next.groups.reduce((a, g) => a + g.stories.length, 0),
      types: jira || (dist ? dist.issueCount : '–'), worklog: jira || (grid ? grid.missing : '–'), wrapup: '' };
    const jiraDone = !info.start || (!!state.error && !payload);
    const itemsByStep = Object.fromEntries(STEPS.map(([id]) => [id, reviewItems(id, { delayed, next, dist, grid, jiraDone })]));
    if (m && STEPS.some(([id]) => remember(id, itemsByStep[id]))) saveSoon();
    const step = state.tab, index = STEPS.findIndex(s => s[0] === step), progress = meetingProgress(m, itemsByStep);
    const stepper = STEPS.map(([id, label], i) => {
      const done = m && stepDone(m, id, itemsByStep[id]), locked = m && i > progress.reachable;
      return `<li><button type="button" class="sv-step${id === step ? ' is-current' : ''}${done ? ' is-done' : ''}" data-tab="${id}" ${locked ? 'disabled title="Finish the steps before this one first"' : ''} aria-current="${id === step ? 'step' : 'false'}">`
        + `<span class="sv-step-no">${done ? '✓' : i + 1}</span>${esc(label)}${counts[id] !== '' ? ` <small>${esc(counts[id])}</small>` : ''}</button></li>`;
    }).join('');
    let body;
    if (step === 'delayed') body = delayedPanel(delayed, info);
    else if (step === 'next') body = nextPanel(next);
    else if (step === 'wrapup') body = m ? wrapupPanel() : '<p class="sv-muted">Start a meeting to see its wrap-up.</p>';
    else if (!info.start) body = `<p class="sv-empty">Basket ${esc(state.basket)} has no sprint dates, so work logs cannot be read for ${esc(state.stage)}.</p>`;
    else if (state.loading && !payload) body = '<p class="sv-muted">Reading work logs from Jira…</p>';
    else if (state.error && !payload) body = `<p class="sv-error" role="alert">${esc(state.error)} <button type="button" data-reload>Try again</button></p>`;
    else if (!payload) body = '<p class="sv-muted">Not loaded yet.</p>';
    else body = step === 'types' ? typesPanel(dist, payload) : worklogPanel(grid, payload, today);
    const warnings = payload && (step === 'types' || step === 'worklog') ? (payload.warnings || []).map(w => `<p class="sv-warning">${esc(w)}</p>`).join('') : '';
    const meetingBar = m
      ? `<div class="sv-meeting is-live"><span class="sv-dot" aria-hidden="true"></span><strong>Meeting in progress</strong><span class="sv-muted">started ${esc(clock(m.startedAt))} · <span data-elapsed>${esc(minutes(m.startedAt, new Date().toISOString()))}</span> · ${progress.done} of ${progress.total} items reviewed</span><button type="button" class="sv-quiet" data-cancel>Discard</button></div>`
      : `<div class="sv-meeting"><button type="button" class="primary" data-start ${state.busy ? 'disabled' : ''}>▶ Start sprint meeting</button></div>`;
    let footer = '';
    if (m) {
      const ready = stepDone(m, step, itemsByStep[step]), last = index === STEPS.length - 1;
      footer = `<div class="sv-flow">${index > 0 ? `<button type="button" data-go="${STEPS[index - 1][0]}">← ${esc(STEPS[index - 1][1])}</button>` : '<span></span>'}`
        + `<span class="sv-muted">${ready ? '' : 'Go through every item to continue.'}${state.saving ? ' Saving…' : state.saveError ? ` <span class="sv-error-text">${esc(state.saveError)}</span>` : ''}</span>`
        + (last ? `<button type="button" class="primary" data-end ${ready && progress.done === progress.total ? '' : 'disabled'}>■ End meeting</button>`
          : `<button type="button" class="primary" data-go="${STEPS[index + 1][0]}" ${ready ? '' : 'disabled'}>${esc(STEPS[index + 1][1])} →</button>`) + '</div>';
    }
    const ended = state.ended ? `<p class="sv-done" role="status">Meeting ended after ${esc(minutes(state.ended.startedAt, state.ended.endedAt))} and saved. ${meetingProgress(state.ended).done} of ${meetingProgress(state.ended).total} items reviewed.</p>` : '';
    const fetched = payload && payload.fetchedAt ? `Jira read ${esc(payload.fetchedAt.slice(11, 16))} UTC` : '';
    state.root.innerHTML = modeBar() + `<section class="panel sv-head"><div class="sv-title"><div>${switcher(!!m)} <label class="sv-pick">Sprint <select data-stage aria-label="Sprint" ${m ? 'disabled title="End or discard the meeting to change sprint"' : ''}>${state.stages.map(s => `<option ${s === state.stage ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></label>`
      + ` <span class="sv-muted">${dates}${when ? ` · <span class="sv-phase is-${when}">${when}</span>` : ''}</span></div>`
      + `<div class="sv-actions"><span class="sv-muted">${fetched}</span><button type="button" class="sv-quiet" data-reload ${!info.start || state.loading ? 'disabled' : ''}>${state.loading ? 'Loading…' : '↻ Reload'}</button></div></div>`
      + meetingBar + ended + `<ol class="sv-steps">${stepper}</ol></section>`
      + comparisonPanel(payload) + `<section class="panel sv-body" aria-label="${esc(STEPS[index][1])}">`
      + `<h2 class="sv-step-title">${index + 1}. ${esc(STEPS[index][1])}</h2>`
      + warnings + (m ? reviewList(step, itemsByStep[step]) : '') + `<div class="sv-data">${m && REVIEW[step] ? `<details class="sv-more"><summary>Show the full ${esc(STEPS[index][1])} table</summary>${body}</details>` : body}</div>` + footer + '</section>'
      + (m ? '' : `<section class="panel sv-past"><h2 class="sv-step-title">Past meetings for ${esc(state.stage)}</h2>${history()}</section>`);
    PIPlannerStoryHierarchy.syncLayouts?.();
    if(typeof bindStoryIndicators==='function')bindStoryIndicators();
    if (focus && focus.cause) state.root.querySelector(`[data-cause="${CSS.escape(focus.cause)}"]`)?.focus();
    else if (state.focusNext) { state.root.querySelector('.sv-item.is-next textarea, .sv-item.is-next [data-done]')?.focus(); }
    else if (focus && focus.tab) state.root.querySelector(`[data-tab="${focus.tab}"]`)?.focus();
  }

  async function load() {
    const baskets = state.period === 'baskets';
    if ((!baskets && !sprint().start) || !state.team) return;
    const id = ++state.request, key = cacheKey();
    state.loading = true; state.error = ''; draw();
    try {
      const result = await call('/api/jira/sprint', baskets ? { team: state.team, basket: state.basket, period: 'baskets' } : { team: state.team, basket: state.basket, stage: state.stage });
      if (id !== state.request) return;
      state.cache.set(key, result);
    } catch (error) {
      if (id !== state.request) return;
      state.error = error.message || 'Work logs could not be read from Jira.';
    }
    state.loading = false; draw();
  }

  function call(url, body) {
    if (typeof api === 'function') return api(url, body);
    return fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(async r => { const j = await r.json(); if (!r.ok) throw Error(j.message || j.error || 'Request failed'); return j; });
  }
  async function loadMeetings() {
    const key = cacheKey();
    try {
      const result = await call(`/api/sprint-meetings?team=${encodeURIComponent(state.team)}&basket=${encodeURIComponent(state.basket)}&stage=${encodeURIComponent(state.stage)}`);
      if (key !== cacheKey()) return;
      state.meetings = result.meetings || [];
      const open = state.meetings.find(m => !m.endedAt) || null;
      if (open && (!state.meeting || state.meeting.id !== open.id)) { state.meeting = open; state.tab = open.step || STEPS[0][0]; }
      if (!open) state.meeting = null;
    } catch (error) { state.saveError = error.message; }
    draw();
  }
  let saveTimer = 0;
  async function meetingAction(action, extra = {}) {
    clearTimeout(saveTimer);
    const m = state.meeting, key = cacheKey();
    state.busy = true; state.saving = action === 'save'; state.saveError = '';
    if (action !== 'save') draw();
    try {
      const result = await call('/api/sprint-meetings', { action, team: state.team, basket: state.basket, stage: state.stage,
        ...(m ? { id: m.id, step: state.tab, steps: m.steps } : {}), ...extra });
      if (key !== cacheKey()) return;
      state.meetings = result.meetings || state.meetings;
      if (action === 'start') { state.meeting = result.meeting; state.tab = state.meeting.step || STEPS[0][0]; state.ended = null; }
      if (action === 'end') { state.ended = result.meeting; state.meeting = null; state.tab = STEPS[0][0]; }
      if (action === 'cancel') state.meeting = null;
    } catch (error) { state.saveError = error.message || 'The meeting could not be saved.'; }
    state.busy = false; state.saving = false;
    if (action !== 'save' || state.saveError) draw();
  }
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => meetingAction('save'), 700); };

  function choose(stage) {
    state.stage = stage; state.cell = null; state.type = ''; state.error = ''; state.request++; state.loading = false;
    state.meetings = []; state.meeting = null; state.ended = null;
    draw();
    loadMeetings();
    if (!current()) load();
  }
  function setPeriod(period) {
    if (period === state.period || state.meeting) return;
    state.period = period; state.error = ''; state.loading = false; state.request++;
    try { localStorage.setItem(PERIOD_KEY, period); } catch { /* not kept */ }
    draw();
    if (!current()) load();
  }
  function go(step) {
    state.tab = step; state.cell = null;
    try { localStorage.setItem(TAB_KEY, step); } catch { /* not kept */ }
    if (state.meeting) meetingAction('save');
    draw();
    state.root.querySelector('.sv-step-title')?.scrollIntoView?.({ block: 'nearest' });
  }

  function bindOnce() {
    PIPlannerStoryHierarchy.bind(state.root,{getInstance:scope=>hierarchyInstances.get(scope),redraw:draw});
    state.root.addEventListener('click', event => {
      const el = event.target.closest('[data-plan-reload],[data-plan-person],[data-mode],[data-plan-save],[data-plan-remove],[data-period],[data-tab],[data-go],[data-done],[data-fold],[data-type],[data-cell],[data-cell-close],[data-reload],[data-start],[data-end],[data-cancel]');
      if (!el || el.disabled) return;
      if (el.hasAttribute('data-plan-reload')) { loadPlan(state.planError?'':state.planSprint,true); }
      else if (el.hasAttribute('data-plan-person')) { state.planPerson = state.planPerson === el.dataset.planPerson ? undefined : el.dataset.planPerson; draw(); state.root.querySelector(`[data-plan-person="${el.dataset.planPerson}"]`)?.focus(); }
      else if (el.dataset.mode) { state.mode = el.dataset.mode; draw(); state.root.querySelector(`[data-mode="${state.mode}"]`)?.focus(); }
      else if (el.hasAttribute('data-plan-save') || el.hasAttribute('data-plan-remove')) {
        const key = state.root.querySelector('[data-plan-story]')?.value;
        const story = state.planningStories?.find(s => text(s['Issue Key']) === key);
        if (!story || !state.canPlan?.() || state.planBusy) return;
        const target = el.hasAttribute('data-plan-remove') ? '' : state.planStage;
        if (target && !state.stages.includes(target)) return;
        state.planBusy = true; draw();
        Promise.resolve().then(() => state.onPlan?.(key, target)).catch(error => { if (typeof message === 'function') message(error.message, {tone:'warning'}); }).finally(() => { state.planBusy = false; draw(); });
      }
      else if (el.dataset.period) setPeriod(el.dataset.period);
      else if (el.dataset.tab) go(el.dataset.tab);
      else if (el.dataset.go) go(el.dataset.go);
      else if (el.dataset.done && state.meeting) {
        const item = stepState(state.tab).items[el.dataset.done];
        if (!item) return;
        item.done = !item.done;
        state.focusNext = item.done; draw(); state.focusNext = false; saveSoon();
      }
      else if (el.dataset.fold) { state.open.has(el.dataset.fold) ? state.open.delete(el.dataset.fold) : state.open.add(el.dataset.fold); draw(); }
      else if (el.dataset.type !== undefined) { state.type = state.type === el.dataset.type ? '' : el.dataset.type; draw(); }
      else if (el.dataset.cell) { state.cell = state.cell === el.dataset.cell ? null : el.dataset.cell; draw(); }
      else if (el.hasAttribute('data-cell-close')) { state.cell = null; draw(); }
      else if (el.hasAttribute('data-reload')) { state.cache.delete(cacheKey()); load(); }
      else if (el.hasAttribute('data-start')) meetingAction('start');
      else if (el.hasAttribute('data-end')) meetingAction('end');
      else if (el.hasAttribute('data-cancel')) {
        if (window.PIPlannerDialog) window.PIPlannerDialog.ask({ title: 'Discard this meeting?', body: 'The meeting and its root causes are removed. This cannot be undone.', confirmLabel: 'Discard meeting', cancelLabel: 'Keep meeting', tone: 'danger' }).then(ok => { if (ok) meetingAction('cancel'); });
        else if (typeof confirm !== 'function' || confirm('Discard this meeting and its root causes? This cannot be undone.')) meetingAction('cancel');
      }
    });
    state.root.addEventListener('change', event => {
      if (event.target.matches('[data-plan-stage]')) { state.planSprint = event.target.value; loadPlan(); }
      else if (event.target.matches('[data-stage]')) choose(event.target.value);
      // Leaving a root cause box only redraws when a reviewed item lost its cause, so the click that blurred it still lands.
      else if (event.target.matches('[data-cause]') && state.meeting) {
        const item = stepState(state.tab).items[event.target.dataset.cause];
        if (item && item.done && !text(item.cause)) draw();
      }
    });
    state.root.addEventListener('input', event => {
      if (!event.target.matches('[data-cause]') || !state.meeting) return;
      const item = stepState(state.tab).items[event.target.dataset.cause];
      if (!item) return;
      item.cause = event.target.value;
      // Typing never redraws: only this item's button follows whether a cause is written.
      const button = event.target.closest('.sv-item')?.querySelector('[data-done]');
      if (button && !item.done) { button.disabled = !text(item.cause); button.title = button.disabled ? 'Write the root cause first' : ''; }
      saveSoon();
    });
    // The elapsed time ticks without redrawing, so typing a root cause is never interrupted.
    setInterval(() => {
      const el = state.root && state.root.querySelector('[data-elapsed]');
      if (el && state.meeting) el.textContent = minutes(state.meeting.startedAt, new Date().toISOString());
    }, 30000);
  }

  /** scope: {team, basket, stages, stories (the team's Stories in the basket), schedule (basket calendar)}. */
  function mount(host, scope = {}) {
    if (!host) return;
    if (state.host !== host) {
      state.host = host;
      host.innerHTML = '<div class="sv"></div>';
      state.root = host.querySelector('.sv');
      bindOnce();
    }
    const team = String(scope.team || ''), basket = String(scope.basket || '');
    const planContext=JSON.stringify([team,basket,scope.account||'']);
    if(planContext!==state.planContext){state.planContext=planContext;state.planRequest++;state.planData=null;state.planList=[];state.planSprint='';state.planLoading=false;state.planError='';state.planPerson=undefined;}
    state.planningStories = scope.planningStories || []; state.planningRecords = scope.planningRecords || [];
    state.capacity = scope.capacity;
    state.onPlan = scope.onPlan; state.canPlan = scope.canPlan;
    state.records = scope.records || [];
    state.stories = scope.stories || []; state.schedule = scope.schedule || []; state.stages = scope.stages || [];
    if (!STEPS.some(s => s[0] === state.tab)) state.tab = STEPS[0][0];
    if (team !== state.team || basket !== state.basket || !state.stages.includes(state.stage)) {
      state.team = team; state.basket = basket; state.planPerson = undefined; state.planStage = '';
      choose(defaultStage(state.stages, state.schedule));
      return;
    }
    draw();
    if (!current() && !state.loading && !state.error) load();
  }

  window.PIPlannerSprint = { mount, unmount:clearHierarchyLayouts, sprintOf, phase, defaultStage, sprintDays, delayedStories, nextSprintGroups, typeDistribution, dayGrid, fmtHours,
    matchingCapacityStage, capacityBalance, sprintComparison, futureStages, meetingProgress, stepDone, itemDone, reviewItems, basketStats, STEPS, REVIEW };
})();
