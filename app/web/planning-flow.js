/* Planning flow layer (24 November 2026), styles in planning-flow.css. Adds, without changing the table's columns,
   row renderers, permissions or Jira:
   - Remembered filters: Planning's column filters and sort are kept per team and basket in this browser and come
     back on the next visit, with a "Filters restored" toast that can clear them.
   - Saved views: a Views menu above the table (and in Ctrl+K) with Default, Missing Dev Time, No Dev Stage and the
     person's own named views (column filters, sort, search and grouping).
   - Picking stories: X on a focused row, Ctrl/⌘+click or Shift+click (range) picks Planning rows. A bar then offers
     Copy keys, Show only these, Set Dev Stage and Clear (Esc). Set Dev Stage saves the same account-private drafts as
     the stage menu (/api/stage, one story at a time) and offers Undo; Jira is not changed until Apply.
   - Save feedback: a stage or field save marks its cell while it saves and flashes it when the draft is stored.
   - Refresh Jira: rows whose values changed are highlighted, a toast lists them with "Show only these", and a refresh
     that needs attention offers Retry.
   Everything is presentation and browser preferences; drafts stay private to the signed-in account (docs/private-drafts.md). */
(() => {
  'use strict';
  if (window.PIPlannerFlow || !document.getElementById('content')) return;
  const doc = document, root = doc.documentElement;
  const STORE = 'sp-planning-views';
  const REMEMBER_DAYS = 30;
  const GROUPS = ['Stories', 'Change', 'Business Service', 'Sprint'];
  const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const toast = (title, options) => window.PIPlannerUX?.toast?.(title, options);
  const lessMotion = () => root.dataset.motion === 'light' || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const editable = el => !!el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
  const starting = () => root.classList.contains('planner-starting');
  const ready = () => typeof view !== 'undefined' && typeof columnFilters !== 'undefined' && typeof render === 'function';
  const isPlanning = () => ready() && view === 'Planning' && !starting();
  const scopeKey = () => `${typeof selectedPlanningTeams === 'function' ? selectedPlanningTeams().slice().sort().join(',') : team}|${basket}`;
  const storyKey = s => (typeof key === 'function' ? key(s) : s?.['Issue Key']) || '';
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const ICON = {
    views: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    funnel: '<path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/>',
    stage: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>'
  };
  const svg = (name, size = 14) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON[name] || ''}</svg>`;

  /* ---------- Storage (this browser only) ---------- */
  function load() {
    try {
      const value = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (value && value.version === 1 && Array.isArray(value.views) && value.last && typeof value.last === 'object') return value;
    } catch { /* fall through */ }
    return { version: 1, views: [], last: {} };
  }
  let saved = load();
  const persist = () => { try { localStorage.setItem(STORE, JSON.stringify(saved)); } catch { /* storage full or blocked */ } };
  window.addEventListener('storage', event => { if (event.key === STORE) { saved = load(); syncCommands(); } });

  /* ---------- Table state: column filters, sort, search, grouping ---------- */
  function normalize({ filters = {}, sort = null, query: q = '', group: g = '' } = {}) {
    const out = { filters: {}, sort: null };
    Object.keys(filters || {}).sort().forEach(field => {
      if (typeof columnSpecByField === 'function' && !columnSpecByField(field)) return;
      if (Array.isArray(filters[field])) out.filters[field] = [...new Set(filters[field].map(String))].sort();
    });
    if (sort && (sort.dir === 1 || sort.dir === -1) && (typeof columnSpecByField !== 'function' || columnSpecByField(sort.field))) out.sort = { field: sort.field, dir: sort.dir };
    if (q) out.query = String(q);
    if (g && GROUPS.includes(g)) out.group = g;
    return out;
  }
  function tableState() {
    return normalize({ filters: Object.fromEntries([...columnFilters].map(([field, values]) => [field, [...values]])), sort: columnSort });
  }
  function viewState() {
    return { ...tableState(), ...(query ? { query } : {}), ...(group !== 'Stories' ? { group } : {}) };
  }
  const isEmpty = state => !Object.keys(state.filters || {}).length && !state.sort;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function applyState(state, { redraw = true } = {}) {
    const next = normalize(state);
    columnFilters.clear();
    Object.entries(next.filters).forEach(([field, values]) => columnFilters.set(field, new Set(values)));
    columnSort = next.sort;
    if ('query' in state || 'group' in state) {
      query = next.query || '';
      const box = doc.getElementById('search');
      if (box && box.value !== query) box.value = query;
      const wanted = next.group || 'Stories';
      if (wanted !== group) { group = wanted; if (typeof collapsed !== 'undefined') collapsed.clear?.(); }
    }
    if (redraw) render();
  }

  /* ---------- Remembered filters ---------- */
  const seenScopes = new Set();
  function rememberedFor(scope) {
    const entry = saved.last[scope];
    if (!entry || Date.now() - (entry.at || 0) > REMEMBER_DAYS * 864e5) return null;
    return normalize(entry);
  }
  function remember() {
    if (!isPlanning()) return;
    const scope = scopeKey();
    if (!seenScopes.has(scope)) {
      seenScopes.add(scope);
      const stored = rememberedFor(scope), now = tableState();
      if (stored && !isEmpty(stored) && !same(stored, now)) {
        applyState(stored);
        const names = [...Object.keys(stored.filters).map(f => columnSpecByField(f)?.label || f), ...(stored.sort ? [`sorted by ${columnSpecByField(stored.sort.field)?.label || stored.sort.field}`] : [])];
        toast('Filters restored from your last visit', {
          tone: 'info', id: 'flow-restored', duration: 9000, description: names.join(', '),
          action: { label: 'Clear', run: () => { applyState({ filters: {}, sort: null }); toast('Filters cleared', { tone: 'success', id: 'flow-restored', duration: 2200 }); } }
        });
        return;
      }
    }
    const now = tableState();
    if (same(now, rememberedFor(scope) || { filters: {}, sort: null })) return;
    if (isEmpty(now)) delete saved.last[scope]; else saved.last[scope] = { ...now, at: Date.now() };
    persist();
  }

  /* ---------- Saved views ---------- */
  const BUILT_IN = [
    { id: 'default', name: 'Default view', hint: 'No column filters, sort or search', state: () => ({ filters: {}, sort: null, query: '', group: 'Stories' }) },
    { id: 'no-time', name: 'Missing Dev Time', hint: 'Stories without an estimate', state: () => ({ filters: { 'Dev Time': [BLANK] }, sort: null, query: '', group: 'Stories' }) },
    { id: 'no-stage', name: 'No Dev Stage', hint: 'Stories not planned into a stage', state: () => ({ filters: { 'Dev Stage': [BLANK] }, sort: null, query: '', group: 'Stories' }) }
  ];
  const fullState = state => normalize({ group: 'Stories', ...state });
  const matches = state => same(fullState(state), fullState(viewState()));
  function applyView(entry, state) {
    if (!isPlanning()) return;
    applyState({ query: '', group: 'Stories', ...state });
    toast(`View: ${entry.name}`, { tone: 'success', id: 'flow-view', duration: 2200 });
  }
  /* ---------- Column layouts (story-columns.js owns them; columns only, filters stay) ---------- */
  const columns = () => window.PIPlannerHierarchyColumns;
  const columnLayouts = () => (typeof columns()?.layouts === 'function' ? columns().layouts() : []);
  function applyLayout(id) {
    const entry = columnLayouts().find(l => l.id === id);
    if (!entry) return;
    const undo = columns().setLayout(id);
    toast(`Columns: ${entry.name}`, { tone: 'success', id: 'flow-layout', duration: 7000, description: 'Filters, sort and search are unchanged.', action: { label: 'Undo', run: undo } });
  }
  function layoutItems() {
    const list = columnLayouts();
    if (!list.length) return '';
    const current = columns().layout();
    return `<div class="flow-views-sep" role="presentation"></div><div class="flow-views-label">Column layouts</div>${list.map(l => {
      const on = l.id === current;
      return `<div class="flow-view-row${on ? ' is-on' : ''}"><button type="button" class="flow-view-item" data-flow-layout="${escHtml(l.id)}" aria-pressed="${on}">
        <span class="flow-view-check">${on ? svg('check', 14) : ''}</span><span class="flow-view-text"><span>${escHtml(l.name)}</span><small>${escHtml(l.hint)}</small></span></button></div>`;
    }).join('')}`;
  }

  let commandEntries = [];
  function syncCommands() {
    const list = window.PIPlannerCommandActions = window.PIPlannerCommandActions || [];
    commandEntries.forEach(entry => { const at = list.indexOf(entry); if (at >= 0) list.splice(at, 1); });
    commandEntries = [...BUILT_IN.map(v => ({ entry: v, state: v.state })), ...saved.views.map(v => ({ entry: v, state: () => v.state }))].map(({ entry, state }) => ({
      name: `View: ${entry.name}`, keywords: 'saved view filter preset planning', paths: ICON.views,
      available: () => isPlanning(), run: () => applyView(entry, state())
    }));
    // Column layouts work on every story table (the column choice is shared), so they are offered wherever one shows.
    commandEntries.push(...columnLayouts().map(l => ({
      name: `Columns: ${l.name}`, keywords: 'column layout columns stages times analysis test ui ux', paths: ICON.views,
      available: () => !!doc.querySelector('.hierarchy-table table'), run: () => applyLayout(l.id)
    })));
    list.push(...commandEntries);
  }

  let menu = null, menuButton = null;
  function closeMenu(restore = false) {
    if (!menu) return;
    menu.remove(); menu = null;
    menuButton?.setAttribute('aria-expanded', 'false');
    if (restore && menuButton?.isConnected) menuButton.focus({ preventScroll: true });
  }
  function viewItem(entry, state, removable) {
    const on = matches(state);
    return `<div class="flow-view-row${on ? ' is-on' : ''}"><button type="button" class="flow-view-item" data-flow-view="${escHtml(entry.id)}" aria-pressed="${on}">
      <span class="flow-view-check">${on ? svg('check', 14) : ''}</span><span class="flow-view-text"><span>${escHtml(entry.name)}</span>${entry.hint ? `<small>${escHtml(entry.hint)}</small>` : ''}</span></button>
      ${removable ? `<button type="button" class="flow-view-remove" data-flow-remove="${escHtml(entry.id)}" aria-label="Delete view ${escHtml(entry.name)}" title="Delete view">${svg('x', 13)}</button>` : ''}</div>`;
  }
  function describe(state) {
    const parts = Object.keys(state.filters).map(f => columnSpecByField(f)?.label || f);
    if (state.sort) parts.push(`sorted by ${columnSpecByField(state.sort.field)?.label || state.sort.field}`);
    if (state.query) parts.push(`search “${state.query}”`);
    if (state.group) parts.push(`grouped by ${state.group}`);
    return parts.join(', ');
  }
  function openMenu(button) {
    closeMenu();
    menuButton = button;
    const current = normalize(viewState()), canSave = !same(fullState(current), fullState({}));
    menu = doc.createElement('div');
    menu.className = 'flow-views-menu';
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-label', 'Saved views');
    menu.innerHTML = `<div class="flow-views-head"><strong>Views</strong><span>Saved in this browser</span></div>
      <div class="flow-views-list">${BUILT_IN.map(v => viewItem(v, v.state(), false)).join('')}
      ${layoutItems()}
      ${saved.views.length ? `<div class="flow-views-sep" role="presentation"></div><div class="flow-views-label">Your views</div>${saved.views.map(v => viewItem({ ...v, hint: describe(normalize(v.state)) }, v.state, true)).join('')}` : ''}</div>
      <form class="flow-views-save"><label for="flow-view-name">Save current view</label>
        <div class="flow-views-save-row"><input id="flow-view-name" maxlength="40" autocomplete="off" placeholder="${canSave ? 'Name, e.g. Blocked this sprint' : 'Filter, sort or search first'}" ${canSave ? '' : 'disabled'}>
        <button type="submit" class="primary" ${canSave ? '' : 'disabled'}>Save</button></div>
        ${canSave ? `<small>${escHtml(describe(current))}</small>` : ''}</form>`;
    doc.body.append(menu);
    button.setAttribute('aria-expanded', 'true');
    const r = button.getBoundingClientRect(), w = menu.offsetWidth;
    menu.style.top = `${Math.round(r.bottom + window.scrollY + 6)}px`;
    menu.style.left = `${Math.round(Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + window.scrollX)}px`;
    (menu.querySelector('.flow-view-row.is-on .flow-view-item') || menu.querySelector('.flow-view-item'))?.focus();
    menu.addEventListener('click', event => {
      event.stopPropagation();
      const remove = event.target.closest('[data-flow-remove]')?.dataset.flowRemove;
      if (remove) {
        const gone = saved.views.find(v => v.id === remove), at = saved.views.indexOf(gone);
        saved.views = saved.views.filter(v => v.id !== remove); persist(); syncCommands(); openMenu(button);
        if (gone) toast(`Deleted view ${gone.name}`, { tone: 'info', id: 'flow-view', duration: 7000, action: { label: 'Undo', run: () => { if (!saved.views.some(v => v.id === gone.id)) { saved.views.splice(at, 0, gone); persist(); syncCommands(); } } } });
        return;
      }
      const layout = event.target.closest('[data-flow-layout]')?.dataset.flowLayout;
      if (layout) { closeMenu(true); applyLayout(layout); return; }
      const id = event.target.closest('[data-flow-view]')?.dataset.flowView;
      if (!id) return;
      const builtIn = BUILT_IN.find(v => v.id === id), own = saved.views.find(v => v.id === id);
      closeMenu(true);
      if (builtIn) applyView(builtIn, builtIn.state()); else if (own) applyView(own, own.state);
    });
    menu.querySelector('form').addEventListener('submit', event => {
      event.preventDefault();
      const input = menu.querySelector('#flow-view-name'), name = input.value.replace(/\s+/g, ' ').trim();
      if (!name) { input.focus(); return; }
      const existing = saved.views.find(v => v.name.toLowerCase() === name.toLowerCase());
      const entry = { id: existing?.id || `v${Date.now().toString(36)}`, name, state: normalize(viewState()) };
      saved.views = existing ? saved.views.map(v => v === existing ? entry : v) : [...saved.views, entry].slice(-20);
      persist(); syncCommands(); closeMenu(true);
      toast(existing ? `Updated view ${name}` : `Saved view ${name}`, { tone: 'success', id: 'flow-view', duration: 2600, description: 'Find it under Views or in the command menu.' });
    });
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); return; }
      if (!['ArrowDown', 'ArrowUp'].includes(event.key) || editable(event.target)) return;
      const items = [...menu.querySelectorAll('.flow-view-item')], at = items.indexOf(doc.activeElement);
      event.preventDefault();
      items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    });
  }
  doc.addEventListener('pointerdown', event => { if (menu && !menu.contains(event.target) && !menuButton?.contains(event.target)) closeMenu(); }, true);
  window.addEventListener('resize', () => closeMenu());
  function placeViewsButton() {
    const toolbar = doc.querySelector('#content .hierarchy-table[data-hierarchy-editable="true"] .hierarchy-table-tools');
    if (!toolbar || toolbar.querySelector('.flow-views-btn')) return;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'flow-views-btn';
    button.dataset.tableNeutral = ''; // story-hierarchy.js: inserting it does not re-fit the table's columns
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.title = 'Saved views: filters, sort, search and grouping; column layouts';
    button.innerHTML = `${svg('views', 15)}<span>Views</span>`;
    button.addEventListener('click', event => { event.stopPropagation(); menu && menuButton === button ? closeMenu(true) : openMenu(button); });
    const anchor = toolbar.querySelector('.col-filter-summary') || toolbar.querySelector('.column-chooser-btn');
    anchor ? toolbar.insertBefore(button, anchor) : toolbar.append(button);
  }

  /* ---------- Picking stories and the bulk bar ---------- */
  const picked = new Set();
  let pickScope = '', anchor = '';
  const ROW = '#content .hierarchy-table[data-hierarchy-editable="true"] tbody tr.story-row[data-key]';
  const visibleRows = () => [...doc.querySelectorAll(ROW)].filter(row => !row.hidden && row.getClientRects().length);
  const canEdit = () => window.PIPlannerAccess?.can?.('edit') !== false && !(typeof jiraBusy !== 'undefined' && jiraBusy);
  const bar = doc.createElement('div');
  bar.className = 'flow-bulk';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Picked stories');
  bar.hidden = true;
  const live = doc.createElement('span');
  live.className = 'sr-only flow-live';
  live.setAttribute('role', 'status');
  // Fixed, not .sr-only's absolute: an absolute element at the end of <body> follows the page's height and
  // would change the table's scroll area while rows open and close.
  live.style.setProperty('position', 'fixed', 'important');
  live.style.setProperty('top', '0', 'important');
  live.style.setProperty('left', '0', 'important');
  function setPicked(keys, { announce = true } = {}) {
    picked.clear();
    keys.forEach(k => picked.add(k));
    anchor = keys.length ? anchor : '';
    paintPicks();
    if (announce) live.textContent = picked.size ? `${plural(picked.size, 'story', 'stories')} picked.` : 'No stories picked.';
  }
  function togglePick(k, on = !picked.has(k)) {
    if (on) picked.add(k); else picked.delete(k);
    anchor = k;
    paintPicks();
    live.textContent = `${k} ${on ? 'picked' : 'unpicked'}. ${plural(picked.size, 'story', 'stories')} picked.`;
  }
  function pickRange(k) {
    const keys = visibleRows().map(row => row.dataset.key), a = keys.indexOf(anchor), b = keys.indexOf(k);
    if (a < 0 || b < 0) { togglePick(k, true); return; }
    keys.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(x => picked.add(x));
    paintPicks();
    live.textContent = `${plural(picked.size, 'story', 'stories')} picked.`;
  }
  function paintPicks() {
    if (!isPlanning()) { if (!bar.hidden) bar.hidden = true; return; }
    if (pickScope !== scopeKey()) { pickScope = scopeKey(); picked.clear(); anchor = ''; }
    // Stories that left the data (another basket, a refresh) leave the pick.
    const known = new Set((data?.stories || []).map(storyKey));
    [...picked].forEach(k => { if (!known.has(k)) picked.delete(k); });
    doc.querySelectorAll(ROW).forEach(row => {
      const on = picked.has(row.dataset.key);
      if (on !== row.hasAttribute('data-flow-picked')) row.toggleAttribute('data-flow-picked', on);
    });
    drawBar();
    if (typeof updateHierarchyTotal === 'function') {
      updateHierarchyTotal(doc.querySelector('#content .hierarchy-table[data-hierarchy-editable="true"]'));
    }
  }
  let barBusy = false, stageMenu = null;
  function drawBar() {
    const n = picked.size;
    if (!n || !isPlanning()) { closeStageMenu(); if (!bar.hidden) { bar.hidden = true; doc.body.classList.remove('flow-has-bulk'); } return; }
    const want = `${n}|${barBusy}|${canEdit()}`;
    if (bar.dataset.state !== want) {
      bar.dataset.state = want;
      bar.innerHTML = `<span class="flow-bulk-count"><strong>${n}</strong> ${n === 1 ? 'story' : 'stories'} picked</span>
        <button type="button" data-flow-bulk="copy">${svg('copy')}<span>Copy keys</span></button>
        <button type="button" data-flow-bulk="only">${svg('funnel')}<span>Show only these</span></button>
        ${canEdit() ? `<button type="button" data-flow-bulk="stage" aria-haspopup="menu" aria-expanded="false" ${barBusy ? 'disabled' : ''}>${svg('stage')}<span>${barBusy ? 'Saving drafts…' : 'Set Dev Stage'}</span>${svg('chevron', 12)}</button>` : ''}
        <button type="button" class="flow-bulk-clear" data-flow-bulk="clear" aria-label="Clear picked stories" title="Clear (Esc)">${svg('x')}</button>`;
    }
    if (bar.hidden) { bar.hidden = false; doc.body.classList.add('flow-has-bulk'); }
  }
  function closeStageMenu(restore = false) {
    if (!stageMenu) return;
    stageMenu.remove(); stageMenu = null;
    const trigger = bar.querySelector('[data-flow-bulk="stage"]');
    trigger?.setAttribute('aria-expanded', 'false');
    if (restore) trigger?.focus();
  }
  function openStageMenu(trigger) {
    closeStageMenu();
    const options = typeof stages === 'function' ? stages() : [];
    stageMenu = doc.createElement('div');
    stageMenu.className = 'flow-stage-menu';
    stageMenu.setAttribute('role', 'menu');
    stageMenu.setAttribute('aria-label', 'Dev Stage for the picked stories');
    stageMenu.innerHTML = `${options.map(s => `<button type="button" role="menuitem" data-flow-stage="${escHtml(s)}">${escHtml(s)}</button>`).join('')}
      <div class="flow-views-sep" role="presentation"></div><button type="button" role="menuitem" data-flow-stage="" class="is-clear">Clear Dev Stage</button>`;
    doc.body.append(stageMenu);
    trigger.setAttribute('aria-expanded', 'true');
    const r = trigger.getBoundingClientRect();
    stageMenu.style.left = `${Math.round(Math.max(8, Math.min(r.left, innerWidth - stageMenu.offsetWidth - 8)))}px`;
    stageMenu.style.top = `${Math.round(r.top - stageMenu.offsetHeight - 8)}px`;
    const items = [...stageMenu.querySelectorAll('[role="menuitem"]')];
    items[0]?.focus();
    stageMenu.addEventListener('click', event => {
      const item = event.target.closest('[data-flow-stage]');
      if (!item) return;
      closeStageMenu(true);
      bulkStage(item.dataset.flowStage);
    });
    stageMenu.addEventListener('keydown', event => {
      const at = items.indexOf(doc.activeElement);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeStageMenu(true); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      } else if (event.key === 'Tab') closeStageMenu();
    });
  }
  // The same private draft route as the stage menu, one story at a time; Jira is not changed until Apply.
  async function saveStages(changes) {
    const done = [], failed = [];
    stageSaving = true; barBusy = true; drawBar();
    changes.forEach(({ key: k }) => saving(k, 'dev-stage', true));
    try {
      for (const change of changes) {
        try { await api('/api/stage', { key: change.key, stage: change.stage }); done.push(change); }
        catch (error) { failed.push({ ...change, error: error.message || 'Not saved.' }); }
      }
      try { await refresh({ renderNow: false }); } catch (error) { failed.length || failed.push({ key: '', error: error.message }); }
    } finally {
      stageSaving = false; barBusy = false;
      render();
      flash(done.map(c => c.key), 'dev-stage');
      drawBar();
    }
    return { done, failed };
  }
  async function bulkStage(stage) {
    if (typeof stageSaving !== 'undefined' && (stageSaving || batchApplying)) { toast('Wait for the current save to finish', { tone: 'warning', id: 'flow-bulk' }); return; }
    if (!canEdit()) return;
    const stories = [...picked].map(k => data.stories.find(s => storyKey(s) === k)).filter(Boolean);
    const changes = stories.filter(s => (s['Dev Stage'] || '') !== stage).map(s => ({ key: storyKey(s), stage, before: s['Dev Stage'] || '' }));
    if (!changes.length) { toast(stage ? `All picked stories are already in ${stage}` : 'The picked stories have no Dev Stage', { tone: 'info', id: 'flow-bulk', duration: 3000 }); return; }
    const { done, failed } = await saveStages(changes);
    if (done.length) {
      toast(stage ? `Dev Stage ${stage} drafted for ${plural(done.length, 'story', 'stories')}` : `Dev Stage cleared for ${plural(done.length, 'story', 'stories')}`, {
        tone: failed.length ? 'warning' : 'success', id: 'flow-bulk', duration: 10000,
        description: failed.length ? `${failed.length} not saved: ${failed.slice(0, 2).map(f => `${f.key} ${f.error}`).join('; ')}` : 'Private drafts. Jira is not changed until you Apply.',
        action: { label: 'Undo', run: async () => {
          const back = done.map(c => ({ key: c.key, stage: c.before }));
          const result = await saveStages(back);
          toast(result.failed.length ? `Undo: ${result.failed.length} not restored` : `Restored ${plural(result.done.length, 'story', 'stories')}`, { tone: result.failed.length ? 'warning' : 'success', id: 'flow-bulk', duration: 4000 });
        } }
      });
    } else toast('No Dev Stage was saved', { tone: 'error', id: 'flow-bulk', duration: 8000, description: failed.slice(0, 2).map(f => `${f.key} ${f.error}`).join('; ') });
  }
  bar.addEventListener('click', async event => {
    const button = event.target.closest('[data-flow-bulk]');
    if (!button || button.disabled) return;
    const act = button.dataset.flowBulk, keys = [...picked];
    if (act === 'clear') { setPicked([]); doc.querySelector(ROW)?.querySelector('a.issue-link')?.focus?.({ preventScroll: true }); }
    else if (act === 'copy') {
      const ok = await (window.PIPlannerUX?.copyText?.(keys.join(', ')) ?? false);
      toast(ok ? `Copied ${plural(keys.length, 'key', 'keys')}` : 'Could not copy', { tone: ok ? 'success' : 'error', id: 'flow-bulk', duration: 2600, description: keys.slice(0, 6).join(', ') + (keys.length > 6 ? ', …' : '') });
    } else if (act === 'only') {
      const before = viewState();
      applyState({ ...tableState(), filters: { ...tableState().filters, 'Issue Key': keys } });
      toast(`Showing ${plural(keys.length, 'picked story', 'picked stories')}`, { tone: 'info', id: 'flow-bulk', duration: 7000, action: { label: 'Undo', run: () => applyState(before) } });
    } else if (act === 'stage') stageMenu ? closeStageMenu(true) : openStageMenu(button);
  });
  doc.addEventListener('pointerdown', event => { if (stageMenu && !stageMenu.contains(event.target) && !event.target.closest?.('[data-flow-bulk="stage"]')) closeStageMenu(); }, true);

  const INTERACTIVE = 'a, button, input, select, textarea, summary, label, [role="button"], [contenteditable="true"], .col-resize-handle';
  doc.addEventListener('click', event => {
    if (event.altKey || !isPlanning()) return;
    const row = event.target.closest?.(ROW);
    if (!row || event.target.closest(INTERACTIVE)) return;
    if (!(event.ctrlKey || event.metaKey || event.shiftKey)) {
      anchor = row.dataset.key;
      return;
    }
    // A modified click picks instead of selecting the story; the plain click keeps its own meaning.
    event.preventDefault(); event.stopPropagation();
    window.getSelection?.()?.removeAllRanges?.();
    if (event.shiftKey && anchor) pickRange(row.dataset.key); else togglePick(row.dataset.key);
  }, true);
  doc.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !isPlanning()) return;
    if (event.key === 'Escape' && picked.size && !editable(event.target) && !doc.querySelector('dialog[open]') && !menu && !stageMenu
      && !doc.querySelector('.sp-stage-menu, .col-filter-menu, .field-editor, .tb-menu:not([hidden])')) {
      setPicked([]); return;
    }
    if (event.code === 'KeyX' && !editable(event.target)) {
      const row = event.target.closest?.(ROW);
      if (!row) return;
      event.preventDefault();
      if (event.shiftKey && anchor) pickRange(row.dataset.key); else togglePick(row.dataset.key);
    }
  });

  /* ---------- Save feedback on a cell ---------- */
  function cellFor(k, column) {
    const row = [...doc.querySelectorAll('#content tr[data-key]')].find(r => r.dataset.key === k);
    return row?.querySelector(`td[data-col="${column}"], td[data-extra-col="${column}"]`) || null;
  }
  function saving(k, column, on = true) {
    const cell = cellFor(k, column);
    if (!cell) return;
    cell.classList.toggle('flow-saving', on);
    if (on) cell.setAttribute('aria-busy', 'true'); else cell.removeAttribute('aria-busy');
  }
  const flashes = new Map(); // "key|column" -> time the flash ends; survives redraws inside that time
  function flash(keys, column) {
    const until = Date.now() + 1600;
    keys.forEach(k => flashes.set(`${k}|${column}`, until));
    paintFlashes();
  }
  function paintFlashes() {
    const now = Date.now();
    for (const [id, until] of flashes) {
      if (until < now) { flashes.delete(id); continue; }
      const [k, column] = id.split('|'), cell = cellFor(k, column);
      if (!cell || cell.classList.contains('flow-saved')) continue;
      cell.classList.add('flow-saved');
      cell.style.setProperty('--flow-left', `${Math.max(0, until - now)}ms`);
      setTimeout(() => cell.classList.remove('flow-saved'), Math.max(0, until - now));
    }
  }

  /* ---------- Refresh Jira: what changed, and Retry ---------- */
  const TRACKED = ['Summary', 'Status', 'Dev Stage', 'Dev Time', 'Analysis Stage', 'Test Stage', 'Assignee', 'Business Service', 'Change', 'Priority', 'Predecessor', 'Successor'];
  const signature = s => JSON.stringify(TRACKED.map(f => s?.[f] ?? null));
  let before = null, changedUntil = 0;
  const changed = new Set();
  function wrapRefreshProgress() {
    const ui = window.PIPlannerUI;
    if (!ui || ui.flowWrapped) return;
    const start = ui.startRefresh, finish = ui.finishRefresh;
    ui.startRefresh = (...args) => {
      before = new Map((data?.stories || []).map(s => [storyKey(s), signature(s)]));
      return start.apply(ui, args);
    };
    ui.finishRefresh = (success, ...rest) => {
      const result = finish.call(ui, success, ...rest);
      const was = before;
      before = null;
      if (!success) {
        toast('Jira refresh needs attention', {
          tone: 'warning', id: 'flow-refresh', duration: 12000, description: 'The message above the table says what went wrong.',
          action: { label: 'Retry', run: () => (doc.getElementById('jira-refresh') || doc.querySelector('.tb-jira-refresh'))?.click() }
        });
      }
      if (!was || !was.size) return result;
      const now = (data?.stories || []).filter(s => typeof hasTeam !== 'function' || typeof selectedPlanningTeams !== 'function' || selectedPlanningTeams().some(t => hasTeam(s, t)));
      const keys = now.filter(s => was.get(storyKey(s)) !== signature(s)).map(storyKey).filter(Boolean);
      changed.clear(); keys.forEach(k => changed.add(k));
      changedUntil = Date.now() + 8000;
      paintChanged();
      if (success && keys.length) {
        toast(`${plural(keys.length, 'story', 'stories')} changed in Jira`, {
          tone: 'info', id: 'flow-refresh', duration: 10000, description: keys.slice(0, 5).join(', ') + (keys.length > 5 ? ', …' : ''),
          action: isPlanning() ? { label: 'Show only these', run: () => { const prev = viewState(); applyState({ ...tableState(), filters: { ...tableState().filters, 'Issue Key': keys } }); toast(`Showing ${plural(keys.length, 'changed story', 'changed stories')}`, { tone: 'info', id: 'flow-refresh', duration: 7000, action: { label: 'Undo', run: () => applyState(prev) } }); } } : null
        });
      }
      return result;
    };
    ui.flowWrapped = true;
  }
  function paintChanged() {
    const on = Date.now() < changedUntil;
    doc.querySelectorAll('#content tr[data-key]').forEach(row => {
      const want = on && changed.has(row.dataset.key);
      if (want !== row.hasAttribute('data-flow-changed')) row.toggleAttribute('data-flow-changed', want);
    });
    if (on) { clearTimeout(paintChanged.timer); paintChanged.timer = setTimeout(paintChanged, changedUntil - Date.now() + 20); }
  }

  /* ---------- After every redraw ---------- */
  let queued = false;
  function sync() {
    queued = false;
    if (!ready()) return;
    wrapRefreshProgress();
    if (!isPlanning()) { closeMenu(); paintPicks(); return; }
    remember();
    placeViewsButton();
    paintPicks();
    paintFlashes();
    if (changed.size) paintChanged();
  }
  const queue = () => { if (!queued) { queued = true; setTimeout(sync, 0); } };
  // The Views button and row marks go in before the redrawn table is first laid out (a MutationObserver runs
  // before rendering), so no frame shows the toolbar or the rows without them and the table never shifts.
  function immediate() {
    if (isPlanning()) { placeViewsButton(); paintPicks(); paintFlashes(); if (changed.size) paintChanged(); }
    queue();
  }
  function mount() {
    doc.body.append(bar, live);
    new MutationObserver(immediate).observe(doc.getElementById('content'), { childList: true, subtree: true });
    new MutationObserver(queue).observe(root, { attributes: true, attributeFilter: ['class'] });
    syncCommands();
    queue();
  }
  window.PIPlannerFlow = { saving, flash, picked: () => [...picked], setPicked: keys => setPicked(keys || []), applyView: id => { const v = BUILT_IN.find(x => x.id === id) || saved.views.find(x => x.id === id); if (v) applyView(v, v.state instanceof Function ? v.state() : v.state); } };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', mount, { once: true }); else mount();
})();
