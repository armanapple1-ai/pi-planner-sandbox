/* Excel export of the table exactly as shown.
 * visibleTableView() reads the story table on screen: only the rows still shown after search, column filters,
 * skill and dependency filters and collapsed groups, in their on-screen order, and only the visible columns in
 * their on-screen order (story-columns.js). downloadVisibleTable() sends that view to POST /api/export.xlsx, which
 * writes it as the Stories (or Bugs) sheet; excel_export.clean_view checks it there.
 *
 * Dependency levels (Stories sheet only): under every Story shown, the export lists all of its predecessors and
 * successors and theirs in turn, whether or not they are expanded on screen. Each row carries its level (0 = the
 * Story itself, 1 = a direct dependency, 2 = a dependency of that, …) in a Level column and in Excel's outline
 * (Data > Group), so the 1 2 3 … buttons and +/- signs collapse and expand each level. Predecessors are followed
 * through predecessors and successors through successors. An issue reachable through several paths under the same
 * Story is listed once, at its shallowest level, under the first parent that reaches it there.
 */
(() => {
  'use strict';
  const SKIP = ['button:not(.edit-description):not(.shared-stage)', 'svg', 'script', 'style', 'template', '[hidden]', '.sr-only',
    '[aria-hidden="true"]', '.story-indicators', '.story-indicator', '.issue-type-tag', '.selected-tag', '.technology-badge', '.col-filter-btn',
    '.col-resizer', '.col-sort-mark', '.dependency-key-rails', '.dependency-toggle-space', '.edit-description > .muted', '.hierarchy-level', '.cell-editor'].join(',');
  const NUMERIC = new Set(['dev-time', 'Dev Time', 'Test Time', 'Analysis Time', 'UX Time', 'UI UX Time']);
  const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

  function cellText(root) {
    const editor = root.querySelector(':scope > .cell-editor');
    if (editor) return editor.dataset.exportValue ?? '';
    // This remains the saved account-projected value while the textarea is open.
    if (root.dataset.extraCol === 'Root Cause Description') {
      return root.querySelector(':scope > .root-cause-value')?.textContent.trim() || '';
    }
    const parts = [];
    const walk = node => {
      if (node.nodeType === Node.TEXT_NODE) { parts.push(node.nodeValue); return; }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      // The native select is intentionally hidden by its visible stage widget.
      if (node.matches('.sp-stage-control')) { const select=node.querySelector('select'); if(select){parts.push(select.selectedOptions[0]?.textContent||'');return;} }
      if (node !== root && (node.matches(SKIP) || !shown(node))) return;
      if(node.tagName==='BR'){parts.push(' ');return;}
      if (node.matches('.count-up-slot[aria-label]')) { parts.push(node.getAttribute('aria-label')); return; }
      if (node.tagName === 'SELECT') { parts.push(node.selectedOptions[0]?.textContent || ''); return; }
      if (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') { parts.push(node.value); return; }
      node.childNodes.forEach(walk);
    };
    walk(root);
    const text = parts.join('').replace(/\s+/g, ' ').trim();
    return text === '—' ? '' : text;
  }
  const DIGITS = /[۰-۹٠-٩]/g;
  function numeric(text) {
    const plain = text.replace(DIGITS, d => String((d.charCodeAt(0) & 0xf) % 10)).replace(/[,٬،\s]/g, '').replace(/٫/g, '.').replace(/h$/i, '');
    return plain && /^-?\d+(\.\d+)?$/.test(plain) ? Number(plain) : text;
  }

  // The story table on screen. Some layouts show several tables (the Bugs view's sections); each one after the
  // first starts with a heading row naming its section.
  function tables() {
    return [...document.querySelectorAll('#content :is(table.stories, table.story-hierarchy-table):not(.story-floating-clone)')]
      .filter(t => !t.closest('.story-floating-header, .dependency-ghosts') && !t.parentElement?.closest('table') && shown(t) && t.tHead?.rows[0]);
  }
  function sectionName(t) {
    const group = t.closest('.bug-group, section');
    const heading = group && group.querySelectorAll('table.story-hierarchy-table, table.stories').length === 1 && group.querySelector('h2, h3');
    return (heading && cellText(heading)) || t.getAttribute('aria-label') || '';
  }

  // Every predecessor / successor of rootKey, breadth first so each issue keeps its shallowest level, then laid
  // out depth first (parent row above its dependencies) for Excel's outline.
  const MAX_ROWS = 20000;
  function dependencyGraph() {
    try { if (typeof dependencyIndex === 'function') return dependencyIndex(); } catch {}
    try { if (typeof data !== 'undefined' && typeof PIPlannerStoryHierarchy !== 'undefined') return PIPlannerStoryHierarchy.graph([...(data.dependencies || []), ...(data.stories || [])]); } catch {}
    return null;
  }
  const serviceText = value => typeof serviceName === 'function' ? serviceName(value) : String(value ?? '').replace(/\s*\([A-Za-z][A-Za-z0-9_]*-\d+\)/g, '').trim();
  function dependencyCell(id, record, entry) {
    const value = field => { let v = record?.[field]; if (Array.isArray(v)) v = v.join(', '); return v == null ? '' : String(v).trim(); };
    switch (id) {
      case 'issue-key': return entry.key;
      case 'summary': return value('Summary') || 'Details unavailable';
      case 'business-service': return serviceText(record?.['Business Service']);
      case 'dev-time': { const t = record?.['Dev Time']; return t == null || t === '' ? '' : numeric(String(t)); }
      case 'dev-stage': return value('Dev Stage');
      case 'status': return value('Status');
      case 'description': return value('Description');
      default: { const v = value(id); return NUMERIC.has(id) ? numeric(v) : v; }
    }
  }
  const RELATION = { predecessor: 'Predecessor', successor: 'Successor' };
  const LEVEL_COLUMNS = [{ id: 'dependency-level', label: 'Level' }, { id: 'dependency-relation', label: 'Relation' }, { id: 'dependency-parent', label: 'Dependency of' }];
  function withDependencyLevels(view) {
    const graph = dependencyGraph();
    if (!graph || view.bugs) return view;
    const rows = [];
    for (const row of view.rows) {
      if (row.kind === 'dependency') continue;  // rebuilt below, every level, whether expanded on screen or not
      if (rows.length >= MAX_ROWS) throw Error('This export exceeds 20,000 rows with dependencies. Narrow the story filters and export again.');
      if (row.kind === 'group') { rows.push(row); continue; }
      const root = row.key;
      rows.push({ ...row, level: 0, cells: [0, root ? 'Story' : '', '', ...row.cells] });
      if (!root) continue;
      for (const entry of PIPlannerStoryHierarchy.dependencyTree(graph, root)) {
        if (rows.length >= MAX_ROWS) throw Error('This export exceeds 20,000 rows with dependencies. Narrow the story filters and export again.');
        const record = graph.get(entry.key);
        rows.push({ kind: 'dependency', key: entry.key, level: entry.level,
          cells: [entry.level, RELATION[entry.kind], entry.parent, ...view.columns.map(c => dependencyCell(c.id, record, entry))] });
      }
    }
    return { ...view, columns: [...LEVEL_COLUMNS, ...view.columns], rows, levels: true };
  }

  function visibleTableView() {
    const shownTables = tables();
    const head = shownTables[0]?.tHead.rows[0];
    if (!head) return null;
    const columns = [...head.cells].filter(th => shown(th) && th.dataset.col !== 'relationship')
      .map(th => ({ id: th.dataset.extraCol || th.dataset.col || '', label: th.dataset.colLabel || cellText(th) }));
    if (!columns.length) return null;
    const rows = [];
    shownTables.forEach((t, i) => {
      const name = shownTables.length > 1 ? sectionName(t) : '';
      if (i > 0 && name) rows.push({ kind: 'group', key: '', cells: [name] });
      for (const body of t.tBodies) for (const tr of body.rows) {
        if (!shown(tr)) continue;
        const cells = [...tr.cells];
        if (tr.classList.contains('group-row') || (cells.length === 1 && cells[0].colSpan > 1)) {
          if (cells[0]?.classList.contains('empty')) continue;
          const title = tr.querySelector('.group-title-text'), meta = tr.querySelector('.group-meta');
          const label = title ? [cellText(title), meta && cellText(meta)].filter(Boolean).join(' · ') : cellText(cells[0]);
          rows.push({ kind: 'group', key: '', cells: [label] });
          continue;
        }
        const byId = new Map(cells.map(c => [c.dataset.extraCol || c.dataset.col, c]));
        let kind = 'row', key = '';
        if (tr.dataset.key) { kind = 'story'; key = tr.dataset.key; }
        else if (tr.dataset.contextKey) { kind = 'context'; key = tr.dataset.contextKey; }
        else if (tr.dataset.flowPath) {
          kind = 'dependency';
          try { const path = JSON.parse(tr.dataset.flowPath); key = String(path[path.length - 1] ?? ''); } catch {}
        } else if (tr.dataset.hierarchyKey) key = tr.dataset.hierarchyKey;
        rows.push({ kind, key, cells: columns.map(c => {
          const cell = byId.get(c.id);
          if (c.id === 'issue-key') return cell?.querySelector('a.issue-link')?.dataset.issueKey || key || (cell && shown(cell) ? cellText(cell) : '');
          const text = cell && shown(cell) ? cellText(cell) : '';
          return NUMERIC.has(c.id) ? numeric(text) : text;
        }) });
      }
    });
    const title = document.querySelector('#title')?.textContent.trim() || '';
    const bugs = shownTables.some(t => t.classList.contains('bug-tree')) || (typeof bugModeActive === 'function' && !!bugModeActive());
    return withDependencyLevels({ title, bugs, columns, rows });
  }

  async function downloadVisibleTable({ team, teams, basket }) {
    const view = visibleTableView();
    let response;
    try {
      response = view || teams?.length
        ? await fetch('/api/export.xlsx', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ team, teams, basket, view }) })
        : await fetch('/api/export.xlsx?' + new URLSearchParams({ team, basket }));
    } catch { throw Error('Unable to reach the PI Planner backend. Check that the local server is running.'); }
    if (!response.ok) {
      let error = 'Excel export failed.';
      try { const j = await response.json(); error = j.message || j.error || error; } catch {}
      throw Error(error);
    }
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement('a');
    a.href = url; a.download = 'pi-planner-export.xlsx';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  window.visibleTableView = visibleTableView;
  window.downloadVisibleTable = downloadVisibleTable;
})();
