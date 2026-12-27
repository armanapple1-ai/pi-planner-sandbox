/* Access screen: who can do what in PI Planner. Owners and admins only (Manage access).
 * People: give roles and per-person Allow/Block exceptions, with a live ✓/✗ preview of the result.
 * Roles: checklists of actions and screens. History: every change. Settings: the "Apply access rules"
 * switch, the default role, export and import. Server: readiness, the Jira traffic switch, this
 * server's state and recent protection events. The server checks every rule again; this screen only
 * prepares the change and shows the result. Every save carries the revision it started from, so two
 * admins can never silently overwrite each other.
 */
(() => {
  'use strict';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const key = username => String(username || '').toLowerCase();
  const BANNER_OFF = 'Rules are not applied. Publishing follows the server policy; access administration still requires approval.';
  const BANNER_ON = 'Rules are applied.';
  const BANNER_SERVER = 'Rules are applied. On the shared server they always are.';
  const READY_MARKS = { ok: ['✓', 'OK'], warn: ['!', 'Look at this'], fail: ['✗', 'Must be fixed'] };
  const TRAFFIC = [
    ['on', 'On', 'Everything reaches Jira as usual.'],
    ['reads', 'Reads only', 'Writes to Jira stop; changes stay queued until traffic is on again.'],
    ['off', 'Off', 'Nothing is sent to Jira: refreshes, story pages and Apply are refused.']];
  const EVENTS = { 'jira.traffic': 'Jira traffic switched', 'jira.circuit_open': 'Jira not answering: calls paused',
    'jira.circuit_closed': 'Jira answering again', 'jira.rate_limited': 'Jira asked to slow down',
    'jira.job_stopped': 'Action stopped at its budget', 'session.ended': 'Session ended', 'login.refused': 'Sign-in refused',
    'login.paused': 'Sign-in paused after wrong passwords', 'ai.config': 'Company AI settings changed' };

  // ---- Pure helpers (tested in tests/access-admin.test.cjs) -------------------------------------

  /** The admin API's lists as the rule's lookup shape; ids come from the server's catalog. */
  function normalize(admin) {
    return {
      ids: (admin.catalog || []).map(entry => entry.id),
      applied: !!admin.applied, defaultRole: admin.defaultRole,
      publishForAllSignedIn: admin.publishForAllSignedIn === true,
      roles: Object.fromEntries((admin.roles || []).map(role => [role.id, role])),
      people: Object.fromEntries((admin.people || []).map(person => [key(person.username), person])),
    };
  }

  /** Same rule as access_control.evaluate on the server: used for the live preview while editing. */
  function evaluate(username, state, owners) {
    const ids = state.ids || [];
    const k = key(username);
    const owner = owners.some(o => key(o) === k);
    const person = state.people[k] || {};
    const roles = (person.roles || []).filter(r => state.roles[r]);
    const source = roles.length ? roles : [state.defaultRole];
    const prefix = roles.length ? 'role:' : 'default:';
    const grantedBy = {};
    for (const roleId of source) {
      const role = state.roles[roleId];
      if (!role) continue;
      for (const p of role.locked ? ids : role.permissions) if (!(p in grantedBy)) grantedBy[p] = prefix + roleId;
    }
    const allow = new Set(person.allow || []), block = new Set(person.block || []);
    const reasons = {};
    for (const p of ids) reasons[p] = owner ? 'owner' : block.has(p) ? 'block' : grantedBy[p] || (allow.has(p) ? 'allow' : 'not granted');
    let planned = ids.filter(p => reasons[p] !== 'block' && reasons[p] !== 'not granted');
    const sharedPublish = state.publishForAllSignedIn === true;
    const explicitPublish = owner || (!block.has('publish') && (sharedPublish || allow.has('publish') || roles.some(r => state.roles[r].locked || state.roles[r].permissions.includes('publish'))));
    if (sharedPublish && explicitPublish && !owner) {
      reasons.publish = 'server policy: all signed-in colleagues';
      planned = ids.filter(p => planned.includes(p) || p === 'publish');
    }
    if (explicitPublish && !sharedPublish && !owner && !roles.length) reasons.publish = 'allow';
    if (!explicitPublish) {
      planned = planned.filter(p => p !== 'publish');
      if (reasons.publish?.startsWith('default:')) reasons.publish = 'explicit publisher approval required';
    }
    const permissions = owner ? [...ids] : !state.applied ? ids.filter(p => !['manage_access', 'publish'].includes(p) || planned.includes(p)) : planned;
    return { owner, roles, permissions, planned, reasons };
  }

  /** What each listed person would lose if rules were applied now (owners and no-loss people left out). */
  function lossesIfApplied(state, owners) {
    const applied = { ...state, applied: true };
    return Object.values(state.people)
      .filter(person => !owners.some(o => key(o) === key(person.username)))
      .map(person => {
        const planned = new Set(evaluate(person.username, applied, owners).planned);
        return { username: person.username, displayName: person.displayName,
          lost: evaluate(person.username, { ...state, applied: false }, owners).permissions.filter(id => id !== 'manage_access' && !planned.has(id)) };
      })
      .filter(loss => loss.lost.length)
      .sort((a, b) => (a.displayName || a.username).localeCompare(b.displayName || b.username));
  }

  /** A catalog label that still reads right in a list mixing actions and screens ("Settings screen"). */
  function fullLabel(id, catalog) {
    const entry = catalog.find(c => c.id === id);
    if (!entry) return id;
    return entry.group === 'screen' ? `${entry.label} screen` : entry.label;
  }

  /** One history line, already escaped for HTML. */
  function summarize(entry, catalog, roleNames = {}) {
    const label = id => fullLabel(id, catalog);
    const list = ids => (ids || []).map(label).join(', ');
    const names = ids => (ids || []).map(id => roleNames[id] || id).join(', ');
    const before = entry.before || {}, after = entry.after || {};
    const changed = (a, b) => JSON.stringify([...(a || [])].sort()) !== JSON.stringify([...(b || [])].sort());
    const who = after.displayName || before.displayName || entry.target;
    let text;
    switch (entry.action) {
      case 'role.create': text = `New role ${after.name}: ${list(after.permissions) || 'nothing'}`; break;
      case 'role.update': {
        const added = after.permissions.filter(p => !before.permissions.includes(p));
        const removed = before.permissions.filter(p => !after.permissions.includes(p));
        const title = before.name !== after.name ? `${before.name} renamed to ${after.name}` : after.name;
        const parts = [...added.map(p => `+ ${label(p)}`), ...removed.map(p => `− ${label(p)}`)];
        text = parts.length ? `${title}: ${parts.join(' ')}` : before.name !== after.name ? title : `${title}: description changed`;
        break;
      }
      case 'role.delete': text = `Deleted role ${before.name}${after.removedFrom?.length ? ` (taken from ${after.removedFrom.join(', ')})` : ''}`; break;
      case 'person.add': {
        const parts = [after.roles?.length && `roles ${names(after.roles)}`, after.allow?.length && `allowed ${list(after.allow)}`,
          after.block?.length && `blocked ${list(after.block)}`].filter(Boolean);
        text = `${who}: ${parts.join('; ') || 'set up with the default role'}`;
        break;
      }
      case 'person.update': {
        const parts = [changed(before.roles, after.roles) && `roles ${names(before.roles) || 'none'} → ${names(after.roles) || 'none'}`,
          changed(before.allow, after.allow) && `allowed ${list(after.allow) || 'nothing'}`,
          changed(before.block, after.block) && `blocked ${list(after.block) || 'nothing'}`].filter(Boolean);
        text = `${who}: ${parts.join('; ') || 'no change'}`;
        break;
      }
      case 'person.remove': text = `${entry.target}: back to the default role`; break;
      case 'settings.update': text = [
        'applied' in after && (after.applied ? 'Rules applied' : 'Rules not applied'),
        'defaultRole' in after && `Default role: ${roleNames[before.defaultRole] || before.defaultRole} → ${roleNames[after.defaultRole] || after.defaultRole}`,
      ].filter(Boolean).join('; '); break;
      case 'import': {
        const count = (n, one, many, verb) => n ? `${n} ${n === 1 ? one : many} ${verb}` : '';
        const parts = ['added', 'changed', 'removed'].flatMap(verb => [count(after.roles?.[verb]?.length, 'role', 'roles', verb),
          count(after.people?.[verb]?.length, 'person', 'people', verb)]);
        if (after.settings?.applied) parts.push(after.settings.applied[1] ? 'rules applied' : 'rules not applied');
        if (after.settings?.defaultRole) parts.push('default role changed');
        const order = parts.filter(Boolean);
        text = `Import: ${order.join(', ') || 'no changes'}`;
        break;
      }
      case 'migrate': text = 'Set up from access-policy.json'; break;
      default: text = entry.action;
    }
    return esc(text);
  }

  const exceptionMode = (person, id) => ((person.allow || []).includes(id) ? 'allow' : (person.block || []).includes(id) ? 'block' : 'roles');

  function withException(person, id, mode) {
    const allow = (person.allow || []).filter(p => p !== id), block = (person.block || []).filter(p => p !== id);
    if (mode === 'allow') allow.push(id);
    if (mode === 'block') block.push(id);
    return { ...person, allow, block };
  }

  function when(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? esc(iso) : esc(date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
  }

  function personRow(person, roleNames) {
    const exceptions = (person.allow || []).length + (person.block || []).length;
    const roles = (person.roles || []).map(id => `<span class="ac-chip">${esc(roleNames[id] || id)}</span>`).join('')
      || `<span class="ac-muted">${person.owner ? 'Owner' : person.managed ? 'No roles' : 'Default role'}</span>`;
    return `<tr data-person="${esc(person.username)}"${person.owner ? ' class="is-owner"' : ''}>
      <td><strong dir="auto">${esc(person.displayName || person.username)}</strong>${person.owner ? ' <span class="ac-badge">Owner</span>' : ''}
        <div class="ac-muted ac-username">${esc(person.username)}</div></td>
      <td>${roles}</td>
      <td>${exceptions ? `<span class="ac-count">${exceptions}</span>` : '<span class="ac-muted">—</span>'}</td>
      <td>${person.lastSeen ? when(person.lastSeen) : '<span class="ac-muted">Never signed in</span>'}</td>
      <td class="ac-row-action">${person.owner ? '<span class="ac-muted">Always every permission</span>'
        : `<button type="button" data-act="edit-person" data-username="${esc(person.username)}">Edit</button>`}</td></tr>`;
  }

  /** The readiness verdict, worded as `py server.py --check` prints it. */
  function readinessVerdict(checks) {
    const fails = checks.filter(c => c.status === 'fail').length, warns = checks.filter(c => c.status === 'warn').length;
    if (fails) return `Not ready: ${fails} problem${fails > 1 ? 's' : ''} to fix${warns ? `, ${warns} to look at.` : '.'}`;
    if (warns) return `Ready, with ${warns} thing${warns > 1 ? 's' : ''} to look at.`;
    return 'Ready.';
  }

  /** One protection event as plain text (the caller escapes it). */
  function eventLine(event) {
    const { at, kind, ...detail } = event || {};
    const parts = Object.entries(detail).filter(([, value]) => value !== null && value !== '').map(([name, value]) => `${name} ${value}`);
    return `${EVENTS[kind] || kind}${parts.length ? ': ' + parts.join(', ') : ''}`;
  }

  function circuitText(circuit) {
    if (!circuit || circuit.state === 'closed') return 'Yes';
    if (circuit.state === 'open') return `No: Jira calls paused for ${circuit.secondsLeft} s`;
    return 'Checking whether Jira is back';
  }

  // ---- Screen state -----------------------------------------------------------------------------

  const ui = { host: null, root: null, dialog: null, live: null, data: null, tab: 'people', filter: '',
    person: null, role: null, error: '', conflict: '', notice: '', busy: false,
    history: { entries: [], next: null, loaded: false }, search: { query: '', results: [], timer: null, error: '' },
    server: { data: null, loaded: false, busy: false, error: '' }, confirm: null };

  const request = (url, body) => (typeof api === 'function' ? api(url, body) : fetch(url, body === undefined ? {}
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async r => { const j = await r.json(); if (!r.ok) { const e = Error(j.error || 'Request failed'); e.code = j.code; throw e; } return j; }));
  const state = () => normalize(ui.data);
  const roleNames = () => Object.fromEntries((ui.data?.roles || []).map(r => [r.id, r.name]));
  const label = id => fullLabel(id, ui.data?.catalog || []);
  const group = name => (ui.data?.catalog || []).filter(c => c.group === name);
  const say = text => { if (ui.live) ui.live.textContent = text; };

  function reasonText(reason) {
    const names = roleNames();
    if (reason.startsWith('role:')) return `from ${names[reason.slice(5)] || reason.slice(5)} role`;
    if (reason.startsWith('default:')) return `default role ${names[reason.slice(8)] || reason.slice(8)}`;
    return { allow: 'allowed for this person', block: 'blocked for this person', owner: 'owner' }[reason] || 'not granted';
  }

  async function load() {
    try {
      ui.data = await request('/api/access/admin');
      ui.error = '';
    } catch (error) {
      ui.error = error.message;
    }
    render();
  }

  async function loadHistory(more) {
    try {
      const page = await request('/api/access/admin/history' + (more && ui.history.next ? `?before=${ui.history.next}` : ''));
      ui.history = { entries: more ? [...ui.history.entries, ...page.entries] : page.entries, next: page.next, loaded: true };
    } catch (error) { ui.error = error.message; }
    render();
  }

  async function loadServer() {
    ui.server.loaded = true; ui.server.busy = true;
    try {
      ui.server.data = await request('/api/ops/status');
      ui.server.error = '';
    } catch (error) { ui.server.error = error.message; }
    ui.server.busy = false;
    if (ui.tab === 'server') render();
  }

  async function setTraffic(mode) {
    ui.server.busy = true; render();
    try {
      const answer = await request('/api/ops/jira-traffic', { mode });
      ui.notice = answer.message; say(answer.message);
    } catch (error) { ui.error = error.message; }
    await loadServer();
  }

  async function signOutPerson(username) {
    ui.busy = true; render();
    try {
      const answer = await request('/api/access/admin/sign-out', { username });
      ui.notice = answer.message; say(answer.message);
    } catch (error) { ui.error = error.message; }
    ui.busy = false; ui.server.loaded = false;
    render();
  }

  /** Every change: send it with the revision this screen was built from; show the server's answer. */
  async function save(name, body, done) {
    if (ui.busy) return;
    ui.busy = true; ui.error = ''; ui.conflict = ''; render();
    try {
      ui.data = await request('/api/access/admin/' + name, { ...body, revision: ui.data.revision });
      ui.history.loaded = false;
      if (done) done();
      window.PIPlannerAccess?.refresh();
    } catch (error) {
      if (error.code === 'ACCESS_CONFLICT') ui.conflict = error.message;
      else ui.error = error.message;
    } finally {
      ui.busy = false;
      render();
    }
  }

  // ---- Rendering ----------------------------------------------------------------------------------

  function render() {
    if (!ui.root) return;
    if (!ui.data) {
      ui.root.innerHTML = ui.error ? `<div class="ac-alert" role="alert">${esc(ui.error)}</div>` : '<p class="ac-muted">Loading access…</p>';
      return;
    }
    const tabs = [['people', 'People'], ['roles', 'Roles'], ['history', 'History'], ['settings', 'Settings'], ['server', 'Server']];
    const banner = ui.data.appliedByServer ? BANNER_SERVER : ui.data.applied ? BANNER_ON : BANNER_OFF;
    ui.root.innerHTML = `
      <div class="ac-banner${ui.data.applied ? ' is-on' : ''}" role="status"><span class="ac-dot" aria-hidden="true"></span>${esc(banner)}</div>
      ${ui.conflict ? `<div class="ac-alert" role="alert"><span>${esc(ui.conflict)}</span><button type="button" data-act="reload">Reload</button></div>` : ''}
      ${ui.error ? `<div class="ac-alert" role="alert"><span>${esc(ui.error)}</span><button type="button" data-act="dismiss">Dismiss</button></div>` : ''}
      ${ui.notice ? `<div class="ac-notice" role="status"><span>${esc(ui.notice)}</span><button type="button" data-act="dismiss-notice">Dismiss</button></div>` : ''}
      <div class="ac-tabs" role="tablist">${tabs.map(([id, name]) => `<button type="button" role="tab" data-tab="${id}" aria-selected="${ui.tab === id}">${name}</button>`).join('')}</div>
      <section class="panel ac-panel">${({ people: peopleTab, roles: rolesTab, history: historyTab, settings: settingsTab, server: serverTab })[ui.tab]()}</section>`;
    if (ui.tab === 'history' && !ui.history.loaded) loadHistory(false);
    if (ui.tab === 'server' && !ui.server.loaded) loadServer();
  }

  function peopleTab() {
    const editor = ui.person ? personEditor() : '';
    return `<div class="ac-head"><div><h2>People</h2></div>
      <div class="ac-add">
        <label class="sr-only" for="ac-search">Add person by name</label>
        <input id="ac-search" class="ac-input" type="search" autocomplete="off" placeholder="Add person: search Jira by name…" value="${esc(ui.search.query)}">
        <div class="ac-results" role="listbox" aria-label="Jira people">${searchResults()}</div>
      </div></div>
      <div class="ac-split${editor ? ' is-editing' : ''}">
        <div>
          <label class="sr-only" for="ac-filter">Filter people</label>
          <input id="ac-filter" class="ac-input ac-filter" type="search" placeholder="Filter by name or username" value="${esc(ui.filter)}">
          <div class="ac-table-scroll"><table class="ac-table"><thead><tr><th>Name</th><th>Roles</th><th>Exceptions</th><th>Last seen</th><th><span class="sr-only">Action</span></th></tr></thead>
          <tbody id="ac-people">${peopleRows()}</tbody></table></div>
        </div>${editor}
      </div>`;
  }

  function peopleRows() {
    const needle = ui.filter.trim().toLowerCase(), names = roleNames();
    const rows = ui.data.people.filter(p => !needle || `${p.displayName} ${p.username}`.toLowerCase().includes(needle));
    return rows.map(p => personRow(p, names)).join('') || '<tr><td colspan="5" class="ac-muted">No one matches.</td></tr>';
  }

  function searchResults() {
    if (ui.search.error) return `<p class="ac-muted">${esc(ui.search.error)}</p>`;
    return ui.search.results.map(u => `<button type="button" role="option" data-act="pick-person" data-username="${esc(u.name)}" data-display="${esc(u.displayName)}">
      <strong dir="auto">${esc(u.displayName || u.name)}</strong><span class="ac-muted">${esc(u.name)}</span></button>`).join('');
  }

  function personEditor() {
    const p = ui.person, names = roleNames();
    const preview = state();
    preview.people[key(p.username)] = { ...p, managed: true };
    preview.applied = true;
    const result = evaluate(p.username, preview, ui.data.owners);
    const rows = groupName => group(groupName).map(entry => {
      const mode = exceptionMode(p, entry.id), granted = result.planned.includes(entry.id);
      const radio = (value, text) => `<label class="ac-seg${mode === value ? ' is-on' : ''}"><input type="radio" name="ex-${esc(entry.id)}" value="${value}" data-act="exception" data-id="${esc(entry.id)}"${mode === value ? ' checked' : ''}>${text}</label>`;
      return `<tr><th scope="row" title="${esc(entry.description)}">${esc(entry.label)}</th>
        <td><div class="ac-segs" role="radiogroup" aria-label="${esc(entry.label)}">${radio('roles', 'From roles')}${radio('allow', 'Allow')}${radio('block', 'Block')}</div></td>
        <td class="ac-result ${granted ? 'is-yes' : 'is-no'}"><span aria-hidden="true">${granted ? '✓' : '✗'}</span> ${esc(reasonText(result.reasons[entry.id]))}</td></tr>`;
    }).join('');
    const managed = ui.data.people.find(x => key(x.username) === key(p.username))?.managed;
    return `<aside class="ac-editor" aria-labelledby="ac-person-title">
      <div class="ac-editor-head"><div><h3 id="ac-person-title" dir="auto">${esc(p.displayName || p.username)}</h3><div class="ac-muted">${esc(p.username)}</div></div>
        <button type="button" class="ac-close" data-act="close-person" aria-label="Close">×</button></div>
      <fieldset class="ac-roles"><legend>Roles</legend>${ui.data.roles.map(r => `<label><input type="checkbox" data-act="person-role" value="${esc(r.id)}"${p.roles.includes(r.id) ? ' checked' : ''}> ${esc(r.name)}</label>`).join('')}
        <p class="ac-muted">${p.roles.length ? '' : `No roles: the default role (${esc(names[ui.data.defaultRole] || ui.data.defaultRole)}) applies.`}</p></fieldset>
      <table class="ac-grid"><tbody><tr><th colspan="3" class="ac-group">Actions</th></tr>${rows('action')}<tr><th colspan="3" class="ac-group">Screens</th></tr>${rows('screen')}</tbody></table>
      <div class="ac-editor-actions">
        <div>${managed ? '<button type="button" class="danger-button" data-act="remove-person">Remove</button>' : ''}
        <button type="button" data-act="sign-out-person"${ui.busy ? ' disabled' : ''}>Sign out everywhere</button></div>
        <div><button type="button" data-act="close-person">Cancel</button>
        <button type="button" class="primary" data-act="save-person"${ui.busy ? ' disabled' : ''}>${ui.busy ? 'Saving…' : 'Save'}</button></div></div>
    </aside>`;
  }

  function rolesTab() {
    const editor = ui.role ? roleEditor() : '';
    const cards = ui.data.roles.map(r => `<tr><td><strong>${esc(r.name)}</strong>
        ${r.id === ui.data.defaultRole ? '<span class="ac-badge is-default">Default</span>' : ''}${r.locked ? '<span class="ac-badge">Locked</span>' : ''}
        <div class="ac-muted">${esc(r.description)}</div></td>
      <td>${r.permissions.length} of ${ui.data.catalog.length}</td><td>${r.people}</td>
      <td class="ac-row-action"><button type="button" data-act="edit-role" data-id="${esc(r.id)}">${r.locked ? 'View' : 'Edit'}</button>
        <button type="button" data-act="duplicate-role" data-id="${esc(r.id)}">Duplicate</button>
        ${r.locked ? '' : `<button type="button" data-act="delete-role" data-id="${esc(r.id)}">Delete</button>`}</td></tr>`).join('');
    return `<div class="ac-head"><div><h2>Roles</h2></div>
      <button type="button" class="primary" data-act="new-role">＋ New role</button></div>
      <div class="ac-split${editor ? ' is-editing' : ''}"><div class="ac-table-scroll"><table class="ac-table"><thead><tr><th>Role</th><th>Permissions</th><th>People</th><th><span class="sr-only">Actions</span></th></tr></thead>
      <tbody>${cards}</tbody></table></div>${editor}</div>`;
  }

  function roleEditor() {
    const r = ui.role, locked = !!r.locked;
    const checks = groupName => group(groupName).map(entry => `<label class="ac-check"><input type="checkbox" data-act="role-permission" value="${esc(entry.id)}"${r.permissions.includes(entry.id) ? ' checked' : ''}${locked ? ' disabled' : ''}>
      <span><strong>${esc(entry.label)}</strong><small>${esc(entry.description)}</small></span></label>`).join('');
    return `<aside class="ac-editor" aria-labelledby="ac-role-title">
      <div class="ac-editor-head"><h3 id="ac-role-title">${r.id ? (locked ? esc(r.name) : `Edit ${esc(r.name)}`) : 'New role'}</h3>
        <button type="button" class="ac-close" data-act="close-role" aria-label="Close">×</button></div>
      ${locked ? '<p class="ac-muted">The Admin role always has every permission and cannot be changed.</p>' : `
      <label class="ac-field">Name<input class="ac-input" id="ac-role-name" maxlength="60" value="${esc(r.name)}"></label>
      <label class="ac-field">Description<textarea class="ac-input" id="ac-role-description" maxlength="200" rows="2">${esc(r.description)}</textarea></label>`}
      <h4>Actions</h4><div class="ac-checks">${checks('action')}</div>
      <h4>Screens</h4><div class="ac-checks">${checks('screen')}</div>
      ${locked ? '' : `<div class="ac-editor-actions"><span></span><div><button type="button" data-act="close-role">Cancel</button>
        <button type="button" class="primary" data-act="save-role"${ui.busy ? ' disabled' : ''}>${ui.busy ? 'Saving…' : 'Save role'}</button></div></div>`}
    </aside>`;
  }

  function historyTab() {
    const names = roleNames();
    const rows = ui.history.entries.map(e => `<li><time datetime="${esc(e.at)}">${when(e.at)}</time>
      <span class="ac-actor">${esc(e.actor)}</span><span class="ac-line">${summarize(e, ui.data.catalog, names)}</span></li>`).join('');
    return `<div class="ac-head"><div><h2>History</h2></div></div>
      ${ui.history.loaded ? `<ol class="ac-history">${rows || '<li class="ac-muted">No changes yet.</li>'}</ol>
      ${ui.history.next ? '<button type="button" data-act="more-history">Load more</button>' : ''}` : '<p class="ac-muted">Loading history…</p>'}`;
  }

  function settingsTab() {
    const choices = ui.data.roles.filter(r => !r.locked && !r.permissions.includes('manage_access'));
    const locked = !!ui.data.appliedByServer;
    return `<div class="ac-head"><div><h2>Settings</h2></div></div>
      <div class="ac-setting">
        <label class="view-switch"><input type="checkbox" data-act="toggle-applied"${ui.data.applied ? ' checked' : ''}${ui.busy || locked ? ' disabled' : ''}>
          <span class="view-switch-track" aria-hidden="true"></span><span><strong>Apply access rules</strong></span></label>
        <p class="ac-muted">${locked ? 'On the shared server access rules always apply: roles and exceptions govern every feature, and people without roles get the default role.'
          : 'Publishing always requires an explicitly assigned role or personal permission. Off: other features remain available, except access administration. On: roles and exceptions govern all features from the next click.'}</p>
      </div>
      <div class="ac-setting"><label class="ac-field">Default role <span class="ac-muted">for people who have no roles, including new people</span>
        <select class="ac-input" data-act="default-role">${choices.map(r => `<option value="${esc(r.id)}"${r.id === ui.data.defaultRole ? ' selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>
        <p class="ac-muted">Roles that include Manage access cannot be the default.</p></div>
      <div class="ac-setting"><h3>Export and import</h3>
        <div class="ac-buttons"><a class="ac-button" href="/api/access/admin/export" download>↓ Export rules</a>
        <label class="ac-button">↑ Import rules<input type="file" accept=".json,application/json" data-act="import-file" hidden></label></div></div>
      <div class="ac-setting"><h3>Owners</h3><p class="ac-muted">Always have every permission. Change them in the server's access-policy.json file.</p>
        <p>${ui.data.owners.map(o => `<span class="ac-chip">${esc(o)}</span>`).join(' ')}</p></div>`;
  }

  function serverTab() {
    const s = ui.server;
    const head = `<div class="ac-head"><div><h2>Server</h2></div>
      <button type="button" data-act="server-refresh"${s.busy ? ' disabled' : ''}>${s.busy ? 'Refreshing…' : 'Refresh'}</button></div>`;
    if (!s.data) return head + (s.error ? `<div class="ac-alert" role="alert"><span>${esc(s.error)}</span></div>` : '<p class="ac-muted">Loading server status…</p>');
    const { readiness = [], jira, server = {}, backups = {}, events = [] } = s.data;
    const worst = readiness.some(c => c.status === 'fail') ? 'fail' : readiness.some(c => c.status === 'warn') ? 'warn' : 'ok';
    const checks = readiness.map(c => {
      const [mark, word] = READY_MARKS[c.status] || ['?', c.status];
      return `<li class="is-${esc(c.status)}"><span class="ac-mark" aria-hidden="true">${mark}</span><div><strong>${esc(c.title)}</strong><span class="sr-only"> (${word})</span>
        ${c.detail ? `<div class="ac-muted">${esc(c.detail)}</div>` : ''}</div></li>`;
    }).join('');
    const mode = TRAFFIC.find(([id]) => id === jira.mode) || TRAFFIC[0];
    const cooldowns = (jira.cooldowns || []).map(c => `${c.scope === '*' ? 'Everyone' : c.scope}: ${c.secondsLeft} s`).join(', ') || 'None';
    const rate = jira.jiraRateLimit?.lowestRemaining;
    const fact = (term, value) => `<div><dt>${esc(term)}</dt><dd>${value}</dd></div>`;
    const backupText = { off: 'Off on the desktop', waiting: 'The first backup is running',
      ok: `Last ${when(backups.lastSuccess)} (${esc(backups.lastFile)})`, failing: `<span class="ac-bad">Failing: ${esc(backups.lastError)}</span>` }[backups.state] || esc(backups.state);
    return head + `
      <div class="ac-setting"><h3>Readiness</h3>
        <p class="ac-verdict is-${worst}">${esc(readinessVerdict(readiness))}</p>
        <ul class="ac-ready">${checks}</ul>
        <p class="ac-muted">Jira and the public address are checked by <code>py server.py --check</code> on the server, with the same options it starts with.</p></div>
      <div class="ac-setting"><h3>Jira traffic</h3>
        <p><strong>${esc(jira.modeLabel)}</strong>${jira.modeBy ? ` <span class="ac-muted">set by ${esc(jira.modeBy)}${jira.modeAt ? ' ' + when(jira.modeAt) : ''}</span>` : ''}</p>
        ${jira.stopFile ? '<div class="ac-alert" role="alert"><span>A jira-stop file on the server stops all Jira traffic, whatever this switch says. Delete the file to resume.</span></div>' : ''}
        <div class="ac-segs" role="radiogroup" aria-label="Jira traffic">${TRAFFIC.map(([id, text]) => `<label class="ac-seg${jira.mode === id ? ' is-on' : ''}"><input type="radio" name="jira-traffic" value="${id}" data-act="jira-traffic"${jira.mode === id ? ' checked' : ''}${s.busy ? ' disabled' : ''}>${text}</label>`).join('')}</div>
        <p class="ac-muted">${esc(mode[2])} Kept after a restart.</p>
        <dl class="ac-facts">${fact('Jira actions running', `${jira.activeJobs} of ${jira.limits?.maxJobs ?? '?'}`)}${fact('Jira calls in flight', jira.inFlight)}
          ${fact('Jira answering', esc(circuitText(jira.circuit)))}${fact('Slow-down pauses', esc(cooldowns))}
          ${fact('Turned away: Jira busy', Object.values(jira.counts?.denied || {}).reduce((a, b) => a + b, 0))}
          ${rate != null ? fact('Lowest Jira rate limit left', esc(rate)) : ''}</dl></div>
      <div class="ac-setting"><h3>This server</h3>
        <dl class="ac-facts">${fact('Version', esc(`${server.version || ''} ${server.name ? '· ' + server.name : ''}`))}
          ${fact('Address', esc(server.shared ? server.publicUrl : 'This computer only (desktop)'))}
          ${server.listening ? fact('Listening on', esc(server.listening)) : ''}${server.startedAt ? fact('Started', when(server.startedAt)) : ''}
          ${fact('Signed-in sessions', esc(server.sessions ?? 0))}${fact('Backups', backupText)}</dl></div>
      <div class="ac-setting"><h3>Protection events</h3>
        <ol class="ac-history is-events">${events.slice(0, 25).map(e => `<li><time datetime="${esc(e.at)}">${when(e.at)}</time><span class="ac-line">${esc(eventLine(e))}</span></li>`).join('')
          || '<li class="ac-muted">None yet.</li>'}</ol></div>`;
  }

  function confirmTraffic(mode) {
    if (mode === 'on') return setTraffic('on');
    const [, text, detail] = TRAFFIC.find(([id]) => id === mode);
    confirm(mode === 'off' ? 'Stop all traffic to Jira?' : 'Stop writes to Jira?', `<p>${esc(detail)}</p><p class="ac-muted">Everyone is affected from their next Jira call, until an admin turns traffic back on. The choice is kept after a restart.</p>`,
      `Switch to ${text}`, () => setTraffic(mode));
  }

  // ---- Dialog -------------------------------------------------------------------------------------

  function confirm(title, body, action, run) {
    ui.confirm = run;
    ui.dialog.innerHTML = `<h2 id="ac-dialog-title">${esc(title)}</h2>${body}
      <div class="ac-editor-actions"><span></span><div><button type="button" data-act="dialog-cancel">Cancel</button>
      <button type="button" class="primary" data-act="dialog-confirm">${esc(action)}</button></div></div>`;
    if (!ui.dialog.open) ui.dialog.showModal();
    ui.dialog.querySelector('[data-act="dialog-cancel"]').focus();
  }

  function confirmApplied(on) {
    if (!on) return confirm('Stop applying access rules?', '<p>Other features become available again. Publishing and access administration still require approval. Your roles and exceptions are kept.</p>',
      'Stop applying', () => save('settings', { applied: false }));
    const losses = lossesIfApplied(state(), ui.data.owners), names = roleNames();
    const list = losses.length ? `<ul class="ac-losses">${losses.map(l => `<li><strong dir="auto">${esc(l.displayName || l.username)}</strong> loses ${esc(l.lost.map(label).join(', '))}</li>`).join('')}</ul>`
      : '<p>No one listed here loses anything.</p>';
    confirm('Apply access rules?', `${list}<p class="ac-muted">People not listed get the default role (${esc(names[ui.data.defaultRole] || ui.data.defaultRole)}).</p>`,
      'Apply rules', () => save('settings', { applied: true }));
  }

  async function importFile(file) {
    let data;
    try { data = JSON.parse(await file.text()); } catch { ui.error = 'That file is not a PI Planner access export.'; render(); return; }
    try {
      const { diff } = await request('/api/access/admin/import/preview', { data, revision: ui.data.revision });
      const line = summarize({ action: 'import', after: diff }, ui.data.catalog);
      const detail = (title, items) => items.length ? `<p><strong>${title}:</strong> ${esc(items.join(', '))}</p>` : '';
      confirm('Import these access rules?', `<p>${line}</p>${detail('Roles added', diff.roles.added)}${detail('Roles changed', diff.roles.changed)}
        ${detail('Roles removed', diff.roles.removed)}${detail('People added', diff.people.added)}${detail('People changed', diff.people.changed)}
        ${detail('People removed', diff.people.removed)}<p class="ac-muted">Everything else is replaced by the file. Owners are not affected.</p>`,
      'Import', () => save('import', { data }));
    } catch (error) {
      if (error.code === 'ACCESS_CONFLICT') ui.conflict = error.message; else ui.error = error.message;
      render();
    }
  }

  // ---- Events -------------------------------------------------------------------------------------

  function openPerson(username, displayName) {
    const found = ui.data.people.find(p => key(p.username) === key(username));
    if (found?.owner) return;
    ui.person = found ? { username: found.username, displayName: found.displayName, roles: [...found.roles], allow: [...found.allow], block: [...found.block] }
      : { username, displayName: displayName || '', roles: [], allow: [], block: [] };
    ui.search = { query: '', results: [], timer: null, error: '' };
    render();
    ui.root.querySelector('#ac-person-title')?.focus?.();
  }

  function onClick(event) {
    const el = event.target.closest('[data-act],[data-tab]');
    if (!el || !ui.root.contains(el) && !ui.dialog.contains(el)) return;
    if (el.dataset.tab) { ui.tab = el.dataset.tab; ui.person = null; ui.role = null; render(); return; }
    const act = el.dataset.act;
    if (act === 'reload') { ui.conflict = ''; ui.person = null; ui.role = null; load(); }
    else if (act === 'dismiss') { ui.error = ''; render(); }
    else if (act === 'dismiss-notice') { ui.notice = ''; render(); }
    else if (act === 'server-refresh') loadServer();
    else if (act === 'sign-out-person') {
      const name = ui.person.displayName || ui.person.username, username = ui.person.username;
      confirm(`Sign ${name} out everywhere?`, '<p>Their sessions end in every browser now, and the planner forgets their Jira password. Their roles do not change; they can sign in again unless their access or Jira account is removed.</p>',
        'Sign out everywhere', () => signOutPerson(username));
    }
    else if (act === 'edit-person') openPerson(el.dataset.username);
    else if (act === 'pick-person') openPerson(el.dataset.username, el.dataset.display);
    else if (act === 'close-person') { ui.person = null; render(); }
    else if (act === 'save-person') save('person', { ...ui.person }, () => { ui.person = null; say('Saved.'); });
    else if (act === 'remove-person') confirm(`Remove ${ui.person.displayName || ui.person.username}?`,
      '<p>Their roles and exceptions are cleared; they get the default role.</p>', 'Remove', () => save('person/remove', { username: ui.person.username }, () => { ui.person = null; }));
    else if (act === 'new-role') { ui.role = { name: '', description: '', permissions: ['view'] }; render(); ui.root.querySelector('#ac-role-name')?.focus(); }
    else if (act === 'edit-role' || act === 'duplicate-role') {
      const r = ui.data.roles.find(x => x.id === el.dataset.id);
      ui.role = act === 'edit-role' ? { ...r, permissions: [...r.permissions] }
        : { name: `${r.name} copy`.slice(0, 60), description: r.description, permissions: [...r.permissions] };
      render();
    }
    else if (act === 'close-role') { ui.role = null; render(); }
    else if (act === 'save-role') {
      const body = { name: ui.role.name, description: ui.role.description, permissions: ui.role.permissions };
      if (ui.role.id) body.id = ui.role.id;
      save('role', body, () => { ui.role = null; say('Role saved.'); });
    }
    else if (act === 'delete-role') {
      const r = ui.data.roles.find(x => x.id === el.dataset.id);
      const holders = ui.data.people.filter(p => p.managed && p.roles.includes(r.id)).map(p => p.displayName || p.username);
      confirm(`Delete role ${r.name}?`, holders.length ? `<p>${esc(holders.join(', '))} ${holders.length === 1 ? 'loses' : 'lose'} this role.</p>` : '<p>No one has this role.</p>',
        'Delete role', () => save('role/delete', { id: r.id }, () => { if (ui.role?.id === r.id) ui.role = null; }));
    }
    else if (act === 'more-history') loadHistory(true);
    else if (act === 'dialog-cancel') { ui.confirm = null; ui.dialog.close(); render(); }
    else if (act === 'dialog-confirm') { const run = ui.confirm; ui.confirm = null; ui.dialog.close(); if (run) run(); }
  }

  function onInput(event) {
    const el = event.target;
    if (el.id === 'ac-filter') { ui.filter = el.value; ui.root.querySelector('#ac-people').innerHTML = peopleRows(); }
    else if (el.id === 'ac-search') {
      ui.search.query = el.value;
      clearTimeout(ui.search.timer);
      const query = el.value.trim();
      if (query.length < 2) { ui.search.results = []; ui.search.error = ''; ui.root.querySelector('.ac-results').innerHTML = ''; return; }
      ui.search.timer = setTimeout(async () => {
        try { ui.search.results = (await request('/api/jira/users', { query })).users || []; ui.search.error = ui.search.results.length ? '' : 'No Jira people match.'; }
        catch (error) { ui.search.results = []; ui.search.error = error.message; }
        if (ui.search.query.trim() === query) { const box = ui.root.querySelector('.ac-results'); if (box) box.innerHTML = searchResults(); }
      }, 250);
    }
    else if (el.id === 'ac-role-name') ui.role.name = el.value;
    else if (el.id === 'ac-role-description') ui.role.description = el.value;
  }

  function onChange(event) {
    const el = event.target, act = el.dataset.act;
    if (act === 'person-role') {
      ui.person.roles = el.checked ? [...ui.person.roles, el.value] : ui.person.roles.filter(r => r !== el.value);
      render();
    } else if (act === 'exception') {
      ui.person = withException(ui.person, el.dataset.id, el.value);
      render();
      ui.root.querySelector(`input[name="ex-${CSS.escape(el.dataset.id)}"]:checked`)?.focus();
    } else if (act === 'role-permission') {
      ui.role.permissions = el.checked ? [...ui.role.permissions, el.value] : ui.role.permissions.filter(p => p !== el.value);
    } else if (act === 'toggle-applied') {
      el.checked = ui.data.applied;
      confirmApplied(!ui.data.applied);
    } else if (act === 'jira-traffic') {
      const mode = el.value;
      el.checked = false;
      render();
      confirmTraffic(mode);
    } else if (act === 'default-role') {
      save('settings', { defaultRole: el.value });
    } else if (act === 'import-file' && el.files[0]) {
      importFile(el.files[0]);
      el.value = '';
    }
  }

  function mount(host) {
    ui.host = host;
    host.innerHTML = '<div class="ac"></div><dialog class="ac-dialog" aria-labelledby="ac-dialog-title"></dialog><p class="sr-only" aria-live="polite"></p>';
    ui.root = host.querySelector('.ac');
    ui.dialog = host.querySelector('.ac-dialog');
    ui.live = host.querySelector('[aria-live]');
    for (const target of [ui.root, ui.dialog]) {
      target.addEventListener('click', onClick);
      target.addEventListener('input', onInput);
      target.addEventListener('change', onChange);
    }
    ui.dialog.addEventListener('close', () => { ui.confirm = null; });
    render();
    load();
  }

  window.PIPlannerAccessAdmin = { mount, evaluate, normalize, lossesIfApplied, summarize, fullLabel, exceptionMode, withException, personRow, esc,
    readinessVerdict, eventLine, circuitText };
})();
