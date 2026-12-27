/* PI Plan screen (8 December 2026): a team's Candidate stories with no Basket, ticked in this browser and applied
 * to a target basket in Jira. The table is the shared story hierarchy (storyHierarchyProfile + its opt-in pick
 * checkboxes); the maths is PIPlannerPIPlanModel (pi-plan-model.js). Ticks are kept in localStorage per Jira account,
 * team and basket: nothing unapplied reaches the server. Only Apply writes, through /api/jira/pi-plan/apply, which
 * needs Publish and confirms each story by reading it back. See docs/superpowers/specs/2026-12-08-pi-plan-tab-design.md. */
(() => {
  'use strict';
  const teamPrefix = () => (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  const H = () => window.PIPlannerStoryHierarchy, M = () => window.PIPlannerPIPlanModel;
  const TARGET = /^[0-9]{3}[1-4]$/, CHUNK = 25, DEFAULT_BASKET = (typeof window === 'object' && window.PIPlannerConfig?.secondaryBasket) || '2604';
  const PUBLISH_TIP = 'You need the Publish permission to change Jira.';
  const SERVER_NOT_SENT = 'Not sent: an earlier story failed';
  const NO_ANSWER = "PI Planner didn't answer, so this save is unknown. Check the story in Jira before applying again.";
  // pi_plan.EARLIER_UNCONFIRMED: the server's gate held this story because an earlier save is still unconfirmed.
  const EARLIER_UNCONFIRMED = 'An earlier save of this issue is unconfirmed. Check it in Jira first.';
  const fresh = () => ({team: '', workspaceTeam: '', basket: DEFAULT_BASKET, cache: new Map(), loading: '', error: '',
    ticks: new Set(), tickKey: '', memory: new Map(), allTechnologies: false,
    manualChanges: [], manualKey: '', manualMemory: new Map(),
    addOpen: false, addInput: '', addBusy: false, addError: '', addNotice: '',
    expanded: new Set(), collapsed: new Set(), running: false, progress: ''});
  let state = fresh(), epoch = 0, host = null, release = null, profile = null, groupKeys = new Map(), groupStories = new Map();
  const CHANGE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
  const devHours = row => estimateHours(row, 'Dev Time');
  const decorated = new WeakMap(), selectionCache = new WeakMap();
  let bulk = {keys: [], extra: 0};
  const keyOf = row => String(row?.['Issue Key'] || '');
  const whole = n => Math.round(Number(n) || 0).toLocaleString('en-US');
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const account = () => String((typeof jiraInfo !== 'undefined' && jiraInfo?.username) || workspaceAccount || '').trim().toLowerCase();
  const current = () => state.cache.get(state.team + '|' + state.basket) || null;
  const field = () => workloadFields(state.team).time;
  const hours = row => estimateHours(row, field());
  // Planning shares the last individual technology. All is local to PI Plan.
  const techFilter = () => state.team === 'Framework' && !state.allTechnologies ? technology : 'all';
  const counts = row => !isCancelledStory(row) && (techFilter() === 'all' || storyTechnology(row) === technology);
  const canPublish = () => !window.PIPlannerAccess || window.PIPlannerAccess.can('publish') !== false;
  const store = () => { try { return localStorage; } catch { return null; } };
  // Persian text gets its own RTL block (docs/persian-text.md); other text keeps the browser's own direction.
  const dirOf = text => (String(text).match(/[؀-ۿ]/g) || []).length > (String(text).match(/[A-Za-z]/g) || []).length
    ? ' dir="rtl" lang="fa"' : ' dir="auto"';

  const isStoryType = row => String(row?.['Issue Type'] || 'Story').trim().toLowerCase() === 'story';
  const isPickable = row => !!row && !row['Dependency Unavailable'] && isStoryType(row) && !row.Basket && !row['Basket Label'];
  const belongsToTeam = (row, t = state.team) => !!row && !row['Other Team'] && (row.Team === t || (Array.isArray(row.Teams) && row.Teams.includes(t)));
  function candidates(d) {
    if (!decorated.has(d)) decorated.set(d, (d.stories || []).map(row => {
      const extra = [];
      if (row.Basket || row['Basket Label']) {
        extra.push({kind: 'data-tag', icon: 'lock', tone: 'neutral', label: `Already in basket ${row.Basket || row['Basket Label']} · read-only`});
      } else {
        if (row['Old Dev Stage']) extra.push({kind: 'data-tag', icon: 'alert', tone: 'warning', label: `Old stage ${row['Old Dev Stage']} will be cleared`});
        if (row['Not Candidate']) {
          const label = row['Manual Added']
            ? 'Added manually · not marked Candidate in Jira'
            : 'Sibling under this Change · not marked Candidate in Jira';
          extra.push({kind: 'data-tag', icon: row['Manual Added'] ? 'plus' : 'info', tone: 'info', label});
        }
      }
      return extra.length ? {...row, 'Hierarchy Tags': [...(row['Hierarchy Tags'] || []), ...extra]} : row;
    }));
    return decorated.get(d);
  }
  // Use the same directional branches as the shared hierarchy, including closed ones.
  // A Story can appear as a root, a predecessor and a successor but has only one tick.
  function selectionScope(d) {
    const cached = selectionCache.get(d);
    if (cached && cached.stories === d.stories && cached.dependencies === d.dependencies) return cached;
    const stories = candidates(d);
    // Jira's same-stage links are dependencies without a predecessor direction.
    // Present them in the shared hierarchy as labelled children.
    const records = [...(d.dependencies || []), ...stories].map(row => {
      if (!row['Finish Together']) return row;
      const keys = new Set(String(row['Finish Together']).split(/[,;\s]+/).filter(Boolean));
      keys.delete(keyOf(row));
      return {...row, 'Hierarchy Children': [...keys].map(key => ({key, relation: 'Finish together'}))};
    });
    const graph = H().graph(records);
    const branches = new Map(), eligible = new Map();
    for (const story of stories) {
      const key = keyOf(story);
      const keys = new Set();
      const add = id => {
        const row = graph.get(id);
        if (!isPickable(row)) return;
        eligible.set(id, row);
        keys.add(id);
      };
      add(key);
      for (const entry of H().dependencyTree(graph, key, {includeChildren: true})) add(entry.key);
      branches.set(key, keys);
    }
    const result = {stories: d.stories, dependencies: d.dependencies, graph, branches, eligible};
    selectionCache.set(d, result);
    return result;
  }
  const pickableMap = d => selectionScope(d).eligible;
  function ticked(d) {
    if (!state.ticks.size) return [];
    const eligible = pickableMap(d);
    const keys = new Set(state.ticks);
    const out = [];
    for (const group of M().groupsByRank(candidates(d), compareChangeRanks)) {
      for (const row of group.stories) {
        const key = keyOf(row);
        if (keys.delete(key) && eligible.has(key)) out.push(eligible.get(key));
      }
    }
    for (const key of [...keys].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}))) {
      if (eligible.has(key)) out.push(eligible.get(key));
    }
    return out;
  }
  const numOrNull = raw => (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null);
  const formatPlannable = n => {
    const v = numOrNull(n);
    return v == null ? '—' : String(Math.round(v * 100) / 100);
  };
  // The target basket's team capacity & resource metrics from the Jira Team issue (teamCapacity, with tsrCapacity fallback).
  function capacity(d) {
    const tc = d?.teamCapacity || null;
    const hours = numOrNull(tc ? tc.tsr : d?.tsrCapacity?.hours);
    const bug = numOrNull(tc?.bug);
    const basketBug = numOrNull(tc?.basketBug);
    const bugOnly = numOrNull(tc?.bugOnly);
    const buffer = numOrNull(tc?.buffer);
    const total = numOrNull(tc?.total);
    const members = numOrNull(tc?.members);
    const totalPlannable = numOrNull(tc?.totalPlannable);
    return {
      hours, bug, basketBug, bugOnly, buffer, total, members, totalPlannable,
      teamIssue: tc?.teamIssue || d?.tsrCapacity?.teamIssue || '',
      warning: tc?.warning || d?.tsrCapacity?.warning || ''
    };
  }
  function figures(d) {
    const allOwn = [...pickableMap(d).values()].filter(row => belongsToTeam(row));
    const chosen = ticked(d);
    const chosenOwn = chosen.filter(row => belongsToTeam(row));
    const chosenOtherTeam = chosen.filter(row => !belongsToTeam(row));
    const filled = (d.filled || []).filter(counts), picked = chosenOwn.filter(counts), cap = capacity(d);
    return {sum: M().summary({capacity: cap.hours, filled, picked, hours}), cap, all: allOwn, filled, chosen, chosenOwn, chosenOtherTeam, picked, customers: M().customers(allOwn, picked, hours)};
  }

  // ---- Ticks: this browser only, keyed by account, team and basket ------------------------------------------------
  // With no known account name the ticks stay in memory only, so two accounts can never share a storage key.
  const MEMORY = '\u0000memory:';
  const tickKeyFor = (team, basket) => account() ? M().tickKey(account(), team, basket) : `${MEMORY}${team}:${basket}`;
  function readTickSet(tickKey) {
    if (tickKey.startsWith(MEMORY)) return new Set(state.memory.get(tickKey) || []);
    return store() ? M().readTicks(store(), tickKey) : new Set();
  }
  function writeTickSet(tickKey, set) {
    if (tickKey.startsWith(MEMORY)) { state.memory.set(tickKey, [...set]); return; }
    try { M().writeTicks(store(), tickKey, set); } catch { /* storage full or blocked */ }
  }
  function syncTicks() {
    const tickKey = tickKeyFor(state.team, state.basket);
    if (tickKey === state.tickKey) return;
    state.tickKey = tickKey;
    state.ticks = readTickSet(tickKey);
  }
  function saveTicks() { writeTickSet(state.tickKey, state.ticks); }

  // ---- Manually added Changes: this browser only, keyed by account, team and basket ------------------------------
  const manualKeyFor = (team, basket) => account() ? M().manualKey(account(), team, basket) : `${MEMORY}${team}:${basket}`;
  function readManualList(mKey) {
    if (mKey.startsWith(MEMORY)) return [...(state.manualMemory.get(mKey) || [])];
    return store() ? M().readManualChanges(store(), mKey) : [];
  }
  function writeManualList(mKey, list) {
    if (mKey.startsWith(MEMORY)) { state.manualMemory.set(mKey, [...list]); return; }
    try { M().writeManualChanges(store(), mKey, list); } catch { /* storage full or blocked */ }
  }
  function syncManualChanges() {
    const mKey = manualKeyFor(state.team, state.basket);
    if (mKey === state.manualKey) return;
    state.manualKey = mKey;
    state.manualChanges = readManualList(mKey);
  }
  function saveManualChanges() { writeManualList(state.manualKey, state.manualChanges); }
  function skipSummary(skipped) {
    if (!skipped || typeof skipped !== 'object') return '';
    const parts = [];
    if (skipped.alreadyBasketed) parts.push(`${skipped.alreadyBasketed} already in a basket`);
    if (skipped.otherTeam) parts.push(`${skipped.otherTeam} on another team`);
    if (skipped.nonStory) parts.push(`${plural(skipped.nonStory, 'non-story', 'non-stories')}`);
    if (skipped.unreadable) parts.push(`${skipped.unreadable} unreadable`);
    return parts.join(', ');
  }
  async function addChange(rawInput) {
    const d = current();
    if (!d || state.addBusy || state.running) return;
    const key = M().parseChangeInput(rawInput);
    state.addInput = String(rawInput || '').trim();
    if (!key) {
      state.addError = 'Enter a Change key, such as CHG-1001.';
      state.addNotice = '';
      draw();
      host?.querySelector('#pi-plan-change-key')?.focus();
      return;
    }
    syncManualChanges();
    if (state.manualChanges.includes(key)) {
      state.addNotice = `${key} is already added to this list.`;
      state.addError = '';
      draw();
      return;
    }
    const team = state.team, basket = state.basket, ticket = epoch;
    state.addBusy = true; state.addError = ''; state.addNotice = '';
    draw();
    try {
      const reply = await api('/api/jira/pi-plan/change', {team, basket, key});
      if (ticket !== epoch || state.team !== team || state.basket !== basket) return;
      const changeKey = reply?.change?.key || key;
      const existing = new Set((d.stories || []).map(keyOf));
      const incoming = Array.isArray(reply?.stories) ? reply.stories : [];
      const added = incoming.filter(row => !existing.has(keyOf(row)));
      const pickableIncoming = incoming.filter(isPickable);
      const newPickable = added.filter(isPickable);
      const skipText = skipSummary(reply?.skipped);
      if (!pickableIncoming.length) {
        state.addError = skipText
          ? `${changeKey} has no unbasketed stories (${skipText}).`
          : `${changeKey} has no child stories.`;
        state.addNotice = '';
      } else if (!newPickable.length) {
        state.addNotice = `All unbasketed stories of ${changeKey} are already in the list.${skipText ? ` (${skipText})` : ''}`;
        state.addError = '';
      } else {
        d.stories = [...(d.stories || []), ...added];
        const depKeys = new Set((d.dependencies || []).map(keyOf));
        const extraDeps = (Array.isArray(reply?.dependencies) ? reply.dependencies : []).filter(row => !depKeys.has(keyOf(row)));
        if (extraDeps.length) d.dependencies = [...(d.dependencies || []), ...extraDeps];
        if (Array.isArray(reply?.warnings) && reply.warnings.length) {
          d.warnings = [...new Set([...(d.warnings || []), ...reply.warnings])];
        }
        decorated.delete(d);
        profile = null;
        if (!state.manualChanges.includes(changeKey)) {
          state.manualChanges = [...state.manualChanges, changeKey];
          saveManualChanges();
        }
        state.addInput = '';
        state.addNotice = `Added ${plural(newPickable.length, 'unbasketed story', 'unbasketed stories')} from ${changeKey}${added.length > newPickable.length ? ` (+${added.length - newPickable.length} read-only)` : ''}${skipText ? ` (${skipText})` : ''}.`;
        state.addError = '';
      }
    } catch (error) {
      if (ticket !== epoch || state.team !== team || state.basket !== basket) return;
      state.addError = error.message;
      state.addNotice = '';
    } finally {
      if (ticket === epoch) {
        state.addBusy = false;
        if (state.team === team && state.basket === basket) draw();
      }
    }
  }
  function removeManualChange(changeKey) {
    const d = current();
    syncManualChanges();
    state.manualChanges = state.manualChanges.filter(k => k !== changeKey);
    saveManualChanges();
    if (d) {
      d.stories = (d.stories || []).filter(row => !(row['Manual Added'] && row.Change === changeKey));
      decorated.delete(d);
      profile = null;
      const kept = M().pruneTicks(state.ticks, [...pickableMap(d).keys()]);
      if (kept.size !== state.ticks.size) { state.ticks = kept; saveTicks(); }
    }
    state.addNotice = `Removed ${changeKey} from this list.`;
    state.addError = '';
    draw();
  }

  // ---- Loading -------------------------------------------------------------------------------------------------------
  async function load(force = false) {
    const team = state.team, basket = state.basket, id = team + '|' + basket, ticket = epoch;
    if (!team || (!force && state.cache.has(id)) || state.loading === id) return;
    syncManualChanges();
    const manual = [...state.manualChanges];
    state.loading = id; state.error = '';
    draw();
    try {
      const payload = manual.length ? {team, basket, manualChanges: manual} : {team, basket};
      const result = await api('/api/jira/pi-plan', payload);
      if (ticket !== epoch) return;
      state.cache.set(id, result);
      if (state.team === team && state.basket === basket) {
        syncTicks();
        syncManualChanges();
        if (state.manualChanges.length) {
          const activeManual = new Set((result.stories || []).filter(r => r['Manual Added'] && r.Change && isPickable(r)).map(r => r.Change));
          const keptManual = state.manualChanges.filter(k => activeManual.has(k));
          if (keptManual.length !== state.manualChanges.length) { state.manualChanges = keptManual; saveManualChanges(); }
        }
        // Keys that are no longer pickable (moved, given a basket in Jira, or no longer returned) are dropped.
        const kept = M().pruneTicks(state.ticks, [...pickableMap(result).keys()]);
        if (kept.size !== state.ticks.size) { state.ticks = kept; saveTicks(); }
      }
    } catch (error) {
      if (ticket !== epoch) return;
      if (state.team === team && state.basket === basket) state.error = error.message;
    } finally {
      if (ticket === epoch && state.loading === id) state.loading = '';
    }
    if (ticket === epoch && state.team === team && state.basket === basket) draw();
  }

  // ---- Drawing -------------------------------------------------------------------------------------------------------
  function teamSelectHtml(teams) {
    const linesMap = typeof data === 'object' && data.teamLines && Object.keys(data.teamLines).length ? data.teamLines : null;
    const groupsMap = (typeof data === 'object' && data.teamGroups) || {};
    if (linesMap && window.PITeamLines) {
      const grouped = window.PITeamLines.groupTeams(teams, linesMap, data.lineOrder);
      const body = grouped.map(({line, teams: members}) =>
        `<optgroup label="${esc(line)}">${members.map(t => `<option value="${esc(t)}" data-line="${esc(line)}" data-group="${esc(groupsMap[t] || 'Development')}"${t === state.team ? ' selected' : ''}>${esc(teamPrefix())}${esc(t)}</option>`).join('')}</optgroup>`
      ).join('');
      return `<select id="pi-plan-team" data-group-mode="line">${body}</select>`;
    }
    return `<select id="pi-plan-team">${teams.map(t => `<option value="${esc(t)}"${t === state.team ? ' selected' : ''}>${esc(teamPrefix())}${esc(t)}</option>`).join('')}</select>`;
  }
  function toolbar() {
    const teams = availableTeams(), apply = applyState(), d = current();
    const tech = state.team === 'Framework' ? `<div class="segmented pi-plan-tech" role="group" aria-label="Framework technology">${[['all', 'All'], ['java', 'Java'], ['dotnet', '.NET']]
      .map(([value, label]) => `<button type="button" data-pi-tech="${value}" aria-pressed="${techFilter() === value}" class="${techFilter() === value ? 'on' : ''}">${label}</button>`).join('')}</div>` : '';
    return `<div class="pi-plan-toolbar" role="group" aria-label="PI Plan controls">
      <label>Team ${teamSelectHtml(teams)}</label>
      <label>Basket <input id="pi-plan-basket" value="${esc(state.basket)}" inputmode="numeric" maxlength="4" size="5" autocomplete="off" aria-describedby="pi-plan-basket-error"></label>
      ${tech}<button type="button" data-pi-refresh${state.loading ? ' disabled' : ''}>↻ Refresh</button>
      <button type="button" class="pi-plan-add-btn" data-pi-add-toggle aria-expanded="${state.addOpen}" aria-controls="pi-plan-manual-bar"${!d || state.running ? ' disabled' : ''}>${CAP_ICONS.addChange}<span>Add Change</span></button>
      <div class="pi-plan-actions">
        <div class="planning-search" data-planning-search></div>
        <span class="pi-plan-progress" role="status">${esc(state.progress || (state.loading && current() ? 'Refreshing…' : ''))}</span>
        <button type="button" class="primary" data-pi-apply${apply.disabled ? ' disabled' : ''} title="${esc(apply.title)}">${esc(apply.text)}</button>
      </div>
    </div><p class="pi-plan-field-error" id="pi-plan-basket-error" role="alert"></p>`;
  }
  function manualBarHtml(d) {
    const chips = d ? state.manualChanges : [];
    const show = state.addOpen || chips.length || state.addNotice || state.addError;
    if (!show) return '';
    const form = state.addOpen ? `<form class="pi-plan-add-form" data-pi-add-form>
      <label for="pi-plan-change-key">Add Change</label>
      <input id="pi-plan-change-key" type="text" value="${esc(state.addInput)}" placeholder="e.g. CHG-1001" dir="ltr" autocomplete="off"${state.addBusy ? ' disabled' : ''} aria-describedby="pi-plan-add-feedback">
      <button type="submit" class="primary" data-pi-add-submit${state.addBusy ? ' disabled' : ''}>${state.addBusy ? 'Checking…' : 'Add'}</button>
      <button type="button" data-pi-add-close${state.addBusy ? ' disabled' : ''}>Close</button>
    </form>` : '';
    const feedback = state.addError
      ? `<p class="pi-plan-add-error" id="pi-plan-add-feedback" role="alert">${esc(state.addError)}</p>`
      : state.addNotice
        ? `<p class="pi-plan-add-notice" id="pi-plan-add-feedback" role="status">${esc(state.addNotice)}</p>`
        : '';
    const chipRow = chips.length ? `<div class="pi-plan-manual-chips" aria-label="Manually added Changes">
      <span class="pi-plan-manual-label">Manually added</span>
      ${chips.map(changeKey => {
        const count = (d.stories || []).filter(row => row['Manual Added'] && row.Change === changeKey && isPickable(row)).length;
        return `<span class="pi-plan-manual-chip"><bdi dir="ltr">${esc(changeKey)}</bdi> <span class="pi-plan-manual-count">${esc(plural(count, 'story', 'stories'))}</span><button type="button" data-pi-remove-change="${esc(changeKey)}" aria-label="Remove manually added Change ${esc(changeKey)}" title="Remove ${esc(changeKey)} from this list">×</button></span>`;
      }).join('')}
    </div>` : '';
    return `<div class="pi-plan-manual-bar" id="pi-plan-manual-bar">${form}${feedback}${chipRow}</div>`;
  }
  function applyState() {
    const d = current(), n = d ? ticked(d).length : 0, publish = canPublish();
    return {disabled: !d || !n || state.running || !publish, title: publish ? '' : PUBLISH_TIP,
      text: state.running ? `Applying to basket ${state.basket}…` : `Apply ${n} to basket ${state.basket}`};
  }
  function summaryData(d) {
    const {sum, cap, chosenOwn, chosenOtherTeam, picked, customers} = figures(d), basket = esc(state.basket);
    const hasCap = sum.capacity != null && sum.capacity > 0;
    const pct = n => hasCap ? Math.min(100, Math.max(0, n / sum.capacity * 100)).toFixed(2) : 0;
    const tone = M().capacityTone(sum);
    const statusBadge = !hasCap ? 'Unavailable' : sum.over ? 'Over capacity' : sum.remaining === 0 ? 'At capacity' : sum.plannedPct >= 90 ? 'Nearly full' : 'Within capacity';
    const bugTitle = cap.basketBug != null && cap.bugOnly != null
      ? `BasketBug ${whole(cap.basketBug)} h + Bug ${whole(cap.bugOnly)} h`
      : cap.basketBug != null ? `BasketBug ${whole(cap.basketBug)} h` : '';
    const notes = [];
    if (!hasCap && cap.warning) notes.push(cap.warning);
    if (sum.pickedUnknown) notes.push(`${plural(sum.pickedUnknown, 'ticked story has', 'ticked stories have')} no ${field()}`);
    if (sum.filledUnknown) notes.push(`${plural(sum.filledUnknown, 'filled story has', 'filled stories have')} no ${field()}`);
    const left = chosenOwn.length - picked.length;
    if (left) notes.push(techFilter() !== 'all'
      ? `${plural(left, 'ticked story is', 'ticked stories are')} cancelled or not ${technology === 'java' ? 'Java' : '.NET'}, so not counted here`
      : `${plural(left, 'ticked story is', 'ticked stories are')} cancelled and not counted`);
    if (chosenOtherTeam.length) notes.push(`${plural(chosenOtherTeam.length, 'ticked story belongs', 'ticked stories belong')} to another team, so not counted in ${teamPrefix()}${state.team}'s capacity (still included in Apply)`);
    return {sum, cap, customers, basket, hasCap, tone, statusBadge, bugTitle, notes,
      filledBarPct: pct(sum.filledHours), plannedBarPct: hasCap ? sum.planned / sum.capacity * 100 : 0,
      barAria: `Filled ${whole(sum.filledHours)} h and selected ${whole(sum.pickedHours)} h of ${hasCap ? whole(sum.capacity) + ' h TSR capacity' : 'unavailable TSR capacity'}`,
      remLabel: !hasCap ? 'TSR capacity' : sum.over ? 'over' : 'remaining',
      remValue: !hasCap ? '—' : sum.over ? `${whole(-sum.remaining)} h` : `${whole(sum.remaining)} h`,
      totalSub: hasCap ? `${whole(sum.planned)} / ${whole(sum.capacity)} h planned` : `${whole(sum.planned)} h planned`};
  }
  const CAP_ICONS = {
    members: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    plannable: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="m16 11 2 2 4-4"/></svg>',
    addChange: '<svg class="pi-add-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M9 15h6"/><path d="M12 12v6"/></svg>'
  };
  function customerNameHtml(value) {
    return dirOf(value).includes('rtl')
      ? value.split(/([A-Za-z][A-Za-z0-9._-]*)/).map((part, i) => i % 2
        ? `<bdi dir="ltr">${esc(part)}</bdi>`
        : esc(part.replace(/\d/g, n => '۰۱۲۳۴۵۶۷۸۹'[n]).replaceAll(',', '،'))).join('')
      : esc(value);
  }
  function customersInnerHtml(customers) {
    return customers.length ? `<div class="pi-plan-customer-scroll"><table aria-label="Stories and hours by customer">
      <thead><tr><th>Customer</th><th>Selected stories</th><th>Selected hours</th><th>All stories</th><th>All hours</th></tr></thead>
      <tbody>${customers.map(c => `<tr><th scope="row"${dirOf(c.customer)}>${customerNameHtml(c.customer)}</th>
      <td>${c.picked.stories}</td><td>${whole(c.picked.hours)}</td><td>${c.all.stories}</td><td>${whole(c.all.hours)}</td></tr>`).join('')}</tbody>
    </table></div><p class="pi-plan-note">A story can count for more than one customer.</p>` : '<p class="pi-plan-note">No candidate stories.</p>';
  }
  function notesHtml(notes) {
    return notes.map(text => `<p class="pi-plan-note">${esc(text)}</p>`).join('');
  }
  function sharePct(part, total) {
    return part != null && total != null && total > 0 ? Math.max(0, Math.min(100, Math.round(part / total * 100))) : null;
  }
  function allocationHtml(s) {
    const {cap, sum} = s;
    const parts = [
      {id: 'tsr', label: 'TSR', hours: sum.capacity, attr: 'capacity', title: cap.teamIssue},
      {id: 'bug', label: 'Bugs', hours: cap.bug, attr: 'bug-capacity', title: s.bugTitle},
      {id: 'buffer', label: 'Buffer', hours: cap.buffer, attr: 'buffer-capacity'}
    ];
    const hoursText = n => n == null ? '—' : `${whole(n)} h`;
    const knownHours = parts.reduce((total, part) => total + (part.hours || 0), 0);
    // Leave an unreported share empty. A missing total cannot establish percentages.
    const scale = Math.max(knownHours, cap.total || 0);
    return `<div class="pi-allocation">
      <div class="pi-allocation-head">
        <strong>Capacity split</strong>
        <span class="pi-cap-item" data-metric="total">Total <b data-pi-summary="total-capacity">${hoursText(cap.total)}</b></span>
      </div>
      ${cap.total > 0 ? `<div class="pi-allocation-track" aria-hidden="true">${parts.map(part =>
        part.hours > 0 ? `<span data-metric="${part.id}" style="width:${100 * part.hours / scale}%"></span>` : '').join('')}</div>` : ''}
      <div class="pi-allocation-parts">${parts.map(part => {
        const pct = sharePct(part.hours, cap.total);
        return `<div class="pi-cap-item" data-metric="${part.id}"${part.title ? ` title="${esc(part.title)}"` : ''}>
          <span class="pi-part-label">${part.label}</span>
          <div><b data-pi-summary="${part.attr}">${hoursText(part.hours)}</b>${pct == null ? '' : ` <span>${pct}%</span>`}</div>
        </div>`;
      }).join('')}</div>
    </div>`;
  }
  function teamHtml({cap, basket}) {
    return `<div class="pi-cap-team">
      <div class="pi-cap-id"><strong>Basket ${basket}</strong>${cap.teamIssue ? `<bdi dir="ltr">${esc(cap.teamIssue)}</bdi>` : ''}</div>
      <div class="pi-cap-item" data-metric="members">${CAP_ICONS.members}<span><b data-pi-summary="members">${cap.members == null ? '—' : whole(cap.members)}</b> ${cap.members === 1 ? 'member' : 'members'}</span></div>
      <div class="pi-cap-item" data-metric="plannable">${CAP_ICONS.plannable}<span><b data-pi-summary="plannable">${formatPlannable(cap.totalPlannable)}</b> plannable FTE</span></div>
    </div>`;
  }
  function summary(d) {
    const s = summaryData(d), {sum, hasCap} = s;
    return `<section class="pi-plan-summary" aria-label="PI summary" data-tone="${s.tone}">
      <div class="pi-cap-strip">
        <div class="pi-load">
          <div class="pi-load-ring" role="img" aria-label="${esc(s.barAria)}" data-pi-el="bar"
            style="--filled:${s.filledBarPct}%;--pi-sweep:${s.plannedBarPct * 3.6}deg;--pi-reading:${sum.plannedPct ?? 0}"${sum.pickedHours ? '' : ' data-filled-only'}>
            <i class="pi-load-pointer" aria-hidden="true"></i>
            <b data-pi-summary="fill-pct"${sum.plannedPct >= 1000 ? ' data-long' : ''}><span class="pi-load-value">${hasCap ? sum.plannedPct + '%' : '—'}</span></b><span>TSR</span>
          </div>
          <div class="pi-load-copy">
            <div class="pi-load-main" aria-live="polite">
              <strong data-pi-summary="remaining">${esc(s.remValue)}</strong>
              <span data-pi-el="remaining-label">${s.remLabel}</span>
            </div>
            <div class="pi-load-progress"><span data-pi-summary="planned">${esc(s.totalSub)}</span>
              <span class="pi-load-status" data-pi-el="status-pill">${s.statusBadge}</span></div>
            <div class="pi-load-key">
              <span>Filled <b data-pi-summary="filled">${whole(sum.filledHours)} h</b></span>
              <span>Selected <b data-pi-summary="ticked">+${whole(sum.pickedHours)} h</b></span>
            </div>
          </div>
        </div>
        ${allocationHtml(s)}
        ${teamHtml(s)}
      </div>
      <div class="pi-plan-notes" data-pi-el="notes"${s.notes.length ? '' : ' hidden'}>${notesHtml(s.notes)}</div>
      <details class="pi-plan-customers"${host?.querySelector('.pi-plan-customers')?.open ? ' open' : ''}><summary>Customer breakdown</summary><div data-pi-el="customers-body">${customersInnerHtml(s.customers)}</div></details>
    </section>`;
  }
  function syncSummary(el, d) {
    const s = summaryData(d), {sum, hasCap} = s;
    const q = name => el.querySelector(`[data-pi-el="${name}"]`);
    const qSum = name => el.querySelector(`[data-pi-summary="${name}"]`);
    el.dataset.tone = s.tone;
    qSum('fill-pct').querySelector('.pi-load-value').textContent = hasCap ? sum.plannedPct + '%' : '—';
    qSum('filled').textContent = `${whole(sum.filledHours)} h`;
    qSum('ticked').textContent = `+${whole(sum.pickedHours)} h`;
    qSum('remaining').textContent = s.remValue;
    qSum('planned').textContent = s.totalSub;
    q('remaining-label').textContent = s.remLabel;
    q('status-pill').textContent = s.statusBadge;
    const bar = q('bar');
    bar.setAttribute('aria-label', s.barAria);
    bar.style.setProperty('--pi-reading', sum.plannedPct ?? 0);
    bar.style.setProperty('--filled', s.filledBarPct + '%');
    bar.style.setProperty('--pi-sweep', s.plannedBarPct * 3.6 + 'deg');
    bar.toggleAttribute('data-filled-only', !sum.pickedHours);
    qSum('fill-pct').toggleAttribute('data-long', sum.plannedPct >= 1000);
    const notesBox = q('notes');
    if (notesBox) { notesBox.hidden = !s.notes.length; notesBox.innerHTML = notesHtml(s.notes); }
    const custBox = q('customers-body');
    if (custBox) custBox.innerHTML = customersInnerHtml(s.customers);
  }
  function groupState(keys) {
    const n = keys.filter(k => state.ticks.has(k)).length;
    return n === 0 ? 'none' : n === keys.length ? 'all' : 'some';
  }
  function changeGaugeData(changeKey, rows) {
    const p = M().changeProgress(rows, state.ticks, devHours, isCancelledStory);
    if (p.total <= 0) {
      return {state: 'empty', hasTotal: false, hasSelected: false, done: false, basketedPct: 0, selectedPct: 0,
        pctText: '', coveredNum: '', totalDen: '', leftNum: '',
        coveredText: 'No Dev Time', leftText: '',
        title: p.unknown ? `${plural(p.unknown, 'story has', 'stories have')} no Dev Time` : 'No Dev Time estimates on this Change',
        aria: `${changeKey} has no Dev Time estimates`, total: 0, covered: 0};
    }
    const done = p.left <= 0;
    const status = done ? 'done' : p.covered > 0 ? 'partial' : 'zero';
    const coveredNum = whole(p.covered);
    const totalDen = `/${whole(p.total)} h`;
    const coveredText = `${coveredNum}${totalDen}`;
    const leftNum = `${whole(p.left)} h`;
    const leftText = done ? 'All in' : `${leftNum} left`;
    const unknownNote = p.unknown ? ` · ${plural(p.unknown, 'story', 'stories')} without Dev Time` : '';
    const title = `In basket: ${whole(p.basketed)} h · Selected: ${whole(p.selected)} h · Left: ${whole(p.left)} h (Total: ${whole(p.total)} h)${unknownNote}`;
    const aria = `${changeKey} Dev Time: ${whole(p.covered)} of ${whole(p.total)} h in basket or selected, ${whole(p.left)} h left`;
    return {state: status, hasTotal: true, hasSelected: p.selected > 0, done,
      basketedPct: p.basketedPct, selectedPct: p.selectedPct,
      pctText: p.coveredPct == null ? '' : `${p.coveredPct}%`,
      coveredNum, totalDen, coveredText, leftNum, leftText,
      title, aria, total: Math.round(p.total), covered: Math.round(p.covered)};
  }
  function changeGaugeHtml(id, changeKey, rows) {
    if (!CHANGE_KEY.test(changeKey)) return '';
    const g = changeGaugeData(changeKey, rows);
    if (!g.hasTotal) {
      return `<span class="pi-change-gauge" data-pi-change-gauge="${esc(id)}" data-state="empty" data-selected="0" title="${esc(g.title)}" dir="ltr"><b class="pi-cg-covered">${esc(g.coveredText)}</b></span>`;
    }
    const leftBody = g.done ? 'All in' : `<strong class="pi-cg-rem">${esc(g.leftNum)}</strong> left`;
    return `<span class="pi-change-gauge" data-pi-change-gauge="${esc(id)}" data-state="${esc(g.state)}" data-selected="${g.hasSelected ? '1' : '0'}" title="${esc(g.title)}" dir="ltr"><strong class="pi-cg-pct">${esc(g.pctText)}</strong><span class="pi-cg-track" role="progressbar" aria-label="${esc(changeKey)} Dev Time" aria-valuemin="0" aria-valuemax="${g.total}" aria-valuenow="${g.covered}" aria-valuetext="${esc(g.aria)}"><i class="pi-cg-basket" data-empty="${g.basketedPct <= 0 ? '1' : '0'}" style="inline-size:${g.basketedPct.toFixed(2)}%"></i><i class="pi-cg-selected" data-empty="${g.selectedPct <= 0 ? '1' : '0'}" style="inline-size:${g.selectedPct.toFixed(2)}%"></i></span><b class="pi-cg-covered"><strong class="pi-cg-num">${esc(g.coveredNum)}</strong><small class="pi-cg-den">${esc(g.totalDen)}</small></b><i class="pi-cg-sep" aria-hidden="true"></i><em class="pi-cg-left">${leftBody}</em></span>`;
  }
  function syncChangeGauges() {
    if (!host) return;
    host.querySelectorAll('[data-pi-change-gauge]').forEach(el => {
      const entry = groupStories.get(el.dataset.piChangeGauge);
      if (!entry) return;
      const g = changeGaugeData(entry.changeKey, entry.rows);
      el.dataset.state = g.state;
      el.dataset.selected = g.hasSelected ? '1' : '0';
      el.title = g.title;
      const pct = el.querySelector('.pi-cg-pct');
      if (pct) pct.textContent = g.pctText;
      const num = el.querySelector('.pi-cg-num'), den = el.querySelector('.pi-cg-den');
      if (num && den) { num.textContent = g.coveredNum; den.textContent = g.totalDen; }
      else {
        const covered = el.querySelector('.pi-cg-covered');
        if (covered) covered.textContent = g.coveredText;
      }
      const left = el.querySelector('.pi-cg-left');
      if (left) left.innerHTML = g.done ? 'All in' : `<strong class="pi-cg-rem">${esc(g.leftNum)}</strong> left`;
      const track = el.querySelector('.pi-cg-track');
      if (track) {
        track.setAttribute('aria-valuemax', String(g.total));
        track.setAttribute('aria-valuenow', String(g.covered));
        track.setAttribute('aria-valuetext', g.aria);
      }
      const basket = el.querySelector('.pi-cg-basket');
      if (basket) {
        basket.style.inlineSize = `${g.basketedPct.toFixed(2)}%`;
        basket.dataset.empty = g.basketedPct <= 0 ? '1' : '0';
      }
      const selected = el.querySelector('.pi-cg-selected');
      if (selected) {
        selected.style.inlineSize = `${g.selectedPct.toFixed(2)}%`;
        selected.dataset.empty = g.selectedPct <= 0 ? '1' : '0';
      }
    });
  }
  // Column filters apply to the roots. A matching root brings its dependencies
  // with it, even while the Change or its dependency branches are collapsed.
  function bulkKeys(rows, scope, branches, eligible) {
    const keys = new Set(), own = new Set();
    const matches = row => window.PIPlannerHierarchyFilters?.matches(scope, row) !== false;
    for (const row of rows) {
      const match = matches(row);
      if (match && isPickable(row)) own.add(keyOf(row));
      for (const key of branches.get(keyOf(row)) || []) {
        // A column filter can also match just a dependency in an expanded branch.
        if (match || matches(eligible.get(key))) keys.add(key);
      }
    }
    return {keys: [...keys], extra: keys.size - own.size};
  }
  function syncBulk() {
    const box = host?.querySelector('[data-pi-select-all]');
    if (!box) return;
    const value = groupState(bulk.keys);
    box.checked = value === 'all';
    box.indeterminate = value === 'some';
    box.disabled = !bulk.keys.length || state.running;
  }
  function tableHtml(d) {
    const scope = `pi-plan:${state.team}:${state.basket}`, stories = candidates(d);
    const {graph, branches, eligible} = selectionScope(d);
    if (!profile || profile.scope !== scope || profile.source !== d) {
      profile = storyHierarchyProfile({scope, graph, expanded: state.expanded,
        scenarios: false,
        pick: {isPicked: k => state.ticks.has(k), canPick: k => eligible.has(k), includeLinked: true, includeExternal: true, label: k => `Take ${k} into the PI`}});
      profile.source = d;
    }
    const fullByChange = new Map();
    for (const row of stories) {
      const ch = row.Change == null ? '' : String(row.Change);
      if (!ch) continue;
      if (!fullByChange.has(ch)) fullByChange.set(ch, []);
      fullByChange.get(ch).push(row);
    }
    groupKeys = new Map();
    groupStories = new Map();
    const matches = stories.filter(matchesPlanningSearch);
    bulk = bulkKeys(matches, scope, branches, eligible);
    const body = M().groupsByRank(matches, compareChangeRanks).map(g => {
      const id = 'change:' + g.change, open = !state.collapsed.has(id);
      const {keys: pickKeys, extra} = bulkKeys(g.stories, scope, branches, eligible);
      const fullRows = g.change ? (fullByChange.get(g.change) || g.stories) : g.stories;
      groupKeys.set(id, pickKeys);
      if (CHANGE_KEY.test(g.change)) groupStories.set(id, {changeKey: g.change, rows: fullRows});
      const groupPick = pickKeys.length ? {state: groupState(pickKeys), label: `Select ${plural(pickKeys.length, 'story', 'stories')} for ${g.change || 'no Change'}${extra ? ', including ' + plural(extra, 'dependency', 'dependencies') : ''}`} : null;
      return storyHierarchyGroup({key: g.change, records: g.stories, open, attribute: 'data-pi-plan-group', identity: id,
        pick: groupPick, trailingHtml: changeGaugeHtml(id, g.change, fullRows)}) + (open ? profile.rows(g.stories, row => row['Other Team'] ? {externalTeam: row.Team || row['External Team Label'] || ''} : {}) : '');
    }).join('');
    return H().table({label: 'PI Plan candidate stories', scope,
      body: body || `<tr><td colspan="${H().columns.length}" class="pi-plan-empty">${stories.length ? 'No candidate stories match the search.' : `${esc(teamPrefix())}${esc(state.team)} has no candidate stories without a basket.`}</td></tr>`});
  }
  function finishTable() {
    const tools = host.querySelector('.pi-plan-table .hierarchy-table-tools');
    if (tools) {
      tools.insertAdjacentHTML('afterbegin', `<label class="pi-select-all">
        <input type="checkbox" data-pi-select-all>
        <span>Select all <b>${bulk.keys.length}</b></span>
        ${bulk.extra ? `<small>incl. ${plural(bulk.extra, 'dependency', 'dependencies')}</small>` : ''}
      </label>`);
      tools.insertAdjacentHTML('beforeend', `<button type="button" data-pi-clear-filters data-hierarchy-clear disabled
        ${host.querySelector('#search')?.value ? 'data-search-active' : ''} title="Clear story search, column filters and sorting">
        ${typeof spIcon === 'function' ? spIcon('filter', {size: 'sm'}) : ''}<span>Clear filters</span></button>`);
      syncBulk();
    }
    host.querySelectorAll('.hierarchy-pick-group').forEach(box => {
      box.indeterminate = box.dataset.indeterminate === 'true';
      box.title = box.getAttribute('aria-label');
    });
    H().syncLayouts?.();
    if (typeof bindStoryIndicators === 'function') bindStoryIndicators(host);
  }
  function draw() {
    if (!host?.isConnected) return;
    syncTicks();
    syncManualChanges();
    const focused = document.activeElement && host.contains(document.activeElement) ? document.activeElement.id : '';
    H().clearLayouts?.(host);
    const d = current();
    const body = !state.team ? '<p class="pi-plan-empty" role="status">No team available.</p>' : d ? `${summary(d)}${(d.warnings || []).length ? `<details class="pi-plan-warnings"><summary>${plural(d.warnings.length, 'warning', 'warnings')} from Jira</summary><ul>${d.warnings.map(w => `<li${dirOf(w)}>${esc(w)}</li>`).join('')}</ul></details>` : ''}<div class="pi-plan-table">${tableHtml(d)}</div>`
      : state.error ? `<div class="pi-plan-error" role="alert"><p>${esc(state.error)}</p><button type="button" data-pi-refresh>Try again</button></div>`
      : `<p class="pi-plan-loading" role="status">Loading candidate stories of ${esc(teamPrefix())}${esc(state.team)} for basket ${esc(state.basket)}…</p>`;
    host.innerHTML = `<div class="pi-plan">${toolbar()}${manualBarHtml(d)}${d && state.error ? `<p class="pi-plan-error" role="alert">${esc(state.error)}</p>` : ''}${body}</div>`;
    window.PIPlannerUI?.enhanceStages?.();
    window.PIPlannerHeaderSearch?.sync?.();
    if (focused) document.getElementById(focused)?.focus({preventScroll: true});
    if (d) finishTable();
  }
  function drawTable() {
    const d = current(), box = host?.querySelector('.pi-plan-table');
    if (!d || !box) return;
    H().clearLayouts?.(host);
    box.innerHTML = tableHtml(d);
    finishTable();
  }
  // A tick redraws the summary, the checkboxes' group states and the Apply button; the table rows stay.
  function refreshPicks() {
    const d = current();
    if (!host || !d) return;
    host.querySelectorAll('.hierarchy-pick').forEach(box => { box.checked = state.ticks.has(box.dataset.pickKey); });
    host.querySelectorAll('.hierarchy-pick-group').forEach(box => {
      const value = groupState(groupKeys.get(box.dataset.pickGroup) || []);
      box.checked = value === 'all'; box.indeterminate = value === 'some';
      box.toggleAttribute('data-indeterminate', value === 'some');
    });
    syncChangeGauges();
    const old = host.querySelector('.pi-plan-summary');
    if (old) syncSummary(old, d);
    updateApply();
  }
  function updateApply() {
    syncBulk();
    const button = host?.querySelector('[data-pi-apply]');
    if (!button) return;
    const apply = applyState();
    button.disabled = apply.disabled; button.title = apply.title; button.textContent = apply.text;
  }
  function setProgress(text) {
    state.progress = text;
    const box = host?.querySelector('.pi-plan-progress');
    if (box) box.textContent = text;
  }

  // ---- Apply ---------------------------------------------------------------------------------------------------------
  function confirmApply(rows, basket, pickedHours, meta = {}) {
    const rootKeys = meta.rootKeys || new Set();
    const old = rows.filter(row => row['Old Dev Stage']);
    const otherTeam = rows.filter(row => !belongsToTeam(row));
    const depRows = rows.filter(row => !rootKeys.has(keyOf(row)));
    const nonCand = rows.filter(row => row['Not Candidate']);
    const left = rows.filter(row => belongsToTeam(row) && !counts(row)).length;
    const body = `Set Basket ${basket} on ${plural(rows.length, 'story', 'stories')} (${whole(pickedHours)} h) in Jira.` +
      (left ? ` ${left} of them ${left === 1 ? "isn't" : "aren't"} counted in the hours (${techFilter() === 'all' ? 'cancelled' : 'cancelled or other technology'}).` : '') +
      (otherTeam.length ? ` ${plural(otherTeam.length, 'story belongs', 'stories belong')} to another team.` : '') +
      (depRows.length ? ` ${plural(depRows.length, 'story is a', 'stories are')} dependent ${depRows.length === 1 ? 'story' : 'stories'}.` : '') +
      (nonCand.length ? ` ${plural(nonCand.length, 'story is', 'stories are')} not marked Candidate in Jira.` : '') +
      (old.length ? ` ${old.length} old Dev ${old.length === 1 ? 'Stage' : 'Stages'} will be cleared.` : '') +
      ' The basket changes for every team on these stories.';
    const items = rows.map(row => keyOf(row) +
      (!belongsToTeam(row) ? ` · ${row.Team ? teamPrefix() + row.Team : (row['External Team Label'] || 'Other team')}` : '') +
      (!rootKeys.has(keyOf(row)) ? ' · dependent story' : '') +
      (row['Not Candidate'] ? ' · not marked Candidate' : '') +
      (row['Old Dev Stage'] ? ` · Old stage ${row['Old Dev Stage']} will be cleared` : ''));
    const options = {title: `Apply to basket ${basket}`, body, items, showAllItems: true, confirmLabel: `Apply ${rows.length}`, tone: 'primary'};
    return window.PIPlannerDialog ? window.PIPlannerDialog.ask(options) : Promise.resolve(window.confirm([body, ...items].join('\n')));
  }
  function forgetTicks(team, basket, moved) {
    if (!moved.length) return;
    const tickKey = tickKeyFor(team, basket), set = readTickSet(tickKey);
    moved.forEach(k => set.delete(k));
    writeTickSet(tickKey, set);
    if (state.tickKey === tickKey) state.ticks = set;
  }
  async function apply() {
    const d = current();
    if (!d || state.running || !canPublish()) return;
    const rows = ticked(d);
    if (!rows.length) return;
    const team = state.team, basket = state.basket, ticket = epoch, keys = rows.map(keyOf);
    const rootKeys = new Set((d.stories || []).map(keyOf));
    const manualKeysSet = new Set(rows.filter(row => row['Not Candidate'] || !rootKeys.has(keyOf(row))).map(keyOf));
    const otherTeamKeysSet = new Set(rows.filter(row => !belongsToTeam(row)).map(keyOf));
    state.running = true; updateApply();
    let ok = false;
    try { ok = await confirmApply(rows, basket, figures(d).sum.pickedHours, {rootKeys}); } catch { ok = false; }
    if (ticket !== epoch) return;
    if (!ok) { state.running = false; updateApply(); return; }
    const results = [];
    try {
      for (let at = 0; at < keys.length; at += CHUNK) {
        const chunk = keys.slice(at, at + CHUNK), later = keys.slice(at + CHUNK);
        const chunkManual = chunk.filter(k => manualKeysSet.has(k));
        const chunkOther = chunk.filter(k => otherTeamKeysSet.has(k));
        setProgress(`Applying ${at + 1}–${at + chunk.length} of ${keys.length} to basket ${basket}…`);
        let reply;
        try {
          const payload = {team, basket, keys: chunk,
            ...(chunkManual.length ? {manualKeys: chunkManual} : {}),
            ...(chunkOther.length ? {otherTeamKeys: chunkOther} : {})};
          reply = await api('/api/jira/pi-plan/apply', payload);
        } catch (error) {
          if (ticket !== epoch) return;
          // No answer: Jira may have been written. A refusal from the server: nothing in this chunk was sent.
          const unknown = ['BACKEND_UNAVAILABLE', 'BACKEND_ERROR', 'SESSION_CHANGED'].includes(error.code);
          chunk.forEach(key => results.push({key, outcome: unknown ? 'unconfirmed' : 'failed', reason: unknown ? NO_ANSWER : error.message}));
          later.forEach(key => results.push({key, outcome: 'skipped', reason: SERVER_NOT_SENT}));
          break;
        }
        if (ticket !== epoch) return;
        const answered = new Map((Array.isArray(reply?.results) ? reply.results : []).map(r => [r.key, r]));
        chunk.forEach(key => results.push(answered.get(key) || {key, outcome: 'unconfirmed', reason: NO_ANSWER}));
        forgetTicks(team, basket, chunk.filter(key => answered.get(key)?.outcome === 'moved'));
        refreshPicks();
        setProgress(`${at + chunk.length} of ${keys.length} sent to basket ${basket}`);
        if (chunk.some(key => answered.get(key)?.reason === SERVER_NOT_SENT)) {
          later.forEach(key => results.push({key, outcome: 'skipped', reason: SERVER_NOT_SENT}));
          break;
        }
      }
    } finally {
      if (ticket === epoch) { state.running = false; setProgress(''); updateApply(); }
    }
    if (ticket !== epoch) return;
    showResult(results, basket);
    state.cache.delete(team + '|' + basket);
    if (state.team === team && state.basket === basket) load(true);
  }
  function showResult(results, basket) {
    const sections = [['moved', 'Moved'], ['skipped', 'Skipped'], ['unconfirmed', 'Not confirmed'], ['failed', 'Failed']];
    const of = outcome => results.filter(r => r.outcome === outcome);
    const moved = of('moved').length, trouble = of('unconfirmed').length + of('failed').length;
    const dialog = document.createElement('dialog'), id = 'pi-plan-result-' + Date.now();
    dialog.className = 'uxd pi-plan-result';
    dialog.dataset.tone = trouble ? 'warning' : 'primary';
    dialog.setAttribute('aria-labelledby', id);
    // Check save status reads Jira for this account's own PI Plan save (POST /api/jira/pi-plan/status): for an
    // unconfirmed save, and for a story the gate held because an earlier save is still unconfirmed.
    const checkable = (r, outcome) => outcome === 'unconfirmed' || (outcome === 'failed' && r.reason === EARLIER_UNCONFIRMED);
    const item = (r, outcome) => outcome === 'moved'
      ? `<li><bdi dir="ltr">${esc(r.key)}</bdi>${r.clearedStage ? ` · old stage ${esc(r.clearedStage)} cleared` : ''}</li>`
      : `<li><span><bdi dir="ltr">${esc(r.key)}</bdi>: <span${dirOf(r.reason || '')}>${esc(r.reason || 'No reason given')}</span></span>${checkable(r, outcome)
        ? ` <button type="button" data-pi-status="${esc(r.key)}">Check save status</button> <span class="pi-plan-status" role="status"></span>` : ''}</li>`;
    dialog.innerHTML = `<div class="uxd-head"><span class="uxd-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" focusable="false"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg></span>
      <h2 class="uxd-title" id="${id}">Basket ${esc(basket)}: ${plural(moved, 'story', 'stories')} moved</h2></div>
      <div class="uxd-body"><p>${sections.map(([outcome, label]) => `${of(outcome).length} ${label.toLowerCase()}`).join(', ')}.</p>
      ${sections.filter(([outcome]) => of(outcome).length).map(([outcome, label]) => `<section data-outcome="${outcome}"><h3>${label} (${of(outcome).length})</h3><ul class="uxd-items">${of(outcome).map(r => item(r, outcome)).join('')}</ul></section>`).join('')}</div>
      <div class="uxd-foot"><button type="button" class="uxd-ok">Close</button></div>`;
    dialog.addEventListener('click', async event => {
      if (event.target.closest('.uxd-ok')) return dialog.close();
      const check = event.target.closest('[data-pi-status]');
      if (!check) return;
      const out = check.nextElementSibling;
      check.disabled = true; out.textContent = 'Checking…';
      try { out.textContent = (await api('/api/jira/pi-plan/status', {key: check.dataset.piStatus})).message || ''; }
      catch (error) { out.textContent = error.message; }
      finally { check.disabled = false; }
    });
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('.uxd-ok').focus();
  }

  // ---- Events --------------------------------------------------------------------------------------------------------
  function onChange(event) {
    const target = event.target;
    if (target.matches('[data-pi-select-all]')) {
      for (const key of bulk.keys) target.checked ? state.ticks.add(key) : state.ticks.delete(key);
    } else if (target.matches('.hierarchy-pick')) {
      target.checked ? state.ticks.add(target.dataset.pickKey) : state.ticks.delete(target.dataset.pickKey);
    } else if (target.matches('.hierarchy-pick-group')) {
      (groupKeys.get(target.dataset.pickGroup) || []).forEach(k => target.checked ? state.ticks.add(k) : state.ticks.delete(k));
    } else if (target.id === 'pi-plan-team') {
      state.team = target.value; draw(); load(); return;
    } else if (target.id === 'pi-plan-basket') {
      const value = target.value.trim(), error = host.querySelector('#pi-plan-basket-error');
      if (!TARGET.test(value)) {
        target.setAttribute('aria-invalid', 'true');
        error.textContent = `Enter a basket such as ${DEFAULT_BASKET}: four digits ending in 1 to 4.`;
        return;
      }
      state.basket = value; draw(); load(); return;
    } else return;
    saveTicks();
    refreshPicks();
  }
  function onInput(event) {
    if (event.target.id === 'pi-plan-change-key') state.addInput = event.target.value;
  }
  function onSubmit(event) {
    const form = event.target.closest('form[data-pi-add-form]');
    if (!form || !host.contains(form)) return;
    event.preventDefault();
    const input = form.querySelector('#pi-plan-change-key');
    addChange(input ? input.value : state.addInput);
  }
  function onKeyDown(event) {
    if (event.key === 'Escape' && event.target.id === 'pi-plan-change-key' && state.addOpen && !state.addBusy) {
      event.preventDefault();
      state.addOpen = false; state.addError = '';
      draw();
      host?.querySelector('[data-pi-add-toggle]')?.focus();
    }
  }
  function onClick(event) {
    const button = event.target.closest('button');
    if (!button || !host.contains(button)) return;
    if (button.hasAttribute('data-pi-clear-filters')) {
      window.PIPlannerHierarchyFilters?.reset(profile.scope);
      const search = host.querySelector('#search');
      if (search?.value) {
        search.value = '';
        search.dispatchEvent(new Event('input', {bubbles: true}));
      } else drawTable();
      return;
    }
    if (button.dataset.piTech) {
      state.allTechnologies = button.dataset.piTech === 'all';
      if (!state.allTechnologies) technology = button.dataset.piTech;
      for (const option of host.querySelectorAll('[data-pi-tech]')) {
        option.classList.toggle('on', option === button);
        option.setAttribute('aria-pressed', String(option === button));
      }
      const panel = host.querySelector('.pi-plan-summary');
      if (panel && current()) syncSummary(panel, current());
      return;
    }
    if (button.hasAttribute('data-pi-refresh')) { load(true); return; }
    if (button.hasAttribute('data-pi-add-toggle')) {
      state.addOpen = !state.addOpen;
      state.addError = '';
      state.addNotice = '';
      draw();
      if (state.addOpen) host?.querySelector('#pi-plan-change-key')?.focus();
      return;
    }
    if (button.hasAttribute('data-pi-add-close')) {
      state.addOpen = false; state.addError = '';
      draw();
      host?.querySelector('[data-pi-add-toggle]')?.focus();
      return;
    }
    if (button.dataset.piRemoveChange) { removeManualChange(button.dataset.piRemoveChange); return; }
    if (button.hasAttribute('data-pi-apply')) { apply(); return; }
    const group = button.getAttribute('data-pi-plan-group');
    if (group != null) {
      event.preventDefault();
      const toggle = () => { state.collapsed.has(group) ? state.collapsed.delete(group) : state.collapsed.add(group); drawTable(); };
      if (H().transition) H().transition(button, toggle); else toggle();
    }
  }
  function mount(element) {
    unmount();
    if (!element) return;
    host = element;
    const teams = availableTeams();
    // The screen starts on the workspace team and follows it when the header's team changes.
    if (!state.team || state.workspaceTeam !== team || !teams.includes(state.team)) state.team = teams.includes(team) ? team : teams[0] || '';
    state.workspaceTeam = team;
    const disposeHierarchy = H().bind(host, {getInstance: scope => profile?.scope === scope ? profile : null, redraw: drawTable});
    H().bindGroups?.(host, {attribute: 'data-pi-plan-group',
      change: (ids, open) => ids.forEach(id => open ? state.collapsed.delete(id) : state.collapsed.add(id)), redraw: drawTable});
    host.addEventListener('hierarchy-filters-changed', drawTable);
    host.addEventListener('change', onChange);
    host.addEventListener('click', onClick);
    host.addEventListener('input', onInput);
    host.addEventListener('submit', onSubmit);
    host.addEventListener('keydown', onKeyDown);
    const target = host;
    release = () => {
      disposeHierarchy();
      target.removeEventListener('hierarchy-filters-changed', drawTable);
      target.removeEventListener('change', onChange);
      target.removeEventListener('click', onClick);
      target.removeEventListener('input', onInput);
      target.removeEventListener('submit', onSubmit);
      target.removeEventListener('keydown', onKeyDown);
    };
    draw();
    load();
  }
  function unmount() {
    release?.(); release = null;
    if (host) H().clearLayouts?.(host);
    host = null;
  }
  window.addEventListener('piplanner:access', updateApply);
  // Signing out or another account: nothing of the last account's screen stays in memory or on screen.
  window.addEventListener('planner-account-cleared', () => {
    epoch++;
    const element = host;
    unmount();
    bulk = {keys: [], extra: 0};
    state = fresh(); profile = null; groupKeys = new Map(); groupStories = new Map();
    document.querySelectorAll('dialog.pi-plan-result').forEach(dialog => dialog.remove());
    element?.replaceChildren();
  });
  window.PIPlannerPIPlan = {mount, unmount, search: drawTable};
})();
