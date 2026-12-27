/* Meeting notes tab: write a meeting's notes (title, date, attendees, notes, decisions, action items, open questions)
 * and export them. Notes are private to the signed-in account, grouped by team on the server, and saved
 * while typing. The tab is laid out right to left. Export happens in the browser: Copy for Outlook (an email-ready
 * right-to-left document, plain text for other apps), PDF (the same document printed to A4), or download as Markdown
 * or text. Nothing is written to Jira.
 */
(() => {
  'use strict';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const text = v => String(v ?? '').trim();
  const icon = name => typeof spIcon === 'function' ? spIcon(name, { className: 'mn-icon' }) : '';
  const BULLET = /^(\s*)([-*•]|\d+[.)]|\[[ xX]\])\s+/;

  // ---- Pure helpers (tested in tests/meeting-notes.test.cjs) ------------------------------------

  function localDay(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
  function blank(today = localDay()) {
    return { id: '', title: '', date: today, attendees: '', notes: '', decisions: '', actions: [], questions: '' };
  }
  /** The written lines of a box, without the bullet the writer may have typed. */
  function items(value) {
    return String(value ?? '').split(/\r?\n/).map(line => line.replace(BULLET, '').trim()).filter(Boolean);
  }
  const people = value => String(value ?? '').split(/[,;\n]/).map(text).filter(Boolean);
  const actionsOf = note => (note.actions || []).filter(a => text(a.text) || text(a.owner) || a.due);
  function hasContent(note) {
    return !!(text(note.title) || text(note.attendees) || text(note.notes) || text(note.decisions) || text(note.questions) || actionsOf(note).length);
  }
  function titleOf(note) { return text(note.title) || 'Untitled meeting'; }
  function actionLine(a, owner = '@') {
    const extra = [text(a.owner) && owner + text(a.owner), a.due && `due ${a.due}`].filter(Boolean).join(', ');
    return (text(a.text) || '(no task written)') + (extra ? ` (${extra})` : '');
  }

  /** The note as Markdown; empty sections are left out. */
  function toMarkdown(note, team = '') {
    const out = [`# ${titleOf(note)}`, ''];
    if (note.date) out.push(`**Date:** ${note.date}  `);
    const teamLabel = (t) => ((typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-') + t;
  if (team) out.push(`**Team:** ${teamLabel(team)}  `);
    if (people(note.attendees).length) out.push(`**Attendees:** ${people(note.attendees).join(', ')}  `);
    if (out[out.length - 1].endsWith('  ')) out[out.length - 1] = out[out.length - 1].trimEnd();
    const section = (heading, lines) => { if (lines.length) out.push('', `## ${heading}`, '', ...lines); };
    section('Notes', String(note.notes ?? '').replace(/\s+$/, '') ? String(note.notes).replace(/\s+$/, '').split(/\r?\n/) : []);
    section('Decisions', items(note.decisions).map(x => `- ${x}`));
    section('Action items', actionsOf(note).map(a => `- [${a.done ? 'x' : ' '}] ${actionLine(a)}`));
    section('Open questions', items(note.questions).map(x => `- ${x}`));
    return out.join('\n') + '\n';
  }
  /** The note as plain text, for email bodies and chat. */
  function toText(note, team = '') {
    const title = titleOf(note), out = [title, '='.repeat(Math.min(title.length, 60))];
    if (note.date) out.push(`Date: ${note.date}`);
    if (team) out.push(`Team: ${((typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-')}${team}`);
    if (people(note.attendees).length) out.push(`Attendees: ${people(note.attendees).join(', ')}`);
    const section = (heading, lines) => { if (lines.length) out.push('', heading.toUpperCase(), ...lines); };
    section('Notes', String(note.notes ?? '').replace(/\s+$/, '') ? String(note.notes).replace(/\s+$/, '').split(/\r?\n/) : []);
    section('Decisions', items(note.decisions).map(x => `- ${x}`));
    section('Action items', actionsOf(note).map(a => `[${a.done ? 'x' : ' '}] ${actionLine(a, '')}`));
    section('Open questions', items(note.questions).map(x => `- ${x}`));
    return out.join('\n') + '\n';
  }
  // The exported document: right to left, one plain font, inline styles and tables only, because Outlook draws
  // email with Word and ignores most other CSS. The same markup is printed for PDF.
  const FONT = "Tahoma, 'Segoe UI', Arial, sans-serif";
  const INK = '#1f2937', MUTED = '#6b7280', LINE = '#e5e7eb', ACCENT = '#0a66e0', SOFT = '#f3f4f6';
  const cell = `padding:7px 10px;border-bottom:1px solid ${LINE};text-align:right;vertical-align:top;font-family:${FONT};font-size:13px;color:${INK};`;
  /** An ISO date as the tab shows it: 1405/07/30 with the Persian calendar, 2026-10-22 otherwise. */
  function dayOf(iso, calendar = 'gregorian') {
    if (!iso || calendar !== 'persian') return iso || '';
    const d = new Date(`${iso}T12:00:00`);
    if (Number.isNaN(d.getTime())) return iso;
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d).map(p => [p.type, p.value]));
    return `${parts.year.replace(/\D/g, '')}/${parts.month}/${parts.day}`;
  }
  function sectionHtml(heading, body) {
    return `<h2 style="margin:22px 0 8px;padding:0 10px 0 0;border-right:3px solid ${ACCENT};font-family:${FONT};font-size:15px;font-weight:bold;color:${INK};text-align:right;">${heading}</h2>${body}`;
  }
  function bulletsHtml(lines, ordered) {
    const tag = ordered ? 'ol' : 'ul';
    return `<${tag} dir="rtl" style="margin:0 24px 0 0;padding:0;font-family:${FONT};font-size:13px;line-height:1.7;color:${INK};text-align:right;">${lines.map(x => `<li style="margin:0 0 3px;">${x}</li>`).join('')}</${tag}>`;
  }
  /** The note as an email-ready HTML fragment: title, details table, sections, and tasks as a table. */
  function toHtml(note, team = '', calendar = 'gregorian') {
    const names = people(note.attendees).join(/[؀-ۿ]/.test(note.attendees || '') ? '، ' : ', ');
    const meta = [['Date', dayOf(note.date, calendar)], ['Team', team && (((typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-') + team)], ['Attendees', names]].filter(r => r[1]);
    let html = `<div dir="rtl" style="max-width:720px;font-family:${FONT};font-size:13px;color:${INK};text-align:right;">`
      + `<h1 style="margin:0 0 4px;font-family:${FONT};font-size:21px;font-weight:bold;color:${INK};text-align:right;">${esc(titleOf(note))}</h1>`
      + `<div style="margin:0 0 14px;font-family:${FONT};font-size:12px;color:${MUTED};">Meeting notes</div>`;
    if (meta.length) {
      html += `<table dir="rtl" role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;border-top:1px solid ${LINE};">`
        + meta.map(([k, v]) => `<tr><td style="${cell}width:110px;color:${MUTED};white-space:nowrap;">${k}</td><td style="${cell}">${esc(v)}</td></tr>`).join('') + '</table>';
    }
    const actions = actionsOf(note);
    if (actions.length) {
      const head = `padding:7px 10px;background:${SOFT};border-bottom:1px solid ${LINE};text-align:right;font-family:${FONT};font-size:12px;font-weight:bold;color:${MUTED};`;
      html += sectionHtml('Tasks', `<table dir="rtl" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;border:1px solid ${LINE};">`
        + `<tr><th style="${head}width:28px;">#</th><th style="${head}">Task</th><th style="${head}">Assigner</th><th style="${head}white-space:nowrap;">Deadline</th><th style="${head}">Status</th></tr>`
        + actions.map((a, i) => `<tr><td style="${cell}color:${MUTED};">${i + 1}</td><td style="${cell}">${esc(text(a.text) || '—')}</td><td style="${cell}">${esc(text(a.owner) || '—')}</td>`
          + `<td style="${cell}white-space:nowrap;">${esc(dayOf(a.due, calendar) || '—')}</td><td style="${cell}white-space:nowrap;color:${a.done ? '#15803d' : MUTED};">${a.done ? 'Done' : 'Open'}</td></tr>`).join('')
        + '</table>');
    }
    const notes = String(note.notes ?? '').replace(/\s+$/, '');
    if (notes) {
      // Bulleted lines become a list, other lines paragraphs.
      let body = '', run = [];
      const flush = () => { if (run.length) body += bulletsHtml(run); run = []; };
      for (const line of notes.split(/\r?\n/)) {
        if (BULLET.test(line)) run.push(esc(line.replace(BULLET, '')));
        else { flush(); if (line.trim()) body += `<p style="margin:0 0 6px;font-family:${FONT};font-size:13px;line-height:1.7;color:${INK};text-align:right;">${esc(line)}</p>`; }
      }
      flush();
      html += sectionHtml('Notes', body);
    }
    if (items(note.decisions).length) html += sectionHtml('Decisions', bulletsHtml(items(note.decisions).map(esc), true));
    if (items(note.questions).length) html += sectionHtml('Open questions', bulletsHtml(items(note.questions).map(esc)));
    return html + '</div>';
  }
  /** A whole page for printing to PDF: A4, the same document, the title as the suggested file name. */
  function toPrintDocument(note, team = '', calendar = 'gregorian') {
    return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>${esc(fileName(note, 'pdf').replace(/\.pdf$/, ''))}</title>`
      + '<style>@page{size:A4;margin:18mm 16mm}html,body{margin:0;background:#fff}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}'
      + 'table{page-break-inside:auto}tr,li,p{page-break-inside:avoid}h2{page-break-after:avoid}</style></head>'
      + `<body>${toHtml(note, team, calendar).replace('max-width:720px;', '')}</body></html>`;
  }
  /** 2026-10-22 Sprint review.md: the date first so files sort by meeting. */
  function fileName(note, ext) {
    const title = titleOf(note).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Meeting';
    return `${note.date ? note.date + ' ' : ''}${title}.${ext}`;
  }
  /** Enter inside a bulleted line: the text and caret after continuing the bullet, or ending the list when the
   * line holds only a bullet; null when the line has none (a normal Enter). */
  function continueList(value, caret) {
    const start = value.lastIndexOf('\n', caret - 1) + 1, line = value.slice(start, caret), match = line.match(BULLET);
    if (!match) return null;
    if (!line.slice(match[0].length).trim() && !value.slice(caret).match(/^[^\n]*/)[0].trim()) {
      return { value: value.slice(0, start) + value.slice(caret), caret: start };
    }
    let marker = match[2];
    if (/^\d+[.)]$/.test(marker)) marker = `${Number.parseInt(marker, 10) + 1}${marker.slice(-1)}`;
    if (/^\[[xX]\]$/.test(marker)) marker = '[ ]';
    const insert = `\n${match[1]}${marker} `;
    return { value: value.slice(0, caret) + insert + value.slice(caret), caret: caret + insert.length };
  }
  function matches(note, query) {
    const q = text(query).toLowerCase();
    if (!q) return true;
    return [note.title, note.date, note.attendees, note.notes, note.decisions, note.questions, ...(note.actions || []).map(a => `${a.text} ${a.owner}`)]
      .some(v => String(v ?? '').toLowerCase().includes(q));
  }

  // ---- Tab ------------------------------------------------------------------------------------

  const person = () => String(window.PIPlannerJira?.username || window.PIPlannerDemo?.identity?.username || '').trim().toLowerCase();
  const state = { host: null, root: null, person: '', team: '', notes: [], note: null, query: '', loading: false, error: '',
    saving: false, again: false, dirty: false, status: '', owners: [], request: 0, calendar: 'persian', pickers: [] };

  function call(url, body) {
    if (typeof api === 'function') return api(url, body);
    return fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(async r => { const j = await r.json(); if (!r.ok) throw Error(j.message || j.error || 'Request failed'); return j; });
  }
  const clone = note => JSON.parse(JSON.stringify(note));
  function destroyPickers() { state.pickers.splice(0).forEach(picker => picker.destroy()); }
  function attachDates() {
    if (state.calendar !== 'persian' || !window.PIPlannerPersianCalendar) return;
    state.root.querySelectorAll('[data-date-input]').forEach(input => {
      const note = state.note, index = rowOf(input);
      const picker = window.PIPlannerPersianCalendar.attach(input, {
        value: index < 0 ? note.date : note.actions[index].due, label: index < 0 ? 'Meeting date' : 'Deadline',
        onChange(value) {
          if (note !== state.note) return;
          if (index < 0) note.date = value; else note.actions[index].due = value;
          saveSoon();
        }
      });
      input.placeholder = index < 0 ? '' : 'No date';
      state.pickers.push(picker);
    });
  }

  function listHtml() {
    const shown = state.notes.filter(n => matches(n, state.query));
    const draft = state.note && !state.note.id ? `<li><button type="button" class="mn-pick is-active" data-open=""><strong dir="auto">${esc(titleOf(state.note))}</strong><small>Draft</small></button></li>` : '';
    const rows = shown.map(n => `<li><button type="button" class="mn-pick${state.note && state.note.id === n.id ? ' is-active' : ''}" data-open="${esc(n.id)}"><strong>${esc(titleOf(n))}</strong><small>${esc(n.date)}${actionsOf(n).length ? ` · ${actionsOf(n).filter(a => !a.done).length} open action${actionsOf(n).filter(a => !a.done).length === 1 ? '' : 's'}` : ''}</small></button></li>`).join('');
    const empty = !state.notes.length && !draft ? '<p class="mn-muted">No notes yet.</p>' : state.notes.length && !shown.length ? '<p class="mn-muted">No matches.</p>' : '';
    return `${draft || rows ? `<ul class="mn-list">${draft}${rows}</ul>` : ''}${empty}`;
  }
  function actionRow(a, i) {
    return `<tr class="mn-action${a.done ? ' is-done' : ''}" data-row="${i}">
      <td class="mn-check"><input type="checkbox" data-a="done" aria-label="Complete task ${i + 1}" ${a.done ? 'checked' : ''}></td>
      <td><input class="mn-action-text" dir="auto" data-a="text" maxlength="1000" value="${esc(a.text)}" placeholder="Add a task…" aria-label="Task ${i + 1}"></td>
      <td><input class="mn-action-owner" dir="auto" data-a="owner" maxlength="200" value="${esc(a.owner)}" placeholder="Name" aria-label="Assigner ${i + 1}" list="mn-owners"></td>
      <td><input class="mn-action-due" type="date" data-date-input data-a="due" value="${esc(a.due)}" aria-label="Deadline ${i + 1}"></td>
      <td class="mn-remove"><button type="button" class="mn-x" data-remove="${i}" aria-label="Remove task ${i + 1}" title="Remove task">${icon('close')}</button></td></tr>`;
  }
  function editorHtml() {
    const n = state.note;
    if (!n.actions?.length) n.actions = [{ text: '', owner: '', due: '', done: false }];
    const box = (field, heading) => `<label class="mn-section"><span>${heading}</span>
      <textarea data-field="${field}" dir="auto" rows="2" maxlength="${field === 'notes' ? 50000 : 20000}" placeholder="${heading}">${esc(n[field])}</textarea></label>`;
    return `<div class="mn-bar">
        <span class="mn-document-label">${icon('document')} Meeting document</span>
        <span class="mn-status" data-status aria-live="polite">${esc(state.status)}</span>
        <div class="mn-export">
          <button type="button" data-copy title="Copy the note, then paste it into a new Outlook email">${icon('mail')} Copy for Outlook</button>
          <button type="button" data-pdf title="Open the print window; choose Save as PDF">${icon('download')} PDF</button>
          <details class="mn-menu"><summary aria-label="More note actions">${icon('more')}</summary><div>
            <button type="button" data-download="md">${icon('download')} Download Markdown</button>
            <button type="button" data-download="txt">${icon('download')} Download text</button>
            ${n.id ? '<button type="button" class="mn-delete" data-delete>Delete note</button>' : ''}
          </div></details>
        </div></div>
      <div class="mn-document-heading"><span class="mn-document-icon" aria-hidden="true">${icon('document')}</span>
      <input class="mn-title" dir="auto" data-field="title" maxlength="200" value="${esc(n.title)}" placeholder="Meeting title" aria-label="Meeting title"></div>
      <div class="mn-meta"><label class="mn-date"><span class="mn-label-icon">${icon('calendar')} Meeting date</span><input type="date" data-date-input data-field="date" value="${esc(n.date)}" required></label>
        <label class="mn-calendar">Calendar <select data-calendar aria-label="Calendar"><option value="persian"${state.calendar === 'persian' ? ' selected' : ''}>Persian · شمسی</option><option value="gregorian"${state.calendar === 'gregorian' ? ' selected' : ''}>Gregorian</option></select></label>
      </div>
      <section class="mn-tasks" aria-label="Meeting tasks"><div class="mn-section-heading"><h2>Action items</h2><span>Tasks from this meeting</span></div><div class="mn-table-scroll"><table class="mn-table" aria-label="Tasks"><colgroup><col class="mn-col-check"><col><col class="mn-col-owner"><col class="mn-col-due"><col class="mn-col-remove"></colgroup><thead><tr><th scope="col"><span class="mn-sr-only">Done</span></th><th scope="col">Task</th><th scope="col">Assigner</th><th scope="col">Deadline</th><th scope="col"><span class="mn-sr-only">Remove</span></th></tr></thead>
        <tbody class="mn-actions">${n.actions.map(actionRow).join('')}</tbody></table></div>
        <button type="button" class="mn-add" data-add title="Enter in a task adds the next row">${icon('plus')} Add task</button>
        <datalist id="mn-owners">${state.owners.map(o => `<option value="${esc(o)}">`).join('')}</datalist></section>
      <details class="mn-details"><summary>${icon('chevron')} More details${[n.attendees, n.notes, n.decisions, n.questions].some(text) ? '<span class="mn-detail-dot" aria-label="Has content"> •</span>' : ''}</summary><div class="mn-details-body">
        <label class="mn-section"><span class="mn-label-icon">${icon('users')} Attendees</span><input dir="auto" data-field="attendees" maxlength="2000" value="${esc(n.attendees)}" placeholder="Names"></label>
        ${box('notes', 'Notes')}${box('decisions', 'Decisions')}${box('questions', 'Open questions')}</div></details>`;
  }
  function drawList() {
    const el = state.root && state.root.querySelector('[data-list]');
    if (el) el.innerHTML = listHtml();
  }
  function drawEditor() {
    const el = state.root && state.root.querySelector('[data-editor]');
    if (!el) return;
    destroyPickers();
    el.innerHTML = state.loading ? '<p class="mn-muted">Loading notes…</p>' : state.note ? editorHtml() : '';
    el.querySelectorAll('textarea').forEach(grow);
    attachDates();
  }
  function draw() {
    if (!state.root) return;
    destroyPickers();
    state.root.innerHTML = `<aside class="panel mn-side">
      <div class="mn-side-heading"><span class="mn-side-title">${icon('document')} My notes</span><span class="mn-private">${icon('lock')} Private</span></div>
      <p class="mn-sr-only">Your private notes</p>
        <button type="button" class="mn-new" data-new>${icon('plus')} New note</button>
        <div class="mn-search-wrap">${icon('search')}<input type="search" class="mn-search" data-search value="${esc(state.query)}" placeholder="Search notes" aria-label="Search notes"></div>
        <div data-list></div></aside>
      <div class="panel mn-editor" data-editor></div>
      ${state.error ? `<p class="mn-error" role="alert">${esc(state.error)}</p>` : ''}`;
    drawList(); drawEditor();
  }
  function setStatus(message) {
    state.status = message;
    const el = state.root && state.root.querySelector('[data-status]');
    if (el) el.textContent = message;
  }
  function grow(area) { area.style.height = 'auto'; area.style.height = `${Math.max(area.scrollHeight + 2, 72)}px`; }

  async function load() {
    const request = ++state.request, team = state.team, owner = state.person;
    state.loading = true; state.error = ''; draw();
    try {
      const result = await call(`/api/meeting-notes?team=${encodeURIComponent(team)}`);
      if (request !== state.request || owner !== person()) return;
      state.notes = result.notes || [];
      state.note = state.notes.length ? clone(state.notes[0]) : blank();
    } catch (error) {
      if (request !== state.request || owner !== person()) return;
      state.error = error.message || 'Meeting notes could not be loaded.'; state.notes = []; state.note = null;
    }
    state.loading = false; state.dirty = false; state.status = ''; draw();
  }

  let timer = 0;
  const saveSoon = () => { state.dirty = true; setStatus('Editing…'); clearTimeout(timer); timer = setTimeout(save, 800); };
  async function save() {
    clearTimeout(timer);
    if (state.person !== person()) return;
    const note = state.note;
    if (!note || !state.dirty) return;
    for (const input of state.root.querySelectorAll('[data-date-input]')) {
      if (!input.checkValidity()) { setStatus('Check the highlighted date.'); return; }
    }
    if (!note.id && !hasContent(note)) { state.dirty = false; setStatus(''); return; }
    if (!note.date) { setStatus('Pick the meeting date to save.'); return; }
    if (state.saving) { state.again = true; return; }
    state.saving = true; state.dirty = false; setStatus('Saving…');
    const team = state.team, owner = state.person;
    try {
      const result = await call('/api/meeting-notes', { action: 'save', team, note });
      if (team !== state.team || owner !== state.person || owner !== person()) return;
      state.notes = result.notes || state.notes;
      if (state.note === note) Object.assign(note, { id: result.note.id, createdAt: result.note.createdAt, createdBy: result.note.createdBy, updatedAt: result.note.updatedAt, updatedBy: result.note.updatedBy });
      setStatus(`Saved ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
      drawList();
      const menu = state.root.querySelector('.mn-menu > div');
      if (menu && state.note === note && !menu.querySelector('[data-delete]')) menu.insertAdjacentHTML('beforeend', '<button type="button" class="mn-delete" data-delete>Delete note</button>');
    } catch (error) {
      if (owner !== state.person || owner !== person()) return;
      state.dirty = true;
      setStatus(`Not saved: ${error.message || 'the server did not answer'}`);
    } finally {
      if (owner === state.person && owner === person()) {
        state.saving = false;
        if (state.again) { state.again = false; save(); }
      }
    }
  }
  async function open(id) {
    await save();
    if (state.dirty) return;
    const found = state.notes.find(n => n.id === id);
    if (!found) return;
    state.note = clone(found); state.status = ''; state.dirty = false;
    drawList(); drawEditor();
  }
  async function startNew() {
    await save();
    if (state.dirty) return;
    state.note = blank(); state.status = ''; state.dirty = false;
    drawList(); drawEditor();
    state.root.querySelector('.mn-title')?.focus();
  }
  async function remove() {
    const note = state.note;
    if (!note || !note.id) return;
    if (window.PIPlannerDialog) { if (!(await window.PIPlannerDialog.ask({ title: `Delete “${titleOf(note)}”?`, body: 'The note is deleted for everyone in the team. This cannot be undone.', confirmLabel: 'Delete note', tone: 'danger' }))) return; }
    else if (typeof confirm === 'function' && !confirm(`Delete "${titleOf(note)}"? This cannot be undone.`)) return;
    if (state.note !== note) return; // another note was opened while the question was open
    clearTimeout(timer); state.dirty = false;
    try {
      const result = await call('/api/meeting-notes', { action: 'delete', team: state.team, id: note.id });
      state.notes = result.notes || [];
      state.note = state.notes.length ? clone(state.notes[0]) : blank();
      state.status = ''; drawList(); drawEditor();
    } catch (error) { setStatus(error.message || 'The note could not be deleted.'); }
  }

  async function copy() {
    const note = state.note, plain = toText(note, state.team), html = toHtml(note, state.team, state.calendar);
    try {
      if (window.ClipboardItem && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([plain], { type: 'text/plain' }) })]);
      } else await navigator.clipboard.writeText(plain);
      setStatus('Copied. Paste it into a new Outlook email (Ctrl+V).');
    } catch {
      setStatus('Copy was blocked by the browser. Use a download instead.');
    }
  }
  function printPdf() {
    state.root.querySelector('.mn-print')?.remove();
    const frame = Object.assign(document.createElement('iframe'), { className: 'mn-print', title: 'Print' });
    frame.style.cssText = 'position:fixed;bottom:0;width:0;height:0;border:0;visibility:hidden';
    state.root.append(frame);
    const doc = frame.contentDocument;
    doc.open(); doc.write(toPrintDocument(state.note, state.team, state.calendar)); doc.close();
    setStatus('In the print window, choose Save as PDF.');
    setTimeout(() => { frame.contentWindow.focus(); frame.contentWindow.print(); }, 150);
  }
  function download(ext) {
    const note = state.note, body = ext === 'md' ? toMarkdown(note, state.team) : toText(note, state.team);
    const url = URL.createObjectURL(new Blob([ext === 'txt' ? '\ufeff' + body : body], { type: ext === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: fileName(note, ext) });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function rowOf(el) {
    const li = el.closest('[data-row]');
    return li ? Number(li.dataset.row) : -1;
  }
  function addAction(after = (state.note.actions || []).length - 1) {
    if (!datesValid()) return;
    state.note.actions = state.note.actions || [];
    if (state.note.actions.length >= 200) { setStatus('Maximum 200 tasks per note.'); return; }
    state.note.actions.splice(after + 1, 0, { text: '', owner: '', due: '', done: false });
    drawRows();
    const list = state.root.querySelector('.mn-actions');
    list.querySelector(`[data-row="${after + 1}"] .mn-action-text`)?.focus();
  }
  function datesValid() {
    const invalid = state.root.querySelector('[data-date-input]:invalid');
    if (!invalid) return true;
    setStatus('Check the highlighted date.'); invalid.focus(); return false;
  }
  function drawRows() {
    destroyPickers();
    state.root.querySelector('.mn-actions').innerHTML = state.note.actions.map(actionRow).join('');
    attachDates();
  }

  function bindOnce() {
    state.root.addEventListener('click', event => {
      const el = event.target.closest('[data-open],[data-new],[data-add],[data-remove],[data-delete],[data-copy],[data-pdf],[data-download]');
      if (!el || el.disabled) return;
      if (el.dataset.open !== undefined) { if (el.dataset.open) open(el.dataset.open); }
      else if (el.hasAttribute('data-new')) startNew();
      else if (el.hasAttribute('data-add')) addAction();
      else if (el.dataset.remove !== undefined) {
        if (!datesValid()) return;
        state.note.actions.splice(Number(el.dataset.remove), 1);
        drawRows();
        saveSoon();
      }
      else if (el.hasAttribute('data-delete')) remove();
      else if (el.hasAttribute('data-copy')) copy();
      else if (el.hasAttribute('data-pdf')) printPdf();
      else if (el.dataset.download) download(el.dataset.download);
    });
    state.root.addEventListener('change', event => {
      if (!event.target.matches('[data-calendar]')) return;
      if (!datesValid()) { event.target.value = state.calendar; return; }
      state.calendar = event.target.value; drawEditor();
    });
    state.root.addEventListener('input', event => {
      const t = event.target;
      if (t.matches('[data-search]')) { state.query = t.value; drawList(); return; }
      if (!state.note) return;
      let value = t.value;
      if (t.hasAttribute('data-date-input') && t.getISOValue) {
        try { value = t.getISOValue(); } catch (_) { saveSoon(); return; }
      }
      if (t.dataset.field) {
        state.note[t.dataset.field] = value;
        if (t.tagName === 'TEXTAREA') grow(t);
        if (t.dataset.field === 'title' || t.dataset.field === 'date') { if (!state.note.id) drawList(); }
        saveSoon();
      } else if (t.dataset.a) {
        const row = state.note.actions[rowOf(t)];
        if (!row) return;
        row[t.dataset.a] = t.type === 'checkbox' ? t.checked : value;
        if (t.type === 'checkbox') t.closest('.mn-action').classList.toggle('is-done', t.checked);
        saveSoon();
      }
    });
    state.root.addEventListener('keydown', event => {
      const t = event.target;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); state.dirty = true; save(); return; }
      if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (t.tagName === 'TEXTAREA' && t.selectionStart === t.selectionEnd) {
        const next = continueList(t.value, t.selectionStart);
        if (!next) return;
        event.preventDefault();
        t.value = next.value; t.setSelectionRange(next.caret, next.caret);
        t.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (t.matches('.mn-action-text, .mn-action-owner')) { event.preventDefault(); addAction(rowOf(t)); }
      else if (t.matches('.mn-title')) { event.preventDefault(); state.root.querySelector('.mn-action-text')?.focus(); }
    });
    state.root.addEventListener('keydown', event => {
      const t = event.target;
      if (event.key !== 'Backspace' || !t.matches('.mn-action-text') || t.value) return;
      const i = rowOf(t), row = state.note.actions[i];
      if (!row || text(row.owner) || row.due) return;
      if (!datesValid()) return;
      event.preventDefault();
      state.note.actions.splice(i, 1);
      drawRows();
      const list = state.root.querySelector('.mn-actions');
      list.querySelector(`[data-row="${Math.max(0, i - 1)}"] .mn-action-text`)?.focus();
      saveSoon();
    });
    // Leaving the tab or the page saves what was typed.
    state.root.addEventListener('focusout', () => { if (state.dirty) save(); });
  }
  window.addEventListener('beforeunload', () => { if (state.dirty) save(); });

  /** scope: {team, stories (the team's Stories, for owner suggestions)}. */
  function mount(host, scope = {}) {
    if (!host) return;
    if (state.person !== person()) {
      clearTimeout(timer);
      ++state.request;
      Object.assign(state, {person:person(), team:'', notes:[], note:null, query:'', dirty:false, saving:false, again:false, error:'', status:''});
    }
    if (state.dirty) save();
    destroyPickers();
    state.host = host;
    // Right to left, Persian style: the note list on the right, labels and fields aligned right.
    host.innerHTML = '<div class="mn" dir="rtl"></div>';
    state.root = host.querySelector('.mn');
    bindOnce();
    state.owners = [...new Set((scope.stories || []).map(s => text(s && s.Assignee)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const team = String(scope.team || '');
    if (team !== state.team || !state.note) { state.team = team; state.query = ''; load(); return; }
    draw();
  }

  function unmount() {
    if (state.dirty) save();
    destroyPickers();
  }

  window.PIPlannerMeetingNotes = { mount, unmount, blank, items, hasContent, toMarkdown, toText, toHtml, toPrintDocument, dayOf, fileName, continueList, matches, localDay };
})();
