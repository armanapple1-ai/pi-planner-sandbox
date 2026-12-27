/* A small spreadsheet for one team's part of a Combiner collection.
   One active cell; arrows/Tab/Enter move, Enter/F2 or typing edits, Delete clears, Ctrl+C copies, Ctrl+V pastes
   a block copied from Excel (adding rows as needed). Each row saves on its own with its version number. */
(function (root) {
  'use strict';
  const Core = root.CombinerCore;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const TYPE_MARK = { text: 'Aa', number: '#', email: '@', dropdown: '▾', multi: '☰' };
  const PASTE_CONFIRM = 200;

  function mount(host, options) {
    const { columns, api, editable = true, onStatus = () => {}, onChange = () => {} } = options;
    let rows = options.rows.map(r => ({ ...r, cells: { ...r.cells }, errors: { ...(r.errors || {}) } }));
    let active = { r: 0, c: 0 }, editor = null;
    const queue = new Map(); // row id -> {cells, running, conflict}

    host.innerHTML = `<div class="cg-toolbar">${editable ? '<button type="button" class="cg-add">+ Add row</button><button type="button" class="cg-delete">Delete row</button>' : ''}
      <span class="cg-invalid" aria-live="polite"></span><span class="cg-hint">${editable ? '' : 'Read only.'}</span></div>
      <div class="cg-scroll" tabindex="0" role="grid" aria-label="Team rows"><table class="cg-table"></table></div>
      <div class="cg-undo" hidden></div>`;
    const scroll = host.querySelector('.cg-scroll'), table = host.querySelector('.cg-table');

    function cellError(row, column) { return row.errors?.[column.id] || null; }
    function invalidCount() { return rows.reduce((n, r) => n + Object.keys(r.errors || {}).length, 0); }

    function render() {
      // A save finishing while someone types elsewhere must not throw their editor away; redraw when they finish.
      if (editor) return;
      table.innerHTML = `<thead><tr><th class="cg-num" scope="col">#</th>${columns.map(c =>
        `<th scope="col" title="${esc(describe(c))}"><span class="cg-type">${TYPE_MARK[c.type]}</span>${esc(c.name)}${c.required ? '<b class="cg-req" aria-label="required">*</b>' : ''}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((row, r) => `<tr data-r="${r}" class="${queue.get(row.id)?.conflict ? 'cg-conflict-row' : ''}"><th class="cg-num" scope="row">${r + 1}</th>${columns.map((column, c) => {
          const error = cellError(row, column), value = row.cells[column.id] ?? '';
          return `<td role="gridcell" data-r="${r}" data-c="${c}" dir="auto" class="${error ? 'cg-bad' : ''}${active.r === r && active.c === c ? ' cg-active' : ''}"${error ? ` title="${esc(error)}"` : ''}>${column.type === 'multi' && value ? value.split(', ').map(v => `<span class="cg-chip">${esc(v)}</span>`).join('') : esc(value)}</td>`;
        }).join('')}</tr>${conflictBar(row, r)}`).join('')}
        ${rows.length ? '' : `<tr><td class="cg-empty" colspan="${columns.length + 1}">No rows yet. ${editable ? 'Add a row, or select this table and paste rows copied from Excel.' : ''}</td></tr>`}</tbody>`;
      const bad = invalidCount();
      host.querySelector('.cg-invalid').textContent = bad ? `${bad} invalid cell${bad === 1 ? '' : 's'}` : '';
      host.querySelector('.cg-invalid').classList.toggle('has-errors', bad > 0);
      onChange(rows);
    }

    function conflictBar(row, r) {
      const entry = queue.get(row.id);
      if (!entry?.conflict) return '';
      return `<tr class="cg-conflict"><td colspan="${columns.length + 1}">${esc(entry.conflict.message)}
        <button type="button" data-keep="${row.id}">Keep theirs</button><button type="button" data-reapply="${row.id}">Reapply mine</button></td></tr>`;
    }

    function describe(column) {
      const parts = [column.type];
      if (column.options?.length) parts.push('options: ' + column.options.join(', '));
      if (column.min != null) parts.push('min ' + column.min);
      if (column.max != null) parts.push('max ' + column.max);
      if (column.unique) parts.push('unique');
      if (column.required) parts.push('required');
      return parts.join(' · ');
    }

    function cellNode(r, c) { return table.querySelector(`td[data-r="${r}"][data-c="${c}"]`); }

    function select(r, c, keepFocus = true) {
      if (!rows.length) return;
      r = Math.max(0, Math.min(rows.length - 1, r)); c = Math.max(0, Math.min(columns.length - 1, c));
      cellNode(active.r, active.c)?.classList.remove('cg-active');
      active = { r, c };
      const node = cellNode(r, c);
      node?.classList.add('cg-active');
      node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (keepFocus && !editor) scroll.focus({ preventScroll: true });
    }

    // ------------------------------------------------------------ saving
    function setLocal(row, cells) {
      for (const [id, value] of Object.entries(cells)) {
        const column = columns.find(c => c.id === id);
        if (!column) continue;
        const [stored, error] = Core.normalize(column, value);
        row.cells[id] = stored;
        if (error) row.errors[id] = error; else delete row.errors[id];
      }
    }

    function change(row, cells) {
      setLocal(row, cells);
      const entry = queue.get(row.id) || { cells: {}, running: false, conflict: null };
      Object.assign(entry.cells, cells);
      queue.set(row.id, entry);
      render(); select(active.r, active.c, false);
      flush(row.id);
    }

    async function flush(id) {
      const entry = queue.get(id);
      if (!entry || entry.running || entry.conflict || !Object.keys(entry.cells).length) return;
      const row = rows.find(r => r.id === id);
      if (!row) { queue.delete(id); return; }
      const cells = entry.cells; entry.cells = {}; entry.running = true;
      onStatus('saving');
      try {
        const saved = await api.update(id, cells, row.version);
        replace(saved);
        entry.running = false;
        if (Object.keys(entry.cells).length) return flush(id);
        queue.delete(id);
        onStatus(busy() ? 'saving' : 'saved');
      } catch (error) {
        entry.running = false;
        if (error.status === 409 && error.current) {
          entry.cells = { ...cells, ...entry.cells };
          entry.conflict = { message: error.message, current: error.current };
          onStatus('conflict', error.message);
        } else if (error.status === 404) {
          rows = rows.filter(r => r.id !== id); queue.delete(id);
          onStatus('error', error.message);
        } else {
          entry.cells = { ...cells, ...entry.cells };
          onStatus('error', error.message);
        }
        render(); select(active.r, active.c, false);
      }
    }

    function busy() { return [...queue.values()].some(e => e.running || Object.keys(e.cells).length); }

    function replace(saved) {
      const index = rows.findIndex(r => r.id === saved.id);
      if (index < 0) return;
      const pending = queue.get(saved.id)?.cells || {};
      rows[index] = { ...saved, cells: { ...saved.cells }, errors: { ...saved.errors } };
      setLocal(rows[index], pending); // keep edits made while this save was running
      render(); select(active.r, active.c, false);
    }

    function resolve(id, keepMine) {
      const entry = queue.get(id);
      if (!entry?.conflict) return;
      const current = entry.conflict.current, mine = entry.cells;
      entry.conflict = null;
      const index = rows.findIndex(r => r.id === id);
      rows[index] = { ...current, cells: { ...current.cells }, errors: { ...(current.errors || {}) } };
      if (keepMine) { entry.cells = mine; setLocal(rows[index], mine); render(); flush(id); }
      else { queue.delete(id); render(); onStatus(busy() ? 'saving' : 'saved'); }
    }

    async function addRows(list) {
      onStatus('saving');
      try {
        const created = await api.add(list);
        rows.push(...created.map(r => ({ ...r, cells: { ...r.cells }, errors: { ...r.errors } })));
        render(); onStatus(busy() ? 'saving' : 'saved');
        return created;
      } catch (error) { onStatus('error', error.message); return []; }
    }

    async function deleteRow() {
      const row = rows[active.r];
      if (!row) return;
      onStatus('saving');
      try {
        await api.remove(row.id);
        rows = rows.filter(r => r !== row); queue.delete(row.id);
        render(); select(active.r, active.c);
        onStatus('saved');
        const undo = host.querySelector('.cg-undo');
        undo.innerHTML = `Row ${active.r + 1} deleted. <button type="button">Undo</button>`;
        undo.hidden = false;
        clearTimeout(undo.timer);
        undo.timer = setTimeout(() => { undo.hidden = true; }, 5000);
        undo.querySelector('button').onclick = async () => { undo.hidden = true; await addRows([{ cells: row.cells }]); };
      } catch (error) { onStatus('error', error.message); }
    }

    // ------------------------------------------------------------ editing
    function startEdit(initial) {
      if (!editable || !rows.length || editor) return;
      const row = rows[active.r], column = columns[active.c], node = cellNode(active.r, active.c);
      if (!row || !column || !node) return;
      const value = row.cells[column.id] ?? '';
      if (column.type === 'dropdown') {
        node.innerHTML = `<select class="cg-editor" aria-label="${esc(column.name)}"><option value=""></option>${column.options.map(o => `<option${o === value ? ' selected' : ''}>${esc(o)}</option>`).join('')}${value && !column.options.includes(value) ? `<option selected>${esc(value)}</option>` : ''}</select>`;
      } else if (column.type === 'multi' && column.options.length) {
        const chosen = new Set(Core.splitValues(value).map(Core.fold));
        node.innerHTML = `<div class="cg-editor cg-multi" tabindex="-1" role="group" aria-label="${esc(column.name)}">${column.options.map(o =>
          `<label><input type="checkbox" value="${esc(o)}"${chosen.has(Core.fold(o)) ? ' checked' : ''}> ${esc(o)}</label>`).join('')}<button type="button" class="cg-done">Done</button></div>`;
      } else {
        node.innerHTML = `<input class="cg-editor" dir="auto" aria-label="${esc(column.name)}" maxlength="2000" ${column.type === 'number' ? 'inputmode="decimal"' : column.type === 'email' ? 'type="email"' : ''}>`;
        node.querySelector('input').value = initial ?? value;
      }
      editor = { node, row, column, original: value };
      const field = node.querySelector('.cg-editor');
      if (field.matches('.cg-multi')) {
        field.querySelector('input')?.focus();
        field.querySelector('.cg-done').onclick = () => commit(0, 1);
      } else {
        field.focus();
        if (initial == null && field.select) field.select();
        if (field.tagName === 'SELECT') field.addEventListener('change', () => commit(0, 0));
      }
      field.addEventListener('keydown', editorKeys);
      field.addEventListener('focusout', event => { if (editor && !node.contains(event.relatedTarget)) commit(0, 0, false); });
    }

    function editorValue() {
      const field = editor.node.querySelector('.cg-editor');
      if (field.matches('.cg-multi')) return [...field.querySelectorAll('input:checked')].map(i => i.value).join(', ');
      return field.value;
    }

    function commit(dr, dc, refocus = true) {
      if (!editor) return;
      const { row, column, original } = editor, value = editorValue();
      editor = null;
      if (value !== original) change(row, { [column.id]: value });
      else { render(); }
      select(active.r + dr, active.c + dc, refocus);
    }

    function cancel() { editor = null; render(); select(active.r, active.c); }

    function editorKeys(event) {
      if (event.key === 'Escape') { event.preventDefault(); cancel(); }
      else if (event.key === 'Enter' && !event.target.matches('.cg-multi input[type=checkbox]')) { event.preventDefault(); commit(event.shiftKey ? -1 : 1, 0); }
      else if (event.key === 'Tab') { event.preventDefault(); commit(0, event.shiftKey ? -1 : 1); }
      event.stopPropagation();
    }

    // ------------------------------------------------------------ keyboard, mouse, clipboard
    scroll.addEventListener('keydown', event => {
      if (editor || event.target !== scroll) return;
      const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
      const rtl = getComputedStyle(scroll).direction === 'rtl';
      if (moves[event.key]) {
        event.preventDefault();
        let [dr, dc] = moves[event.key]; if (rtl) dc = -dc;
        return select(active.r + dr, active.c + dc);
      }
      if (event.key === 'Tab' && rows.length) {
        const next = active.c + (event.shiftKey ? -1 : 1);
        if (next >= 0 && next < columns.length) { event.preventDefault(); select(active.r, next); }
        return;
      }
      if (event.key === 'Home') { event.preventDefault(); return select(event.ctrlKey ? 0 : active.r, 0); }
      if (event.key === 'End') { event.preventDefault(); return select(event.ctrlKey ? rows.length - 1 : active.r, columns.length - 1); }
      if (!editable) return;
      if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); return startEdit(); }
      if ((event.key === 'Delete' || event.key === 'Backspace') && rows[active.r]) {
        event.preventDefault();
        return change(rows[active.r], { [columns[active.c].id]: '' });
      }
      const typed = columns[active.c] && (['text', 'number', 'email'].includes(columns[active.c].type) || (columns[active.c].type === 'multi' && !columns[active.c].options.length));
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && typed) {
        event.preventDefault(); startEdit(event.key);
      }
    });
    table.addEventListener('mousedown', event => {
      const td = event.target.closest('td[data-r]');
      if (!td || editor?.node === td) return;
      if (editor) commit(0, 0, false);
      select(Number(td.dataset.r), Number(td.dataset.c));
      event.preventDefault();
    });
    table.addEventListener('dblclick', event => { if (event.target.closest('td[data-r]')) startEdit(); });
    table.addEventListener('click', event => {
      const keep = event.target.closest('[data-keep]'), again = event.target.closest('[data-reapply]');
      if (keep) resolve(Number(keep.dataset.keep), false);
      if (again) resolve(Number(again.dataset.reapply), true);
    });
    scroll.addEventListener('copy', event => {
      if (editor || !rows[active.r]) return;
      event.preventDefault();
      event.clipboardData.setData('text/plain', rows[active.r].cells[columns[active.c].id] ?? '');
    });
    scroll.addEventListener('paste', event => {
      if (editor || !editable) return;
      event.preventDefault();
      paste(event.clipboardData.getData('text/plain'));
    });
    if (editable) {
      host.querySelector('.cg-add').onclick = async () => {
        const created = await addRows([{ cells: {} }]);
        if (created.length) { select(rows.length - 1, 0); startEdit(); }
      };
      host.querySelector('.cg-delete').onclick = deleteRow;
    }

    async function paste(text) {
      const block = Core.parseClipboard(text).map(line => line.slice(0, columns.length - (rows.length ? active.c : 0)));
      if (!block.length || !block.some(line => line.some(v => v.trim()))) return;
      const startC = rows.length ? active.c : 0, startR = rows.length ? active.r : 0;
      const size = block.reduce((n, line) => n + line.length, 0);
      if (size > PASTE_CONFIRM && !(await (root.PIPlannerDialog ? root.PIPlannerDialog.ask({ title: `Paste ${block.length} rows?`, body: `${size} cells are pasted, starting at the selected cell.`, confirmLabel: 'Paste' }) : confirm(`Paste ${block.length} rows (${size} cells)?`)))) return;
      const fresh = [];
      block.forEach((line, i) => {
        const cells = Object.fromEntries(line.map((value, j) => [columns[startC + j].id, value]));
        const row = rows[startR + i];
        if (row) change(row, cells); else fresh.push({ cells });
      });
      if (fresh.length) await addRows(fresh);
      select(startR, startC);
    }

    render();
    if (rows.length) select(0, 0, false);
    return {
      get rows() { return rows; },
      busy,
      paste,
      focus: () => scroll.focus(),
      columns
    };
  }

  const api = { mount };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CombinerGrid = api;
})(typeof window !== 'undefined' ? window : globalThis);
