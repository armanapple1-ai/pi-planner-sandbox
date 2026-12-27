/* Inline editing of Story fields other than Dev Stage.
 * Edits are saved locally and queued (see jira_fields.py); Apply to Jira sends them.
 * Cells are found by the column ids story-columns.js puts on them, so hidden, reordered
 * and extra columns all work the same way.
 */
(() => {
  'use strict';
  // column id (data-col / data-extra-col) -> Story field label and editor kind.
  // Summary is read-only in the table: it opens no editor, but an older unapplied Summary draft keeps its mark.
  const EDITABLE = {
    'summary': { label: 'Summary', kind: 'text', readOnly: true },
    'business-service': { label: 'Business Service', kind: 'choice' },
    'dev-time': { label: 'Dev Time', kind: 'number' },
    'Assignee': { label: 'Assignee', kind: 'user' },
    'Priority': { label: 'Priority', kind: 'choice' },
    'Labels': { label: 'Labels', kind: 'labels' },
    'Root Cause Description': { label: 'Root Cause Description', kind: 'multiline' },
    'Analysis Stage': { label: 'Analysis Stage', kind: 'stage' },
    'Test Stage': { label: 'Test Stage', kind: 'stage' }
  };
  const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // A planned Story, or (full view) another shared team's Story still only fetched as context.
  const storyByKey = k => typeof data !== 'object' ? undefined
    : (data.stories || []).find(s => s['Issue Key'] === k) || (data.dependencies || []).find(s => s['Issue Key'] === k);
  // Full-view rows of BackOffice, WebPortal, ApiGateway and MobileApp are editable by each other (see shared-stages.js).
  const sharedEditable = row => !row.dataset.contextKey || (typeof canPlanSharedStage === 'function' && canPlanSharedStage(storyByKey(row.dataset.contextKey)));


  function ruleLocked(){return false;}
  function display(label, value) {
    if (label === 'Assignee') return value?.displayName || value?.name || '';
    if (Array.isArray(value)) return value.join(', ');
    return value ?? '';
  }
  function currentValue(story, label) {
    if (label === 'Assignee') return { name: story['Assignee ID'] || '', displayName: story.Assignee || '' };
    return story[label];
  }

  const canEdit = () => window.PIPlannerAccess?.can('edit') !== false;
  const interactive = 'a,button,input,select,textarea,[contenteditable="true"],.sp-stage-control';
  function decorate() {
    if (pop && (!popCell?.isConnected || !storyByKey(popIssueKey) || !canEdit() || !sharedEditable(popCell.closest('tr')) || (typeof workspaceEpoch !== 'undefined' && popEpoch !== workspaceEpoch))) close();
    document.querySelectorAll('#content table.stories tr.story-row[data-key], #content table.stories tr.context-row[data-context-key]').forEach(row => {
      if (row.closest('.dependency-ghosts,.story-floating-header')) return;
      const issueKey = row.dataset.key || row.dataset.contextKey;
      const story = storyByKey(issueKey);
      if (!story) return;
      const allowed = canEdit() && sharedEditable(row), pending = story['Jira Values'] || {};
      [...row.cells].forEach(cell => {
        const spec = EDITABLE[cell.dataset.extraCol || cell.dataset.col];
        if (!spec) return;
        const locked = ruleLocked(spec.label) || !!spec.readOnly, editable = allowed && !locked;
        const stamp = JSON.stringify([issueKey, spec.label, spec.label in pending, pending[spec.label] ?? null, allowed, locked]);
        if (cell.dataset.editReady === stamp) return;
        cell.dataset.editReady = stamp;
        cell.querySelector(':scope > .cell-edit')?.remove();
        cell.classList.toggle('editable-cell', editable);
        cell.classList.toggle('is-edited', spec.label in pending);
        if (spec.kind === 'multiline') {
          const placeholder = cell.querySelector(':scope > .muted');
          if (placeholder) {
            placeholder.lang = 'fa';
            placeholder.textContent = editable ? 'افزودن علت ریشه‌ای' : '—';
          }
        }
        if (spec.label in pending) cell.title = `Edited, not yet in Jira. Jira has: ${display(spec.label, pending[spec.label]) || '(blank)'}`;
        else cell.title = locked ? '' : editable ? `Edit ${spec.label}` : '';
        if (editable) {
          cell.tabIndex = 0;
          cell.setAttribute('aria-label', `Edit ${spec.label} for ${issueKey}`);
        } else {
          cell.removeAttribute('tabindex');
          cell.removeAttribute('aria-label');
        }
      });
    });
  }
  function activate(event) {
    const cell = event.target.closest?.('#content table.stories td.editable-cell');
    if (!cell || event.target.closest(interactive)) return;
    const row = cell.closest('tr'), issueKey = row?.dataset.key || row?.dataset.contextKey;
    const spec = EDITABLE[cell.dataset.extraCol || cell.dataset.col];
    if (!issueKey || !spec || spec.readOnly || row.closest('.dependency-ghosts,.story-floating-header') || !canEdit() || !sharedEditable(row) || ruleLocked(spec.label)) return;
    event.stopPropagation();
    if (event.type === 'keydown') event.preventDefault();
    open(cell, issueKey, spec);
  }
  // Capture before row selection can redraw the clicked cell; native controls retain their own actions.
  document.addEventListener('click', event => {
    activate(event);
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') activate(event);
  }, true);

  // ---- Field editors: every field edits inside its own cell --------------------------------
  // Enter (or clicking away) saves, Shift+Enter adds a line to text fields, Escape cancels.
  // An unchanged value just closes. A save in flight finishes before another cell opens.
  let pop = null, popCell = null, popIssueKey = '', popEpoch, userTimer = 0, queued = null, commitOpen = null;
  const busy = () => pop?.getAttribute('aria-busy') === 'true';
  const knownUsers = new Map();
  window.addEventListener('planner-account-cleared', () => { close(); queued = null; knownUsers.clear(); });
  function known(label) {
    const all = [...(data.stories || []), ...(data.dependencies || [])];
    if (label === 'Labels') return [...new Set(all.flatMap(s => s.Labels || []))].sort();
    if (label === 'Assignee') {
      all.forEach(s => { if (s['Assignee ID']) knownUsers.set(s['Assignee ID'], s.Assignee || s['Assignee ID']); });
      return [...knownUsers].map(([name, displayName]) => `${displayName} (${name})`);
    }
    return [...new Set(all.map(s => s[label]).filter(v => v !== undefined && v !== null && v !== ''))].map(String).sort();
  }
  function stageOptionsFor(story) {
    const basket = story.Basket || String(story['Dev Stage'] || '').split('-')[0];
    return basket ? Array.from({ length: 8 }, (_, i) => `${basket}-0${i + 1}`) : [];
  }
  function close() {
    clearTimeout(userTimer);
    popCell?.classList.remove('cell-editing');
    pop?.remove(); pop = null; popCell = null; popIssueKey = '';
  }
  // A save redraws the row. Put the keyboard back on the edited cell, unless the person has already moved on
  // (restoreStoryFocus in app.js).
  function refocus(issueKey, column) {
    decorate(); // the redrawn cell becomes a keyboard stop now, not a moment later
    if (typeof restoreStoryFocus === 'function') restoreStoryFocus({ key: issueKey, column });
  }
  function cellFor(issueKey, column) {
    const row = [...document.querySelectorAll('#content table.stories tr.story-row[data-key], #content table.stories tr.context-row[data-context-key]')]
      .find(r => (r.dataset.key || r.dataset.contextKey) === issueKey && !r.closest('.dependency-ghosts,.story-floating-header'));
    return row && [...row.cells].find(c => (c.dataset.extraCol || c.dataset.col) === column);
  }
  const grow = input => { if (input.tagName === 'TEXTAREA') { input.style.height = 'auto'; input.style.height = `${input.scrollHeight + 2}px`; } };

  function open(cell, issueKey, spec) {
    if (pop) {
      if (popCell === cell) { pop.querySelector('.cell-editor-input').focus({preventScroll:true}); return; }
      if (!busy()) commitOpen?.(); // save the open edit first, even if its blur has not run yet
      if (busy()) { queued = { issueKey, column: cell.dataset.extraCol || cell.dataset.col }; return; }
      if (pop) return; // it could not be saved: keep it open with its message
    }
    close();
    const story = storyByKey(issueKey);
    if (!story) return;
    const text = ['text', 'multiline'].includes(spec.kind);
    const value = currentValue(story, spec.label);
    const pending = story['Jira Values'] || {}, edited = spec.label in pending;
    const options = spec.kind === 'stage' ? stageOptionsFor(story) : ['choice', 'user', 'labels'].includes(spec.kind) ? known(spec.label) : [];
    const initial = spec.kind === 'user' ? (value.name ? `${value.displayName} (${value.name})` : '') : String(display(spec.label, value));
    const hint = { labels: 'Separate with spaces or commas', user: typeof jiraInfo !== 'undefined' && jiraInfo ? 'Type 2 letters to search Jira' : 'Pick a known person', stage: 'Blank clears it', multiline: 'علت ریشه‌ای را بنویسید' }[spec.kind] || '';
    popCell = cell; popIssueKey = issueKey; popEpoch = typeof workspaceEpoch === 'undefined' ? undefined : workspaceEpoch;
    const epoch = popEpoch, baseRevision = story.Revision, column = cell.dataset.extraCol || cell.dataset.col;
    const editor = document.createElement('div');
    editor.dataset.exportValue = display(spec.label, value);
    pop = editor;
    editor.className = 'cell-editor';
    editor.setAttribute('role', 'group');
    editor.setAttribute('aria-label', `Edit ${spec.label} for ${issueKey}`);
    editor.setAttribute('data-no-highlight', '');
    editor.innerHTML = `${text
        ? `<textarea class="cell-editor-input" rows="1" dir="auto"${spec.kind === 'text' ? ' maxlength="255"' : ''}></textarea>`
        : `<input class="cell-editor-input" ${spec.kind === 'number' ? 'type="number" min="0" step="0.5" inputmode="decimal"' : 'type="text" dir="auto"'} list="field-editor-options" autocomplete="off">`}
      ${options.length ? `<datalist id="field-editor-options">${options.map(o => `<option value="${escHtml(o)}">`).join('')}</datalist>` : ''}
      <p class="cell-editor-error" role="alert"></p>
      ${edited ? `<button type="button" class="cell-editor-undo" data-act="revert" title="Jira has: ${escHtml(display(spec.label, pending[spec.label])) || '(blank)'}">Undo edit</button>` : ''}`;
    const input = editor.querySelector('.cell-editor-input'), error = editor.querySelector('.cell-editor-error');
    if (spec.kind === 'multiline') {
      input.dir = 'rtl';
      input.lang = 'fa';
    }
    input.value = initial;
    input.setAttribute('aria-label', spec.label);
    if (hint) input.placeholder = hint;
    cell.classList.add('cell-editing');
    cell.append(editor);
    grow(input);
    input.focus({preventScroll:true});
    if (text) input.setSelectionRange(input.value.length, input.value.length); else input.select?.();

    if (spec.kind === 'user' && typeof jiraInfo !== 'undefined' && jiraInfo) {
      input.addEventListener('input', () => {
        clearTimeout(userTimer);
        const q = input.value.replace(/\s*\(.*$/, '').trim();
        if (q.length < 2) return;
        userTimer = setTimeout(async () => {
          try {
            const { users } = await api('/api/jira/users', { query: q });
            if (editor !== pop || !sameAccount()) return;
            users.forEach(u => knownUsers.set(u.name, u.displayName));
            let list = editor.querySelector('#field-editor-options');
            if (!list) { list = document.createElement('datalist'); list.id = 'field-editor-options'; editor.append(list); }
            list.innerHTML = users.map(u => `<option value="${escHtml(`${u.displayName} (${u.name})`)}">`).join('');
          } catch {}
        }, 250);
      });
    }
    function parse() {
      const typed = input.value.trim();
      if (spec.kind === 'user') {
        if (!typed) return '';
        const m = /\(([^()]+)\)\s*$/.exec(typed);
        const name = m ? m[1].trim() : [...knownUsers].find(([, d]) => d.toLowerCase() === typed.toLowerCase())?.[0];
        if (!name) throw new Error('Choose a person from the list.');
        return { name, displayName: knownUsers.get(name) || typed.replace(/\s*\([^()]*\)\s*$/, '') };
      }
      return typed;
    }
    const sameAccount = () => typeof workspaceEpoch === 'undefined' || workspaceEpoch === epoch;
    function cancel() {
      if (busy()) return;
      close();
      cell.focus({preventScroll:true});
    }
    async function send(next) {
      if (busy() || pop !== editor || !sameAccount() || !editor.isConnected) return;
      editor.setAttribute('aria-busy', 'true');
      error.textContent = '';
      input.readOnly = true;
      try {
        // Another shared team's Story: the server checks the team may edit it and copies it into the planned Stories.
        const editTeam=typeof planningEditTeam==='function'?planningEditTeam(story):team;
        const adopted=!(data.stories||[]).some(row=>row['Issue Key']===issueKey);
        const acting=editTeam&&(adopted||story.Team!==editTeam)?{actingTeam:editTeam}:{};
        const revision = spec.kind === 'multiline' && Number.isInteger(baseRevision) ? { baseRevision } : {};
        window.PIPlannerFlow?.saving(issueKey, column);
        const result = await api('/api/field-edit', { key: issueKey, field: spec.label, value: next, ...acting, ...revision });
        if (!sameAccount()) return;
        if (pop === editor) close();
        await refresh({renderNow:false});
        if (!sameAccount()) return;
        render();
        window.PIPlannerFlow?.flash([issueKey], column);
        message(next === null ? `${issueKey}: ${spec.label} edit undone.` : `${issueKey}: ${result.message}`, { tone: next === null ? 'info' : 'success' });
        const waiting = queued; queued = null;
        const target = waiting && cellFor(waiting.issueKey, waiting.column);
        if (target) { decorate(); if (target.classList.contains('editable-cell')) { target.click(); return; } }
        refocus(issueKey, column);
      } catch (e) {
        queued = null;
        window.PIPlannerFlow?.saving(issueKey, column, false);
        if (pop !== editor || !sameAccount()) return;
        error.textContent = e.message;
        input.readOnly = false;
        editor.removeAttribute('aria-busy');
        input.focus({preventScroll:true});
      }
    }
    function commit() {
      if (busy()) return;
      if (input.value.trim() === initial.trim()) { close(); return; }
      let next;
      try { next = parse(); } catch (err) { error.textContent = err.message; return; }
      send(next);
    }
    commitOpen = commit;
    input.addEventListener('input', () => { error.textContent = ''; grow(input); });
    editor.addEventListener('click', e => {
      e.stopPropagation();
      if (e.target.closest('[data-act="revert"]')) send(null);
    });
    editor.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      else if (e.key === 'Enter' && !(text && e.shiftKey) && !e.isComposing) { e.preventDefault(); commit(); }
    });
    // Clicking or tabbing away saves; moving focus within the editor (e.g. to Undo edit) does not.
    // A value that could not be saved stays open with its message instead of being retried.
    editor.addEventListener('focusout', e => {
      if (editor.contains(e.relatedTarget)) return;
      setTimeout(() => { if (pop === editor && !editor.contains(document.activeElement) && !error.textContent) commit(); }, 0);
    });
  }

  const start = () => { decorate(); new MutationObserver(decorate).observe(document.body, { childList: true, subtree: true }); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
