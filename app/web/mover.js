/* Mover tab: move child stories from one Change or Epic to another. The route (From → To) sits at the top,
 * the stories under From are listed below, and a bar pinned to the bottom always shows the next step.
 * Each moved story gets a new link to the target of the same Parent-Child link type, and then its link to the
 * current parent is deleted (mover.py). Nothing is written until you confirm in the dialog; a move can be undone
 * by moving the same stories back. The list and selection stay while you switch tabs.
 */
(() => {
  'use strict';
  const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const TEAM_PREFIX_RE = new RegExp('^' + String((typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const rtl = text => /[؀-ۿ]/.test(String(text || ''));
  const connected = () => !!window.PIPlannerSandbox || (typeof jiraInfo !== 'undefined' && !!jiraInfo);
  const say = text => (typeof message === 'function' ? message(text) : null);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const STATES = { moved: 'Moved', partial: 'Moved, check Jira', failed: 'Not moved', skipped: 'Not moved' };

  const state = { mode: 'move', host: null, root: null, dialog: null, live: null, source: '', change: null, rows: [], warnings: [],
    selected: new Set(), bulkSelection: null, basket: '', loading: false, error: '', target: '', targetChange: null,
    checking: false, targetError: '', confirm: null, moving: false, results: null, resultMessage: '', lastMove: null,
    snapshot: new Map() };

  // ---- Pure helpers (tested in tests/mover.test.cjs) -------------------------------------------

  const cleanKey = text => String(text || '').trim().toUpperCase();
  /** Baskets of the listed rows with counts, blank baskets as '' last. */
  function baskets(rows) {
    const counts = new Map();
    for (const row of rows) if (!row.error) counts.set(row.basket || '', (counts.get(row.basket || '') || 0) + 1);
    return [...counts].sort(([a], [b]) => (a === '') - (b === '') || a.localeCompare(b, 'en', { numeric: true }));
  }
  /** Basket filter chips: the listed baskets plus the planner's basket and "no basket", even when empty. */
  function basketFilters(rows, current = typeof basket === 'string' ? basket : '') {
    const list = baskets(rows), have = new Set(list.map(([b]) => b));
    if (current && !have.has(current)) list.push([current, 0]);
    if (!have.has('')) list.push(['', 0]);
    return list.sort(([a], [b]) => (a === '') - (b === '') || a.localeCompare(b, 'en', { numeric: true }));
  }
  // Rows Jira didn't return have no basket to filter by, so they show only under All baskets.
  const visible = (rows, basket) => rows.filter(r => basket === '' || (!r.error && (r.basket || '') === (basket === '__none__' ? '' : basket)));
  const cancelled = row => /^(cancelled|canceled)$/i.test(String(row?.status || '').trim());
  /** Keys that "select all" picks among the shown rows: cancelled stories only when asked for. */
  const selectAll = (rows, basket, withCancelled = false) =>
    visible(rows, basket).filter(r => !r.error && (withCancelled || !cancelled(r))).map(r => r.key);
  /** Why the Move button can't be used yet, or '' when it can. */
  function blocker(s) {
    if (!s.change) return 'Show a Change’s or Epic’s children first.';
    if (!s.selected.size) return 'Select the stories to move.';
    const target = cleanKey(s.target);
    if (!target) return 'Type the target Change or Epic key.';
    if (!KEY_RE.test(target)) return `${target} isn’t an issue key.`;
    if (target === s.change.key) return `The target is the current ${s.change.type || 'parent'}. Choose another one.`;
    return '';
  }
  /** Changes of the planner's loaded stories, for the From/To suggestions: key, summary and story count. */
  function changeOptions(stories) {
    const found = new Map();
    for (const s of stories || []) {
      const key = cleanKey(s?.Change);
      if (!KEY_RE.test(key)) continue;
      const item = found.get(key) || { key, summary: '', count: 0 };
      item.count += 1;
      item.summary ||= String(s['Change Summary'] || '').trim();
      found.set(key, item);
    }
    return [...found.values()].sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
  }

  // ---- Rendering --------------------------------------------------------------------------------

  const jira = (key, label = key) => `<a class="issue-link" href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener">${esc(label)}</a>`;
  const muted = text => `<span class="mv-muted">${esc(text)}</span>`;
  const plannerStories = () => (typeof data !== 'undefined' && Array.isArray(data?.stories) ? data.stories : []);

  function changeCard(change, extra = '') {
    return `<div class="mv-change">${change.type ? `<span class="mv-type is-${esc(change.type.toLowerCase())}">${esc(change.type)}</span>` : ''}<strong>${jira(change.key)}</strong><span class="mv-change-summary" dir="${rtl(change.summary) ? 'rtl' : 'ltr'}">${esc(change.summary)}</span>`
      + `${statusTag(change.status)}${extra}</div>`;
  }

  const resultFor = key => state.results?.find(r => r.key === key);
  function resultBadge(result) {
    if (!result) return '';
    const back = state.lastMove?.undone;
    const label = result.state === 'moved' ? (back ? `Moved back from ${state.lastMove.to.key}` : `Moved → ${state.lastMove?.to.key || ''}`) : STATES[result.state] || result.state;
    return `<span class="mv-result is-${esc(result.state)}">${esc(label)}</span>${result.message ? ` <span class="mv-result-note">${esc(result.message)}</span>` : ''}`;
  }

  function columns() {
    const multiBasket = baskets(state.rows).length > 1;
    return { multiBasket, results: !!state.results, span: 6 + (multiBasket ? 1 : 0) + (state.results ? 1 : 0) };
  }

  function rowHtml(row, cols) {
    const result = resultFor(row.key);
    if (row.error) return `<tr class="is-error"><td></td><td class="mv-key">${jira(row.key)}</td><td colspan="${cols.span - 2}" class="mv-error">${esc(row.error)}</td></tr>`;
    const checked = state.selected.has(row.key);
    return `<tr class="mv-row ${checked ? 'is-selected' : ''} ${cancelled(row) ? 'is-cancelled' : ''}" data-row="${esc(row.key)}">
      <td class="mv-check"><label class="mv-hit"><input type="checkbox" data-select="${esc(row.key)}" ${checked ? 'checked' : ''} ${state.moving ? 'disabled' : ''} aria-label="Select ${esc(row.key)}: ${esc(row.summary)}"></label></td>
      <td class="mv-key">${jira(row.key)}</td>
      <td class="mv-summary" dir="${rtl(row.summary) ? 'rtl' : 'ltr'}">${esc(row.summary)}</td>
      <td class="mv-nowrap">${statusTag(row.status, '', '', muted('—'))}</td>
      <td class="mv-nowrap">${esc(row.devStage) || muted('—')}</td>
      <td class="mv-nowrap">${esc(row.assignee) || muted('—')}</td>
      ${cols.multiBasket ? `<td>${row.basket ? `<span class="mv-basket-tag" title="${esc(row.basketLabel || row.basket)}">${esc(row.basket)}</span>` : muted('No basket')}</td>` : ''}
      ${cols.results ? `<td>${resultBadge(result)}</td>` : ''}
    </tr>`;
  }

  // Stories that moved away from From are no longer its children; keep them on screen, greyed, until dismissed.
  function goneRowsHtml(cols) {
    if (!state.results) return '';
    const listed = new Set(state.rows.map(r => r.key));
    return state.results.filter(r => !listed.has(r.key) && (r.state === 'moved' || r.state === 'partial')).map(r => {
      const row = state.snapshot.get(r.key) || { key: r.key };
      return `<tr class="is-gone"><td class="mv-check"></td><td class="mv-key">${jira(r.key)}</td>
        <td class="mv-summary" dir="${rtl(row.summary) ? 'rtl' : 'ltr'}">${esc(row.summary)}</td>
        <td colspan="${cols.span - 3 - 1}"></td><td>${resultBadge(r)}</td></tr>`;
    }).join('');
  }

  function routeHtml() {
    const options = changeOptions(plannerStories());
    const target = cleanKey(state.target);
    let targetInfo = '<p class="mv-help" id="mv-to-help">Where the stories should go.</p>';
    if (state.checking) targetInfo = `<p class="mv-help" id="mv-to-help">Checking ${esc(target)} in Jira…</p>`;
    else if (state.targetError) targetInfo = `<p class="mv-field-error" id="mv-to-help">${esc(state.targetError)}</p>`;
    else if (state.targetChange && state.targetChange.key === target) targetInfo = `<div id="mv-to-help">${changeCard(state.targetChange)}</div>`;
    let sourceInfo = '<p class="mv-help" id="mv-from-help">Where the stories are now. Press Enter or choose a suggestion.</p>';
    if (state.loading) sourceInfo = `<p class="mv-help" id="mv-from-help">Reading ${esc(state.source)}’s children from Jira…</p>`;
    else if (state.error) sourceInfo = `<p class="mv-field-error" id="mv-from-help" role="alert">${esc(state.error)}</p>`;
    else if (state.change) sourceInfo = `<div id="mv-from-help">${changeCard(state.change, muted(plural(state.rows.filter(r => !r.error).length, 'story', 'stories')))}</div>`;
    return `<section class="panel mv-route-panel" aria-labelledby="mv-route-title">
      <h2 id="mv-route-title">Route</h2>
      <datalist id="mv-changes">${options.map(o => `<option value="${esc(o.key)}" label="${esc(`${o.summary ? o.summary + ' · ' : ''}${plural(o.count, 'story', 'stories')}`)}"></option>`).join('')}</datalist>
      <div class="mv-route-grid">
        <div class="mv-field">
          <label for="mv-from">From</label>
          <div class="mv-input-row">
            <input id="mv-from" class="mv-source-input" list="mv-changes" value="${esc(state.source)}" placeholder="Change or Epic key" dir="ltr" autocomplete="off" aria-describedby="mv-from-help" ${state.moving ? 'disabled' : ''}>
            <button type="button" data-act="load" ${connected() && !state.loading && !state.moving ? '' : 'disabled'}>${state.loading ? 'Reading…' : 'Show stories'}</button>
          </div>
          ${sourceInfo}
        </div>
        <span class="mv-route-arrow" aria-hidden="true">→</span>
        <div class="mv-field">
          <label for="mv-to">To</label>
          <div class="mv-input-row">
            <input id="mv-to" class="mv-target-input" list="mv-changes" value="${esc(state.target)}" placeholder="Change or Epic key" dir="ltr" autocomplete="off" aria-describedby="mv-to-help" ${state.moving ? 'disabled' : ''}>
          </div>
          ${targetInfo}
        </div>
      </div>
      
    </section>`;
  }

  function resultsStripHtml() {
    if (!state.results) return '';
    const canUndo = state.lastMove && !state.lastMove.undone && state.lastMove.keys.length;
    const bad = state.results.some(r => r.state !== 'moved');
    return `<div class="mv-results ${bad ? 'is-warn' : 'is-ok'}">
      <span class="mv-results-text">${esc(state.resultMessage)}</span>
      ${canUndo ? `<button type="button" data-act="undo" ${state.moving ? 'disabled' : ''}>Undo: move ${plural(state.lastMove.keys.length, 'story', 'stories')} back</button>` : ''}
      <button type="button" class="mv-link" data-act="dismiss">Dismiss</button>
    </div>`;
  }

  function storiesHtml() {
    if (!state.change) return `<section class="panel mv-stories mv-empty-panel" aria-labelledby="mv-stories-title">
      <h2 id="mv-stories-title" tabindex="-1">Stories</h2>
      <p class="mv-empty">Choose a <strong>From</strong> Change or Epic above to list its stories here.</p></section>`;
    const cols = columns();
    const shown = visible(state.rows, state.basket);
    const pick = selectAll(state.rows, state.basket);
    const everything = selectAll(state.rows, state.basket, true);
    const picked = pick.filter(k => state.selected.has(k)).length;
    const body = shown.map(r => rowHtml(r, cols)).join('') + goneRowsHtml(cols);
    const chip = (value, label, n) => `<button type="button" class="mv-chip ${state.basket === value ? 'is-on' : ''}" data-basket-filter="${esc(value)}" aria-pressed="${state.basket === value}">${esc(label)} <span class="mv-chip-count">${n}</span></button>`;
    const all = state.rows.filter(r => !r.error).length;
    return `<section class="panel mv-stories" aria-labelledby="mv-stories-title">
      <div class="mv-stories-head">
        <h2 id="mv-stories-title" tabindex="-1">Stories under ${esc(state.change.key)}</h2>
        ${state.sourceTeam ? `<span>Related Teams · ${esc(state.sourceTeam)} <button type="button" data-act="all-teams" ${state.loading || state.moving ? 'disabled' : ''}>Show all teams</button></span>` : ''}
      </div>
      ${state.rows.length ? `<div class="mv-toolbar">
        <div class="mv-chips" role="group" aria-label="Filter by basket"><span class="mv-toolbar-label">Basket</span>
          ${chip('', 'All', all)}${basketFilters(state.rows).map(([b, n]) => chip(b || '__none__', b ? `Basket ${b}` : 'No basket', n)).join('')}
        </div>
        <div class="mv-select-group" role="group" aria-label="Select stories"><span class="mv-toolbar-label">Select</span>
          <button type="button" data-act="select-all-cancelled" aria-pressed="${state.bulkSelection?.act === 'select-all-cancelled'}" ${everything.length && !state.moving ? '' : 'disabled'}>All, including cancelled <span class="mv-chip-count">${everything.length}</span></button>
          <button type="button" data-act="select-all" aria-pressed="${state.bulkSelection?.act === 'select-all'}" ${pick.length && !state.moving ? '' : 'disabled'}>All except cancelled <span class="mv-chip-count">${pick.length}</span></button>
        </div>
      </div>` : ''}
      ${state.warnings.length ? `<ul class="mv-notes">${state.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      ${resultsStripHtml()}
      ${state.rows.length || state.results ? `<div class="mv-table-scroll"><table class="mv-table">
        <caption class="sr-only">Stories under ${esc(state.change.key)}. Tick the ones to move.</caption>
        <thead><tr><th class="mv-check" scope="col"><label class="mv-hit"><input type="checkbox" id="mv-select-all" data-select-all ${pick.length && picked === pick.length ? 'checked' : ''} ${pick.length && !state.moving ? '' : 'disabled'} aria-label="Select all shown stories except cancelled ones" title="Select all except cancelled"></label></th>
          <th scope="col">Issue Key</th><th scope="col">Summary</th><th scope="col">Status</th><th scope="col">Dev Stage</th><th scope="col">Assignee</th>
          ${cols.multiBasket ? '<th scope="col">Basket</th>' : ''}${cols.results ? '<th scope="col">Result</th>' : ''}</tr></thead>
        <tbody>${body || `<tr><td colspan="${cols.span}" class="mv-empty">No stories in this basket.</td></tr>`}</tbody>
      </table></div>` : `<p class="mv-empty">This ${esc(state.change.type || 'issue')} has no child stories linked by Parent-Child in Jira.</p>`}
    </section>`;
  }

  const reviewLabel = () => state.checking ? 'Checking…' : 'Review move';
  const barHint = () => state.targetError || blocker(state) || 'Ready. You’ll confirm before anything changes in Jira.';
  const routeText = () => `${state.change ? state.change.key : '…'} → ${cleanKey(state.target) || '…'}`;

  function barHtml() {
    if (!state.change || !state.rows.length) return '';
    const why = blocker(state) || state.targetError;
    return `<div class="mv-bar" role="region" aria-label="Move selected stories">
      <div class="mv-bar-info">
        <strong class="mv-count">${plural(state.selected.size, 'story', 'stories')} selected</strong>
        <span class="mv-bar-route">${esc(routeText())}</span>
        <span class="mv-hint ${why ? '' : 'is-ok'}">${esc(barHint())}</span>
      </div>
      <div class="mv-bar-actions">
        ${state.selected.size ? `<button type="button" data-act="clear-selection" ${state.moving ? 'disabled' : ''}>Clear</button>` : ''}
        <button type="button" class="primary" data-act="review" data-needs="publish" ${why || state.checking || state.moving ? 'disabled' : ''}>${reviewLabel()}</button>
      </div>
    </div>`;
  }

  function dialogHtml() {
    const c = state.confirm;
    if (!c) return '';
    const n = c.keys.length, label = plural(n, 'story', 'stories');
    const summary = key => (state.rows.find(r => r.key === key) || state.snapshot.get(key) || {}).summary || '';
    return `<h2 id="mv-dialog-title">${c.undo ? `Move ${label} back?` : `Move ${label} in Jira?`}</h2>
      <div class="mv-route">${changeCard(c.from)}<span class="mv-arrow" aria-hidden="true">→</span>${changeCard(c.to)}</div>
      <ul class="mv-keys">${c.keys.map(k => `<li><code>${esc(k)}</code> <span dir="${rtl(summary(k)) ? 'rtl' : 'ltr'}">${esc(summary(k))}</span></li>`).join('')}</ul>
      <p class="mv-muted">Each story gets a new Parent-Child link to ${esc(c.to.key)} (the same link type it has now), then its link to ${esc(c.from.key)} is deleted. If the new link fails, the story stays where it is.</p>
      <div class="mv-actions"><button type="button" data-act="cancel" ${state.moving ? 'disabled' : ''}>Cancel</button>
        <button type="button" class="primary" data-act="move" data-needs="publish" ${state.moving ? 'disabled' : ''}>${state.moving ? 'Moving…' : c.undo ? `Move ${label} back` : `Move ${label}`}</button></div>`;
  }

  // Repainting replaces the markup, so remember which control had focus and put focus back on its replacement.
  function focusSelector(el) {
    if (!el || !state.root?.contains(el)) return null;
    if (el.dataset.select) return `[data-select="${CSS.escape(el.dataset.select)}"]`;
    if (el.dataset.act) return `[data-act="${el.dataset.act}"]`;
    if (el.dataset.basketFilter !== undefined) return `[data-basket-filter="${CSS.escape(el.dataset.basketFilter)}"]`;
    if (el.id) return '#' + CSS.escape(el.id);
    return null;
  }

  const dashboard = { epic: '', basket: '', storyBasket: '', rows: [], request: 0 };
  const currentTeam = () => typeof team === 'string' ? team : '';
  const currentBasket = () => String(basket || '');

  async function readDashboard() {
    dashboard.conflict = null;
    const request = ++dashboard.request;
    const { epic, basket, storyBasket } = dashboard;
    const plannerBasket = currentBasket();
    const basketLabel = typeof basketLabelOf === 'function' ? basketLabelOf(plannerBasket) : '';
    Object.assign(dashboard, { team: currentTeam(), plannerBasket, rows: [], error: '', loading: connected() });
    paint();
    if (!dashboard.loading) return;
    try {
      const result = await api('/api/jira/mover/dashboard', { team: dashboard.team, plannerBasket, basketLabel, epic, basket, storyBasket });
      if (request !== dashboard.request) return;
      dashboard.rows = result.rows;
    } catch (error) {
      if (request !== dashboard.request) return;
      dashboard.error = error.message;
    }
    dashboard.loading = false;
    if (state.mode === 'dashboard' && currentTeam() === dashboard.team && currentBasket() === plannerBasket) paint();
  }

  function dashboardText(value, tag = 'div', attrs = '') {
    const text = String(value || '');
    if ((text.match(/[\u0600-\u06ff]/g) || []).length <= (text.match(/[a-z]/gi) || []).length)
      return `<${tag} ${attrs} dir="auto">${esc(text)}</${tag}>`;
    const content = text.split(/([A-Za-z][A-Za-z0-9_.-]*)/).map((part, i) => i % 2
      ? `<bdi dir="ltr">${esc(part)}</bdi>`
      : esc(part.replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]).replaceAll(',', '،').replaceAll('?', '؟'))).join('');
    return `<${tag} ${attrs} dir="rtl" lang="fa">${content}</${tag}>`;
  }

  function conflictActions(row) {
    const key = esc(row.key);
    if (/^epic$/i.test(row.type)) return `<button data-act="clean-epic" data-key="${key}">Preview cleanup</button>`;
    if (!/^change$/i.test(row.type)) return '';
    const action = row.epic === '' ? 'Convert to Epic' : KEY_RE.test(row.epic) ? 'Find future Change' : '';
    return `<div class="mv-conflict-actions">${action
      ? `<button type="button" class="primary" data-act="conflict-open" data-key="${key}">${action}</button>`
      : muted('Check Epic Link in Jira')}
      ${window.PIPlannerSandbox ? '' : `<button type="button" data-act="dashboard-source" data-key="${key}">Use as From</button>`}</div>`;
  }

  function destinationKey(text) {
    const normalized = text.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/[۰-۹٠-٩]/g, d => String(d.charCodeAt(0) % 16))
      .replace(/\s*[-‐‑‒–—−]\s*/g, '-');
    const keys = new Set((normalized.match(/[A-Za-z][A-Za-z0-9_]*-\d+/g) || [])
      .map(k => (k.match(/(?:CHG|DEMO|DEV)-\d+$/i)?.[0] || k).toUpperCase()));
    return keys.size === 1 ? [...keys][0] : '';
  }

  function startCleanup(key) {
    dashboard.conflict = null;
    state.cleanupStart = {epic:key, basket:dashboard.plannerBasket};
    state.mode = 'cleanup';
    paint();
  }

  async function conflictRequest(action, target = '') {
    const c = dashboard.conflict;
    if (!c || c.busy) return;
    const applying = action === 'apply';
    const body = applying ? {token:c.plan.token} :
      {source:c.row.key, epic:c.row.epic, team:dashboard.team, target};
    if (applying && c.plan.action === 'move') {
      if (!c.selected?.size || c.manual || !c.plan.selectable) return;
      body.keys = [...c.selected];
    }
    c.busy = applying ? 'Waiting for Jira confirmation…' : 'Checking Jira…';
    c.error = '';
    paint();
    try {
      const result = await api('/api/jira/mover/conflict/' + action, body);
      if (c !== dashboard.conflict) return;
      if (result.action === 'clean') return startCleanup(result.source.key);
      if (applying) {
        c.result = result;
      } else {
        if (result.action === 'move') {
          // Earlier servers always moved the full preview, even if a subset was sent.
          if (!result.selectable) throw new Error('Restart the planner server to enable Story selection.');
          const keys = result.stories.map(s => s.key);
          c.selected = new Set(keys.filter(key => !c.selected || c.selected.has(key)));
        }
        c.plan = result;
        c.manual = result.action === 'move' && !result.target;
        c.override = !!target;
      }
    } catch (error) {
      if (c !== dashboard.conflict) return;
      c.error = error.message;
      if (applying) c.plan = null;
    }
    c.busy = '';
    paint();
  }

  const reviewIcons = {
    back: 'M20 12H4m7-7-7 7 7 7',
    arrow: 'M4 12h16m-7-7 7 7-7 7',
    epic: 'M14 2 4 14h7l-1 8 10-12h-7z',
    edit: 'm15 5 4 4M4 20l5-1L21 7l-4-4L5 15z',
    info: 'M12 8h.01M12 12v4M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0'
  };
  const reviewIcon = name => `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${reviewIcons[name]}"/></svg>`;

  function syncConflictSelection() {
    const all = state.root.querySelector('[data-conflict-all]');
    if (!all) return;
    const {plan, selected} = dashboard.conflict;
    const n = selected.size, total = plan.stories.length;
    all.checked = n === total;
    all.indeterminate = n > 0 && n < total;
    state.root.querySelector('[data-conflict-count]').textContent = `${n} of ${total}`;
    const button = state.root.querySelector('[data-act="conflict-apply"]');
    if (button) {
      button.disabled = !n || !!button.dataset.accessBlocked;
      button.querySelector('span').textContent = n ? 'Move ' + plural(n,'Story','Stories') : 'Move Stories';
    }
  }

  function destinationReview(c, approve) {
    const {plan, manual, override} = c;
    const {source, target, stories} = plan;
    const change = item => `<strong>${jira(item.key)}</strong>${dashboardText(item.summary)}`;
    return `<div class="mv-review-route">
      <div class="mv-review-change">
        <div class="mv-review-label">Current Change</div>
        ${change(source)}
      </div>
      <span class="mv-review-arrow">${reviewIcon('arrow')}</span>
      <div class="mv-review-change mv-conflict-destination">
        <div class="mv-review-label">Future Change
          ${manual ? '' : `<span>${override ? 'Verified' : 'Suggested'}</span>`}
        </div>
        ${manual ? `<label for="mv-future-key">${target ? '' : 'No close match. '}Paste a key, Jira link or text containing one key.</label>
          <div class="mv-input-row"><input id="mv-future-key" value="${esc(c.input)}" placeholder="CHG-1001" dir="auto">
          <button data-act="conflict-check">Verify Change</button></div>
          ${window.PIPlannerSandbox ? '<p class="mv-help">Sandbox alternative · DEMO-702</p>' : ''}
          ${target ? '<button class="mv-review-link" data-act="conflict-restore">Cancel</button>' : ''}`
          : change(target)}
      </div>
    </div>
    ${manual ? '' : `<button class="mv-review-link mv-review-edit" data-act="conflict-other">${reviewIcon('edit')}Use a different Change</button>`}
    <div class="mv-review-list">
      <div class="mv-review-list-head"><h3><input type="checkbox" data-conflict-all aria-label="Select all Stories to move">Stories to move <span data-conflict-count aria-live="polite"></span></h3>
        <span>All teams · No basket</span></div>
      <ul class="mv-conflict-stories">${stories.map(item => `<li>
        <input type="checkbox" data-conflict-key="${esc(item.key)}" aria-label="Select ${esc(item.key)}" ${c.selected.has(item.key) ? 'checked' : ''}>
        ${jira(item.key)}<div class="mv-conflict-story-main">${dashboardText(item.summary)}${item.team ? `<span class="mv-story-team">${esc(item.team)}</span>` : ''}</div></li>`).join('')}</ul>
    </div>
    ${manual ? '' : `<footer class="mv-review-footer">
      <span>${reviewIcon('info')}${window.PIPlannerSandbox ? 'Sandbox only. Jira stays unchanged.' : 'Only the parent link will change.'}</span>
      <div class="mv-review-submit"><span>To <strong>${esc(target.key)}</strong></span>
        ${approve('<span></span>' + reviewIcon('arrow'))}</div>
    </footer>`}`;
  }

  function conflictHtml(c) {
    const {plan, row, result} = c;
    const issue = item => `<div class="mv-conflict-issue">${jira(item.key)}${dashboardText(item.summary)}</div>`;
    const canPublish = window.PIPlannerAccess?.can?.('publish') !== false;
    const approve = label => canPublish
      ? `<button type="button" class="primary" data-act="conflict-apply" data-needs="publish">${label}</button>`
      : muted('Publish permission is required to continue.');
    if (plan?.action === 'move' && !c.busy && !result) {
      return `<section class="panel mv-dashboard mv-conflict-review mv-destination-review">
        <button class="mv-review-link" data-act="conflict-close">${reviewIcon('back')}Back to conflicts</button>
        <div class="mv-review-title"><h2>Review destination</h2>
          <span>${reviewIcon('epic')}Epic ${jira(plan.source.epic)}</span></div>
        ${c.error ? `<div class="mv-field-error" role="alert">${dashboardText(c.error)}</div>` : ''}
        ${destinationReview(c, approve)}
      </section>`;
    }
    let panel = '';
    if (c.busy) panel = `<p role="status">${c.busy}</p>`;
    else if (result) panel = `<h3 role="status">${esc(result.message)}</h3>
      ${result.results.map(r => `<div class="mv-conflict-issue">${jira(r.key)} <span class="mv-result is-${esc(r.state)}">${esc(STATES[r.state])}</span> ${dashboardText(r.message)}</div>`).join('')}`;
    else if (!plan) panel = '<button data-act="conflict-retry">Check Jira again</button>';
    else if (plan.action === 'manual') panel = `<p>Jira did not return a unique Convert to Epic action. Open ${jira(row.key)} in Jira, convert it there, then check again.</p>
      <button data-act="conflict-retry">Check conversion</button>`;
    else if (plan.action === 'convert') panel = `<p>This Change has no Epic Link. Converting it changes its type in Jira. Epic cleaner will then preview the new Changes and Stories across all teams for basket ${esc(dashboard.plannerBasket)} and future work. Cleanup needs a separate confirmation.</p>
      ${approve('Convert to Epic and preview cleanup')}`;
    return `<section class="panel mv-dashboard mv-conflict-review">
      <div class="mv-dashboard-head"><h2>Change Conflicts · ${row.epic ? 'Review destination' : 'Convert to Epic'}</h2>
        <button data-act="conflict-close" ${c.busy ? 'disabled' : ''}>Back to conflicts</button></div>
      ${issue(plan?.source || row)}
      ${c.error ? `<div class="mv-field-error" role="alert">${dashboardText(c.error)}</div>` : ''}
      ${panel}</section>`;
  }

  function dashboardHtml() {
    if (dashboard.conflict) return conflictHtml(dashboard.conflict);
    const { rows, error, loading } = dashboard;
    const filter = (name, label, options) => `<label class="mv-field">${label}
      <select id="mv-${name}" data-dashboard="${name}"><option value="">All</option>
      ${Object.entries(options).map(([key, title]) => `<option value="${key}" ${dashboard[name] === key ? 'selected' : ''}>${title}</option>`).join('')}</select></label>`;
    const baskets = Object.fromEntries('2601 2602 2603 2604'.split(' ').map(x => [x,x]));
    const field = value => value == null ? muted('Unavailable') : value ? dashboardText(value) : muted('Empty');
    return `<section class="panel mv-dashboard">
      <div class="mv-dashboard-head"><h2>Change Conflicts · ${esc(dashboard.team)} · Basket ${esc(dashboard.plannerBasket)}</h2>
      <button type="button" data-act="dashboard-back">Back to Mover</button></div>
      <p class="mv-help">Open Service parents whose ProductionGroup is this team and that have unbasketed Stories linked to Changes in the selected basket.</p>
      ${connected() ? `<div class="mv-dashboard-filters">
        ${filter('epic','Epic Link',{empty:'Empty Epic',has:'Has Epic'})}
        ${filter('basket','Parent Basket',{...baskets,empty:'Empty'})}
        ${filter('storyBasket','Story Basket',{'2602':'2602'})}
        <button type="button" data-act="dashboard" ${loading ? 'disabled' : ''}>Refresh</button>
        <button type="button" data-act="dashboard-reset">Clear filters</button></div>
        ${dashboard.storyBasket ? '<p class="mv-help">Also requires a linked 2602 Story matching the Change To Epic filter.</p>' : ''}
        ${error ? `<div class="mv-field-error" role="alert">${dashboardText(error)}</div>` :
          `<p role="status">${loading ? 'Reading Jira…' : rows.length ? plural(rows.length,'parent','parents') : 'No matching parents for this team and these filters.'}</p>`}
        ${rows.length ? `<div class="mv-table-scroll"><table class="mv-table"><thead><tr>
          <th>Parent</th><th>Type</th><th>Summary</th><th>Status</th><th>Basket</th><th>Epic Link</th><th>Action</th>
          </tr></thead><tbody>${rows.map(r => `<tr><td>${jira(r.key)}</td><td>${dashboardText(r.type)}</td>
          <td>${dashboardText(r.summary)}</td><td>${dashboardText(r.status)}</td>
          <td title="${esc(r.basket)}">${field(r.basket?.replace(/\s*\([A-Z][A-Z0-9_]*-\d+\)$/, ''))}</td>
          <td>${KEY_RE.test(r.epic) ? jira(r.epic) : field(r.epic)}</td>
          <td>${conflictActions(r)}</td></tr>`).join('')}</tbody></table></div>` : ''}`
        : '<button type="button" data-act="connect">Connect Jira</button>'}
    </section>`;
  }

  function paint() {
    const host = state.host;
    if (!host || !host.isConnected) return;
    const active = document.activeElement, focus = focusSelector(active), hadFocus = !!state.root?.contains(active);
    const caret = active && 'selectionStart' in active && /^(text|search)?$/.test(active.type || '') ? [active.selectionStart, active.selectionEnd] : null;
    window.PIPlannerEpicCleaner?.unmount?.();
    if (state.mode === 'cleanup') {
      state.root.innerHTML = '<div class="epic-cleaner-host"></div>';
      const start = state.cleanupStart;
      state.cleanupStart = null;
      window.PIPlannerEpicCleaner?.mount(state.root.querySelector('.epic-cleaner-host'), start);
      return;
    }
    state.root.innerHTML = state.mode === 'dashboard' ? dashboardHtml() : `<div class="mv-mode-tools">
      <button type="button" class="mv-conflicts" data-act="dashboard" ${state.loading || state.moving ? 'disabled' : ''}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24">
          <path fill="#bc2525" d="M10 3.8a2.3 2.3 0 0 1 4 0l9 15.1a2 2 0 0 1-1.8 3H2.8a2 2 0 0 1-1.8-3Z"/>
          <path stroke="white" stroke-width="2.4" stroke-linecap="round" d="M12 9v4.5m0 4v.1"/>
        </svg>Change Conflicts
      </button>
      <button type="button" data-act="epic-cleaner">Epic cleaner</button></div>${connected() ? '' : '<div class="mv-notice"><span>Connect Jira to list and move stories.</span><button type="button" data-act="connect">Connect Jira</button></div>'}
      ${routeHtml()}${storiesHtml()}${barHtml()}`;
    syncConflictSelection();
    const all = state.root.querySelector('[data-select-all]');
    if (all) {
      const pick = selectAll(state.rows, state.basket), picked = pick.filter(k => state.selected.has(k)).length;
      all.indeterminate = picked > 0 && picked < pick.length;
    }
    if (hadFocus) {
      const again = (focus && state.root.querySelector(focus)) || null;
      const target = again && !again.disabled ? again : state.root.querySelector('#mv-stories-title');
      target?.focus({ preventScroll: !!again });
      if (again && caret) again.setSelectionRange?.(caret[0], caret[1]);
    }
    paintDialog();
  }

  function paintDialog() {
    const dialog = state.dialog;
    if (!dialog) return;
    if (!state.confirm) { if (dialog.open) dialog.close(); return; }
    const focusMove = dialog.contains(document.activeElement) && document.activeElement.dataset.act;
    dialog.innerHTML = dialogHtml();
    if (!dialog.open) { dialog.showModal(); dialog.querySelector('[data-act="cancel"]')?.focus(); }
    else if (focusMove) dialog.querySelector(`[data-act="${focusMove}"]`)?.focus();
  }

  let announceTimer = 0;
  function announce(text, delay = 0) {
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => { if (state.live) { state.live.textContent = ''; requestAnimationFrame(() => { state.live.textContent = text; }); } }, delay);
  }
  const announceSelection = () => announce(`${plural(state.selected.size, 'story', 'stories')} selected`, 350);

  // Update the bar in place while typing in To, so the field and its suggestion list keep working.
  function refreshBar() {
    const bar = state.root.querySelector('.mv-bar');
    if (!bar) return;
    const why = blocker(state) || state.targetError;
    const hint = bar.querySelector('.mv-hint'), go = bar.querySelector('[data-act="review"]'), route = bar.querySelector('.mv-bar-route');
    if (hint) { hint.textContent = barHint(); hint.classList.toggle('is-ok', !why); }
    if (route) route.textContent = routeText();
    if (go) { go.disabled = !!why || state.checking || state.moving; go.textContent = reviewLabel(); }
  }

  // ---- Actions ----------------------------------------------------------------------------------

  async function load(key = cleanKey(state.source), keepResults = false, scope = key === state.change?.key ? state.sourceTeam : '') {
    if (!KEY_RE.test(key)) { state.error = 'Type a Change or Epic key, for example CHG-1001.'; state.change = null; paint(); return; }
    Object.assign(state, { source: key, loading: true, error: '', confirm: null, bulkSelection: null });
    if (!keepResults) { state.results = null; state.lastMove = null; }
    paint();
    try {
      const result = await api('/api/jira/mover/children', { key });
      if (scope && scope !== currentTeam() && !state.moving) {
        state.loading = false;
        state.mode = 'dashboard';
        return readDashboard();
      }
      const rows = (result.children || []).filter(row => !scope || (row.type === 'Story' &&
        (row.team || '').split(';').some(t => t.trim().replace(TEAM_PREFIX_RE, '').toLowerCase() === scope.toLowerCase())));
      const keys = new Set(rows.map(r => r.key));
      Object.assign(state, { change: result.change, rows, sourceTeam: scope, warnings: result.warnings || [] });
      if (!keepResults) state.selected = new Set();
      state.selected = new Set([...state.selected].filter(k => keys.has(k)));
      if (state.basket && !baskets(state.rows).some(([b]) => (b || '__none__') === state.basket)) state.basket = '';
      if (!keepResults) announce(`${plural(state.rows.filter(r => !r.error).length, 'story', 'stories')} under ${result.change.key}.`);
    } catch (error) {
      Object.assign(state, { change: null, rows: [], warnings: [], error: error.message });
    }
    state.loading = false;
    paint();
  }

  let checkToken = 0, pending = null;
  /** Look the To key up in Jira so its summary shows before the move. Resolves to the change or null. */
  function checkTarget() {
    const target = cleanKey(state.target);
    if (!KEY_RE.test(target) || target === state.change?.key) { state.targetChange = null; refreshBar(); return Promise.resolve(null); }
    if (state.targetChange?.key === target) return Promise.resolve(state.targetChange);
    if (pending?.key === target) return pending.promise;
    const promise = lookUp(target);
    pending = { key: target, promise };
    promise.finally(() => { if (pending?.promise === promise) pending = null; });
    return promise;
  }

  async function lookUp(target) {
    const token = ++checkToken;
    Object.assign(state, { checking: true, targetError: '', targetChange: null, target });
    paint();
    let change = null;
    try {
      change = (await api('/api/jira/mover/children', { key: target, parentOnly: true })).change;
      if (token === checkToken) state.targetChange = change;
    } catch (error) {
      if (token === checkToken) state.targetError = error.message;
    }
    if (token === checkToken) { state.checking = false; paint(); }
    return token === checkToken ? change : null;
  }

  async function review() {
    if (blocker(state)) return;
    const target = await checkTarget();
    if (!target || blocker(state)) return;
    state.confirm = { from: state.change, to: target, keys: [...state.selected], undo: false };
    paint();
  }

  function undo() {
    const last = state.lastMove;
    if (!last || last.undone) return;
    state.confirm = { from: last.to, to: last.from, keys: last.keys, undo: true };
    paint();
  }

  async function move() {
    const { from, to, keys, undo: isUndo } = state.confirm;
    for (const row of state.rows) state.snapshot.set(row.key, row);
    state.moving = true; paint();
    try {
      const result = await api('/api/jira/mover/move', { from: from.key, to: to.key, keys });
      const results = result.results || [];
      const moved = results.filter(r => r.state === 'moved' || r.state === 'partial').map(r => r.key);
      Object.assign(state, { results, resultMessage: result.message || '', confirm: null });
      state.lastMove = isUndo ? { ...state.lastMove, undone: true } : { from, to, keys: moved, undone: false };
      if (!isUndo) state.selected = new Set(keys.filter(k => !moved.includes(k)));
      say(result.message + (moved.length ? ' Refresh Jira to update other teams’ views.' : ''));
      announce(result.message || '');
    } catch (error) {
      Object.assign(state, { results: keys.map(key => ({ key, state: 'failed', message: error.message })), resultMessage: 'Nothing was confirmed as moved. Reload the list to see where each story is now.', confirm: null });
      announce(state.resultMessage);
    }
    state.moving = false;
    await load(state.change.key, true);
    state.root.querySelector('#mv-stories-title')?.focus();
  }

  function toggle(key, on = !state.selected.has(key)) {
    state.bulkSelection = null;
    on ? state.selected.add(key) : state.selected.delete(key);
    paint();
    announceSelection();
  }

  function bind(host) {
    host.addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button) {
        const story = e.target.closest('.mv-conflict-stories li');
        if (story && !e.target.closest('a, input')) {
          story.querySelector('[data-conflict-key]').click();
          return;
        }
        // Clicking anywhere on a story row ticks it, except on its links and the checkbox itself.
        const row = e.target.closest('tr.mv-row');
        if (row && !state.moving && !e.target.closest('a, input, label') && state.root.contains(row)) toggle(row.dataset.row);
        return;
      }
      if (!host.contains(button)) return;
      const act = button.dataset.act;
      if (act === 'clean-epic') return startCleanup(button.dataset.key);
      if (act === 'conflict-open') {
        const row = dashboard.rows.find(r => r.key === button.dataset.key);
        dashboard.conflict = {row, input:''};
        return conflictRequest('preview');
      }
      if (act === 'conflict-close') return readDashboard();
      if (act === 'conflict-retry') return conflictRequest('preview');
      if (act === 'conflict-apply') return conflictRequest('apply');
      if (act === 'conflict-restore') {
        Object.assign(dashboard.conflict, {manual:false, error:'', input:''});
        paint();
        return state.root.querySelector('[data-act=conflict-other]').focus();
      }
      if (act === 'conflict-other') {
        dashboard.conflict.manual = true;
        paint();
        return state.root.querySelector('#mv-future-key').focus();
      }
      if (act === 'conflict-check') {
        const c = dashboard.conflict;
        c.input = state.root.querySelector('#mv-future-key').value;
        const key = destinationKey(c.input);
        if (key) return conflictRequest('preview', key);
        c.error = 'Paste exactly one Change key.';
        return paint();
      }
      if (act === 'dashboard' || act === 'dashboard-reset') {
        if (act === 'dashboard-reset') Object.assign(dashboard, { epic:'', basket:'', storyBasket:'' });
        state.mode = 'dashboard';
        return readDashboard();
      }
      if (act === 'dashboard-back' || act === 'dashboard-source') {
        dashboard.request++;
        state.mode = 'move';
        if (act === 'dashboard-source') {
          state.basket = '__none__';
          return load(button.dataset.key, false, '');
        }
        paint();
        return;
      }
      if (act === 'epic-cleaner') {state.mode='cleanup';paint();state.root.querySelector('[data-ec-field=epic]')?.focus();}
      else if (act === 'back-mover') {if(!window.PIPlannerEpicCleaner?.busy?.()){state.mode='move';paint();state.root.querySelector('[data-act=epic-cleaner]')?.focus();}}
      else if (act === 'load') load();
      else if (act === 'all-teams') load(state.change.key, false, '');
      else if (act === 'review') review();
      else if (act === 'move') move();
      else if (act === 'undo') undo();
      else if (act === 'cancel') { state.confirm = null; paint(); }
      else if (act === 'select-all' || act === 'select-all-cancelled') {
        if (state.bulkSelection?.act === act) {
          state.bulkSelection.added.forEach(k => state.selected.delete(k));
          state.bulkSelection = null;
        } else {
          const keys = selectAll(state.rows, state.basket, act === 'select-all-cancelled');
          const added = keys.filter(k => !state.selected.has(k));
          added.forEach(k => state.selected.add(k));
          state.bulkSelection = { act, added };
        }
        paint(); announceSelection();
      }
      else if (button.dataset.basketFilter !== undefined) { state.bulkSelection = null; state.basket = button.dataset.basketFilter; paint(); }
      else if (act === 'clear-selection') { state.bulkSelection = null; state.selected.clear(); paint(); announceSelection(); }
      else if (act === 'dismiss') { state.results = null; state.lastMove = null; paint(); }
      else if (act === 'connect' && typeof jiraLogin === 'function') jiraLogin('Mover');
    });
    host.addEventListener('input', e => {
      if (e.target.id === 'mv-from') state.source = e.target.value;
      if (e.target.id === 'mv-to') {
        state.target = e.target.value; state.targetError = '';
        if (state.targetChange && state.targetChange.key !== cleanKey(state.target)) {
          state.targetChange = null;
          const help = state.root.querySelector('#mv-to-help');
          if (help) help.outerHTML = '<p class="mv-help" id="mv-to-help">Where the stories should go.</p>';
        }
        refreshBar();
      }
    });
    host.addEventListener('change', e => {
      const t = e.target;
      if (t.matches('[data-conflict-all], [data-conflict-key]')) {
        const selected = dashboard.conflict.selected;
        const inputs = t.hasAttribute('data-conflict-all') ? state.root.querySelectorAll('[data-conflict-key]') : [t];
        for (const input of inputs) {
          input.checked = t.checked;
          if (t.checked) selected.add(input.dataset.conflictKey);
          else selected.delete(input.dataset.conflictKey);
        }
        syncConflictSelection();
        return;
      }
      if (t.dataset.dashboard) {
        dashboard[t.dataset.dashboard] = t.value;
        return readDashboard();
      }
      // change fires on Enter, on blur, and when a suggestion is chosen.
      if (t.id === 'mv-from') { const key = cleanKey(t.value); if (KEY_RE.test(key) && key !== state.change?.key && !(state.loading && key === state.source)) load(key); return; }
      if (t.id === 'mv-to') { checkTarget(); return; }
      if (t.matches('[data-select-all]')) {
        state.bulkSelection = null;
        // Ticking adds every shown story except cancelled ones; unticking clears every shown story.
        if (t.checked) selectAll(state.rows, state.basket).forEach(k => state.selected.add(k));
        else selectAll(state.rows, state.basket, true).forEach(k => state.selected.delete(k));
        paint(); announceSelection(); return;
      }
      if (t.dataset.select) toggle(t.dataset.select, t.checked);
    });
    host.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      if (e.target.id === 'mv-future-key') { e.preventDefault(); state.root.querySelector('[data-act=conflict-check]').click(); }
      if (e.target.id === 'mv-from') { e.preventDefault(); load(); }
      if (e.target.id === 'mv-to') { e.preventDefault(); if (!blocker(state)) review(); else checkTarget(); }
    });
  }

  function mount(host) {
    if (!host) return;
    if (state.host !== host) {
      state.host = host;
      host.innerHTML = '<div class="mv"></div><dialog class="mv-dialog" aria-labelledby="mv-dialog-title"></dialog><p class="sr-only" aria-live="polite"></p>';
      state.root = host.querySelector('.mv');
      state.dialog = host.querySelector('.mv-dialog');
      state.live = host.querySelector('[aria-live]');
      // Esc closes the dialog unless a move is running; closing it any way cancels the move.
      state.dialog.addEventListener('cancel', e => { if (state.moving) e.preventDefault(); });
      state.dialog.addEventListener('close', () => {
        if (state.confirm && !state.moving) { state.confirm = null; }
        // After the browser's own focus restore, which aims at the replaced Review button.
        setTimeout(() => {
          if (state.moving || state.dialog.open) return;
          const back = state.root.querySelector('[data-act="review"]:not(:disabled)') || state.root.querySelector('[data-act="undo"]') || state.root.querySelector('#mv-stories-title');
          back?.focus();
        });
      });
    }
    if (!host.dataset.mvBound) { bind(host); host.dataset.mvBound = '1'; }
    if (state.mode === 'move' && state.sourceTeam && state.sourceTeam !== currentTeam() && !state.moving && !state.loading) {
      Object.assign(state, { mode:'dashboard', sourceTeam:'', change:null, source:'', rows:[], selected:new Set(), confirm:null });
    }
    if (state.mode === 'dashboard') return readDashboard();
    paint();
  }

  window.PIPlannerMover = { mount, baskets, visible, blocker, cleanKey, cancelled, selectAll, changeOptions, basketFilters, dashboardText };
})();
