/* Combiner rules shared by the grid (instant marks) and the sandbox. The server (combiner_store.py) is the judge;
   these mirror it so people see problems while typing. */
(function (root) {
  'use strict';
  const SEPARATORS = /[,،؛;/]/;
  const EMAIL = /^[^@\s<>",;]+@[^@\s<>",;]+\.[^@\s<>",;]+$/;
  const DIGITS = { '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9' };
  const fold = value => String(value ?? '').trim().split(/\s+/).join(' ').toLowerCase();

  function splitValues(value) {
    const out = [], seen = new Set();
    for (let part of String(value ?? '').split(SEPARATORS)) {
      part = part.trim().split(/\s+/).join(' ');
      if (!part || ['nan', 'none'].includes(part.toLowerCase()) || seen.has(fold(part))) continue;
      seen.add(fold(part)); out.push(part);
    }
    return out;
  }

  function formatNumber(n) { return Number.isInteger(n) && Math.abs(n) < 1e15 ? String(n) : String(n); }

  /** [stored text, error or null]; invalid input is kept as typed. */
  function normalize(column, raw) {
    let value = String(raw ?? '').trim();
    if (!value) return ['', column.required ? 'Required' : null];
    if (column.type === 'number') {
      const plain = value.replace(/[۰-۹٠-٩]/g, d => DIGITS[d]).replace(/٬/g, '').replace(/٫/g, '.');
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(plain)) return [value, 'Not a number'];
      const n = Number(plain), stored = formatNumber(n);
      if (column.min != null && n < column.min) return [stored, `Smaller than ${column.min}`];
      if (column.max != null && n > column.max) return [stored, `Larger than ${column.max}`];
      return [stored, null];
    }
    if (column.type === 'email') return [value, EMAIL.test(value) ? null : 'Not an email address'];
    if (column.type === 'dropdown') {
      const found = column.options.find(o => fold(o) === fold(value));
      return found ? [found, null] : [value, 'Not in the list'];
    }
    if (column.type === 'multi') {
      let parts = splitValues(value);
      if (column.options.length) {
        const known = new Map(column.options.map(o => [fold(o), o]));
        const unknown = parts.filter(p => !known.has(fold(p)));
        parts = parts.map(p => known.get(fold(p)) || p);
        if (unknown.length) return [parts.join(', '), `Not in the list: ${unknown.join(', ')}`];
      }
      return [parts.join(', '), null];
    }
    return [value, null];
  }

  const visible = settings => settings.columns.filter(c => !c.hidden);

  function validate(settings, rows) {
    const errors = Object.fromEntries(rows.map(r => [r.id, {}]));
    for (const column of visible(settings)) {
      const seen = new Map();
      for (const row of rows) {
        const [stored, error] = normalize(column, row.cells[column.id]);
        if (error) errors[row.id][column.id] = error;
        else if (column.unique && stored) {
          const first = seen.get(fold(stored));
          if (first) {
            errors[row.id][column.id] = `Duplicate (also in ${first.team})`;
            errors[first.id][column.id] ||= `Duplicate (also in ${row.team})`;
          } else seen.set(fold(stored), row);
        }
      }
    }
    return errors;
  }

  function combine(collection, rows, filterValues, includeInvalid = true) {
    const settings = collection.settings, columns = visible(settings), errors = validate(settings, rows);
    const status = settings.statusColumn;
    const wanted = new Set((filterValues ?? settings.filterValues ?? []).map(fold));
    const kept = [], invalid = [], seen = new Set();
    let duplicates = 0;
    for (const row of rows) {
      if (!settings.teams.includes(row.team)) continue;
      if (status && wanted.size && !wanted.has(fold(row.cells[status]))) continue;
      if (Object.keys(errors[row.id]).length) {
        invalid.push({ id: row.id, team: row.team, version: row.version, cells: { ...row.cells }, errors: errors[row.id] });
        if (!includeInvalid) continue;
      }
      const key = JSON.stringify(columns.map(c => fold(row.cells[c.id])));
      if (seen.has(key)) { duplicates++; continue; }
      seen.add(key); kept.push(row);
    }
    const split = settings.splitColumn, parts = new Map();
    let unassigned = 0;
    for (const row of kept) {
      const values = split ? splitValues(row.cells[split]) : [''];
      if (!values.length) unassigned++;
      for (const value of values) {
        if (!parts.has(fold(value))) parts.set(fold(value), { name: value, rows: [] });
        parts.get(fold(value)).rows.push({ id: row.id, team: row.team, version: row.version, cells: { ...row.cells, ...(split ? { [split]: value } : {}) } });
      }
    }
    const result = [...parts.values()].sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0).map(part => {
      const counts = {};
      for (const row of part.rows) { const v = status ? row.cells[status] || '' : ''; counts[v] = (counts[v] || 0) + 1; }
      return { ...part, total: part.rows.length, counts };
    });
    return { parts: result, invalid, duplicates, unassigned, columns: columns.map(c => ({ id: c.id, name: c.name, type: c.type })) };
  }

  /** Text copied from Excel: tab-separated, rows by newline, cells with tabs/newlines/quotes wrapped in quotes. */
  function parseClipboard(text) {
    text = String(text ?? '').replace(/\r\n?/g, '\n');
    if (text.endsWith('\n')) text = text.slice(0, -1);
    const rows = [[]];
    let cell = '', i = 0, quoted = false;
    while (i < text.length) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        if (ch === '"') { quoted = false; i++; continue; }
        cell += ch; i++; continue;
      }
      if (ch === '"' && cell === '') { quoted = true; i++; continue; }
      if (ch === '\t') { rows[rows.length - 1].push(cell); cell = ''; i++; continue; }
      if (ch === '\n') { rows[rows.length - 1].push(cell); rows.push([]); cell = ''; i++; continue; }
      cell += ch; i++;
    }
    rows[rows.length - 1].push(cell);
    return rows;
  }

  const api = { fold, splitValues, normalize, validate, combine, parseClipboard, visible };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CombinerCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
