/* Column chooser for the story table.
 * Presentation only: app.js still renders the full table. After each render this
 * hides the columns the viewer switched off and appends the extra Jira fields
 * they switched on. The choice is a per-browser preference (localStorage).
 */
(() => {
  'use strict';
  const temporary=window.PIPlannerTemporary===true;
  const LEGACY_STORE='sp-story-columns';
  const STORE=temporary?'sp-story-columns-temporary':LEGACY_STORE;
  const defaultHidden=temporary?['description']:[];
  const LOCKED = new Set(['relationship', 'issue-key']);
  // Optional fields use the current screen’s records. Unavailable values display as a dash.
  const EXTRAS = [
    { id: 'Assignee', label: 'Assignee' },
    { id: 'Priority', label: 'Priority' },
    { id: 'Candidate', label: 'Candidate' },
    { id: 'Labels', label: 'Labels' },
    { id: 'Analysis Stage', label: 'Analysis Stage' },
    { id: 'UX Stage', label: 'UX Stage' },
    { id: 'Test Stage', label: 'Test Stage' },
    { id: 'UI UX Requirement', label: 'UI UX Requirement', rtl: true },
    { id: 'UI UX Time', label: 'UI UX Time' },
    { id: 'Test Time', label: 'Test Time' },
    { id: 'Analysis Time', label: 'Analysis Time' },
    { id: 'Analysis Level', label: 'Analysis Level', rtl: true },
    { id: 'Root Cause Description', label: 'Root Cause Description', rtl: true },
    { id: 'Change', label: 'Change', keys: true },
    { id: 'Change Summary', label: 'Change Summary', rtl: true },
    { id: 'Predecessor', label: 'Predecessors', keys: true },
    { id: 'Successor', label: 'Successors', keys: true },
    { id: 'Relates', label: 'Related issues', keys: true },
    { id: 'Basket', label: 'Basket' },
    { id: 'Team', label: 'Team' },
    { id: 'Analysis Team', label: 'Analysis Team' },
    { id: 'Dev Team', label: 'Dev Team' },
    { id: 'Test Team', label: 'Test Team' },
    { id: 'Environment', label: 'Environment' },
    { id: 'Severity', label: 'Severity' }
  ];
  const load = store => {
    const p={hidden:[...defaultHidden],extras:[]};
    try{
      const saved=localStorage.getItem(store);
      if(saved!==null)Object.assign(p,JSON.parse(saved));
      else if(temporary){
        // Keep existing widths/order/extra fields, with this edition's new defaults.
        Object.assign(p,JSON.parse(localStorage.getItem(LEGACY_STORE)||'{}'));
        p.hidden=[...new Set([...(p.hidden||[]),...defaultHidden])];
        localStorage.setItem(store,JSON.stringify(p));
      }
    }catch{}
    return p;
  };
  const storyPrefs = load(STORE);
  // Apply the new pinned-column proportions once to browsers that saved the old widths.
  try {
    if (!localStorage.getItem('sp-story-pin-width-v2')) {
      if (storyPrefs.widths) { delete storyPrefs.widths['issue-key']; delete storyPrefs.widths.summary; }
      localStorage.setItem(STORE, JSON.stringify(storyPrefs));
      localStorage.setItem('sp-story-pin-width-v2', '1');
    }
  } catch {}
  const PROFILES = {story: {store: STORE, extras: EXTRAS, prefs: storyPrefs, label: 'story', record: null}};
  let P = PROFILES.story, prefs = P.prefs;
  function use() { P = PROFILES.story; prefs = P.prefs; }
  const onScreen = () => document.querySelector(':is(table.stories,table.story-hierarchy-table):not(.story-floating-clone)');
  const save = () => { P.prefs = prefs; try { localStorage.setItem(P.store, JSON.stringify(prefs)); } catch {} };
  // True when the viewer dragged the last column's right edge and every visible column has a saved
  // width: the table then ends where they left it, even short of the panel's right side.
  const edgeFree = cells => !!prefs.edge && cells.every(c => { const id = c.dataset.extraCol || c.dataset.col; return id === 'relationship' || prefs.widths?.[id] > 0; });
  const PANEL_WIDTH = Symbol('panelWidth');
  // Write a style only when it changes: an identical write still makes the browser redo layout.
  const setStyle = (el, name, value) => { if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value); };
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const slug = text => text.toLowerCase().replace(/\(.*?\)/g, '').trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let baseColumns = [];

  function headerColumns(table) {
    const head = table.tHead?.rows[0];
    if (!head) return [];
    return [...head.cells].filter(c => !c.dataset.extraCol).map(c => {
      const text = c.textContent.trim();
      return { id: c.dataset.col || (text ? slug(text) : 'relationship'), label: c.dataset.colLabel || c.getAttribute('aria-label') || text || 'Relationship marker' };
    });
  }
  function recordFor(row, stories) {
    const normalized=typeof PIPlannerStoryHierarchy!=='undefined'&&PIPlannerStoryHierarchy.recordForRow(row);
    if(normalized)return normalized;
    if (row.dataset.key) return stories.get(row.dataset.key);
    // A full-view Story another shared team has edited is planned here: show the edited values.
    if (row.dataset.contextKey) return stories.get(row.dataset.contextKey) || (typeof dependencyRecord === 'function' && dependencyRecord(row.dataset.contextKey)) || null;
    try {
      const path = JSON.parse(row.dataset.flowPath || '[]');
      const k = path[path.length - 1];
      return k ? (typeof dependencyRecord === 'function' && dependencyRecord(k)) || stories.get(k) : null;
    } catch { return null; }
  }
  function fieldValueFor(id, record) {
    if (typeof storyRoleTeams === 'function' && (id === 'Analysis Team' || id === 'Dev Team' || id === 'Test Team')) {
      return storyRoleTeams(record, id);
    }
    return record?.[id];
  }
  function extraCell(field, record) {
    // The suggested Analysis, UX or Test stage under the value the story has now (stage-plan-hints.js).
    const hint = ['Analysis Stage', 'UX Stage', 'Test Stage'].includes(field.id) && typeof stagePlanHint === 'function' ? stagePlanHint(field.id, record) : '';
    if (hint) return `<span>${esc(String(record?.[field.id] ?? '').trim()) || '<span class="muted">—</span>'}</span>${hint}`;
    let value = fieldValueFor(field.id, record);
    if (Array.isArray(value)) value = value.join(', ');
    value = String(value ?? '').trim();
    if (!value) return '<span class="muted">—</span>';
    if (field.id === 'Priority' && typeof priorityTag === 'function') return priorityTag(value);
    if (field.keys && typeof jiraLink === 'function') {
      return value.split(/[;,\s]+/).filter(Boolean).map(k => /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(k) ? jiraLink(k) : esc(k)).join(' ');
    }
    if(field.id==='Root Cause Description')return `<span class="root-cause-value" dir="rtl" lang="fa">${esc(value)}</span>`;
    return `<span${field.rtl ? ' dir="auto"' : ''}>${esc(value)}</span>`;
  }

  // ---- Column layouts (26 November 2026; docs/superpowers/specs/2026-11-26-stages-and-times-layout-design.md) ----
  // A layout is a named column choice kept as prefs.layout. While one is set, effective() answers which columns
  // show instead of prefs.hidden / extras / order. "default" is the plain eight columns; "stages-times" adds the
  // Analysis and Test stage and time, and the UI/UX pair only when a story in the table needs UI/UX.
  const UX_PAIR = ['UI UX Requirement', 'UI UX Time'];
  const LAYOUTS = {
    'default': { name: 'Default columns', hint: 'The standard story columns' },
    'stages-times': {
      name: 'Stages and times', hint: 'Analysis, Dev and Test stages and times',
      hidden: ['status', 'description'],
      extras: ['Analysis Stage', 'Analysis Time', 'Test Stage', 'Test Time'],
      ux: true,
      order: ['issue-key', 'summary', 'business-service', 'Analysis Stage', 'Analysis Time', 'dev-stage', 'dev-time', 'Test Stage', 'Test Time', ...UX_PAIR]
    }
  };
  // The stage rules' own test (UI UX Requirement set and not "No Need"), with the same rule when they are not loaded.
  function needsUx(record) {
    if (!record) return false;
    const rules = window.PIPlannerStageRules;
    if (typeof rules?.needs === 'function') return rules.needs(record, 'ux');
    const value = String(record['UI UX Requirement'] ?? '').trim();
    return !!value && value.toLowerCase() !== 'no need';
  }
  // Planning asks all its stories for the selected teams and basket, so column filters and search never add or
  // remove the pair. Other tables ask their own rows; a pinned header copy follows the table it copies.
  function uxNeeded(table, stories) {
    const source = table.classList.contains('story-floating-clone') ? window.PIPlannerPolish?.sourceTable(table) : null;
    if (source && source !== table) return source.dataset.layoutUx === '1';
    if (table.closest('[data-hierarchy-editable="true"]') && typeof planningScopeStories === 'function') return planningScopeStories().some(needsUx);
    return [...table.tBodies].some(body => [...body.rows].some(row => needsUx(P.record ? P.record(row) : recordFor(row, stories))));
  }
  function effective(table, stories) {
    const layout = P === PROFILES.story && LAYOUTS[prefs.layout];
    if (!layout) return { hidden: prefs.hidden, extras: prefs.extras, order: prefs.order || [] };
    if (!layout.order) return { hidden: [...defaultHidden], extras: [], order: [] };
    const ux = layout.ux && !!table && uxNeeded(table, stories || storyMap());
    if (table && !table.classList.contains('story-floating-clone')) table.dataset.layoutUx = ux ? '1' : '0';
    const extras = [...layout.extras, ...(ux ? UX_PAIR : [])];
    return { hidden: [...layout.hidden], extras, order: layout.order.filter(id => !UX_PAIR.includes(id) || ux) };
  }
  const storyMap = () => new Map((typeof data === 'object' ? data.stories : []).map(s => [s['Issue Key'], s]));
  // A redraw can keep the table's rows (so they are not re-applied) while the stories under it changed: a layout
  // with the UI/UX pair then checks whether its answer still holds.
  function layoutStale(table) {
    if (P !== PROFILES.story || !LAYOUTS[prefs.layout]?.ux || table.classList.contains('story-floating-clone') || !table.dataset.layoutUx) return false;
    return table.dataset.layoutUx !== (uxNeeded(table, storyMap()) ? '1' : '0');
  }
  // What is on screen becomes the person's own choice: a manual change starts from it and ends the layout.
  function materialize() {
    if (!prefs.layout) return;
    const table = onScreen(), now = effective(table);
    prefs.hidden = [...now.hidden]; prefs.extras = [...now.extras]; prefs.order = [...now.order];
    delete prefs.layout;
  }
  // "" while the columns are the person's own choice.
  const currentLayout = () => (LAYOUTS[prefs.layout] ? prefs.layout : '');
  function setLayout(id) {
    use();
    if (!LAYOUTS[id]) return () => {};
    const before = JSON.parse(JSON.stringify(prefs));
    prefs = { ...prefs, layout: id, hidden: [...defaultHidden], extras: [], order: [] };
    changedAll();
    return () => { use(); prefs = before; changedAll(); };
  }
  // Save and redraw every table, panel and Columns button after a change that did not come from the panel.
  function changedAll() {
    save();
    applyAll();
    document.querySelectorAll('.column-chooser-btn').forEach(btn => btn.remove());
    ensureButton();
    if (panel?.isConnected) renderPanel();
    window.dispatchEvent(new Event('resize'));
  }

  // Display order: the saved order, with any column it doesn't mention kept next to its natural neighbour.
  function orderedIds(natural, order = prefs.order || []) {
    const result = order.filter(id => natural.includes(id) && id !== 'relationship');
    natural.forEach((id, i) => {
      if (result.includes(id) || id === 'relationship') return;
      const before = natural.slice(0, i).reverse().find(p => result.includes(p));
      result.splice(before ? result.indexOf(before) + 1 : 0, 0, id);
    });
    if (P === PROFILES.story) {
      const pinned = ['issue-key', 'summary'].filter(id => natural.includes(id));
      return ['relationship', ...pinned, ...result.filter(id => !pinned.includes(id))].filter(id => natural.includes(id) || P.extras.some(f => f.id === id));
    }
    return natural.includes('relationship') ? ['relationship', ...result] : result;
  }

  function apply(table) {
    use(table);
    // Rows arrive from app.js in their natural order; cells already placed keep their data-col.
    if (!table.dataset.naturalCols) {
      const head = table.tHead?.rows[0];
      const tagged = head && [...head.cells].filter(c => !c.dataset.extraCol).every(c => c.dataset.col);
      table.dataset.naturalCols = JSON.stringify(tagged ? [...head.cells].filter(c => !c.dataset.extraCol).map(c => c.dataset.col) : headerColumns(table).map(c => c.id));
    }
    const natural = JSON.parse(table.dataset.naturalCols);
    if (!natural.length) return;
    if (!table.classList.contains('story-floating-clone')) {
      const labels = new Map(headerColumns(table).map(c => [c.id, c.label]));
      const head = table.tHead?.rows[0];
      head && [...head.cells].forEach(c => { if (c.dataset.col) labels.set(c.dataset.col, c.dataset.colLabel || c.getAttribute('aria-label') || c.textContent.trim() || 'Relationship marker'); });
      baseColumns = natural.map(id => ({ id, label: labels.get(id) || id }));
    }
    const stories = storyMap();
    const now = effective(table, stories);
    const hidden = new Set(now.hidden.filter(id => !LOCKED.has(id)));
    // A layout lists its extra fields in display order; the person's own extras keep the catalogue order.
    const extras = prefs.layout ? now.extras.map(id => P.extras.find(f => f.id === id)).filter(Boolean) : P.extras.filter(f => now.extras.includes(f.id));
    const order = orderedIds([...natural, ...extras.map(f => f.id)], now.order);
    // The fitted header already accounts for collapsed dependencies. A
    // disclosure on the same table only needs to arrange newly inserted cells.
    const insertedOnly = table.tHead?.rows[0]?.dataset.colsDone === '1' &&
      table.classList.contains('content-fit-columns') &&
      window.PIPlannerStoryHierarchy?.isDisclosing?.(table) && !layoutStale(table);
    if (!insertedOnly) table.querySelectorAll('[data-extra-col]').forEach(c => c.remove());
    const visible = natural.filter(id => !hidden.has(id)).length + extras.length;
    table.querySelectorAll(insertedOnly ? 'tr:not([data-cols-done])' : 'tr').forEach(row => {
      if (row.dataset.colsDone !== '1') row.dataset.colsDone = '1';
      const cells = [...row.cells].filter(c => !c.dataset.extraCol);
      if (cells.length === natural.length) {
        cells.forEach((cell, i) => {
          if (!cell.dataset.col) cell.dataset.col = natural[i];
          cell.classList.toggle('col-hidden', hidden.has(cell.dataset.col));
        });
        const isHead = row.parentElement?.tagName === 'THEAD';
        const record = isHead ? null : P.record ? P.record(row) : recordFor(row, stories);
        extras.forEach(field => {
          const cell = document.createElement(isHead ? 'th' : 'td');
          cell.dataset.extraCol = field.id;
          cell.className = 'extra-col';
          if(!isHead&&field.id==='Root Cause Description')cell.dir='rtl';
          if (isHead && table.classList.contains('story-hierarchy-table')) {
            const heading = window.PIPlannerStoryHierarchy.heading(field);
            cell.dataset.headingKind = heading.kind;
            cell.innerHTML = heading.html;
          } else cell.innerHTML = isHead ? esc(field.label) : extraCell(field, record);
          row.append(cell);
        });
        const byId = new Map([...row.cells].map(c => [c.dataset.extraCol || c.dataset.col, c]));
        // Move only cells that are out of place: moving a cell blurs a focused button inside it,
        // such as the dependency toggle that was just pressed.
        const wanted = order.map(id => byId.get(id)).filter(Boolean);
        [...[...row.cells].filter(c => !wanted.includes(c)), ...wanted].forEach((c, i) => { if (row.cells[i] !== c) row.insertBefore(c, row.cells[i] || null); });
        if (isHead) [...row.cells].forEach(th => { const id = th.dataset.extraCol || th.dataset.col; th.draggable = id !== 'relationship' && !(P === PROFILES.story && ['issue-key', 'summary'].includes(id)); if (id !== 'relationship' && !th.querySelector(':scope > .col-resizer')) th.insertAdjacentHTML('beforeend', `<span class="col-resizer" role="separator" aria-orientation="vertical" tabindex="0" aria-valuemin="48" aria-valuemax="900" aria-label="Resize ${esc(th.dataset.colLabel || th.getAttribute('aria-label') || th.textContent.trim() || 'this')} column" title="Drag to resize · double-click for automatic width · arrow keys nudge"><span class="col-grip" aria-hidden="true"></span></span>`); th.classList.toggle('col-draggable', th.draggable); if (th.draggable) th.title = 'Drag to move this column'; });
      } else if (cells.length === 1 && cells[0].colSpan > 1) {
        cells[0].colSpan = visible;
      }
    });
    numberIssueKeys(table);
    if (insertedOnly) { titleTruncated(table); return; }
    table.classList.toggle('has-extra-cols', extras.length > 0);
    setStyle(table, '--extra-cols-width', '0px');
    layout(table);
    titleTruncated(table);
    const scroller = table.closest('.table-scroll');
    if (scrollerObserver && scroller && !observed.has(scroller)) { observed.add(scroller); scrollerObserver.observe(scroller); }
  }
  // Width model: short columns keep a set width; text columns share whatever space is left,
  // so hiding columns gives Summary, Description and similar columns more room.
  const RELATIONSHIP_WIDTH = 34;
  const ISSUE_KEY_WIDTH = 54;
  const WIDTHS = {
    'relationship': { px: RELATIONSHIP_WIDTH }, 'issue-key': { px: ISSUE_KEY_WIDTH }, 'dev-time': { px: 84 }, 'dev-stage': { px: 124 },
    'status': { px: 168 }, 'Priority': { px: 100 }, 'Candidate': { px: 124 }, 'Analysis Stage': { px: 144 },
    'UX Stage': { px: 144 }, 'Test Stage': { px: 144 }, 'Change': { px: 112 }, 'Basket': { px: 84 }, 'Team': { px: 116 },
    'Analysis Team': { flex: 1, min: 110 }, 'Dev Team': { flex: 1, min: 110 }, 'Test Team': { flex: 1, min: 110 },
    'UI UX Requirement': { px: 150 }, 'UI UX Time': { px: 100 }, 'Analysis Level': { px: 124 },
    'summary': { share: .36, min: 300, max: 560 }, 'description': { flex: 2, min: 150 }, 'business-service': { flex: 1.2, min: 110 },
    'Change Summary': { flex: 2, min: 160 }, 'Root Cause Description': { flex: 2, min: 180 }, 'Assignee': { flex: 1, min: 120 }, 'Labels': { flex: 1, min: 110 },
    'Predecessor': { flex: 1, min: 110 }, 'Successor': { flex: 1, min: 110 }, 'Relates': { flex: 1, min: 110 },
    // Bugs view (bug-mode.js) columns and extras.
    'link': { px: 120 }, 'severity': { px: 100 }, 'priority': { px: 100 }, 'assignee': { flex: 1, min: 120 },
    'Environment': { flex: 1, min: 110 }, 'Dev Stage': { px: 124 }, 'Dev Time': { px: 84 }
  };
  // Row density (Columns → Rows → Compact rows), a personal choice for every theme. Compact keeps each
  // row to one line and shows the full text of a shortened cell on hover. Compact rows are on by default
  // across every theme until the person turns them off.
  const PROSE=new Set(['summary','description','Change Summary','Root Cause Description']);
  const SIZED=new Set(['relationship','issue-key','dev-stage','status']);
  const jiraLook=()=>document.documentElement.dataset.appearance==='jira';
  const isCompact=()=>prefs.density?prefs.density==='compact':true;
  // Shortened text keeps its full value as a tooltip. Existing titles are left alone.
  function titleTruncated(table){
    if(!table.classList.contains('density-compact')&&!table.closest('[data-fit-width="1"]'))return;
    for(const cell of table.tBodies[0]?.querySelectorAll('tr:not(.group-row) > td:is([data-col="summary"],[data-col="business-service"],[data-col="description"],[data-col="status"],[data-extra-col]:not([data-extra-col="Root Cause Description"]))')||[]){
      const target=cell.querySelector(':scope > .edit-description,:scope > .issue-type-tag + span,:scope:is(.story-summary,.dependency-tree-summary) > span[dir="auto"],:scope .status-tag')||cell;
      if(target.hasAttribute('title'))continue;
      const text=target.textContent.replace(/\s+/g,' ').trim();
      if(text&&text!=='—'&&!/^＋ Add description$/.test(text))target.title=text;
    }
  }
  function resolveIssueKey(row, link) {
    if (link?.dataset.issueKey) return link.dataset.issueKey;
    if (row?.dataset.key) return row.dataset.key;
    if (row?.dataset.contextKey) return row.dataset.contextKey;
    if (row?.dataset.hierarchyKey) return row.dataset.hierarchyKey;
    const match = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/.exec(link?.getAttribute('href') || '');
    if (match) return match[1];
    return (link?.textContent || '').trim();
  }
  function stampNumberLink(link, num, issueKey, isSub) {
    link.dataset.issueKey = issueKey;
    link.dataset.rowNumber = num;
    link.classList.add('is-row-index');
    link.classList.toggle('is-sub-index', !!isSub);
    const aria = `${num} — ${issueKey}`;
    if (link.getAttribute('aria-label') !== aria) link.setAttribute('aria-label', aria);
    const title = link.dataset.uxKeyTitle ?? link.getAttribute('title') ?? '';
    if (!title || !title.includes(issueKey)) {
      if ('uxKeyTitle' in link.dataset) link.dataset.uxKeyTitle = issueKey;
      else link.setAttribute('title', issueKey);
    }
    if (link.textContent !== num) link.textContent = num;
  }
  // Display compact sequential hyperlinks (1, 2, 3…; expanded dependencies 2.1, 2.1.1) while keeping
  // each link's real Jira href, data-issue-key, aria-label, and title intact for hovers, copy, preview, and export.
  function numberIssueKeys(table) {
    if (!table?.classList.contains('story-hierarchy-table') || table.classList.contains('story-floating-clone') || table.closest('.dependency-ghosts')) return;
    const body = table.tBodies?.[0];
    if (!body) return;
    const offset = Number(table.closest('[data-row-offset]')?.dataset.rowOffset) || 0;
    table.dataset.rowOffsetApplied = String(offset);
    const rootNumbers = new Map(), pathNumbers = new Map(), subCounts = new Map();
    const depRows = [];
    let rootCount = 0;
    for (const row of body.rows) {
      if (row.hidden || row.classList.contains('group-row')) continue;
      if (row.classList.contains('dependency-column-row')) {
        let trail = [];
        try { const parsed = JSON.parse(row.dataset.flowPath || '[]'); if (Array.isArray(parsed)) trail = parsed; } catch {}
        depRows.push({ row, trail });
        continue;
      }
      const link = row.querySelector('td[data-col="issue-key"] a.issue-link');
      if (!link) continue;
      const issueKey = resolveIssueKey(row, link);
      if (!issueKey) continue;
      const num = String(offset + ++rootCount);
      rootNumbers.set(issueKey, num);
      stampNumberLink(link, num, issueKey, false);
    }
    // Sort stably by trail length so level-1 dependency rows are numbered before deeper descendants,
    // even when predecessor rows sit above their parent row.
    depRows.sort((a, b) => a.trail.length - b.trail.length);
    let fallbackCount = 0;
    for (const { row, trail } of depRows) {
      const link = row.querySelector('td[data-col="issue-key"] a.issue-link');
      if (!link) continue;
      const issueKey = resolveIssueKey(row, link);
      if (!issueKey) continue;
      let label = '';
      if (trail.length >= 2) {
        const parentKey = trail.length === 2 ? trail[0] : JSON.stringify(trail.slice(0, -1));
        const parentNum = trail.length === 2 ? rootNumbers.get(trail[0]) : pathNumbers.get(parentKey);
        if (parentNum) {
          const n = (subCounts.get(parentKey) || 0) + 1;
          subCounts.set(parentKey, n);
          label = `${parentNum}.${n}`;
          pathNumbers.set(JSON.stringify(trail), label);
        }
      }
      if (!label) label = String(offset + ++fallbackCount);
      stampNumberLink(link, label, issueKey, true);
    }
  }
  let widthMeasure=null,measuredFont="";
  // Per-table state of fitHierarchyWidths: styles sampled from rows on screen, and the hierarchy model of its rows.
  const FIT_SAMPLES=Symbol('fit samples'),FIT_MODEL=Symbol('fit model');
  // A dependency row's key indent (story-hierarchy.css, .dependency-column-key): the gutter, a 16px icon column and a
  // 3px gap, plus 4px per level below the first, up to 12px. Used for levels that have not been on screen yet.
  const DEPENDENCY_KEY_ICON=16,DEPENDENCY_DEPTH_STEP=3,DEPENDENCY_DEPTH_CAP=8;
  const measuredWidths=new Map();
  function fitHierarchyWidths(table,cells,available){
    const compact=table.classList.contains('density-compact');
    widthMeasure=widthMeasure||document.createElement('canvas').getContext('2d');
    const tableStyle=getComputedStyle(table);
    const font=tableStyle.font||'12px sans-serif';
    if(measuredFont!==font){measuredWidths.clear();measuredFont=font;}
    widthMeasure.font=font;
    const textWidth=text=>{
      const value=String(text).replace(/\s+/g,' ').trim().slice(0,160);
      if(measuredWidths.has(value))return measuredWidths.get(value);
      const width=widthMeasure.measureText(value).width;
      if(measuredWidths.size>=4096)measuredWidths.clear();
      measuredWidths.set(value,width);
      return width;
    };
    const compactMinimums={'dev-time':46,'dev-stage':116,'status':65,
      'Root Cause Description':WIDTHS['Root Cause Description'].min};
    let stageLabelWidth=textWidth('No stage'),keyWidth=0;
    const body=table.tBodies[0];
    const styleFont=style=>`${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const fontWidth=(text,name)=>{widthMeasure.font=name||font;const width=widthMeasure.measureText(text).width;widthMeasure.font=font;return width;};
    // Styles read from rows on screen are kept on the table (per font and density), so a table whose rows are
    // hidden (every group collapsed) is fitted exactly like the open one.
    let samples=table[FIT_SAMPLES];
    if(!samples||samples.font!==font||samples.compact!==compact)samples=table[FIT_SAMPLES]={font,compact,badge:0,indicators:0};
    // Keep each row number chip on one line at the selected font size.
    const keyLink=body?.querySelector('td[data-col="issue-key"] a.issue-link');
    if(keyLink){
      const keyStyle=getComputedStyle(keyLink);
      samples.keyFont=styleFont(keyStyle);
      samples.keyLinkPad=(parseFloat(keyStyle.paddingLeft)||0)+(parseFloat(keyStyle.paddingRight)||0)+(parseFloat(keyStyle.borderLeftWidth)||0)+(parseFloat(keyStyle.borderRightWidth)||0);
      samples.keyLinkMin=parseFloat(keyStyle.minWidth)||22;
    }
    const keyFont=samples.keyFont||font;
    const keyHeader=cells.find(cell=>cell.dataset.col==='issue-key');
    const keyCellStyle=keyHeader&&getComputedStyle(keyHeader);
    const cellPadding=keyCellStyle?(parseFloat(keyCellStyle.paddingLeft)||0)+(parseFloat(keyCellStyle.paddingRight)||0):10;
    const rootGutter=parseFloat(tableStyle.getPropertyValue('--dependency-key-gutter'))||0;
    const keyTextWidth=text=>fontWidth(text,keyFont);
    const keyChipWidth=text=>Math.max(samples.keyLinkMin||22,keyTextWidth(text)+(samples.keyLinkPad||12));
    let levelWidth=0,indicatorsWidth=0;
    for(const group of body?.querySelectorAll('td[data-col="relationship"] .story-indicators')||[]){
      indicatorsWidth=Math.max(indicatorsWidth,group.getBoundingClientRect().width);
    }
    for(const level of body?.querySelectorAll('.hierarchy-level')||[]){
      const width=level.getBoundingClientRect().width;
      levelWidth=Math.max(levelWidth,width);
      if(!samples.level){
        const style=getComputedStyle(level);
        samples.level={font:styleFont(style),pad:parseFloat(style.paddingLeft)+parseFloat(style.paddingRight)};
      }
    }
    // Until a level badge has been on screen, size it from its cell's font (story-hierarchy.css: weight 600, 2px sides).
    const relationshipCell=!samples.level&&body?.querySelector('td[data-col="relationship"]');
    if(relationshipCell){const style=getComputedStyle(relationshipCell);samples.levelGuess={font:`600 ${style.fontSize} ${style.fontFamily}`,pad:4};}
    // Summary needs room for its type badge plus readable prose, not just its short header.
    const summaryCell=body?.querySelector('td.story-summary');
    let summaryMinimum=samples.summaryMinimum;
    if(summaryCell||summaryMinimum===undefined){
      const summaryText=summaryCell?.querySelector(':scope > .issue-type-tag + span,:scope > span[dir="auto"]');
      const summaryStyle=summaryText&&getComputedStyle(summaryText);
      const summaryCellStyle=summaryCell&&getComputedStyle(summaryCell);
      const summaryBadge=summaryCell?.querySelector(':scope > .issue-type-tag');
      const badgeStyle=summaryBadge&&getComputedStyle(summaryBadge);
      const summaryPadding=summaryCellStyle?(parseFloat(summaryCellStyle.paddingLeft)||0)+(parseFloat(summaryCellStyle.paddingRight)||0):10;
      let badgeWidth=0;
      if(summaryBadge){
        // A Jira-style type icon (story-hierarchy.css) hides its text: use its drawn width instead.
        badgeWidth=badgeStyle.textIndent!=='0px'?summaryBadge.getBoundingClientRect().width+8:Math.max(52,fontWidth(summaryBadge.textContent,styleFont(badgeStyle))+(parseFloat(badgeStyle.paddingLeft)||0)+(parseFloat(badgeStyle.paddingRight)||0)+2);
      }
      // The tree disclosure shares the summary cell (story-hierarchy.js).
      const treeToggle=summaryCell?.querySelector(':scope > .hierarchy-tree-toggle')?.getBoundingClientRect().width||0;
      summaryMinimum=Math.ceil(Math.max(100,(parseFloat(summaryStyle?.fontSize)||12.5)*8)+summaryPadding+(summaryBadge?badgeWidth+6:0)+treeToggle+2);
      if(summaryCell)samples.summaryMinimum=summaryMinimum;
    }
    const measureStyled=(text,style)=>fontWidth(text,style?styleFont(style):font);
    const statusTag=body?.querySelector('td[data-col="status"] .status-tag');
    if(statusTag){
      const style=getComputedStyle(statusTag),cellStyle=getComputedStyle(statusTag.closest('td'));
      samples.status={font:styleFont(style),padding:(parseFloat(style.paddingLeft)||0)+(parseFloat(style.paddingRight)||0)+(parseFloat(cellStyle.paddingLeft)||5)+(parseFloat(cellStyle.paddingRight)||5)+2};
    }
    const statusFont=samples.status?.font||font,statusPadding=samples.status?.padding??12;
    let statusMinimum=compactMinimums.status;
    const statusWords=new Set();
    const contentWidths=new Map(),hasContent=new Set();
    const fields=new Map(PIPlannerStoryHierarchy.columns.map(column=>[column.id,column.label]));
    const noteValue=(id,value)=>{
      const text=String(value??'').trim();
      if(id==='dev-stage'&&text&&text!=='—')stageLabelWidth=Math.max(stageLabelWidth,textWidth(text));
      // A status stays on one line in every density, so its whole label sets the minimum.
      if(id==='status'&&text&&!statusWords.has(text)){
        statusWords.add(text);
        statusMinimum=Math.max(statusMinimum,Math.ceil(fontWidth(text,statusFont)+statusPadding));
      }
      if(!text||text==='—')return;
      hasContent.add(id);
      contentWidths.set(id,Math.max(contentWidths.get(id)||0,textWidth(text)+16));
    };
    for(const row of body?.rows||[]){
      if(row.classList.contains('group-row'))continue;
      const record=PIPlannerStoryHierarchy.recordForRow(row);
      for(const cell of row.cells){
        const id=cell.dataset.extraCol||cell.dataset.col;
        if(!id||id==='relationship')continue;
        if(id==='issue-key'){
          const displayed=cell.querySelector('a.issue-link')?.textContent.trim()||record?.['Issue Key']||'';
          const branch=cell.querySelector('.dependency-column-key');
          let inset=row.classList.contains('dependency-flow-root')?rootGutter:0;
          if(branch){
            const style=getComputedStyle(branch);
            // Dependency keys and badges share a grid column after the connector gutter and icon.
            inset=(parseFloat(style.paddingInlineStart)||0)+(parseFloat(style.gridTemplateColumns)||0)+(parseFloat(style.columnGap)||0);
            // The same indent without its step per level, for dependency rows that are not on screen.
            samples.linkedInset=inset-Math.min(DEPENDENCY_DEPTH_CAP,(parseFloat(row.style.getPropertyValue('--dependency-depth'))||0)*DEPENDENCY_DEPTH_STEP);
          }
          let content=displayed?keyChipWidth(displayed):0;
          if(compact&&!branch){
            for(const badge of cell.querySelectorAll('.reopen-count,.draft-state,.selected-tag'))
              content+=badge.getBoundingClientRect().width+5;
            samples.badge=Math.max(samples.badge,content);
          }else for(const badge of cell.querySelectorAll('.selected-tag,.draft-state,.reopen-count')){
            const width=badge.getBoundingClientRect().width;
            content=Math.max(content,width);if(!branch&&!badge.classList.contains('reopen-count'))samples.badge=Math.max(samples.badge,width);
          }
          keyWidth=Math.max(keyWidth,content+inset);
          continue;
        }
        const rawVal = record ? (id === 'Analysis Team' || id === 'Dev Team' || id === 'Test Team' ? fieldValueFor(id, record) : record[fields.get(id) || id]) : cell.textContent;
        noteValue(id, Array.isArray(rawVal) ? rawVal.join(', ') : rawVal);
      }
    }
    // Rows the table can still show by expanding (collapsed groups' members, dependency branches at every
    // level) count too, so opening or closing a disclosure never re-fits the columns.
    const reveal=PIPlannerStoryHierarchy.revealable?.(table,table[FIT_MODEL]);
    if(reveal){
      if(reveal.model)table[FIT_MODEL]=reveal.model; // kept for when every group is collapsed
      const linkedInset=level=>(samples.linkedInset??rootGutter+DEPENDENCY_KEY_ICON)+Math.min(DEPENDENCY_DEPTH_CAP,Math.max(0,level-1)*DEPENDENCY_DEPTH_STEP);
      const valueColumns=cells.map(cell=>cell.dataset.extraCol||cell.dataset.col).filter(id=>id&&id!=='relationship'&&id!=='issue-key');
      const noteRecord=record=>{if(record)for(const id of valueColumns){const v=id==='Analysis Team'||id==='Dev Team'||id==='Test Team'?fieldValueFor(id,record):record[fields.get(id)||id];noteValue(id,Array.isArray(v)?v.join(', '):v);}};
      const rowOffset=Number(table.closest('[data-row-offset]')?.dataset.rowOffset)||0;
      const maxRoot=rowOffset+Math.max(1,reveal.roots.length);
      for(const root of reveal.roots){
        keyWidth=Math.max(keyWidth,keyChipWidth(String(maxRoot))+(root.expandable?rootGutter:0));
        noteRecord(root.record);
        if(reveal.scenarios!==false&&root.record&&typeof storyIndicators==='function'){
          const st=storyIndicators(root.record);
          const badges=(st.blockingPredecessors?1:0)+(st.stageConflict?1:0)+(typeof storyIsDelayed==='function'&&storyIsDelayed(root.record)?1:0)+(typeof storyHasRcBugsDoneBadge==='function'&&storyHasRcBugsDoneBadge(root.record)?1:0);
          if(badges>0)indicatorsWidth=Math.max(indicatorsWidth,badges*15+(badges-1));
        }
      }
      // A Selected or Draft tag seen in this table keeps its room while its row is in a collapsed group.
      if(samples.badge)keyWidth=Math.max(keyWidth,samples.badge+(reveal.roots.some(root=>root.expandable)?rootGutter:0));
      let deepest=0;
      for(const entry of reveal.linked){
        const sampleSub=`${maxRoot}`+'.1'.repeat(Math.max(1,entry.level));
        keyWidth=Math.max(keyWidth,keyChipWidth(sampleSub)+linkedInset(entry.level));
        noteRecord(entry.record);
        deepest=Math.max(deepest,entry.level);
      }
      // The Relationship column shows each dependency row's level badge (L1, L2 …).
      if(deepest){
        const level=samples.level||samples.levelGuess||{font:`600 ${tableStyle.fontSize} ${tableStyle.fontFamily}`,pad:4};
        levelWidth=Math.max(levelWidth,18,fontWidth('L'+deepest,level.font)+level.pad);
      }
    }
    samples.indicators=Math.max(samples.indicators||0,indicatorsWidth);
    indicatorsWidth=samples.indicators;
    // PI Plan's opt-in pick checkbox (15px box and 4px gap) sits before the relationship controls; no other table has one.
    const pickWidth=table.querySelector('tbody .hierarchy-pick')?19:0;
    // Outside Jira appearance, the dependency count sits to the left of the chevron inside the Relationship column.
    const countRoom=jiraLook()?0:10;
    const toggleRoom=jiraLook()?0:24;
    const pickCountRoom=pickWidth&&!jiraLook()?8:countRoom;
    const levelPick=reveal?.pickLinked&&pickWidth?pickWidth:0;
    const levelRoom=levelWidth?Math.ceil(levelWidth+(jiraLook()?6+levelPick:toggleRoom+(levelPick?pickCountRoom+levelPick:countRoom))):0;
    const indicatorsRoom=indicatorsWidth?Math.ceil(indicatorsWidth+(jiraLook()?(pickWidth?pickWidth+6:6):toggleRoom+pickCountRoom+pickWidth)):0;
    const relMin=Math.max(RELATIONSHIP_WIDTH+countRoom,levelRoom,indicatorsRoom);
    const specs=cells.map(cell=>{
      const id=cell.dataset.extraCol||cell.dataset.col;
      const headerStyle=getComputedStyle(cell);
      const header=(cell.textContent.match(/\S+/g)||[]).reduce((width,word)=>Math.max(width,measureStyled(word,headerStyle)),0)+22+(cell.dataset.headingKind?18:0);
      // Stage values are single tokens beside a chevron and lock, not wrapping prose.
      // The level badge shares an 18px toggle, 1px gap, 4px of cell padding and left count room outside Jira.
      let minimum=id==='relationship'?(pickWidth?Math.max(pickWidth+(jiraLook()?6:toggleRoom+pickCountRoom),relMin):relMin)
        :id==='dev-stage'?Math.max(compactMinimums[id],Math.ceil(stageLabelWidth+70),Math.ceil(header))
        :id==='issue-key'?Math.max(ISSUE_KEY_WIDTH+(keyHeader?.querySelector('.col-sort-mark')?14:0),Math.ceil(keyWidth+cellPadding+1),Math.ceil(header))
        :id==='summary'?Math.max(Math.ceil(header),summaryMinimum)
        :id==='status'?Math.max(Math.ceil(header),statusMinimum)
        :id==='business-service'?Math.max(Math.ceil(header),Math.min(180,Math.ceil(contentWidths.get(id)||0)))
        :(id==='Analysis Team'||id==='Dev Team'||id==='Test Team')?Math.max(Math.ceil(header),Math.min(140,Math.ceil(contentWidths.get(id)||0)))
        :compactMinimums[id]?Math.max(compactMinimums[id],Math.ceil(header)):Math.min(94,Math.max(42,Math.ceil(header)));
      // Keep short icon headings together by default. A person's narrower
      // manual width still uses the normal word-wrapping minimum.
      if (cell.dataset.headingKind && !prefs.widths?.[id] && ['dev-time','business-service','dev-stage'].includes(id)) {
        minimum=Math.max(minimum,Math.ceil(measureStyled(cell.textContent,headerStyle))+52);
      }
      const model=WIDTHS[id]||{};
      // Description asks for at most 240px of its text's width, so Summary, the line people read, comes first.
      const cap=model.px||(id==='description'?240:480);
      // Compact rows do not wrap: short values (service, assignee, labels, keys) are given their full
      // single-line width, up to 200px, before the prose columns share what is left. Business Service
      // also keeps its single-line width in every density so it never wraps and makes rows tall.
      // The hard minimum (and so the resize clamp) is unchanged.
      const first=(compact&&!PROSE.has(id)&&!SIZED.has(id))||id==='business-service';
      const natural=Math.max(minimum,Math.min(cap,contentWidths.get(id)||minimum));
      const saved=id==='relationship'?0:prefs.widths?.[id]||0;
      const preferred=id==='relationship'?minimum:Math.max(minimum,Math.min(900,saved||natural));
      // A width the viewer dragged to is kept exactly; other columns share what is left.
      const firstDemand=first?Math.max(0,Math.min(200,Math.ceil(contentWidths.get(id)||0))-minimum):0;
      return {id,minimum,demand:Math.max(0,preferred-minimum),firstDemand,text:hasContent.has(id)&&!model.px,fixed:saved?preferred:0};
    });
    table.__colMinimum=new Map(specs.map(spec=>[spec.id,spec.minimum])); // the resize grip clamps to these
    const fitWidth=!!table.closest('[data-fit-width="1"]');
    // The viewer dragged the table's right edge: every column keeps its width exactly, and the gap
    // (or overflow) stays on the right instead of being shared out.
    if(!fitWidth&&edgeFree(cells))return specs.map(spec=>Math.floor(spec.id==='relationship'?spec.minimum:spec.fixed));
    const totalMinimum=specs.reduce((sum,spec)=>sum+spec.minimum,0);
    let widths;
    if(totalMinimum>available){
      if(fitWidth){
        const floors=specs.map(spec=>spec.id==='relationship'?spec.minimum:Math.min(spec.minimum,36));
        const totalFloor=floors.reduce((sum,width)=>sum+width,0);
        if(totalFloor>=available){
          widths=totalFloor>0?floors.map(floor=>floor*available/totalFloor):specs.map(()=>0);
        }else{
          const slack=available-totalFloor;
          const above=specs.map((spec,i)=>Math.max(0,spec.minimum-floors[i]));
          const totalAbove=above.reduce((sum,width)=>sum+width,0);
          widths=specs.map((spec,i)=>floors[i]+(totalAbove>0?slack*above[i]/totalAbove:0));
        }
      }else{
        // No column is shrunk below its usable minimum. The scroller handles the overflow.
        widths=specs.map(spec=>spec.minimum);
      }
    }else{
      const fixedSpecs=specs.filter(spec=>spec.fixed),looseSpecs=specs.filter(spec=>!spec.fixed);
      const looseMinimum=looseSpecs.reduce((sum,spec)=>sum+spec.minimum,0);
      const fixedMinimum=fixedSpecs.reduce((sum,spec)=>sum+spec.minimum,0);
      const fixedWanted=fixedSpecs.reduce((sum,spec)=>sum+spec.fixed,0);
      // Saved widths shrink together only when the panel is too narrow for all of them.
      const fixedRoom=available-looseMinimum;
      const shrink=fixedWanted>fixedRoom&&fixedWanted>fixedMinimum?Math.max(0,(fixedRoom-fixedMinimum)/(fixedWanted-fixedMinimum)):1;
      const fixedWidth=spec=>spec.minimum+(spec.fixed-spec.minimum)*shrink;
      const room=Math.max(0,available-looseMinimum-fixedSpecs.reduce((sum,spec)=>sum+fixedWidth(spec),0));
      // Compact rows: short value columns are served first (firstDemand), then all demand shares the rest.
      const firstTotal=looseSpecs.reduce((sum,spec)=>sum+spec.firstDemand,0);
      // Summary keeps up to 120px of the spare room first, and they take at most half of the rest.
      const summaryReserve=looseSpecs.some(spec=>spec.id==='summary')?Math.min(room,120):0;
      const firstGiven=Math.min((room-summaryReserve)/2,firstTotal);
      for(const spec of looseSpecs){
        const share=firstTotal?firstGiven*spec.firstDemand/firstTotal:0;
        spec.minimum+=share;spec.demand=Math.max(0,spec.demand-share);
      }
      const remaining=room-firstGiven;
      const totalDemand=looseSpecs.reduce((sum,spec)=>sum+spec.demand,0);
      const flexible=looseSpecs.filter(spec=>spec.text);
      const recipients=flexible.length?flexible:looseSpecs.filter(spec=>!LOCKED.has(spec.id));
      const extra=Math.max(0,remaining-totalDemand);
      widths=specs.map(spec=>{
        if(spec.fixed)return fixedWidth(spec);
        const demandShare=totalDemand?Math.min(remaining,totalDemand)*spec.demand/totalDemand:0;
        // Summary is the line people read, so it takes a double share of spare width; Description, mostly
        // empty or one line, takes half a share.
        const weight=s=>s.id==='summary'?2:s.id==='description'?.5:1,shares=recipients.reduce((sum,s)=>sum+weight(s),0);
        const extraShare=recipients.includes(spec)?extra*weight(spec)/shares:0;
        return spec.minimum+demandShare+extraShare;
      });
      // Every visible column has a saved width: the last one takes up the slack.
      if(!recipients.length&&widths.length)widths[widths.length-1]+=extra;
    }
    const rounded=widths.map(Math.floor);
    let remainder=available-rounded.reduce((sum,width)=>sum+width,0);
    for(let i=0;remainder>0&&i<rounded.length;i++,remainder--)rounded[i]++;
    return rounded;
  }
  function layout(table) {
    use(table);
    const head = table.tHead?.rows[0], scroller = table.closest('.table-scroll');
    if (!head || !scroller || table.classList.contains('story-floating-clone')) return;
    const cells = [...head.cells].filter(c => !c.classList.contains('col-hidden'));
    // A width the viewer set by dragging wins; otherwise use the default model.
    const specs = cells.map(c => { const id = c.dataset.extraCol || c.dataset.col; return id !== 'relationship' && prefs.widths?.[id] ? { px: prefs.widths[id] } : WIDTHS[id] || { flex: 1, min: 110 }; });
    // The panel width comes from the ResizeObserver below when it has reported one (measured after
    // layout, so reading it costs nothing); otherwise it is read here.
    const avail = scroller[PANEL_WIDTH] || scroller.clientWidth;
    if (!avail) return;
    const fixed = specs.reduce((sum, s) => sum + (s.px || (s.share ? Math.max(s.min, Math.min(s.max, Math.round(avail * s.share))) : 0)), 0);
    const weight = specs.reduce((sum, s) => sum + (s.flex || 0), 0);
    const room = Math.max(0, avail - fixed);
    const widths = specs.map(s => s.px || (s.share ? Math.max(s.min, Math.min(s.max, Math.round(avail * s.share))) : Math.max(s.min, Math.floor(room * s.flex / weight))));
    // Fill any spare viewport space in flexible columns so the browser never
    // stretches the narrow pinned identity columns on its own.
    const spare = Math.max(0, avail - widths.reduce((a, b) => a + b, 0));
    const fitWidth = !!table.closest('[data-fit-width="1"]');
    const free = !fitWidth && edgeFree(cells);
    if (spare && weight) specs.forEach((s, i) => { if (s.flex) widths[i] += Math.floor(spare * s.flex / weight); });
    // Every column has a fixed width and they don't fill the panel: give the gap to the last
    // column, so the browser doesn't stretch every column (and the one being dragged) on its own.
    // When the viewer set the table's right edge themselves, the gap stays empty instead.
    else if (spare && widths.length && !free) widths[widths.length - 1] += spare;
    if(table.classList.contains('story-hierarchy-table')){
      table.classList.add('content-fit-columns');
      table.classList.toggle('density-compact',isCompact());
      table.closest('.hierarchy-table')?.classList.toggle('density-compact',isCompact());
      const fitted=fitHierarchyWidths(table,cells,avail);
      widths.splice(0,widths.length,...fitted);
    }
    const total = widths.reduce((a, b) => a + b, 0);
    // Only changed values are written, so an unchanged table needs no new layout.
    cells.forEach((c, i) => { const w = widths[i] + 'px'; if (c.style.width !== w) c.style.width = w; c.classList.toggle('col-last', i === cells.length - 1); });
    head.querySelectorAll('th.col-hidden.col-last').forEach(c => c.classList.remove('col-last'));
    if (P === PROFILES.story) {
      const widthOf = id => widths[cells.findIndex(c => c.dataset.col === id)] || 0;
      setStyle(table, '--story-pin-controls', widthOf('relationship') + 'px');
      setStyle(table, '--story-pin-key', widthOf('relationship') + widthOf('issue-key') + 'px');
      // Keep room to operate the scrollable stage/status columns on narrow screens.
      const pinned=widthOf('relationship')+widthOf('issue-key')+widthOf('summary');
      const controlRoom=Math.max(100,widthOf('dev-stage'));
      table.classList.toggle('summary-unpinned',pinned+controlRoom>avail);
    }
    // Fill the panel when possible; preserve readable columns with scrolling when necessary.
    // A right edge the viewer dragged is kept: the table may end before the panel does.
    setStyle(table, 'width', (free ? total : fitWidth ? Math.min(total, avail) : Math.max(total, avail)) + 'px');
    if (free || fitWidth) setStyle(table, 'min-width', '0px'); else table.style.removeProperty('min-width');
    alignGroupTitles(table);
  }
  // Match the right edge of the summary text, before the Story type tag.
  function alignGroupTitles(table) {
    const summary = table.tHead?.rows[0] && [...table.tHead.rows[0].cells].find(c => c.dataset.col === 'summary' && !c.classList.contains('col-hidden'));
    const title = table.querySelector('tr.group-row .group-title');
    if (!summary || !title) { table.style.removeProperty('--group-title-w'); return; }
    const storyText = table.querySelector('tr.story-row td.story-summary > .issue-type-tag + span');
    const end = storyText ? storyText.getBoundingClientRect().right : summary.getBoundingClientRect().right - 58;
    const start = title.getBoundingClientRect().left;
    const width = Math.round(end - start);
    if (width > 120) setStyle(table, '--group-title-w', width + 'px'); else table.style.removeProperty('--group-title-w');
  }
  let resizeFrame = 0;
  const relayout = () => { cancelAnimationFrame(resizeFrame); resizeFrame = requestAnimationFrame(() => document.querySelectorAll(':is(table.stories, table.story-hierarchy-table)').forEach(layout)); };
  // Fit every table to its panel now, in the caller's layout, instead of in the next frame: the sidebar toggle
  // calls it so a table never overflows its narrower panel (and shows a scrollbar) for a frame.
  const relayoutNow = () => { cancelAnimationFrame(resizeFrame); for (const scroller of observed) delete scroller[PANEL_WIDTH]; document.querySelectorAll(':is(table.stories, table.story-hierarchy-table)').forEach(layout); };
  // Adding a branch changes height. Fitting again on the next frame can
  // rewrap summaries under the pointer while rows are already moving.
  const scrollerObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
    let changed = false;
    for (const {target} of entries) {
      const width = target.clientWidth;
      if (target[PANEL_WIDTH] === width) continue;
      target[PANEL_WIDTH] = width;
      changed = true;
    }
    if (changed) relayout();
  }) : null;
  const observed = new Set();

  function applyAll() {
    document.querySelectorAll('table.stories, table.story-hierarchy-table').forEach(table=>{if(!table.closest('.dependency-ghosts,.story-floating-header'))apply(table);});
  }

  function ensureButton() {
    const toolbars=[...document.querySelectorAll('.hierarchy-table-tools')];
    if(!toolbars.length)toolbars.push(...document.querySelectorAll('.group-toolbar, .bug-toolbar'));
    toolbars.forEach(toolbar=>{
    use(onScreen());
    if (!toolbar || toolbar.querySelector('.column-chooser-btn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'column-chooser-btn';
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', String(!!panel?.isConnected));
    const now = effective(onScreen()), count = now.hidden.length + now.extras.length;
    btn.setAttribute('aria-label', count ? `Columns (${count} customized)` : 'Columns');
    btn.innerHTML = `${typeof spIcon === 'function' ? spIcon('columns', { size: 'sm' }) : ''}<span class="column-chooser-label"> Columns</span>`;
    if (count) btn.insertAdjacentHTML('beforeend', ` <b class="column-chooser-count">${count}</b>`);
    if (currentLayout()) btn.title = `Columns: ${LAYOUTS[currentLayout()].name}`;
    btn.onclick = e => { e.stopPropagation(); panel?.isConnected ? closePanel() : openPanel(btn); };
    const anchor = toolbar.querySelector('.story-bulk-actions, .bug-actions');
    anchor ? toolbar.insertBefore(btn, anchor) : toolbar.append(btn);
    if (panel?.isConnected) position(btn);
    });
  }

  let panel, panelTrigger, columnQuery='';
  function position(btn) {
    const r = btn.getBoundingClientRect();
    const width = panel.offsetWidth;
    panel.style.top = `${r.bottom + window.scrollY + 6}px`;
    panel.style.left = `${Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)) + window.scrollX}px`;
  }
  function row(id, label, checked, locked, group) {
    return `<label class="column-option${locked ? ' is-locked' : ''}"><input type="checkbox" data-group="${group}" value="${esc(id)}" ${checked ? 'checked' : ''} ${locked ? 'disabled' : ''}><span>${esc(label)}</span>${locked ? '<small>always shown</small>' : ''}</label>`;
  }
  function renderPanel() {
    use(onScreen());
    const now = effective(onScreen()), layout = currentLayout();
    panel.innerHTML = `<div class="column-panel-head"><strong>Columns</strong><button type="button" class="column-reset">Reset</button></div>
      ${layout ? `<p class="column-layout-note" role="status">Layout: <strong>${esc(LAYOUTS[layout].name)}</strong>. Changing a column here makes it your own choice.</p>` : ''}
      <label class="column-search"><input type="search" aria-label="Search columns" placeholder="Search columns…" autocomplete="off" value="${esc(columnQuery)}"></label>
      <div class="column-section"><small>Table columns</small>${baseColumns.map(c => row(c.id, c.label, !now.hidden.includes(c.id), LOCKED.has(c.id), 'base')).join('')}</div>
      <div class="column-section"><small>Rows</small><label class="column-option"><input type="checkbox" data-group="density" value="compact" ${isCompact() ? 'checked' : ''}><span>Compact rows</span><small>one line; hover for full text</small></label></div>
      <div class="column-section"><small>More Jira fields</small>${P.extras.map(f => row(f.id, f.label, now.extras.includes(f.id), false, 'extra')).join('')}</div>
      <p class="column-search-empty" role="status" hidden>No columns match your search.</p>`;
    const search=panel.querySelector('.column-search input');
    search.oninput=()=>{columnQuery=search.value;filterPanel();};
    search.onkeydown=event=>{
      if(event.key!=='ArrowDown')return;
      const option=[...panel.querySelectorAll('.column-option:not([hidden]) input:not([disabled])')][0];
      if(option){event.preventDefault();event.stopPropagation();option.focus();}
    };
    filterPanel();
    panel.querySelector('.column-reset').onclick = () => { prefs = { hidden: [...defaultHidden], extras: [], order: [], widths: {} }; changed(); };
  }
  function filterPanel(){
    const terms=columnQuery.normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    let matches=0;
    panel.querySelectorAll('.column-section').forEach(section=>{
      let count=0;
      section.querySelectorAll('.column-option').forEach(option=>{
        const name=option.querySelector('span').textContent.normalize('NFKC').toLocaleLowerCase();
        option.hidden=!terms.every(term=>name.includes(term));
        if(!option.hidden)count++;
      });
      section.hidden=count===0;matches+=count;
    });
    panel.querySelector('.column-search-empty').hidden=matches>0;
  }
  const COL_ANIMS = Symbol('column animations');
  function snapshotColumns() {
    const snap = new Map();
    document.querySelectorAll('table.stories, table.story-hierarchy-table').forEach(table => {
      if (table.closest('.dependency-ghosts,.story-floating-header')) return;
      if (table[COL_ANIMS]) {
        table[COL_ANIMS].forEach(a => { try { a.cancel(); } catch (_) {} });
        table[COL_ANIMS] = null;
      }
      table.querySelectorAll('[data-col-entering]').forEach(el => delete el.dataset.colEntering);
      const head = table.tHead?.rows[0];
      if (!head) return;
      const lefts = new Map();
      for (const th of head.cells) {
        if (th.classList.contains('col-hidden')) continue;
        const id = th.dataset.extraCol || th.dataset.col;
        if (id) lefts.set(id, th.getBoundingClientRect().left);
      }
      snap.set(table, lefts);
    });
    return snap;
  }
  function animateColumnChange(snap, motion) {
    if (!motion || typeof Element.prototype.animate !== 'function') return;
    const reduced = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const vh = window.innerHeight || 900;
    for (const [table, beforeLefts] of snap) {
      if (!table.isConnected) continue;
      const head = table.tHead?.rows[0];
      if (!head) continue;
      const visibleThs = [...head.cells].filter(c => !c.classList.contains('col-hidden'));
      const rows = [head];
      for (const tr of table.tBodies[0]?.rows || []) {
        if (rows.length >= 81) break;
        if (tr.classList.contains('group-row')) continue;
        const r = tr.getBoundingClientRect();
        if (r.height > 0 && r.bottom >= -40 && r.top <= vh + 40) rows.push(tr);
      }
      const byCol = new Map();
      for (const tr of rows) {
        for (const cell of tr.cells) {
          if (cell.classList.contains('col-hidden')) continue;
          const id = cell.dataset.extraCol || cell.dataset.col;
          if (!id) continue;
          let list = byCol.get(id);
          if (!list) { list = []; byCol.set(id, list); }
          list.push(cell);
        }
      }
      const running = [];
      if (motion.added && motion.id) {
        const newTh = visibleThs.find(th => (th.dataset.extraCol || th.dataset.col) === motion.id);
        const colCells = byCol.get(motion.id) || [];
        if (newTh && colCells.length) {
          for (const cell of colCells) {
            cell.dataset.colEntering = '1';
            const enterAnim = reduced
              ? cell.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: 'ease-out', fill: 'backwards' })
              : cell.animate([
                  { opacity: 0, transform: 'translate3d(14px, 0, 0) scaleX(.94)', clipPath: 'inset(0 100% 0 0)' },
                  { opacity: 1, transform: 'translate3d(0, 0, 0) scaleX(1)', clipPath: 'inset(0 0 0 0)' }
                ], { duration: 300, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'backwards' });
            const clearEntering = () => { if (cell.dataset.colEntering === '1') delete cell.dataset.colEntering; };
            enterAnim.addEventListener?.('finish', clearEntering, { once: true });
            enterAnim.addEventListener?.('cancel', clearEntering, { once: true });
            running.push(enterAnim);
            if (!reduced) {
              const washAnim = cell.animate([
                { boxShadow: 'inset 0 0 0 999px color-mix(in srgb, var(--theme-primary, #0866f5) 13%, transparent)' },
                { boxShadow: 'inset 0 0 0 999px color-mix(in srgb, var(--theme-primary, #0866f5) 0%, transparent)' }
              ], { duration: 680, easing: 'ease-out' });
              running.push(washAnim);
            }
          }
          if (!reduced) {
            const scroller = table.closest('.table-scroll');
            if (scroller && scroller.scrollWidth > scroller.clientWidth + 2) {
              const sRect = scroller.getBoundingClientRect();
              const cRect = newTh.getBoundingClientRect();
              if (cRect.right > sRect.right - 8) {
                const delta = cRect.right - sRect.right + 16;
                scroller.scrollTo({ left: Math.min(scroller.scrollWidth - scroller.clientWidth, scroller.scrollLeft + delta), behavior: 'smooth' });
              } else if (cRect.left < sRect.left + 8) {
                const delta = sRect.left - cRect.left + 16;
                scroller.scrollTo({ left: Math.max(0, scroller.scrollLeft - delta), behavior: 'smooth' });
              }
            }
          }
        }
      }
      if (!reduced) {
        for (const th of visibleThs) {
          const id = th.dataset.extraCol || th.dataset.col;
          if (!id || id === motion.id || LOCKED.has(id)) continue;
          const oldLeft = beforeLefts.get(id);
          if (oldLeft === undefined) continue;
          const dx = Math.max(-260, Math.min(260, Math.round(oldLeft - th.getBoundingClientRect().left)));
          if (Math.abs(dx) < 2) continue;
          for (const cell of byCol.get(id) || []) {
            running.push(cell.animate(
              [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
              { duration: 280, easing: 'cubic-bezier(.16, 1, .3, 1)' }
            ));
          }
        }
      }
      if (running.length) table[COL_ANIMS] = running;
    }
  }
  function changed(motion = null) {
    const triggerParent=panelTrigger?.parentElement,active=document.activeElement;
    const focused=panel?.contains(active)&&active.type==='checkbox'?{value:active.value,group:active.dataset.group}:null;
    const snap = motion ? snapshotColumns() : null;
    save();
    renderPanel();
    applyAll();
    if (snap) animateColumnChange(snap, motion);
    document.querySelectorAll('.column-chooser-btn').forEach(btn=>btn.remove());
    ensureButton();
    panelTrigger=triggerParent?.querySelector('.column-chooser-btn')||panelTrigger;
    if(focused)[...panel.querySelectorAll('input[type="checkbox"]')].find(input=>input.value===focused.value&&input.dataset.group===focused.group)?.focus({preventScroll:true});
    window.dispatchEvent(new Event('resize'));
  }
  function openPanel(btn) {
    columnQuery='';
    panelTrigger=btn;
    panel = document.createElement('div');
    panel.className = 'column-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', `Choose ${P.label} table columns`);
    renderPanel();
    panel.addEventListener('change', e => {
      const input = e.target;
      if (!(input instanceof HTMLInputElement)||input.type!=='checkbox') return;
      use(onScreen());
      if (input.dataset.group === 'density') { prefs.density = input.checked ? 'compact' : 'comfortable'; changed(); return; }
      materialize();
      const list = input.dataset.group === 'base' ? 'hidden' : 'extras';
      const on = input.dataset.group === 'base' ? !input.checked : input.checked;
      prefs[list] = on ? [...new Set([...prefs[list], input.value])] : prefs[list].filter(v => v !== input.value);
      changed({ id: input.value, added: input.checked });
    });
    panel.dataset.menuMeasuring = 'true';
    panel.addEventListener('click', e => e.stopPropagation());
    document.body.append(panel);
    position(btn);
    btn.setAttribute('aria-expanded', 'true');
    panel.querySelector('input:not([disabled])')?.focus({ preventScroll: true });
    delete panel.dataset.menuMeasuring;
  }
  function closePanel() {
    panel?.remove();
    const btn = panelTrigger;
    btn?.setAttribute('aria-expanded', 'false');
    btn?.focus();
  }
  document.addEventListener('click', () => { if (panel?.isConnected) closePanel(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && panel?.isConnected) closePanel(); });
  window.addEventListener('resize', () => {
    // The viewport/layout may change before ResizeObserver has delivered its next width.
    for(const scroller of observed)delete scroller[PANEL_WIDTH];
    relayout();
    const b = document.querySelector('.column-chooser-btn');
    if (panel?.isConnected && b) position(b);
  });

  function sync() {
    for(const scroller of observed)if(!scroller.isConnected){scrollerObserver?.unobserve(scroller);observed.delete(scroller);}
    document.querySelectorAll('table.stories, table.story-hierarchy-table').forEach(table => {
      if (table.closest('.story-floating-header')) table.classList.add('story-floating-clone');
      // Re-apply when the table is new or other scripts inserted rows into it.
      if (table.closest('.dependency-ghosts'))return;
      const offsetChanged = (table.closest('[data-row-offset]')?.dataset.rowOffset || '0') !== (table.dataset.rowOffsetApplied || '0');
      if (!table.querySelector('tr:not([data-cols-done])') && !layoutStale(table) && !offsetChanged) return;
      apply(table);
    });
    ensureButton();
    if (!document.querySelector('.group-toolbar, .bug-toolbar, .hierarchy-table-tools') && panel?.isConnected) panel.remove();
  }
  // ---- Resize grip on each header's right edge --------------------------------------------------
  // Drag the grip and the column's right edge follows the pointer exactly; a guide line down the
  // table and a live width badge show where it will land. Escape cancels a drag, double-click
  // restores the automatic width, and the focused grip responds to the arrow keys.
  let resizing = null, resizeMove = 0, guide = null, badge = null;
  const MIN_W = 48, MAX_W = 900;
  const colId = th => th.dataset.extraCol || th.dataset.col;
  const GRIP = ':is(table.stories, table.story-hierarchy-table) thead .col-resizer';
  // The pinned header that follows the page down is a copy: resize the real table's column.
  const realHeader = handle => {
    const th = handle.parentElement, id = colId(th);
    const table = th.closest('table');
    if (!table.classList.contains('story-floating-clone')) return th;
    const source = window.PIPlannerPolish?.sourceTable(table);
    return source && source !== table ? [...source.tHead.rows[0].cells].find(c => colId(c) === id) || null : null;
  };
  const labelOf = th => (th.dataset.colLabel || th.getAttribute('aria-label') || (th.firstChild?.nodeType === 3 ? th.firstChild.textContent : th.textContent)).trim() || 'column';
  const describe = (handle, th) => {
    const width = Math.round(th.getBoundingClientRect().width);
    handle.setAttribute('aria-valuenow', width);
    handle.setAttribute('aria-valuetext', width + ' pixels');
  };
  const showGuide = () => {
    guide = guide || Object.assign(document.createElement('div'), { className: 'col-resize-guide' });
    badge = badge || Object.assign(document.createElement('div'), { className: 'col-resize-badge' });
    guide.setAttribute('aria-hidden', 'true'); badge.setAttribute('aria-hidden', 'true');
    document.body.append(guide, badge);
  };
  const hideGuide = () => { guide?.remove(); badge?.remove(); };
  // Each grip is the boundary between its column (a) and the next visible one (b), and it follows the
  // pointer. Moving it left narrows a and widens b; once a reaches its minimum, the columns further
  // left give way in turn. Moving it right does the same on the other side. Columns not involved
  // keep their width. The last column's grip is the table's right edge: it changes only that column,
  // and every other column stays put, so narrowing it leaves empty space on the right and widening
  // it makes the table scroll.
  const nextVisible = th => { let n = th.nextElementSibling; while (n && n.classList.contains('col-hidden')) n = n.nextElementSibling; return n; };
  const minimumOf = (table, id) => Math.max(MIN_W, Math.ceil(table.__colMinimum?.get(id) || 0));
  function pairFor(th) {
    const b = nextVisible(th);
    const table = th.closest('table');
    use(table);
    const cells = [...table.tHead.rows[0].cells].filter(c => !c.classList.contains('col-hidden') && colId(c) !== 'relationship');
    const frozen = Object.fromEntries(cells.map(c => [colId(c), Math.round(c.getBoundingClientRect().width)]));
    return { table, a: th, b, aId: colId(th), bId: b ? colId(b) : null, edge: !b, wasEdge: !!prefs.edge, order: cells.map(colId), base: { ...(prefs.widths || {}) }, frozen };
  }
  function plan(pair, dx) {
    const { table, order, frozen, aId, bId } = pair, w = { ...frozen };
    if (pair.edge) {
      const wanted = frozen[aId] + Math.round(dx), lowest = minimumOf(table, aId);
      w[aId] = Math.max(lowest, Math.min(MAX_W, wanted));
      return { w, changed: order, limit: wanted > MAX_W ? 'max' : wanted < lowest ? 'min' : '' };
    }
    const asked = Math.round(Math.abs(dx));
    if (!asked) return { w, changed: [], limit: '' };
    const left = dx < 0, grows = left ? bId : aId;
    // The donors, nearest first: a and the columns before it, or b and the columns after it.
    const from = order.indexOf(left ? aId : bId), donors = left ? order.slice(0, from + 1).reverse() : order.slice(from);
    const want = Math.min(asked, MAX_W - w[grows]);
    let taken = 0;
    for (const id of donors) {
      if (taken >= want) break;
      const give = Math.min(w[id] - minimumOf(table, id), want - taken);
      if (give > 0) { w[id] -= give; taken += give; }
    }
    w[grows] += taken;
    return { w, changed: order.filter(id => w[id] !== frozen[id]), limit: taken < asked ? (w[grows] >= MAX_W ? 'max' : 'room') : '' };
  }
  // While dragging, every other column holds its current width; afterwards only the changed ones are saved.
  // Dragging the right edge keeps every column's current width, so all of them are saved.
  const showPair = (pair, p) => { use(pair.table); prefs.widths = { ...pair.base, ...pair.frozen, ...p.w }; if (pair.edge) prefs.edge = true; layout(pair.table); };
  const keepPair = (pair, p) => { use(pair.table); prefs.widths = { ...pair.base, ...Object.fromEntries(p.changed.map(id => [id, p.w[id]])) }; if (pair.edge) prefs.edge = true; layout(pair.table); };
  const restorePair = pair => { use(pair.table); prefs.widths = { ...pair.base }; if (!pair.wasEdge) delete prefs.edge; layout(pair.table); };
  const placeGuide = () => {
    if (!resizing || !guide) return;
    const { th, handle, pair } = resizing;
    const r = th.getBoundingClientRect(), grip = handle.getBoundingClientRect();
    const table = th.closest('table'), box = (table.closest('.table-scroll') || table).getBoundingClientRect();
    const top = Math.max(0, grip.top), bottom = Math.min(window.innerHeight, box.bottom, table.getBoundingClientRect().bottom);
    const x = Math.round(r.right);
    guide.style.left = (x - 1) + 'px'; guide.style.top = top + 'px'; guide.style.height = Math.max(0, bottom - top) + 'px';
    const width = Math.round(r.width);
    const limit = resizing.limit === 'max' ? ' · max' : resizing.limit === 'min' ? ' · min' : resizing.limit === 'room' ? ' · no more room' : '';
    badge.textContent = pair.b ? `${labelOf(th)} ${width}px | ${labelOf(pair.b)} ${Math.round(pair.b.getBoundingClientRect().width)}px${limit}` : `${labelOf(th)} ${width}px${limit}`;
    badge.style.left = x + 'px';
    badge.style.top = Math.max(4, grip.top - 34) + 'px';
  };
  const setWidth = (id, table, width) => {
    use(table);
    if (width == null) { if (prefs.widths) delete prefs.widths[id]; delete prefs.edge; }
    else prefs.widths = { ...(prefs.widths || {}), [id]: width };
    layout(table);
  };
  const finish = () => { save(); applyAll(); window.dispatchEvent(new Event('resize')); }; // re-sync the pinned header and dependency arrows
  // While the pointer is on a grip, its header can't start a column move.
  document.addEventListener('pointerover', e => { const handle = e.target.closest?.(GRIP); if (handle) handle.parentElement.draggable = false; });
  document.addEventListener('pointerout', e => {
    const handle = e.target.closest?.(GRIP);
    if (!handle || handle.contains(e.relatedTarget) || resizing?.handle === handle) return;
    handle.parentElement.draggable = handle.parentElement.classList.contains('col-draggable');
  });
  document.addEventListener('dragstart', e => { if (resizing || e.target.closest?.('.col-resizer')) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  document.addEventListener('pointerdown', e => {
    const handle = e.target.closest?.(GRIP);
    if (!handle || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const th = realHeader(handle);
    const pair = th && pairFor(th);
    if (!pair) return;
    resizing = { th, handle, pair, id: pair.aId, startX: e.clientX, x: e.clientX, limit: '' };
    th.draggable = false; handle.parentElement.draggable = false;
    handle.setPointerCapture?.(e.pointerId);
    document.documentElement.classList.add('col-resizing');
    th.classList.add('col-resizing-th'); handle.parentElement.classList.add('col-resizing-th');
    showGuide(); placeGuide();
  }, true);
  // Lay the table out at most once a frame, so the boundary keeps up with the pointer on big tables.
  const resizeStep = () => {
    resizeMove = 0;
    if (!resizing) return;
    const w = plan(resizing.pair, resizing.x - resizing.startX);
    resizing.limit = w.limit;
    if (resizing.widths?.w[resizing.pair.aId] !== w.w[resizing.pair.aId] || resizing.widths?.w[resizing.pair.bId] !== w.w[resizing.pair.bId]) {
      resizing.widths = w;
      showPair(resizing.pair, w);
      window.PIPlannerPolish?.refresh?.(); // the pinned header copy follows along, in place
    }
    placeGuide();
  };
  document.addEventListener('pointermove', e => {
    if (!resizing) return;
    resizing.x = e.clientX;
    if (!resizeMove) resizeMove = requestAnimationFrame(resizeStep);
  });
  const endResize = (cancel = false) => {
    if (!resizing) return;
    if (resizeMove) { cancelAnimationFrame(resizeMove); resizeMove = 0; if (!cancel) resizeStep(); }
    const { th, handle, pair, widths } = resizing;
    if (cancel || !widths) restorePair(pair); else keepPair(pair, widths);
    for (const header of new Set([th, handle.parentElement])) {
      header.classList.remove('col-resizing-th');
      header.draggable = header.classList.contains('col-draggable') && !handle.matches(':hover');
    }
    resizing = null;
    document.documentElement.classList.remove('col-resizing');
    hideGuide();
    finish();
  };
  document.addEventListener('pointerup', () => endResize());
  document.addEventListener('pointercancel', () => endResize(true));
  document.addEventListener('keydown', e => {
    if (resizing && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endResize(true); return; }
    const handle = e.target.closest?.(GRIP);
    if (!handle || resizing) return;
    const th = realHeader(handle);
    if (!th) return;
    const table = th.closest('table'), id = colId(th), step = e.shiftKey ? 40 : 8;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const pair = pairFor(th);
      if (!pair) return;
      e.preventDefault(); e.stopPropagation();
      keepPair(pair, plan(pair, e.key === 'ArrowLeft' ? -step : step));
    } else if (e.key === 'Delete' || e.key === 'Backspace' || e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      setWidth(id, table, null);
    } else return;
    finish();
    const fresh = [...table.tHead.rows[0].cells].find(c => colId(c) === id)?.querySelector(':scope > .col-resizer');
    (fresh || handle).focus?.({ preventScroll: true });
    describe(fresh || handle, th);
  }, true);
  document.addEventListener('focusin', e => { const handle = e.target.closest?.(GRIP); const th = handle && realHeader(handle); if (th) describe(handle, th); });
  document.addEventListener('dblclick', e => {
    const handle = e.target.closest?.(GRIP);
    if (!handle) return;
    e.preventDefault(); e.stopPropagation();
    const th = realHeader(handle);
    if (!th) return;
    setWidth(colId(th), th.closest('table'), null);
    finish();
  }, true);
  window.addEventListener('scroll', () => { if (resizing) placeGuide(); }, true);
  // Clicks on the handle must not reach the header (filters, sorting, row selection).
  document.addEventListener('click', e => { if (e.target.closest?.('.col-resizer')) e.stopPropagation(); }, true);

  // ---- Drag a header to move its column --------------------------------------------------------
  let dragId = null;
  const headerOf = e => e.target.closest?.(':is(table.stories, table.story-hierarchy-table) thead th.col-draggable');
  const clearMarks = () => document.querySelectorAll('.col-drop-before, .col-drop-after, .col-dragging').forEach(th => th.classList.remove('col-drop-before', 'col-drop-after', 'col-dragging'));
  document.addEventListener('dragstart', e => {
    const th = headerOf(e);
    if (!th) return;
    dragId = th.dataset.extraCol || th.dataset.col;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragId);
    th.classList.add('col-dragging');
  });
  document.addEventListener('dragover', e => {
    const th = dragId && headerOf(e);
    if (!th) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = th.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
    document.querySelectorAll('.col-drop-before, .col-drop-after').forEach(x => x !== th && x.classList.remove('col-drop-before', 'col-drop-after'));
    th.classList.toggle('col-drop-after', after);
    th.classList.toggle('col-drop-before', !after);
  });
  document.addEventListener('drop', e => {
    const th = dragId && headerOf(e);
    if (!th) return;
    e.preventDefault();
    const target = th.dataset.extraCol || th.dataset.col;
    use(th.closest('table'));
    if (P === PROFILES.story && ['issue-key', 'summary'].includes(target)) { clearMarks(); dragId = null; return; }
    const after = th.classList.contains('col-drop-after');
    const current = [...th.parentElement.cells].map(c => c.dataset.extraCol || c.dataset.col).filter(id => id && id !== 'relationship');
    if (target !== dragId && current.includes(dragId)) {
      const next = current.filter(id => id !== dragId);
      next.splice(next.indexOf(target) + (after ? 1 : 0), 0, dragId);
      materialize();
      prefs.order = next;
      save();
      applyAll();
      window.dispatchEvent(new Event('resize'));
    }
    clearMarks(); dragId = null;
  });
  document.addEventListener('dragend', () => { clearMarks(); dragId = null; });

  // Reveal an existing shared column through the same preferences as the chooser.
  // A pending-change jump must not invent its own cells or table presentation.
  function revealField(field) {
    use();
    const extra = P.extras.find(column => column.id === field);
    const column = extra?.id || window.PIPlannerStoryHierarchy?.columns.find(column => column.label === field)?.id;
    if (!column) return null;
    const now = effective(onScreen());
    if (!now.hidden.includes(column) && (!extra || now.extras.includes(column))) return column;  // already shown: a layout stays on
    materialize();
    prefs.hidden = prefs.hidden.filter(id => id !== column);
    if (extra && !prefs.extras.includes(column)) prefs.extras.push(column);
    save();
    applyAll();
    if (panel?.isConnected) renderPanel();
    window.dispatchEvent(new Event('resize'));
    return column;
  }
  document.addEventListener('hierarchy-filters-changed', e => {
    const t = e.target?.querySelector?.('table.story-hierarchy-table');
    if (t) { numberIssueKeys(t); layout(t); }
  });
  window.PIPlannerHierarchyColumns={sync,applyAll,relayoutNow,revealField,setLayout,
    layout:()=>{use();return currentLayout();},
    layouts:()=>Object.entries(LAYOUTS).map(([id,{name,hint}])=>({id,name,hint}))};
  const start = () => { sync(); document.fonts?.ready.then(()=>{measuredWidths.clear();relayout();}); new MutationObserver(records=>{if(records.some(PIPlannerStoryHierarchy.affectsTable))sync();}).observe(document.body, { childList: true, subtree: true }); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
