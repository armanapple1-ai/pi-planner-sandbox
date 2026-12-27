/* Planning › Suggestion mode › related-team grid (30 November 2026), admin only like the mode itself.
 * While Suggestion mode is on, the sprint boxes (app.js capacitySidebar) become one grid: a row for
 * each selected team and every team sharing one of their stories in this basket (Jira's Related Teams, `Teams`),
 * and a column per stage 01–08 plus Total. Each row counts ALL of that team's stories in the basket, not only the
 * shared ones, with the team's own fields (people.js workloadFields): Dev Time by Dev Stage, Analysis Time by
 * Analysis Stage or Test Time by Test Stage. Planned hours follow the suggested plan for the sliders on screen
 * (stage-plan-hints.js stagePlanNow); while the sliders differ from the saved priorities, each cell also shows how
 * far it moved against the plan with the saved ones (an arrow under the bar, was → now and ± hours), and a collapsed
 * "What moved" line under the grid sums it up and lists the moved stories. Framework is split into Java and .NET.
 * Spec: docs/superpowers/specs/2026-11-29-suggestion-mode-team-grid-design.md
 */
(() => {
  'use strict';
  const GROUPS = ['Development', 'Analysis', 'Test'];
  const MINUS = '−';

  const groupOf = t => workloadFields(t).label;   // Development, Analysis or Test (planner-core.js teamWorkloadFields)
  const live = s => !isCancelledStory(s);

  // A team's rows: Framework is planned as Java and .NET against separate capacities wherever it appears.
  function split(t, own) {
    const group = groupOf(t);
    const teamPrefix = () => (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
    if (t !== 'Framework') return [{ team: t, tech: '', label: `${teamPrefix()}${t}`, group }];
    return [['java', 'Java'], ['dotnet', '.NET']].map(([tech, name]) => ({ team: t, tech, label: own ? name : `${teamPrefix()}Framework ${name}`, group }));
  }
  // Show every selected team, then the teams sharing any of their stories in this basket.
  function teams() {
    const selected = selectedPlanningTeams();
    const own = new Set(selected);
    const others = new Set();
    for (const s of planningScopeStories().filter(live)) {
      for (const t of [s.Team, ...(Array.isArray(s.Teams) ? s.Teams : [])]) if (t && !own.has(t)) others.add(t);
    }
    const rest = [...others].sort((a, b) => GROUPS.indexOf(groupOf(a)) - GROUPS.indexOf(groupOf(b)) || a.localeCompare(b));
    return [...selected.flatMap(t => split(t, selected.length === 1)), ...rest.flatMap(t => split(t, false))];
  }

  const storiesOf = (t, tech) => data.stories.filter(s => hasTeam(s, t) && storyBasket(s) === basket && live(s) && (!tech || storyTechnology(s) === tech));
  function load(byKey, t, tech, list) {
    const f = workloadFields(t);
    return PIPlannerStagePlanInput.stageLoad(byKey, storiesOf(t, tech), list, f.stage, s => estimateHours(s, f.time));
  }
  function capacityOf(stage, t, tech) {
    const entry = capacityEntry(stage, t, tech || technology);
    return entry?.hours == null || entry.status === 'unknown' ? null : Number(entry.hours);
  }

  /* The plan with the saved priorities, for the deltas: calculated once per workspace, basket and saved settings, in
   * a worker of its own (channel 'saved', stage-plan-async.js). Until it arrives the last one of this basket is used
   * (or no deltas); then Planning is drawn again (stage-plan-hints.js stagePlanArrived). */
  let saved = null, savedLast = null;
  function savedPlan() {
    const key = { data, stories: data.stories, basket, settings: JSON.stringify(stagePlanSaved()), blank: stagePlanAssumeBlank(), open: stagePlanAssumeOpen(), ranges: JSON.stringify(data.stagePlanRanges?.[basket] ?? null) };
    if (!saved || !Object.keys(key).every(k => saved.key[k] === key[k])) {
      const entry = saved = { key, plan: null, pending: true };
      stagePlanRequest(stagePlanSaved(), key.blank, undefined, { channel: 'saved', assumeOpen: key.open }).then(result => {
        entry.plan = { byKey: new Map(result.stories.map(s => [s.key, s])) };
        entry.pending = false;
        if (saved === entry) { savedLast = { data: key.data, basket: key.basket, plan: entry.plan }; stagePlanArrived(); }
      }, error => {
        if (error?.superseded) return;
        entry.pending = false;
        if (saved === entry) stagePlanArrived();
      });
    }
    return saved.plan || (saved.pending && savedLast?.data === data && savedLast.basket === basket ? savedLast.plan : null);
  }

  const sum = values => values.reduce((n, v) => n + v, 0);
  function rows() {
    const list = stages(), byKey = stagePlanNow()?.byKey || new Map();
    const base = window.PIPlannerSuggestionMode?.unsaved() ? savedPlan() : null;
    return teams().map(r => {
      const now = load(byKey, r.team, r.tech, list), before = base ? load(base.byKey, r.team, r.tech, list) : null;
      const cells = list.map((stage, i) => ({ stage, planned: now.planned[i], capacity: capacityOf(stage, r.team, r.tech),
        before: before ? before.planned[i] : null, delta: before ? now.planned[i] - before.planned[i] : null }));
      // Total compares like with like: only the stages whose capacity is known (all of them when none is).
      const known = cells.filter(c => c.capacity != null), counted = known.length ? known : cells;
      return { ...r, cells, unplaced: now.unplaced,
        total: { planned: sum(counted.map(c => c.planned)), capacity: known.length ? sum(known.map(c => c.capacity)) : null,
          before: before ? sum(counted.map(c => c.before)) : null, delta: before ? sum(counted.map(c => c.delta)) : null } };
    });
  }

  const hours = n => fmtWholeHours(Math.round(n));
  function delta(value) {
    if (value == null || Math.round(value) === 0) return '';
    const up = value > 0;
    return `<small class="suggestion-delta ${up ? 'is-up' : 'is-down'}">${up ? '+' : MINUS}${hours(Math.abs(value))}h</small>`;
  }
  const pctOf = (planned, limit) => limit == null ? '—' : limit ? Math.round(planned / limit * 100) + '%' : planned ? 'Over' : '0%';
  /* The bar (6 December 2026): one colour for the whole bar, the class capacityOverClass gives the cell: blue within
   * capacity, orange up to 110 % (over-warning), red above (over-danger, over-critical); planning-suggestions.css.
   * Bars are drawn on a track as long as the largest of capacity, planned now and planned with the saved priorities, so
   * with nothing changed an over-capacity bar is full, as before. While the sliders differ from the saved priorities,
   * an arrow under the bar runs from where the saved plan ended to where the plan ends now: green pointing left when
   * hours left the stage, amber pointing right when they arrived. The first <span> in the track is still the fill. */
  function cell(key, name, planned, capacity, change, before, factor, stage = null) {
    const total = stage === null;
    const limit = capacity == null ? null : capacity * factor;
    const moved = change != null && Math.round(change) !== 0;
    const scale = limit == null ? 0 : Math.max(limit, planned, moved ? before : 0);
    const at = v => scale ? Math.min(100, v / scale * 100) : 0;
    const over = capacityOverClass(planned, limit);
    const arrow = moved && scale ? `<div class="sg-move ${change < 0 ? 'is-down' : 'is-up'}" aria-hidden="true"><i class="sg-move-start" style="left:${at(before)}%"></i><i class="sg-move-shaft" style="left:${at(Math.min(before, planned))}%;width:${Math.abs(at(planned) - at(before))}%"></i><i class="sg-move-head" style="left:${at(planned)}%"></i></div>` : '';
    const label = `${esc(name)}: ${hours(planned)} planned hours; ${limit == null ? 'capacity not set' : hours(limit) + ' capacity hours'}${moved ? `; ${hours(before)} with the saved priorities` : ''}`;
    const pct = moved && limit != null ? `<span class="sg-was">${pctOf(before, limit)}</span><span class="sg-to" aria-hidden="true">→</span><b class="sg-pct">${pctOf(planned, limit)}</b>` : `<b class="sg-pct">${pctOf(planned, limit)}</b>`;
    return `<td class="sg-cell${total ? ' sg-total' : ''}${over ? ' ' + over : ''}${moved ? ' is-moved' : ''}" data-stage="${total ? 'Total' : esc(short(stage))}" data-capacity-key="${esc(key)}">
      <div class="capacity-mini-track" role="img" aria-label="${label}"><span style="width:${at(planned)}%"></span></div>${arrow}
      <div class="sg-line">${pct}</div><div class="sg-line"><span class="sg-hours">${hours(planned)} / ${limit == null ? '—' : hours(limit)}h</span>${delta(change)}</div></td>`;
  }

  /* What moved (6 December 2026): while the sliders differ from the saved priorities, one line under the grid says
   * which priorities changed, how many grid stories got another suggested stage and how many hours that is, and how
   * the work over capacity changed. It is collapsed by default; opening it lists each move (story, hours, stage from →
   * to), and hovering or focusing one outlines its old cell in green and its new one in amber. Rows use each team's own
   * stage field, so a story shared by a Dev and a Test team can move twice (Dev Stage and Test Stage). */
  let movesOpen = false;
  const stageAt = (byKey, record, field) => { const r = byKey.get(record?.['Issue Key']); return (r?.status === 'Suggested' && r.stages?.[field]) || record?.[field] || ''; };
  const short = s => s ? String(s).split('-').pop() : '—';
  function moves(list) {
    const now = stagePlanNow()?.byKey, base = window.PIPlannerSuggestionMode?.unsaved() ? savedPlan()?.byKey : null;
    if (!now || !base) return [];
    const out = [];
    for (const r of teams()) {
      const f = workloadFields(r.team);
      for (const s of storiesOf(r.team, r.tech)) {
        const from = stageAt(base, s, f.stage), to = stageAt(now, s, f.stage);
        if (from === to || base.get(key(s))?.status === 'Cancelled') continue;
        out.push({ key: key(s), summary: s.Summary || '', row: r, field: f.stage.replace(/ Stage$/, ''), from, to,
          fromAt: list.indexOf(from), toAt: list.indexOf(to), hours: Number(estimateHours(s, f.time)) || 0 });
      }
    }
    return out.sort((a, b) => b.hours - a.hours || a.key.localeCompare(b.key));
  }
  function changedPriorities() {
    const now = window.PIPlannerSuggestionMode.settings().criteria || {}, was = stagePlanSaved().criteria || {};
    const value = c => c?.enabled === false ? 0 : Number(c?.weight ?? 0);
    return STAGE_PLAN_CRITERIA.filter(c => value(now[c.id]) !== value(was[c.id])).map(c => ({ name: c.name, from: value(was[c.id]), to: value(now[c.id]) }));
  }
  function overHours(all, factor, pick) {
    return sum(all.flatMap(r => r.cells.map(c => c.capacity == null ? 0 : Math.max(0, pick(c) - c.capacity * factor))));
  }
  function movedHtml(all, list, factor) {
    if (!window.PIPlannerSuggestionMode?.unsaved()) return '';
    const items = moves(list), prios = changedPriorities(), stories = new Set(items.map(m => m.key)).size;
    const ob = overHours(all, factor, c => c.before ?? c.planned), on = overHours(all, factor, c => c.planned), od = Math.round(on) - Math.round(ob);
    const pills = prios.map(p => `<span class="sg-pill is-prio">${esc(p.name)} ${p.from}<span class="sg-to">→</span>${p.to}</span>`).join('');
    const pct = (v, l) => `${pctOf(v, l)} full`;
    const cards = items.length ? items.map(m => {
      const now = m.toAt >= 0 ? all.find(r => r.team === m.row.team && r.tech === m.row.tech)?.cells[m.toAt] : null;
      const was = m.fromAt >= 0 ? all.find(r => r.team === m.row.team && r.tech === m.row.tech)?.cells[m.fromAt] : null;
      const lim = c => c?.capacity == null ? null : c.capacity * factor;
      const why = [was ? `${short(m.from)} was ${pct(was.before ?? was.planned, lim(was))}` : '', now ? `${short(m.to)} is now ${pct(now.planned, lim(now))}` : ''].filter(Boolean).join(' · ');
      return `<li tabindex="0" data-from="${esc(`${m.row.team}|${m.row.tech}|${m.from}`)}" data-to="${esc(`${m.row.team}|${m.row.tech}|${m.to}`)}" aria-label="${esc(`${m.key}, ${hours(m.hours)} hours, ${m.field} Stage ${short(m.from)} to ${short(m.to)}`)}">
        <span class="sg-move-key">${esc(m.key)}</span><span class="sg-move-hours">${hours(m.hours)}h</span>
        <span class="sg-move-path">${esc(m.field)} <span class="is-from">${esc(short(m.from))}</span> → <span class="is-to">${esc(short(m.to))}</span></span>
        <span class="sg-move-why"><span dir="auto">${esc(m.row.label)} · ${esc(m.summary)}</span>${why ? `<br>${esc(why)}` : ''}</span></li>`;
    }).join('') : '<li class="is-empty">No story got another suggested stage. Scores changed, but every story kept its stage.</li>';
    return `<ul class="sg-legend" aria-label="What the bars show"><li><i class="sg-key-left" aria-hidden="true"></i>Hours left the stage</li><li><i class="sg-key-arrived" aria-hidden="true"></i>Hours arrived</li><li><i class="sg-key-bar" aria-hidden="true"></i>Within capacity</li><li><i class="sg-key-bar is-warn" aria-hidden="true"></i>Up to 110%</li><li><i class="sg-key-bar is-crit" aria-hidden="true"></i>Over 110%</li></ul>
      <section class="sg-moved" aria-label="What moved with the priorities on screen">
      <button type="button" class="sg-moved-line" aria-expanded="${movesOpen}" aria-controls="sg-moves">
        <svg class="sg-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg>
        <strong>What moved</strong>${pills}<span class="sg-sep" aria-hidden="true"></span>
        <span class="sg-pill"><b>${stories}</b> ${stories === 1 ? 'story' : 'stories'} · <b>${hours(sum(items.map(m => m.hours)))}h</b></span>
        <span class="sg-sep" aria-hidden="true"></span><span class="sg-pill"><span class="sg-muted">Over capacity</span> ${hours(ob)}h<span class="sg-to">→</span><b>${hours(on)}h</b></span>
        ${od ? `<span class="sg-pill ${od < 0 ? 'is-good' : 'is-bad'}">${od < 0 ? '▼' : '▲'} ${hours(Math.abs(od))}h</span>` : ''}
        <span class="sg-grow"></span><span class="sg-muted">${movesOpen ? 'Hide' : 'Show'} stories</span></button>
      <ul class="sg-moves" id="sg-moves"${movesOpen ? '' : ' hidden'}>${cards}</ul></section>`;
  }
  function highlight(li) {
    document.querySelectorAll('.suggestion-team-grid .is-from-hl, .suggestion-team-grid .is-to-hl').forEach(td => td.classList.remove('is-from-hl', 'is-to-hl'));
    if (!li?.dataset.from) return;
    document.querySelector(`.suggestion-team-grid td[data-capacity-key="${CSS.escape(li.dataset.from)}"]`)?.classList.add('is-from-hl');
    document.querySelector(`.suggestion-team-grid td[data-capacity-key="${CSS.escape(li.dataset.to)}"]`)?.classList.add('is-to-hl');
  }
  document.addEventListener('click', e => {
    const line = e.target.closest?.('.suggestion-team-grid .sg-moved-line');
    if (!line) return;
    movesOpen = !movesOpen;
    line.setAttribute('aria-expanded', String(movesOpen));
    line.querySelector('.sg-grow + .sg-muted').textContent = `${movesOpen ? 'Hide' : 'Show'} stories`;
    document.getElementById('sg-moves').hidden = !movesOpen;
  });
  for (const type of ['mouseover', 'focusin']) document.addEventListener(type, e => { const li = e.target.closest?.('.suggestion-team-grid .sg-moves li'); if (li) highlight(li); });
  for (const type of ['mouseout', 'focusout']) document.addEventListener(type, e => { if (e.target.closest?.('.suggestion-team-grid .sg-moves li') && !e.relatedTarget?.closest?.('.sg-moves li')) highlight(null); });

  // Shown instead of the rows until the whole basket is read and its plan calculated (ready(), below).
  function waiting(columns) {
    const text = state.basket === basket && state.status === 'failed'
      ? 'The basket couldn’t be read from Jira, so no suggestions were calculated. Refresh from Jira to try again.'
      : 'Suggestions are calculated for the whole basket, every team at once, after all its stories and every team’s capacity are read from Jira.';
    return `<tr class="sg-waiting"><td colspan="${columns}">${esc(text)}</td></tr>`;
  }
  function html(factor = 1) {
    const list = stages(), plan = stagePlanNow(), all = plan ? rows() : [];
    const head = `<thead><tr><th scope="col">Team</th>${list.map(s => `<th scope="col" title="${esc(s)}">${esc(s.split('-').pop())}</th>`).join('')}<th scope="col">Total</th></tr></thead>`;
    const body = !plan ? waiting(list.length + 2) : all.map(r => {
      const id = `${r.team}|${r.tech}`, name = r.label;
      return `<tr data-team="${esc(r.team)}" data-tech="${esc(r.tech)}"><th scope="row"><span class="sg-team">${esc(name)}</span><small>${esc(r.group)}${r.unplaced ? ` · ${r.unplaced} without a stage` : ''}</small></th>`
        + r.cells.map(c => cell(`${id}|${c.stage}`, `${name} ${c.stage}`, c.planned, c.capacity, c.delta, c.before, factor, c.stage)).join('')
        + cell(`${id}|total`, `${name} total`, r.total.planned, r.total.capacity, r.total.delta, r.total.before, factor) + '</tr>';
    }).join('');
    const selected = selectedPlanningTeams();
    const teamPrefix = () => (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  const title = selected.length === 1 ? `Teams sharing stories with ${teamPrefix()}${selected[0]}` : 'Selected teams and teams sharing their stories';
    return `<aside class="panel capacity-sidebar suggestion-team-grid" aria-label="${esc(title)}">
      <div class="sg-head"><h2>${esc(title)}</h2><div class="sg-fetch"><span class="suggestion-fetch" role="status">${esc(statusLine())}</span><button type="button" id="suggestion-fetch-refresh"${state.status === 'running' ? ' disabled' : ''}>Refresh from Jira</button></div></div>
      <div class="sg-scroll"><table class="suggestion-team-grid-table">${head}<tbody>${body}</tbody></table></div>
      ${movedHtml(all, list, factor)}
      <p class="capacity-mini-note">Counts every story of each team in this basket, from every production team. Planned hours follow the priorities on screen.</p></aside>`;
  }

  /* Gathering the whole basket (the PI) from Jira, so the plan never depends on what other teams happened to refresh
   * or on which team is selected (7 December 2026):
   * 1. every Story in the basket, in one search (/api/jira/refresh-all-teams, basket_refresh.py; Manage access),
   * 2. the capacity of every team with a story in the basket (/api/jira/resources, one after another; Refresh access),
   * 3. the workspace again (app.js refresh()).
   * Only then is the basket ready(): stage-plan-hints.js stagePlanNow() calculates the suggestions for every team of the
   * basket at once, and the selected team's grid, hints and chart show their part of that one plan. Choosing another
   * team reads nothing and calculates nothing again. A team whose capacity Jira can't give (no Team issue for the
   * basket) is named in the status line and planned with the capacity already stored for it, or as unknown.
   * Automatically once each time the mode is turned on for a basket, reading only what this browser hasn't read in the
   * last 30 minutes; "Refresh from Jira" reads everything again. Never on a slider move or a timer, never without Jira,
   * and only for the suggestion admin. A failed story read changes nothing (refresh_all writes only when every step
   * succeeds), so a basket that was ready stays ready with the data it had. */
  const memoryKey = () => 'sp-suggestion-fetch:' + (workspaceAccount || 'sandbox'), FRESH_MS = 30 * 60 * 1000;
  let state = { basket: '', status: 'idle', done: 0, total: 0, message: '', finishedAt: null }, running = null, reading = '';
  const started = new Set();    // baskets whose automatic run this turn-on has had
  const complete = new Set();   // baskets read completely (stories, then every team's capacity) in this page
  const sandbox = () => (typeof window === 'object' && window.PIPlannerConfig?.sandboxOnly !== false) || /[?&](sandbox|demo)=1/.test(location.search);
  const connected = () => sandbox() || (typeof jiraInfo !== 'undefined' && !!jiraInfo);
  const busy = () => typeof jiraBusy !== 'undefined' && !!jiraBusy;   // the header's own Jira refresh is running
  // When this browser last read a basket's stories ({stories:{basket:ms}}) and a team's capacity ({capacity:{'team|basket':ms}}).
  function memory() {
    try { const m = JSON.parse(localStorage.getItem(memoryKey()) || '{}'); return { stories: { ...(m.stories || {}) }, capacity: { ...(m.capacity || {}) } }; }
    catch { return { stories: {}, capacity: {} }; }
  }
  function remember(update) {
    try { const m = memory(); update(m); localStorage.setItem(memoryKey(), JSON.stringify(m)); } catch { /* not remembered: read again next time */ }
  }
  const fresh = at => !!at && Date.now() - at < FRESH_MS;
  // Every production team with a live story in basket b, as owner or related team: the capacities the plan weighs.
  let memo = null;
  function basketTeams(b = basket) {
    if (memo && memo.stories === data.stories && memo.basket === b) return memo.list;
    const known = new Set(data.teams || []), names = new Set();
    for (const s of data.stories || []) {
      if (storyBasket(s) !== b || !live(s)) continue;
      for (const t of [s.Team, ...(Array.isArray(s.Teams) ? s.Teams : [])]) if (t && (!known.size || known.has(t))) names.add(t);
    }
    const list = [...names].sort((a, c) => GROUPS.indexOf(groupOf(a)) - GROUPS.indexOf(groupOf(c)) || a.localeCompare(c));
    memo = { stories: data.stories, basket: b, list };
    return list;
  }
  // Whether basket b's data is all here: never while it is being read, then once read completely in this page, or
  // when this browser read its stories and every one of its teams' capacity in the last 30 minutes.
  function ready(b = basket) {
    if (!b || reading === b) return false;
    if (complete.has(b)) return true;
    const m = memory();
    if (!fresh(m.stories[b]) || !basketTeams(b).every(name => fresh(m.capacity[`${name}|${b}`]))) return false;
    complete.add(b);
    return true;
  }
  const clock = at => { const d = new Date(at); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  // Only the run of the basket on screen speaks, whichever team is selected; an older one finishes quietly.
  const statusLine = () => state.basket === basket ? state.message : '';
  function set(patch) {
    state = { ...state, ...patch };
    const line = document.querySelector('.suggestion-team-grid .suggestion-fetch');
    if (line) line.textContent = statusLine();
    const button = document.getElementById('suggestion-fetch-refresh');
    if (button) button.disabled = state.status === 'running';
  }
  // What the status line says for a basket without a run of its own just now.
  function remembered(b) {
    const at = memory().stories[b];
    return at ? { basket: b, status: 'skipped', message: `Fetched from Jira ${clock(at)}`, finishedAt: new Date(at).toISOString() }
      : { basket: b, status: 'idle', message: '', finishedAt: null };
  }
  // stories: read the basket's stories first; all: read every basket team's capacity, not only the ones not read lately.
  async function run(b, { stories, all }) {
    const label = typeof basketLabelOf === 'function' ? basketLabelOf(b) : '';
    const wasComplete = complete.has(b);
    let changed = false, unresolved = '';
    reading = b; complete.delete(b);
    set({ basket: b, status: 'running', done: 0, total: 0, message: stories ? 'Reading the basket’s stories from Jira…' : 'Reading capacity from Jira…' });
    try {
      if (stories) {
        const reply = await api('/api/jira/refresh-all-teams', { basket: b, basketLabel: label });
        const keys = reply?.hierarchySkipped || [];
        if (keys.length) unresolved = ` · ${keys.length} ${keys.length === 1 ? 'story' : 'stories'} not refreshed, linked under several parent Changes in Jira: ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''}`;
        changed = true;
        remember(m => { m.stories[b] = Date.now(); });
        await refresh({ renderNow: false });
      }
      // The capacity of every team in the basket, from the stories just read. Stopped if another basket was chosen
      // meanwhile (that basket gets its own run); this one runs again when it is chosen again.
      const known = memory().capacity;
      const names = basketTeams(b).filter(name => all || !fresh(known[`${name}|${b}`])), missing = [];
      for (const [i, name] of names.entries()) {
        if (b !== basket) { started.delete(b); set({ status: 'stopped', message: '' }); return; }
        set({ done: i, total: names.length, message: `Reading capacity · ${i + 1} of ${names.length} teams in the basket` });
        const reply = await api('/api/jira/resources', { team: name, basket: b, basketLabel: label }).catch(error => ({ success: false, error: error.message }));
        changed = true;
        if (reply?.success === false) missing.push(name);
        else remember(m => { m.capacity[`${name}|${b}`] = Date.now(); });
      }
      // Everything the plan needs is here: calculate it for the whole basket with the workspace read again.
      await refresh({ renderNow: false });
      complete.add(b); reading = '';
      render();
      const at = Date.now();
      set({ status: 'done', done: names.length, total: names.length, finishedAt: new Date(at).toISOString(),
        message: `Fetched from Jira ${clock(memory().stories[b] || at)} · ${basketTeams(b).length} teams` + unresolved
          + (missing.length ? ` · capacity of ${missing.map(name => `${((typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-')}${name}`).join(', ')} couldn’t be read` : '') });
    } catch (error) {
      // Nothing was read yet: the basket keeps the data, and the readiness, it had.
      if (!changed && wasComplete) complete.add(b);
      reading = '';
      set({ status: 'failed', message: error?.message || String(error) });
      if (b === basket) render();   // the kept plan, or the grid saying the basket couldn't be read
    } finally {
      if (reading === b) reading = '';
    }
  }
  function ensureFresh({ force = false } = {}) {
    if (running) return running;   // one run at a time; when it ends, sync() gives a changed basket its own
    if (!window.PIPlannerSuggestionMode?.allowed()) return Promise.resolve();
    const b = basket;
    if (!connected()) { set({ basket: b, status: 'idle', message: 'Connect Jira to read every team’s stories and capacity in this basket. Suggestions are calculated once they are read.' }); return Promise.resolve(); }
    if (busy()) return Promise.resolve();   // tried again on the next redraw, once the header refresh has finished
    let stories = true;
    if (!force) {
      if (started.has(b)) {
        // Back on a basket already handled this turn-on: say when it was fetched, unless its own status shows.
        if (state.basket !== b) set(remembered(b));
        return Promise.resolve();
      }
      started.add(b);
      const m = memory();
      stories = !fresh(m.stories[b]);
      if (!stories && ready(b)) { set(remembered(b)); return Promise.resolve(); }
    }
    started.add(b);
    running = run(b, { stories, all: force }).finally(() => { running = null; window.PIPlannerSuggestionMode?.sync(); });
    return running;
  }
  // The mode was turned off (or Planning left): the next turn-on gets its automatic run again.
  const reset = () => { started.clear(); complete.clear(); };
  const fetchState = () => ({ ...state });
  // A manual refresh: the suggestions leave the screen until the basket is read again.
  document.addEventListener('click', e => {
    if (!e.target.closest?.('#suggestion-fetch-refresh')) return;
    ensureFresh({ force: true });
    if (running) render();
  });

  window.PIPlannerSuggestionGrid = { teams, basketTeams, rows, html, fetchState, ensureFresh, ready, reset };
})();
