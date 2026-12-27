/* Batch issue creator tab: one Change (existing or new) and its child Stories, created in Jira
 * with Parent-Child links and Story-to-Story links (see batch_create.py).
 * The draft lives in this module (and localStorage), so switching tabs keeps it. Nothing reaches
 * Jira until Review and create is confirmed. A run's progress is saved on the server; retry only
 * does what is missing.
 */
(() => {
  'use strict';
  // In-app confirmation (ux-dialog.js) where it is loaded; the browser's confirm() otherwise (and in Node tests).
  // Undo instead of "Are you sure?" for the on-screen draft (ux-refresh.js toasts).
  const undoToast = (title, undo) => window.PIPlannerUX?.toast?.(title, { tone: 'info', duration: 8000, id: 'batch-undo', action: { label: 'Undo', run: undo } });
  const confirmThen = (o, yes) => window.PIPlannerDialog ? window.PIPlannerDialog.ask(o).then(ok => { if (ok) yes(); }) : (confirm([o.title, o.body, ...(o.items || [])].filter(Boolean).join('\n\n')) ? yes() : undefined);
  const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
  const CMDB_TEXT = /^(.*?)\s*\(([A-Za-z][A-Za-z0-9_]*-\d+)\)\s*$/;
  // Storage names keep the pre-rename "Story Planner" spelling so saved drafts survive.
  const DRAFT_STORE = 'storyPlanner.batchDraft' + (window.PIPlannerSandbox ? '.sandbox' : '');
  const COL_STORE = 'storyPlanner.batchStoryCols' + (window.PIPlannerSandbox ? '.sandbox' : '');
  const DEFAULT_STORY_COLS = ['Summary', 'Description', 'Business Service', 'Dev Time', 'Candidate', 'Reporter', 'Links'];
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const lower = v => String(v ?? '').trim().toLowerCase();
  const isPersianText = v => (String(v ?? '').match(/[\u0600-\u06FF]/g) || []).length > (String(v ?? '').match(/[A-Za-z]/g) || []).length;
  const textDir = v => isPersianText(v) ? 'rtl' : 'ltr';
  const CHANGE_LABELS = ['Summary', 'Customer', 'Business Service', 'Assignee', 'Primary Customer', 'Change Type'];
  const KNOWN_BUCKET = { Customer: 'Customer', 'Business Service': 'Change Business Service' };

  // ---- Pure helpers (tested in tests/batch-creator.test.cjs) ----------------------------------

  function newId() {
    try { if (crypto?.randomUUID) return 'b-' + crypto.randomUUID(); } catch {}
    return 'b-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function blankStory(row, service = null) {
    return { row, fields: { Summary: '', Description: '', 'Business Service': service, 'Dev Time': '', Candidate: false, Reporter: null }, links: [] };
  }
  function newDraft() {
    return { id: newId(), nextRow: 2,
      change: { mode: 'new', key: '', fields: { Summary: '', Customer: null, 'Business Service': null,
        Assignee: { name: 'APM', displayName: 'APM' }, 'Primary Customer': null, 'Change Type': null }, defaultsApplied: false },
      stories: [blankStory(1)] };
  }
  function cmdbText(value) {
    if (!value) return '';
    if (value.text !== undefined) return value.text;
    return value.label && value.label !== value.key ? `${value.label} (${value.key})` : value.key;
  }
  /** A CMDB value from typed text: 'Customer Accounts', 'Customer Accounts (ASSET-1001)' or 'ASSET-1001'. Unknown text stays {text}. */
  function resolveCmdb(text, known = []) {
    const t = String(text ?? '').trim();
    if (!t) return null;
    const m = CMDB_TEXT.exec(t);
    if (m) {
      const key = m[2].toUpperCase();
      return known.find(o => o.key === key) || { label: m[1].trim() || key, key };
    }
    if (KEY_RE.test(t)) return known.find(o => o.key === t.toUpperCase()) || { label: t.toUpperCase(), key: t.toUpperCase() };
    const same = [...new Map(known.filter(o => lower(o.label) === lower(t)).map(o => [o.key, o])).values()];
    if (same.length === 1) return same[0];
    return { text: t, error: same.length > 1 ? `More than one “${t}” is known. Pick the one with the right CMDB key.` : `“${t}” isn’t in the known list. Pick one, or type its CMDB key.` };
  }
  function userText(value) {
    if (!value) return '';
    if (value.text !== undefined) return value.text;
    return value.displayName && value.displayName !== value.name ? `${value.displayName} (${value.name})` : value.name;
  }
  function resolveUser(text, known = new Map()) {
    const t = String(text ?? '').trim();
    if (!t) return null;
    const m = /\(([^()]+)\)\s*$/.exec(t);
    if (m) return { name: m[1].trim(), displayName: t.replace(/\s*\([^()]*\)\s*$/, '') || m[1].trim() };
    const byName = [...known].find(([name, display]) => lower(display) === lower(t) || lower(name) === lower(t));
    return byName ? { name: byName[0], displayName: byName[1] } : { name: t, displayName: t };
  }
  function wordings(linkTypes = []) {
    const all = [];
    linkTypes.forEach(t => [t.outward, t.inward].forEach(w => {
      if (w && !all.some(x => x.typeId === t.id && lower(x.wording) === lower(w))) all.push({ typeId: t.id, typeName: t.name, wording: w });
    }));
    const counts = all.reduce((m, x) => m.set(lower(x.wording), (m.get(lower(x.wording)) || 0) + 1), new Map());
    return all.map(x => ({ ...x, label: counts.get(lower(x.wording)) > 1 ? `${x.wording} · ${x.typeName}` : x.wording }));
  }
  /** 'is blocked by #1; relates to DEV-101' → [{typeId, wording, target}], plus problems. */
  function parseLinks(text, linkTypes = []) {
    const links = [], problems = [];
    const choices = wordings(linkTypes);
    String(text ?? '').split(/[;\n]+/).map(s => s.trim()).filter(Boolean).forEach(part => {
      const m = /^(.*?)\s+(#\d+|[A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(part);
      if (!m) { problems.push(`“${part}” needs a wording and a target, like “is blocked by #1”.`); return; }
      const found = choices.filter(c => lower(c.wording) === lower(m[1]));
      if (!found.length) { problems.push(`“${m[1]}” isn’t a link wording in Jira.`); return; }
      links.push({ typeId: found[0].typeId, wording: found[0].wording, target: m[2].toUpperCase() });
    });
    return { links, problems };
  }
  function pickOption(options = [], text) {
    return options.find(o => lower(o.label) === lower(text)) || null;
  }
  function applyDefaults(draft, options) {
    const f = draft.change.fields, d = options.defaults || {};
    if (draft.change.defaultsApplied) return draft;
    if (!f.Customer && d.Customer) {
      const known = options.known?.Customer || [];
      f.Customer = known.find(o => lower(o.label) === lower(d.Customer)) || known.find(o => lower(o.label).startsWith(lower(d.Customer))) || null;
    }
    ['Primary Customer', 'Change Type'].forEach(label => {
      if (!f[label] && d[label]) f[label] = pickOption(options.change?.fields?.[label]?.options, d[label]);
    });
    if (!f.Assignee && d.Assignee) f.Assignee = { name: d.Assignee, displayName: d.Assignee };
    draft.change.defaultsApplied = true;
    return draft;
  }
  /** Rows from the Excel template → a draft and the problems to show. */
  function draftFromRows(rows, options) {
    const notes = [], draft = newDraft(), known = options?.known || {};
    draft.stories = [];
    const changes = rows.filter(r => lower(r.Type) === 'change');
    const stories = rows.filter(r => lower(r.Type) === 'story' && ['Summary', 'Description', 'Business Service', 'Reporter', 'Links'].some(c => String(r[c] || '').trim()));
    rows.filter(r => !['change', 'story'].includes(lower(r.Type)) && Object.values(r).some(v => String(v || '').trim()))
      .forEach(r => notes.push(`A row has Type “${r.Type || ''}”. Use Change or Story.`));
    if (changes.length !== 1) notes.push(changes.length ? 'The file has more than one Change row; the first one is used.' : 'The file has no Change row. Fill in the Change on screen.');
    const c = changes[0];
    if (c) {
      if (String(c['Change Key'] || '').trim()) {
        draft.change.mode = 'existing';
        draft.change.key = String(c['Change Key']).trim().toUpperCase();
      } else {
        const f = draft.change.fields;
        f.Summary = String(c.Summary || '').trim();
        f.Customer = resolveCmdb(c.Customer || options?.defaults?.Customer, known.Customer);
        f['Business Service'] = resolveCmdb(c['Business Service'], known['Change Business Service']);
        f.Assignee = String(c.Assignee || '').trim() ? { name: String(c.Assignee).trim(), displayName: String(c.Assignee).trim() } : f.Assignee;
        ['Primary Customer', 'Change Type'].forEach(label => {
          const text = String(c[label] || '').trim() || options?.defaults?.[label] || '';
          f[label] = pickOption(options?.change?.fields?.[label]?.options, text);
          if (text && !f[label]) notes.push(`Change: “${text}” isn’t a ${label} choice in Jira.`);
        });
        ['Customer', 'Business Service'].forEach(label => { if (f[label]?.error) notes.push(`Change: ${f[label].error}`); });
      }
      draft.change.defaultsApplied = true;
    }
    const used = new Set();
    stories.forEach(r => {
      let row = /^\d{1,4}$/.test(String(r.Row || '').trim()) ? Number(r.Row) : 0;
      if (!row || used.has(row)) {
        if (row) notes.push(`Row ${row} appears more than once; the later one got a new number.`);
        row = Math.max(0, ...used, ...stories.map(s => Number(s.Row) || 0)) + 1;
      }
      used.add(row);
      const serviceText = String(r['Business Service'] || '').trim();
      const service = serviceText ? resolveCmdb(serviceText, [...(known['Story Business Service'] || []), ...(known['Change Business Service'] || [])]) : null;
      if (service?.error) notes.push(`Story #${row}: ${service.error}`);
      const parsed = parseLinks(r.Links, options?.linkTypes);
      parsed.problems.forEach(p => notes.push(`Story #${row} links: ${p}`));
      const reporter = String(r.Reporter || '').trim();
      const hours = String(r['Dev Time'] || '').trim();
      if (hours && !(Number(hours) >= 0)) notes.push(`Story #${row}: Dev Time “${hours}” should be a number of hours.`);
      const candidateText = lower(r.Candidate);
      const candidate = ['yes', 'y', 'true', '1', 'بله'].includes(candidateText);
      if (candidateText && !candidate && !['no', 'n', 'false', '0', 'خیر'].includes(candidateText)) notes.push(`Story #${row}: Candidate “${r.Candidate}” should be Yes or No; it was set to No.`);
      draft.stories.push({ row, fields: { Summary: String(r.Summary || '').trim(), Description: String(r.Description || '').trim(),
        'Business Service': service, 'Dev Time': hours, Candidate: candidate,
        Reporter: reporter ? { name: reporter, displayName: reporter } : null }, links: parsed.links });
    });
    if (!draft.stories.length) { notes.push('The file has no Story rows.'); draft.stories.push(blankStory(1)); }
    const changeService = draft.change.mode === 'new' ? draft.change.fields['Business Service'] : null;
    if (changeService && changeService.text === undefined) draft.stories.forEach(s => { s.fields['Business Service'] ||= changeService; });
    draft.stories.sort((a, b) => a.row - b.row);
    draft.nextRow = Math.max(...draft.stories.map(s => s.row)) + 1;
    return { draft, notes };
  }
  function draftFromRecord(record) {
    const draft = newDraft();
    draft.id = record.id;
    draft.change = { mode: record.change.mode, key: record.change.key || '', fields: { ...draft.change.fields, ...(record.change.fields || {}) }, defaultsApplied: true };
    draft.stories = record.stories.map(s => ({ row: s.row, fields: { ...s.fields }, links: s.links.map(({ typeId, wording, target }) => ({ typeId, wording, target })) }));
    draft.nextRow = Math.max(0, ...draft.stories.map(s => s.row)) + 1;
    return draft;
  }
  const linkId = (row, l) => `${row}|${l.typeId}|${lower(l.wording)}|${l.target}`;
  /** Problems that stop Review and create; each has a message and, where possible, the input it's about. */
  function validateDraft(draft, options, lookup, record) {
    const problems = [], add = (message, field) => problems.push({ message, field });
    const created = row => record?.stories.find(s => s.row === row && (s.key || s.state === 'uncertain'));
    const changeDone = record && ['created', 'existing'].includes(record.change.state);
    if (!changeDone) {
      if (draft.change.mode === 'existing') {
        if (!KEY_RE.test(draft.change.key)) add('Change: enter an existing Change key like CHG-1001.', 'change-key');
        else if (lookup?.key !== draft.change.key || lookup.state !== 'ok') add('Change: look up the Change key first.', 'change-key');
      } else {
        (options?.change?.problems || []).forEach(p => add(p));
        CHANGE_LABELS.forEach(label => {
          const v = draft.change.fields[label];
          const kind = options?.change?.fields?.[label]?.kind;
          if (!options?.change?.fields?.[label]) return;
          if (kind === 'text' ? !String(v || '').trim() : !v || v.text !== undefined) add(`Change: ${v?.error || `choose a ${label}.`}`, `change|${label}`);
        });
      }
    }
    (options?.story?.problems || []).forEach(p => add(p));
    if (!draft.stories.length) add('Add at least one Story.');
    const rows = new Set(draft.stories.map(s => s.row));
    draft.stories.forEach(s => {
      if (created(s.row)) return;
      if (!String(s.fields.Summary || '').trim()) add(`Story #${s.row}: enter a Summary.`, `story|${s.row}|Summary`);
      else if (String(s.fields.Summary).length > 255) add(`Story #${s.row}: Summary must be 255 characters or fewer.`, `story|${s.row}|Summary`);
      const desc = String(s.fields.Description || '');
      if (options?.story?.fields?.Description?.required && !desc.trim()) add(`Story #${s.row}: enter a Description.`, `story|${s.row}|Description`);
      else if (desc.length > 32767) add(`Story #${s.row}: Description must be 32,767 characters or fewer.`, `story|${s.row}|Description`);
      const service = s.fields['Business Service'];
      if (!service || service.text !== undefined) add(`Story #${s.row}: ${service?.error || 'choose a Business Service.'}`, `story|${s.row}|Business Service`);
      if (s.fields.Reporter?.text !== undefined) add(`Story #${s.row}: choose a Reporter from the list.`, `story|${s.row}|Reporter`);
      const hours = String(s.fields['Dev Time'] ?? '').trim();
      if (hours && !(Number(hours) >= 0 && Number(hours) <= 1000000)) add(`Story #${s.row}: Dev Time must be a number of hours.`, `story|${s.row}|Dev Time`);
    });
    draft.stories.forEach(s => s.links.forEach(l => {
      const n = /^#(\d+)$/.exec(l.target);
      if (n && !rows.has(Number(n[1]))) add(`Story #${s.row}: link “${l.wording} ${l.target}” points to a row that isn’t there.`);
      else if (n && Number(n[1]) === s.row) add(`Story #${s.row}: a Story can’t link to itself.`);
      else if (!n && !KEY_RE.test(l.target)) add(`Story #${s.row}: “${l.target}” isn’t a row like #2 or an issue key.`);
    }));
    return problems;
  }
  function planFromDraft(draft) {
    return { id: draft.id,
      change: draft.change.mode === 'existing' ? { mode: 'existing', key: draft.change.key } : { mode: 'new', fields: { ...draft.change.fields } },
      stories: draft.stories.map(s => ({ row: s.row, fields: { ...s.fields }, links: s.links.map(({ typeId, wording, target }) => ({ typeId, wording, target })) })) };
  }
  /** What a confirmed run would still do, for the review dialog. */
  function pendingWork(draft, record) {
    const done = row => record?.stories.find(s => s.row === row && (s.key || s.state === 'uncertain'));
    const linkDone = (row, l) => record?.stories.find(s => s.row === row)?.links.some(x => linkId(row, x) === linkId(row, l) && x.state === 'verified');
    const changeDone = record && ['created', 'existing'].includes(record.change.state);
    const extras = (record?.stories || []).filter(s => s.key && ['pending', 'failed'].includes(s.extra?.state)).length;
    return { newChange: draft.change.mode === 'new' && !changeDone, extras,
      stories: draft.stories.filter(s => !done(s.row)).length, createdStories: draft.stories.filter(s => done(s.row)).length,
      parentLinks: draft.stories.filter(s => record?.stories.find(x => x.row === s.row)?.parent?.state !== 'verified').length,
      links: draft.stories.reduce((n, s) => n + s.links.filter(l => !linkDone(s.row, l)).length, 0) };
  }

  const hoursOf = v => (v === null || v === undefined || String(v).trim() === '' || !(Number(v) >= 0)) ? null : Number(v);
  const hoursText = n => n === null ? '' : `${+n.toFixed(2)} h`;
  const serviceLabel = v => (v && v.text === undefined ? v.label || v.key : '') || '';
  /** Rows for the Outlook table: the Change first, then each created Story. */
  function emailRows(record) {
    const c = record?.change;
    if (!c?.key) return [];
    const created = record.stories.filter(s => s.key);
    const hours = created.map(s => hoursOf(s.fields['Dev Time'])).filter(n => n !== null);
    return [{ key: c.key, summary: c.summary || c.fields?.Summary || '', service: serviceLabel(c.fields?.['Business Service'] || c.businessService),
      candidate: '', devTime: hours.length ? hours.reduce((a, n) => a + n, 0) : null, change: true },
      ...created.map(s => ({ key: s.key, summary: s.fields.Summary || '', service: serviceLabel(s.fields['Business Service']),
        candidate: s.fields.Candidate ? 'Yes' : 'No', devTime: hoursOf(s.fields['Dev Time']), change: false }))];
  }
  /** The same table as HTML with inline styles (Outlook keeps them on paste) and as tab-separated text. */
  function emailTable(record) {
    const rows = emailRows(record);
    const heads = ['Issue Key', 'Summary', 'Business Service', 'Candidate', 'Dev Time'];
    const cell = 'border:1px solid #9FB3CC;padding:6px 8px;vertical-align:top;';
    const rtl = text => /[\u0600-\u06FF]/.test(text);
    const th = (h, i) => `<th style="${cell}background:#183B65;color:#FFFFFF;font-weight:bold;text-align:${i === 4 ? 'right' : i === 3 ? 'center' : 'left'};">${escHtml(h)}</th>`;
    const tr = r => `<tr style="${r.change ? 'background:#E8EEF7;font-weight:bold;' : ''}">`
      + `<td style="${cell}white-space:nowrap;${r.change ? '' : 'padding-left:18px;'}">${r.change ? '' : '└ '}<a href="${JIRA_BASE}/browse/${encodeURIComponent(r.key)}" style="color:#0B5CAD;">${escHtml(r.key)}</a></td>`
      + `<td style="${cell}${rtl(r.summary) ? 'text-align:right;' : ''}" dir="${rtl(r.summary) ? 'rtl' : 'ltr'}">${escHtml(r.summary)}</td>`
      + `<td style="${cell}">${escHtml(r.service)}</td><td style="${cell}text-align:center;">${escHtml(r.candidate)}</td>`
      + `<td style="${cell}text-align:right;white-space:nowrap;">${escHtml(hoursText(r.devTime))}</td></tr>`;
    const html = `<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:11pt;color:#222222;">`
      + `<tr>${heads.map(th).join('')}</tr>${rows.map(tr).join('')}</table>`;
    const text = [heads, ...rows.map(r => [r.key, r.summary, r.service, r.candidate, hoursText(r.devTime)])].map(line => line.join('\t')).join('\r\n');
    return { rows, html, text };
  }

  // ---- State ------------------------------------------------------------------------------------

  function normalizeColOrder(order) {
    const valid = new Set(DEFAULT_STORY_COLS), seen = new Set(), out = [];
    if (Array.isArray(order)) {
      for (const id of order) if (valid.has(id) && !seen.has(id)) { seen.add(id); out.push(id); }
    }
    for (const id of DEFAULT_STORY_COLS) if (!seen.has(id)) out.push(id);
    return out;
  }
  function reorderCols(order, from, to, after) {
    const list = normalizeColOrder(order);
    if (!from || !to || from === to || !list.includes(from) || !list.includes(to)) return list;
    const next = list.filter(id => id !== from);
    next.splice(next.indexOf(to) + (after ? 1 : 0), 0, from);
    return next;
  }
  function loadColOrder() {
    try { return normalizeColOrder(JSON.parse(localStorage.getItem(COL_STORE) || 'null')); }
    catch { return [...DEFAULT_STORY_COLS]; }
  }
  function saveColOrder() {
    try { localStorage.setItem(COL_STORE, JSON.stringify(state.colOrder)); } catch {}
  }

  const state = { host: null, draft: null, options: null, optionsError: '', optionsLoading: false,
    colOrder: [], dragCol: null,
    record: null, recordChecked: false, running: false, lookup: null, notes: [], problems: [], linkEditor: null, users: new Map(), poll: 0, userTimer: 0 };
  state.colOrder = loadColOrder();
  function loadDraft() {
    try { const saved = JSON.parse(localStorage.getItem(DRAFT_STORE) || 'null'); if (saved?.id && Array.isArray(saved.stories)) return saved; } catch {}
    return null;
  }
  function saveDraft() {
    try { localStorage.setItem(DRAFT_STORE, JSON.stringify(state.draft)); } catch {}
  }
  state.draft = loadDraft() || newDraft();
  const connected = () => !!window.PIPlannerSandbox || (typeof jiraInfo !== 'undefined' && !!jiraInfo);
  const recordStory = row => state.record?.stories.find(s => s.row === row);
  const locked = row => { const s = recordStory(row); return !!(s && (s.key || s.state === 'uncertain')); };
  const changeLocked = () => !!state.record && ['created', 'existing', 'uncertain'].includes(state.record.change.state);
  const known = bucket => state.options?.known?.[bucket] || [];
  const draftHasContent = () => state.draft.change.fields.Summary || state.draft.change.key || state.draft.stories.some(s => s.fields.Summary || s.fields.Description || s.links.length);

  // ---- Rendering --------------------------------------------------------------------------------

  function statusBadge(item, fallback = '') {
    if (!item) return fallback;
    const map = { created: ['ok', 'Created'], existing: ['ok', 'Existing'], verified: ['ok', 'Linked'], failed: ['bad', 'Failed'],
      uncertain: ['warn', 'Check Jira'], waiting: ['wait', 'Waiting'], pending: ['wait', 'Not yet'] };
    const [tone, text] = map[item.state] || ['wait', item.state];
    return `<span class="bic-status is-${tone}" title="${escHtml(item.error || text)}">${escHtml(text)}</span>`;
  }
  function datalists() {
    return ['Customer', 'Change Business Service', 'Story Business Service'].map(bucket =>
      `<datalist id="bic-dl-${bucket.replace(/\s+/g, '-').toLowerCase()}">${known(bucket).map(o => `<option value="${escHtml(cmdbText(o))}">`).join('')}</datalist>`).join('')
      + `<datalist id="bic-dl-users">${[...state.users].map(([name, display]) => `<option value="${escHtml(userText({ name, displayName: display }))}">`).join('')}</datalist>`
      + `<datalist id="bic-dl-rows">${state.draft.stories.map(s => `<option value="#${s.row}">${escHtml(s.fields.Summary || '')}</option>`).join('')}</datalist>`;
  }
  const invalid = field => state.problems.some(p => p.field === field) ? 'aria-invalid="true"' : '';
  function fieldInput(scope, label, value, kind, disabled, extra = '') {
    const bind = `${scope}|${label}`, dis = disabled ? 'disabled' : '';
    if (kind === 'text') return `<input data-bind="${escHtml(bind)}" dir="auto" maxlength="255" value="${escHtml(value || '')}" ${dis} ${invalid(bind)} ${extra}>`;
    if (kind === 'longtext') {
      const rtl = isPersianText(value);
      return `<textarea data-bind="${escHtml(bind)}" class="bic-desc-input" rows="2" maxlength="32767" dir="${textDir(value)}"${rtl ? ' lang="fa"' : ''} ${dis} ${invalid(bind)} ${extra}>${escHtml(value || '')}</textarea>`;
    }
    if (kind === 'number') return `<input data-bind="${escHtml(bind)}" type="number" min="0" max="1000000" step="0.5" inputmode="decimal" value="${escHtml(value ?? '')}" ${dis} ${invalid(bind)} ${extra}>`;
    if (kind === 'check') return `<input data-bind="${escHtml(bind)}" type="checkbox" ${value ? 'checked' : ''} ${dis} ${extra}>`;
    if (kind === 'user') return `<input data-bind="${escHtml(bind)}" data-kind="user" list="bic-dl-users" dir="auto" value="${escHtml(userText(value))}" ${dis} ${invalid(bind)} autocomplete="off" ${extra}>`;
    const bucket = scope === 'change' ? KNOWN_BUCKET[label] : 'Story Business Service';
    return `<input data-bind="${escHtml(bind)}" data-kind="cmdb" data-bucket="${escHtml(bucket)}" list="bic-dl-${bucket.replace(/\s+/g, '-').toLowerCase()}" dir="auto" value="${escHtml(cmdbText(value))}" ${dis} ${invalid(bind)} autocomplete="off" ${extra}>`;
  }
  function changeSection() {
    const c = state.draft.change, rc = state.record?.change, lockedChange = changeLocked() || state.running;
    const head = `<div class="bic-section-head"><h2>Change</h2>${rc ? statusBadge(rc) : ''}${rc?.key ? jiraLink(rc.key) : ''}</div>`;
    if (c.mode === 'existing') {
      const l = state.lookup?.key === c.key ? state.lookup : null;
      return `<section class="panel bic-change">${head}<div class="bic-lookup"><label><span>Change key</span><input data-bind="change-key" value="${escHtml(c.key)}" placeholder="CHG-1001" dir="ltr" autocomplete="off" ${lockedChange ? 'disabled' : ''} ${invalid('change-key')}></label>
        <button type="button" data-act="lookup" ${lockedChange || !connected() ? 'disabled' : ''}>Look up</button></div>
        <div class="bic-lookup-result" role="status">${l?.state === 'loading' ? '<span class="muted">Looking up in Jira…</span>'
          : l?.state === 'ok' ? `<span class="bic-found">${spIcon('check', { size: 'sm' })}${jiraLink(l.result.key)} <span dir="auto">${escHtml(l.result.summary)}</span>${l.result.businessService ? ` · Business Service: ${escHtml(l.result.businessService.label)}` : ''}</span>`
          : l?.state === 'error' ? `<span class="bic-error">${escHtml(l.error)}</span>` : rc?.summary ? `<span dir="auto">${escHtml(rc.summary)}</span>` : '<span class="muted">Type the key, then Look up. Its summary appears here.</span>'}</div>
        ${rc?.error ? `<p class="bic-error">${escHtml(rc.error)}</p>` : ''}</section>`;
    }
    const fields = state.options?.change?.fields || {};
    const control = label => {
      const info = fields[label];
      if (!info) return '';
      if (info.kind === 'option') return `<fieldset class="bic-radios" ${invalid(`change|${label}`)}><legend>${escHtml(label)} <span class="bic-req">*</span></legend>${info.options.map(o =>
        `<label><input type="radio" name="bic-${escHtml(label)}" data-bind="change|${escHtml(label)}" value="${escHtml(o.id)}" ${c.fields[label]?.id === o.id ? 'checked' : ''} ${lockedChange ? 'disabled' : ''}>${escHtml(o.label)}</label>`).join('')}</fieldset>`;
      return `<label class="${label === 'Summary' ? 'bic-wide' : ''}"><span>${escHtml(label)} <span class="bic-req">*</span></span>${fieldInput('change', label, c.fields[label], info.kind, lockedChange, label === 'Summary' ? 'placeholder="Change summary"' : '')}${c.fields[label]?.error ? `<small class="bic-error">${escHtml(c.fields[label].error)}</small>` : ''}</label>`;
    };
    return `<section class="panel bic-change">${head}${!state.options ? `<p class="muted">${state.optionsLoading ? 'Loading Jira’s Change create screen…' : 'Connect Jira to load the Change fields.'}</p>`
      : `<div class="bic-grid">${CHANGE_LABELS.map(control).join('')}</div>`}${rc?.error ? `<p class="bic-error">${escHtml(rc.error)}</p>` : ''}${rc?.state === 'uncertain' ? uncertainControls('change') : ''}</section>`;
  }
  function uncertainControls(target) {
    const project = target === 'change' ? 'CHG' : 'DEV';
    const jql = `project = ${project} AND reporter = currentUser() AND created >= -1d ORDER BY created DESC`;
    return `<div class="bic-uncertain" data-target="${escHtml(target)}"><span>Jira may have created this. <a href="${JIRA_BASE}/issues/?jql=${encodeURIComponent(jql)}" target="_blank" rel="noopener noreferrer">Find it in Jira</a>, then:</span>
      <input data-uncertain-key placeholder="${project}-123456" dir="ltr" aria-label="Key Jira created"><button type="button" data-act="resolve-key" data-needs="publish">Use this key</button><button type="button" data-act="resolve-none" data-needs="publish">It wasn’t created</button></div>`;
  }
  function linkChips(s) {
    const rs = recordStory(s.row);
    return s.links.map((l, i) => {
      const rl = rs?.links.find(x => linkId(s.row, x) === linkId(s.row, l));
      const fixed = rl && ['created', 'verified'].includes(rl.state);
      const target = /^#\d+$/.test(l.target) && rl?.targetKey ? `${l.target} · ${rl.targetKey}` : l.target;
      return `<span class="bic-chip ${rl ? 'is-' + rl.state : ''}" title="${escHtml(rl?.error || '')}">${escHtml(l.wording)} <strong dir="ltr">${escHtml(target)}</strong>${rl && rl.state !== 'pending' ? statusBadge(rl) : ''}${fixed || state.running ? '' : `<button type="button" class="bic-chip-x" data-act="unlink" data-row="${s.row}" data-index="${i}" aria-label="Remove link ${escHtml(l.wording)} ${escHtml(l.target)}">×</button>`}</span>`;
    }).join('');
  }
  const shown = label => !state.options || !!state.options.story?.fields?.[label];
  const visibleStoryCols = () => state.colOrder.filter(id => id === 'Summary' || id === 'Business Service' || id === 'Links' || shown(id));
  const storyRowSpan = () => 1 + visibleStoryCols().length;
  function linkEditorRow(s) {
    const choices = wordings(state.options?.linkTypes || []);
    return `<tr class="bic-link-editor"><td></td><td colspan="${storyRowSpan()}"><div class="bic-link-form"><span>Story #${s.row}</span>
      <select data-link-wording aria-label="Link wording">${choices.map(c => `<option value="${escHtml(c.typeId + '|' + c.wording)}">${escHtml(c.label)}</option>`).join('')}</select>
      <input data-link-target list="bic-dl-rows" placeholder="#2 or DEV-101" dir="ltr" aria-label="Link target" autocomplete="off">
      <button type="button" class="primary" data-act="link-add" data-row="${s.row}" ${choices.length ? '' : 'disabled'}>Add link</button><button type="button" data-act="link-cancel">Cancel</button>
      <small class="bic-error" data-link-error role="alert"></small></div></td></tr>`;
  }
  function storyColHeader(id) {
    const labels = {
      Summary: 'Summary <span class="bic-req">*</span>',
      Description: `Description${state.options?.story?.fields?.Description?.required ? ' <span class="bic-req">*</span>' : ''}`,
      'Business Service': 'Business Service <span class="bic-req">*</span>',
      'Dev Time': 'Dev Time (h)',
      Candidate: 'Candidate',
      Reporter: 'Reporter <span class="bic-req">*</span>',
      Links: 'Links'
    };
    return `<th data-bic-col="${escHtml(id)}" draggable="true" class="bic-col-draggable${id === 'Candidate' ? ' bic-candidate' : ''}" title="Drag to reorder column"><span class="bic-col-grip" aria-hidden="true">⋮⋮</span>${labels[id] || escHtml(id)}</th>`;
  }
  function storyColCell(id, s, fixed) {
    if (id === 'Summary') return `<td class="bic-summary">${fieldInput(`story|${s.row}`, 'Summary', s.fields.Summary, 'text', fixed, 'placeholder="Story summary"')}</td>`;
    if (id === 'Description') return `<td class="bic-desc">${fieldInput(`story|${s.row}`, 'Description', s.fields.Description, 'longtext', fixed, `aria-label="Description for story #${s.row}" placeholder="Story description (optional)"`)}</td>`;
    if (id === 'Business Service') return `<td class="bic-service">${fieldInput(`story|${s.row}`, 'Business Service', s.fields['Business Service'], 'cmdb', fixed)}${s.fields['Business Service']?.error ? `<small class="bic-error">${escHtml(s.fields['Business Service'].error)}</small>` : ''}</td>`;
    if (id === 'Dev Time') return `<td class="bic-hours">${fieldInput(`story|${s.row}`, 'Dev Time', s.fields['Dev Time'], 'number', fixed, `aria-label="Dev Time in hours for story #${s.row}" placeholder="h"`)}</td>`;
    if (id === 'Candidate') return `<td class="bic-candidate">${fieldInput(`story|${s.row}`, 'Candidate', s.fields.Candidate, 'check', fixed, `aria-label="Story #${s.row} is a candidate"`)}</td>`;
    if (id === 'Reporter') return `<td class="bic-reporter">${fieldInput(`story|${s.row}`, 'Reporter', s.fields.Reporter, 'user', fixed, `placeholder="${escHtml(state.options?.user?.displayName || 'You')}"`)}</td>`;
    return `<td class="bic-links">${linkChips(s)}${state.running || !state.options ? '' : `<button type="button" class="bic-add-link" data-act="link-open" data-row="${s.row}">＋ Link</button>`}</td>`;
  }
  function storyRows() {
    const cols = visibleStoryCols(), span = 1 + cols.length;
    return state.draft.stories.map(s => {
      const rs = recordStory(s.row), fixed = locked(s.row) || state.running;
      const parent = rs?.key ? `<small class="bic-parent" title="${escHtml(rs.parent?.error || '')}">Parent link ${statusBadge(rs.parent)}</small>` : '';
      return `<tr class="bic-story ${rs ? 'is-' + rs.state : ''}" data-row="${s.row}"><td class="bic-num">#${s.row}</td>
        ${cols.map(id => storyColCell(id, s, fixed)).join('')}
        <td class="bic-row-status">${rs?.key ? jiraLink(rs.key) : ''}${statusBadge(rs)}${parent}${fixed ? '' : `<button type="button" class="bic-remove" data-act="remove" data-row="${s.row}" aria-label="Remove story #${s.row}">×</button>`}</td></tr>
        ${rs?.error ? `<tr class="bic-row-error"><td></td><td colspan="${span}"><span class="bic-error">${escHtml(rs.error)}</span></td></tr>` : ''}
        ${rs?.extra?.state === 'failed' ? `<tr class="bic-row-error"><td></td><td colspan="${span}"><span class="bic-error">${escHtml(rs.extra.error)}</span></td></tr>` : ''}
        ${rs?.state === 'uncertain' ? `<tr class="bic-row-error"><td></td><td colspan="${span}">${uncertainControls(s.row)}</td></tr>` : ''}
        ${state.linkEditor === s.row ? linkEditorRow(s) : ''}`;
    }).join('');
  }
  function storiesSection() {
    const open = state.draft.stories.filter(s => !locked(s.row)), cols = visibleStoryCols();
    const allCandidates = open.length && open.every(s => s.fields.Candidate);
    const reordered = JSON.stringify(state.colOrder) !== JSON.stringify(DEFAULT_STORY_COLS);
    const resetCols = reordered ? '<button type="button" class="bic-reset-cols" data-act="reset-cols">Reset columns</button>' : '';
    const markAll = shown('Candidate') && open.length && !state.running
      ? `<button type="button" class="bic-mark-all" data-act="candidate-all" aria-pressed="${allCandidates ? 'true' : 'false'}">${allCandidates ? 'Clear all Candidates' : '✓ Mark all as Candidate'}</button>` : '';
    return `<section class="panel bic-stories"><div class="bic-section-head"><h2>Child stories</h2><span class="muted">${state.draft.stories.length} ${state.draft.stories.length === 1 ? 'story' : 'stories'} · created in ${escHtml(state.options?.projects?.story || 'DEV')} and linked to the Change as its children</span><span class="bic-toolbar-gap"></span>${resetCols}${markAll}</div>
      <div class="table-scroll"><table class="bic-table"><thead><tr><th>#</th>${cols.map(storyColHeader).join('')}<th>Jira</th></tr></thead>
      <tbody>${storyRows()}</tbody></table></div>
      ${state.running ? '' : '<button type="button" class="bic-add-story" data-act="add">＋ Add story</button>'}</section>`;
  }
  function resultPanel() {
    const r = state.record;
    if (!r) return '';
    const keys = [r.change.key, ...r.stories.map(s => s.key)].filter(Boolean);
    const table = emailTable(r);
    const tone = r.status === 'done' ? 'is-success' : r.status === 'running' ? 'is-info' : 'is-warning';
    return `<section class="panel bic-result ${tone}" aria-live="polite"><div class="bic-section-head"><h2>${r.status === 'done' ? 'Created in Jira' : r.status === 'running' || state.running ? 'Creating in Jira…' : 'Batch needs attention'}</h2>
      ${keys.length ? `<span class="bic-toolbar-gap"></span><button type="button" class="primary" data-act="copy-table">Copy table for Outlook</button><button type="button" data-act="copy">Copy keys</button>` : ''}</div>
      ${r.message ? `<p>${escHtml(r.message)}</p>` : ''}
      ${table.rows.length ? `<div class="bic-email">${table.html}</div>` : ''}</section>`;
  }
  function actions() {
    const r = state.record, work = pendingWork(state.draft, r);
    const count = work.stories + work.links + work.extras + (work.newChange ? 1 : 0);
    const nothingLeft = r && r.status === 'done' && !count;
    const problems = state.problems.length ? `<div class="bic-problems" role="alert"><strong>Fix these before creating</strong><ul>${state.problems.map(p => `<li>${escHtml(p.message)}</li>`).join('')}</ul></div>` : '';
    return `${problems}<div class="bic-actions">${r ? `<button type="button" data-act="new-batch" ${state.running ? 'disabled' : ''}>Start a new batch</button>` : `<button type="button" data-act="clear" ${state.running ? 'disabled' : ''}>Clear</button>`}
      ${nothingLeft ? '' : `<button type="button" class="primary" data-act="review" data-needs="publish" ${state.running || !connected() ? 'disabled' : ''}>${state.running ? 'Creating…' : r ? `${r.status === 'done' ? 'Create the new items' : 'Retry what’s missing'} (${count})` : 'Review and create'}</button>`}</div>`;
  }
  function toolbar() {
    const c = state.draft.change, fixed = changeLocked() || state.running || !!state.record;
    return `<div class="bic-toolbar"><div class="segmented bic-mode" role="group" aria-label="Change">${[['existing', 'Use existing Change'], ['new', 'Create new Change']].map(([mode, label]) =>
      `<button type="button" data-mode="${mode}" class="${c.mode === mode ? 'on' : ''}" aria-pressed="${c.mode === mode}" ${fixed ? 'disabled' : ''}>${label}</button>`).join('')}</div>
      <span class="bic-toolbar-gap"></span>
      <a class="bic-button" href="/api/jira/batch/template.xlsx" download>↓ Download template</a>
      <button type="button" data-act="import" data-needs="edit" ${state.running || state.record ? 'disabled' : ''}>↑ Import Excel</button><input type="file" accept=".xlsx,.csv" data-import-file hidden></div>`;
  }
  function notices() {
    const parts = [];
    if (!connected()) parts.push(`<div class="bic-notice is-warning"><span>Connect Jira to load the create screens and create issues. Your draft is kept.</span><button type="button" data-act="connect">Connect Jira</button></div>`);
    if (state.optionsError) parts.push(`<div class="bic-notice is-warning"><span>${escHtml(state.optionsError)}</span><button type="button" data-act="reload-options">Try again</button></div>`);
    const blocking = [...(state.options?.change?.problems || []), ...(state.options?.story?.problems || [])];
    if (blocking.length) parts.push(`<div class="bic-notice is-warning"><span>${blocking.map(escHtml).join('<br>')}</span></div>`);
    if (state.options?.warnings?.length) parts.push(`<div class="bic-notice"><span>${state.options.warnings.map(escHtml).join('<br>')}</span></div>`);
    if (state.notes.length) parts.push(`<div class="bic-notice is-warning"><span><strong>Imported with ${state.notes.length} thing${state.notes.length === 1 ? '' : 's'} to check</strong><br>${state.notes.map(escHtml).join('<br>')}</span><button type="button" data-act="dismiss-notes" aria-label="Dismiss">×</button></div>`);
    return parts.join('');
  }
  function paint() {
    const host = state.host;
    if (!host || !host.isConnected) return;
    const active = document.activeElement, bind = active?.dataset?.bind, caret = bind && active.selectionStart != null ? [active.selectionStart, active.selectionEnd] : null;
    host.innerHTML = `<div class="bic">${datalists()}${toolbar()}${notices()}${changeSection()}${storiesSection()}${actions()}${resultPanel()}</div>`;
    if (bind) {
      const again = [...host.querySelectorAll('[data-bind]')].find(el => el.dataset.bind === bind && el.type !== 'radio');
      if (again) { again.focus(); if (caret) try { again.setSelectionRange(...caret); } catch {} }
    }
  }

  // ---- Events -----------------------------------------------------------------------------------

  function setField(bind, el) {
    if (bind === 'change-key') { state.draft.change.key = el.value.trim().toUpperCase(); return; }
    const [scope, a, b] = bind.split('|');
    const target = scope === 'change' ? state.draft.change.fields : state.draft.stories.find(s => s.row === Number(a))?.fields;
    const label = scope === 'change' ? a : b;
    if (!target) return;
    if (el.type === 'checkbox') target[label] = el.checked;
    else if (el.type === 'radio') target[label] = (state.options?.change?.fields?.[label]?.options || []).find(o => o.id === el.value) || null;
    else if (el.dataset.kind === 'cmdb') target[label] = resolveCmdb(el.value, known(el.dataset.bucket));
    else if (el.dataset.kind === 'user') target[label] = resolveUser(el.value, state.users);
    else target[label] = el.value;
    if (scope === 'change' && label === 'Business Service') fillStoryServices(target[label]);
  }
  function fillStoryServices(service) {
    if (!service || service.text !== undefined) return;
    state.draft.stories.forEach(s => { if (!s.fields['Business Service'] && !locked(s.row)) s.fields['Business Service'] = service; });
  }
  function changeService() {
    const c = state.draft.change;
    if (c.mode === 'existing') return state.lookup?.key === c.key && state.lookup.state === 'ok' ? state.lookup.result.businessService : null;
    const v = c.fields['Business Service'];
    return v && v.text === undefined ? v : null;
  }
  function onInput(e) {
    const el = e.target, bind = el.dataset?.bind;
    if (!bind) return;
    setField(bind, el);
    if (el.classList.contains('bic-desc-input')) {
      const rtl = isPersianText(el.value);
      el.dir = rtl ? 'rtl' : 'ltr';
      if (rtl) el.lang = 'fa'; else el.removeAttribute('lang');
    }
    if (state.problems.length) state.problems = state.problems.filter(p => p.field !== bind);
    el.removeAttribute('aria-invalid');
    saveDraft();
    if (el.dataset.kind === 'user' && e.type === 'input') searchUsers(el);
  }
  function onChange(e) {
    const el = e.target;
    if (el.matches?.('[data-import-file]')) return importFile(el);
    if (!el.dataset?.bind) return;
    onInput(e);
    if (el.dataset.kind === 'cmdb' || el.dataset.kind === 'user' || el.type === 'radio' || el.type === 'checkbox') paint();
  }
  function searchUsers(input) {
    clearTimeout(state.userTimer);
    const q = input.value.replace(/\s*\(.*$/, '').trim();
    if (q.length < 2 || !connected()) return;
    state.userTimer = setTimeout(async () => {
      try {
        const { users } = await api('/api/jira/users', { query: q });
        users.forEach(u => state.users.set(u.name, u.displayName));
        const list = state.host?.querySelector('#bic-dl-users');
        if (list) list.innerHTML = [...state.users].map(([name, display]) => `<option value="${escHtml(userText({ name, displayName: display }))}">`).join('');
      } catch {}
    }, 250);
  }
  async function onClick(e) {
    const mode = e.target.closest('[data-mode]');
    if (mode && !mode.disabled) { state.draft.change.mode = mode.dataset.mode; state.problems = []; saveDraft(); return paint(); }
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act, row = Number(btn.dataset.row);
    if (act === 'add') {
      const n = state.draft.nextRow++;
      state.draft.stories.push(blankStory(n, changeService()));
      saveDraft(); paint();
      [...state.host.querySelectorAll('[data-bind]')].find(el => el.dataset.bind === `story|${n}|Summary`)?.focus();
    } else if (act === 'remove') {
      const before = JSON.parse(JSON.stringify(state.draft)), removed = state.draft.stories.find(s => s.row === row);
      state.draft.stories = state.draft.stories.filter(s => s.row !== row);
      let dropped = 0;
      state.draft.stories.forEach(s => { const before = s.links.length; s.links = s.links.filter(l => l.target !== `#${row}`); dropped += before - s.links.length; });
      if (dropped) message(`Removed story #${row} and ${dropped} link${dropped === 1 ? '' : 's'} to it.`);
      if (!state.draft.stories.length) state.draft.stories.push(blankStory(state.draft.nextRow++, changeService()));
      saveDraft(); paint();
      const after = JSON.stringify(state.draft);
      if (removed && (removed.fields.Summary || removed.fields.Description || removed.links.length)) undoToast(`Removed story #${row}`, () => {
        if (JSON.stringify(state.draft) !== after) return; // the draft changed since; don't overwrite it
        state.draft = before; saveDraft(); paint();
      });
    } else if (act === 'link-open') { state.linkEditor = row; paint(); state.host.querySelector('[data-link-target]')?.focus(); }
    else if (act === 'link-cancel') { state.linkEditor = null; paint(); }
    else if (act === 'link-add') addLink(row);
    else if (act === 'unlink') { const s = state.draft.stories.find(x => x.row === row); s?.links.splice(Number(btn.dataset.index), 1); saveDraft(); paint(); }
    else if (act === 'lookup') lookupChange();
    else if (act === 'review') review();
    else if (act === 'clear') {
      const hadContent = draftHasContent();
      if (hadContent && !window.PIPlannerUX?.toast && !confirm('Clear the Change and all Story rows?')) return;
      const saved = { draft: state.draft, lookup: state.lookup, problems: state.problems, notes: state.notes };
      state.draft = newDraft(); state.lookup = null; state.problems = []; state.notes = [];
      if (state.options) applyDefaults(state.draft, state.options);
      saveDraft(); paint();
      const cleared = state.draft;
      if (hadContent) undoToast('Cleared the Change and Story rows', () => {
        if (state.draft !== cleared || state.record) return; // something new was typed or a batch started meanwhile
        Object.assign(state, saved); saveDraft(); paint();
      });
    } else if (act === 'new-batch') newBatch();
    else if (act === 'import') state.host.querySelector('[data-import-file]').click();
    else if (act === 'dismiss-notes') { state.notes = []; paint(); }
    else if (act === 'connect') { if (typeof jiraLogin === 'function') jiraLogin('Batch Issue Creator'); }
    else if (act === 'reload-options') loadOptions(true);
    else if (act === 'copy') copyKeys();
    else if (act === 'copy-table') copyTable();
    else if (act === 'candidate-all') {
      const open = state.draft.stories.filter(s => !locked(s.row)), on = !open.every(s => s.fields.Candidate);
      open.forEach(s => { s.fields.Candidate = on; });
      saveDraft(); paint();
    } else if (act === 'reset-cols') {
      state.colOrder = [...DEFAULT_STORY_COLS];
      saveColOrder(); paint();
    }
    else if (act === 'resolve-key' || act === 'resolve-none') resolveUncertain(btn, act === 'resolve-none');
  }
  function onKeydown(e) {
    if (e.key === 'Enter' && e.target.dataset?.bind === 'change-key') { e.preventDefault(); onInput(e); lookupChange(); }
    if (e.key === 'Enter' && e.target.matches?.('[data-link-target]')) { e.preventDefault(); addLink(state.linkEditor); }
    if (e.key === 'Escape' && state.linkEditor != null && e.target.closest?.('.bic-link-editor')) { state.linkEditor = null; paint(); }
  }
  function addLink(row) {
    const form = state.host.querySelector('.bic-link-editor');
    const [typeId, ...rest] = form.querySelector('[data-link-wording]').value.split('|');
    const wording = rest.join('|'), target = form.querySelector('[data-link-target]').value.trim().toUpperCase();
    const error = form.querySelector('[data-link-error]');
    const story = state.draft.stories.find(s => s.row === row);
    const n = /^#(\d+)$/.exec(target);
    if (n ? !state.draft.stories.some(s => s.row === Number(n[1])) : !KEY_RE.test(target)) { error.textContent = 'Pick a row like #2, or type an issue key like DEV-101.'; return; }
    if (n && Number(n[1]) === row) { error.textContent = 'A story can’t link to itself.'; return; }
    const link = { typeId, wording, target };
    if (!story.links.some(l => linkId(row, l) === linkId(row, link))) story.links.push(link);
    state.linkEditor = null; saveDraft(); paint();
  }

  // ---- Jira calls -------------------------------------------------------------------------------

  async function loadOptions(refresh = false) {
    if (!connected() || state.optionsLoading) return;
    state.optionsLoading = true; state.optionsError = ''; paint();
    try {
      state.options = await api('/api/jira/batch/options', refresh ? { refresh: true } : {});
      state.users.set(state.options.user.name, state.options.user.displayName);
      if (state.draft.change.fields.Assignee?.name) state.users.set(state.draft.change.fields.Assignee.name, state.draft.change.fields.Assignee.displayName);
      applyDefaults(state.draft, state.options);
      fillStoryServices(changeService());
      saveDraft();
    } catch (error) { state.optionsError = 'Could not load Jira’s create screens. ' + error.message; }
    finally { state.optionsLoading = false; paint(); }
  }
  async function lookupChange() {
    const key = state.draft.change.key;
    if (!KEY_RE.test(key)) { state.lookup = { key, state: 'error', error: 'Enter a Change key like CHG-1001.' }; return paint(); }
    state.lookup = { key, state: 'loading' }; paint();
    try {
      const result = await api('/api/jira/batch/change', { key });
      if (state.draft.change.key !== key) return;
      state.lookup = { key, state: 'ok', result };
      state.problems = state.problems.filter(p => p.field !== 'change-key');
      fillStoryServices(result.businessService); saveDraft();
    } catch (error) { if (state.draft.change.key === key) state.lookup = { key, state: 'error', error: error.message }; }
    paint();
  }
  function review() {
    state.problems = validateDraft(state.draft, state.options, state.lookup, state.record);
    if (state.problems.length) { paint(); state.host.querySelector('.bic-problems')?.scrollIntoView({ block: 'nearest' }); return; }
    const work = pendingWork(state.draft, state.record), c = state.draft.change;
    const changeLine = state.record?.change?.key ? `${escHtml(state.record.change.key)} (already ${state.record.change.state === 'existing' ? 'in Jira' : 'created'})`
      : c.mode === 'existing' ? `Existing ${escHtml(c.key)} · <span dir="auto">${escHtml(state.lookup?.result?.summary || '')}</span>` : `New Change · <span dir="auto">${escHtml(c.fields.Summary)}</span>`;
    const items = [work.newChange ? '1 new Change' : '', work.stories ? `${work.stories} Stor${work.stories === 1 ? 'y' : 'ies'}` : '',
      work.parentLinks ? `${work.parentLinks} parent link${work.parentLinks === 1 ? '' : 's'}` : '', work.links ? `${work.links} story link${work.links === 1 ? '' : 's'}` : ''].filter(Boolean);
    modal(state.record ? 'Retry what’s missing' : 'Create in Jira', `<p><strong>Change:</strong> ${changeLine}</p>
      <p>This will create <strong>${escHtml(items.join(' + ') || 'nothing new')}</strong> in Jira${work.createdStories ? `. ${work.createdStories} Stor${work.createdStories === 1 ? 'y is' : 'ies are'} already created and stay as they are` : ''}.</p>`,
      async () => { run(); }, state.record ? 'Retry' : 'Create in Jira');
  }
  async function run() {
    if (state.running) return;
    state.running = true; state.problems = []; paint();
    const id = state.draft.id;
    clearInterval(state.poll);
    state.poll = setInterval(async () => {
      try { const { batch } = await api('/api/issue-batches?id=' + encodeURIComponent(id)); if (batch && state.running) { state.record = batch; paint(); } } catch {}
    }, 1500);
    try {
      const { batch } = await api('/api/jira/batch/run', { batch: planFromDraft(state.draft) });
      state.record = batch;
      message(batch.message);
    } catch (error) {
      message((error.code === 'BATCH_INVALID' ? '' : 'Batch creation stopped. ') + error.message);
      try { const { batch } = await api('/api/issue-batches?id=' + encodeURIComponent(id)); if (batch) state.record = batch; } catch {}
    } finally {
      clearInterval(state.poll); state.running = false; paint();
    }
  }
  async function resolveUncertain(btn, notCreated) {
    const box = btn.closest('.bic-uncertain'), raw = box.dataset.target, target = raw === 'change' ? 'change' : Number(raw);
    const key = notCreated ? '' : box.querySelector('[data-uncertain-key]').value.trim();
    if (!notCreated && !KEY_RE.test(key)) { message('Type the issue key Jira created, like DEV-101.'); return; }
    try { const { batch } = await api('/api/jira/batch/resolve', { id: state.draft.id, target, key }); state.record = batch; message(batch.message); }
    catch (error) { message(error.message); }
    paint();
  }
  function newBatch() {
    if (state.record && state.record.status !== 'done') {
      confirmThen({ title: 'Start a new batch?', body: 'This one still has items that weren’t created. What’s already in Jira stays there.', confirmLabel: 'Start new batch', tone: 'warning' }, startNewBatch);
      return;
    }
    return startNewBatch();
  }
  async function startNewBatch() {
    try { await api('/api/issue-batches/close', { id: state.draft.id }); } catch (error) { message(error.message); return; }
    state.record = null; state.draft = newDraft(); state.lookup = null; state.problems = []; state.notes = [];
    if (state.options) applyDefaults(state.draft, state.options);
    saveDraft(); paint();
  }
  async function copyTable() {
    const { html, text } = emailTable(state.record);
    const done = 'Table copied. Paste it into your Outlook email with Ctrl+V.';
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
      message(done);
    } catch {
      // Older browsers: copy a selection of the rendered table instead.
      const holder = document.createElement('div');
      holder.contentEditable = 'true';
      holder.style.cssText = 'position:fixed;left:-9999px;top:0;';
      holder.innerHTML = html;
      document.body.append(holder);
      const range = document.createRange(), selection = getSelection();
      range.selectNodeContents(holder); selection.removeAllRanges(); selection.addRange(range);
      let ok = false;
      try { ok = document.execCommand('copy'); } catch {}
      selection.removeAllRanges(); holder.remove();
      message(ok ? done : 'Couldn’t copy automatically. Select the table on the page and copy it.');
    }
  }
  async function copyKeys() {
    const r = state.record;
    const text = [r.change.key && `${r.change.key}\t${r.change.summary || r.change.fields?.Summary || ''}`,
      ...r.stories.filter(s => s.key).map(s => `${s.key}\t${s.fields.Summary}`)].filter(Boolean).join('\n');
    try { await navigator.clipboard.writeText(text); message('Issue keys copied.'); }
    catch { message('Couldn’t copy automatically. Select the keys on the page and copy them.'); }
  }
  async function importFile(input) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const type = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'xlsx';
    if (draftHasContent() && !(await (window.PIPlannerDialog ? window.PIPlannerDialog.ask({ title: 'Replace the rows on screen?', body: `The Change and Story rows on screen are replaced with the contents of ${file.name}.`, confirmLabel: 'Replace rows', tone: 'warning' }) : confirm('Replace the Change and Story rows on screen with the file’s contents?')))) return;
    try {
      const { rows } = await api('/api/issue-batches/parse', file, { 'X-File-Type': type });
      const { draft, notes } = draftFromRows(rows, state.options);
      state.draft = draft; state.notes = notes; state.problems = []; state.lookup = null;
      saveDraft(); paint();
      if (draft.change.mode === 'existing' && connected()) lookupChange();
      message(`Imported ${draft.stories.length} Stor${draft.stories.length === 1 ? 'y' : 'ies'} from ${file.name}. Nothing has been sent to Jira.`);
    } catch (error) { message('Import failed. ' + error.message); }
  }
  async function checkCurrent() {
    state.recordChecked = true;
    try {
      const { batch } = await api('/api/issue-batches/current');
      if (!batch) return;
      state.record = batch;
      if (state.draft.id !== batch.id) state.draft = draftFromRecord(batch);
      if (batch.status === 'running') waitForRun(batch.id);
      saveDraft(); paint();
    } catch {}
  }
  function waitForRun(id) {
    // Reloaded while a run was going: follow it until the server finishes.
    clearInterval(state.poll);
    state.running = true;
    state.poll = setInterval(async () => {
      try {
        const { batch } = await api('/api/issue-batches?id=' + encodeURIComponent(id));
        state.record = batch;
        if (!batch || batch.status !== 'running') { clearInterval(state.poll); state.running = false; }
        paint();
      } catch {}
    }, 2000);
  }

  function clearColMarks() {
    state.host?.querySelectorAll('.bic-table th.is-drop-before, .bic-table th.is-drop-after, .bic-table th.is-dragging')
      .forEach(th => th.classList.remove('is-drop-before', 'is-drop-after', 'is-dragging'));
  }
  function onDragStart(e) {
    const th = e.target.closest?.('th.bic-col-draggable[data-bic-col]');
    if (!th) return;
    state.dragCol = th.dataset.bicCol;
    th.classList.add('is-dragging');
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', state.dragCol); } catch {} }
  }
  function onDragOver(e) {
    if (!state.dragCol) return;
    const th = e.target.closest?.('th.bic-col-draggable[data-bic-col]');
    if (!th || th.dataset.bicCol === state.dragCol) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const r = th.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
    state.host?.querySelectorAll('.bic-table th.is-drop-before, .bic-table th.is-drop-after')
      .forEach(x => x !== th && x.classList.remove('is-drop-before', 'is-drop-after'));
    th.classList.toggle('is-drop-after', after);
    th.classList.toggle('is-drop-before', !after);
  }
  function onDragLeave(e) {
    const th = e.target.closest?.('th.bic-col-draggable[data-bic-col]');
    if (th && !th.contains(e.relatedTarget)) th.classList.remove('is-drop-before', 'is-drop-after');
  }
  function onDrop(e) {
    if (!state.dragCol) return;
    const th = e.target.closest?.('th.bic-col-draggable[data-bic-col]');
    if (!th) { clearColMarks(); state.dragCol = null; return; }
    e.preventDefault();
    const target = th.dataset.bicCol, r = th.getBoundingClientRect();
    const after = th.classList.contains('is-drop-after') || (!th.classList.contains('is-drop-before') && e.clientX > r.left + r.width / 2);
    const from = state.dragCol;
    clearColMarks(); state.dragCol = null;
    if (from && target && from !== target) {
      state.colOrder = reorderCols(state.colOrder, from, target, after);
      saveColOrder(); paint();
    }
  }
  function onDragEnd() { clearColMarks(); state.dragCol = null; }

  function mount(host) {
    if (!host) return;
    state.host = host;
    host.addEventListener('input', onInput);
    host.addEventListener('change', onChange);
    host.addEventListener('click', onClick);
    host.addEventListener('keydown', onKeydown);
    host.addEventListener('dragstart', onDragStart);
    host.addEventListener('dragover', onDragOver);
    host.addEventListener('dragleave', onDragLeave);
    host.addEventListener('drop', onDrop);
    host.addEventListener('dragend', onDragEnd);
    if (!connected()) state.options = null;  // the next Jira user gets their own screens and defaults
    paint();
    if (!state.recordChecked) checkCurrent();
    if (!state.options && connected()) loadOptions();
  }

  window.PIPlannerBatch = { mount, emailTable, blankStory, resolveCmdb, resolveUser, parseLinks, wordings, draftFromRows, draftFromRecord, validateDraft, planFromDraft, pendingWork, applyDefaults, newDraft, reorderCols, normalizeColOrder };
})();
