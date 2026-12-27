/* Daily focus: local priorities and progress, with read-only live Jira discovery. */
(() => {
  'use strict';
  const GRADES = { A: { label: 'Critical', hint: 'Must move today' }, B: { label: 'High', hint: 'Make room today' }, C: { label: 'Watch', hint: 'Keep in sight' } };
  const STATUSES = { todo: 'To do', doing: 'In progress', blocked: 'Needs attention', done: 'Done' };
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const trim = value => String(value ?? '').trim();
  function dayInTimezone(date = new Date(), timezone = 'Asia/Tehran') {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    return ['year', 'month', 'day'].map(key => parts.find(p => p.type === key).value).join('-');
  }
  function shiftDay(day, delta) {
    const date = new Date(`${day}T12:00:00Z`);
    if (!Number.isFinite(date.getTime())) return day;
    date.setUTCDate(date.getUTCDate() + delta);
    return date.toISOString().slice(0, 10);
  }
  const gradeRank = grade => ({ A: 0, B: 1, C: 2 })[grade] ?? 3;
  function matchesItem(item, filters = {}, username = '') {
    if (filters.lineId && filters.lineId !== 'all' && String(item.lineId) !== String(filters.lineId) && String(item.targetLineId) !== String(filters.lineId)) return false;
    if (filters.team && filters.team !== 'all' && item.team !== filters.team) return false;
    if (filters.grade && filters.grade !== 'all' && item.grade !== filters.grade) return false;
    if (filters.status && filters.status !== 'all' && item.status !== filters.status) return false;
    const person = trim(username).toLowerCase();
    if (filters.mine && (!person || ![item.owner, item.createdBy].some(value => trim(value).toLowerCase() === person))) return false;
    const query = trim(filters.search).toLowerCase();
    return !query || [item.title, item.whyToday, item.issueKey, item.team, item.owner, item.createdBy].some(value => String(value || '').toLowerCase().includes(query));
  }
  function sortItems(items) {
    return [...items].sort((a, b) => Number(a.status === 'done') - Number(b.status === 'done') || gradeRank(a.grade) - gradeRank(b.grade) || Number(b.status === 'blocked') - Number(a.status === 'blocked') || String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(a.id).localeCompare(String(b.id)));
  }
  const persianDeadlineFormat = new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
  function deadlineInfo(value, referenceDay, status = '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return null;
    const date = new Date(`${value}T12:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
    const parts = persianDeadlineFormat.formatToParts(date);
    const persian = ['year', 'month', 'day'].map(key => parts.find(part => part.type === key).value).join('/');
    const days = Math.round((date.getTime() - new Date(`${referenceDay}T12:00:00Z`).getTime()) / 86400000);
    const tone = status === 'done' ? 'done' : days < 0 ? 'overdue' : days === 0 ? 'today' : 'upcoming';
    const label = tone === 'done' ? 'Completed' : days < 0 ? `${Math.abs(days)}d overdue` : days === 0 ? 'Due today' : days === 1 ? 'Due tomorrow' : Number.isFinite(days) ? `Due in ${days}d` : 'Deadline';
    return { iso: value, persian, days, tone, label };
  }
  function jqlPresets(day, today) {
    const current = day === today;
    const start = current ? 'startOfDay()' : `"${day}"`;
    const end = current ? 'endOfDay()' : `"${shiftDay(day, 1)}"`;
    const upper = current ? '<=' : '<';
    return [
      { name: 'Due today', jql: `duedate >= ${start} AND duedate ${upper} ${end} AND statusCategory != Done ORDER BY priority DESC` },
      { name: 'Changed today', jql: `updated >= ${start} AND updated ${upper} ${end} ORDER BY updated DESC` },
      { name: 'My open work', jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY priority DESC, updated DESC' },
      { name: 'New today', jql: `created >= ${start} AND created ${upper} ${end} ORDER BY priority DESC, created DESC` },
    ];
  }
  // What's new: a team sees its own line's posts that are for the whole line or name that team.
  function postsForTeam(posts, lines, team) {
    const home = (lines || []).find(row => (row.teams || []).includes(team));
    if (!home) return [];
    return (posts || []).filter(post => String(post.lineId) === String(home.id) && (!post.teams?.length || post.teams.includes(team)))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }
  const helpers = { escapeHTML, dayInTimezone, shiftDay, gradeRank, matchesItem, sortItems, jqlPresets, deadlineInfo, postsForTeam };
  if (typeof module !== 'undefined' && module.exports) module.exports = helpers;
  if (typeof window === 'undefined') return;

  const icon = (name, size = 18) => {
    const paths = {
      spark: '<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z"/>',
      plus: '<path d="M12 5v14M5 12h14"/>',
      arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
      left: '<path d="m14 6-6 6 6 6"/>',
      right: '<path d="m10 6 6 6-6 6"/>',
      refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 18 17"/>',
      code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18"/>',
      check: '<path d="m5 12 4 4L19 6"/>',
      flag: '<path d="M5 21V4m0 0c4-5 10 5 14 0v10c-4 5-10-5-14 0"/>',
      clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
      search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
      settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
      alert: '<path d="m12 3 10 18H2Z"/><path d="M12 9v4m0 4h.01"/>',
      news: '<path d="M4 5h13v14H6a2 2 0 0 1-2-2Z"/><path d="M17 9h3v8a2 2 0 0 1-2 2"/><path d="M8 9h5M8 13h5"/>',
      link: '<path d="M14 3h7v7m0-7L10 14"/><path d="M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/>',
    };
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.spark}</svg>`;
  };
  const h = escapeHTML;
  const option = (value, label, chosen) => `<option value="${h(value)}"${String(value) === String(chosen) ? ' selected' : ''}>${h(label)}</option>`;
  const safeURL = value => { try { const url = new URL(value, window.location.origin); return ['http:', 'https:'].includes(url.protocol) ? url.href : ''; } catch { return ''; } };
  const dateLabel = day => { try { return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`)); } catch { return day; } };
  let mounted = null;
  // JQL typing suggestions: Jira's fields and functions are read once per page; values per field and typed text.
  let jqlHints = null;
  const jqlValueCache = new Map();
  const jqlData = () => jqlHints || (jqlHints = request('/api/trending/jql/autocomplete').catch(() => null));
  const jqlValues = (field, value) => request(`/api/trending/jql/suggestions?field=${encodeURIComponent(field)}&value=${encodeURIComponent(value)}`).then(result => result.results || []);

  async function request(url, body) {
    if (typeof api === 'function') return api(url, body);
    const response = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok || result.success === false) throw new Error(result.message || result.error || 'The request could not be completed.');
    return result;
  }

  function mount(host, options = {}) {
    if (!host) return;
    if (mounted) mounted.dispose();
    const state = { host, options, payload: null, day: '', filters: { lineId: 'all', team: 'all', grade: 'all', status: 'all', mine: false, search: '' }, queryOpen: false, jql: '', queryResults: null, queryBusy: false, queryRequestId: 0, liveResults: false, lastQueryAt: '', lastQueryMs: 0, error: '', success: '', loading: true, requestId: 0, lastRefresh: '', dialog: null, disposed: false, allNews: false };
    let interval;
    const today = () => state.payload?.today || dayInTimezone();
    const isToday = () => state.day === today();
    const lines = () => state.payload?.lines || [];
    const line = id => lines().find(row => String(row.id) === String(id));
    const selectedLine = () => line(state.filters.lineId);
    const currentLineId = () => state.filters.lineId !== 'all' ? state.filters.lineId : lines().find(row => row.teams?.includes(options.team))?.id || lines()[0]?.id || '';
    const username = () => state.payload?.viewer?.username || '';
    const editingForm = () => state.dialog?.open || host.contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    function resetQuery() { state.queryRequestId++; state.queryBusy = false; state.queryResults = null; state.liveResults = false; state.lastQueryAt = ''; state.lastQueryMs = 0; }
    const incomingFor = item => item.targetLineId && !item.adopted && state.filters.lineId !== 'all' && String(item.targetLineId) === String(state.filters.lineId);
    const announce = (text, error = false) => { state.error = error ? text : ''; state.success = error ? '' : text; renderNotice(); };

    function renderNotice() {
      const node = host.querySelector('[data-tr-notice]');
      if (!node) return;
      node.hidden = !state.error && !state.success;
      node.className = `tr-notice ${state.error ? 'is-error' : ''}`;
      node.setAttribute('role', state.error ? 'alert' : 'status');
      node.innerHTML = state.error || state.success ? `<span>${icon(state.error ? 'alert' : 'check', 17)} ${h(state.error || state.success)}</span><button type="button" data-tr-dismiss aria-label="Dismiss message">×</button>` : '';
      node.querySelector('[data-tr-dismiss]')?.addEventListener('click', () => { state.error = ''; state.success = ''; renderNotice(); });
    }

    async function load({ quiet = false, initial = false, background = false } = {}) {
      const id = ++state.requestId;
      if (!quiet) { state.loading = true; render(); }
      try {
        let payload = await request(`/api/trending${state.day ? '?day=' + encodeURIComponent(state.day) : ''}`);
        if (state.disposed || !host.isConnected || id !== state.requestId) return;
        if (background && editingForm()) return;
        if (state.payload && state.day === state.payload.today && payload.today !== state.payload.today) {
          const newDay = payload.today;
          resetQuery();
          payload = await request(`/api/trending?day=${encodeURIComponent(newDay)}`);
          if (state.disposed || !host.isConnected || id !== state.requestId) return;
          if (background && editingForm()) return;
          state.jql = selectedLine()?.jql || jqlPresets(newDay, newDay)[0].jql;
          state.success = 'A new day has started. Yesterday’s focus is available in daily history.';
        }
        state.payload = payload;
        state.day = payload.day || payload.date || payload.today;
        state.lastRefresh = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        state.loading = false;
        state.error = '';
        if (initial) {
          const own = lines().find(row => row.teams?.includes(options.team));
          if (own) state.filters.lineId = String(own.id);
          state.jql = selectedLine()?.jql || jqlPresets(state.day, today())[0].jql;
        }
        if (!background || !editingForm()) render();
      } catch (error) {
        if (state.disposed || id !== state.requestId) return;
        state.loading = false;
        state.error = error.message;
        if (!background || !editingForm()) render();
      }
    }

    function itemCard(item, incoming = false) {
      const grade = GRADES[item.grade] ? item.grade : 'C';
      const target = line(item.targetLineId);
      const origin = line(item.lineId);
      const history = !isToday();
      const canTrack = !history && item.canTrack;
      const canEdit = !history && item.canEdit;
      const deadline = deadlineInfo(item.deadline, state.day, item.status);
      return `<article class="tr-card grade-${grade.toLowerCase()}${item.status === 'done' ? ' is-done' : ''}${incoming ? ' is-request' : ''}" data-item-id="${h(item.id)}">
        <div class="tr-card-top"><span class="tr-grade${incoming ? ' tr-request-grade' : ''}">${incoming ? icon('arrow', 14) + ' Line request' : `<b>${grade}</b> ${GRADES[grade].label}`}</span><span class="tr-status status-${h(item.status)}"><i></i>${h(STATUSES[item.status] || 'To do')}</span></div>
        <h3 dir="auto">${h(item.title)}</h3>
        <p class="tr-why" dir="auto"><span>WHY TODAY</span>${h(item.whyToday || 'No context added.')}</p>
        <div class="tr-deadline ${deadline ? `is-${deadline.tone}` : 'is-unset'}">${icon('clock', 14)}<span>${deadline ? `Deadline <time datetime="${h(deadline.iso)}" title="Persian calendar"><bdi dir="ltr">${h(deadline.persian.replace(/\d/g, digit => '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]))}</bdi></time>` : 'No deadline set'}</span>${deadline ? `<strong>${h(deadline.label)}</strong>` : canEdit && !incoming ? `<button type="button" data-tr-deadline="${h(item.id)}" class="tr-text-button">Set deadline</button>` : ''}</div>
        <div class="tr-card-meta"><span class="tr-avatar" title="${h(item.owner || 'Unassigned')}">${h((item.owner || '?').slice(0, 2).toUpperCase())}</span><span><strong>${h(item.owner || 'Unassigned')}</strong><small>${h(item.team || origin?.name || 'No team')}</small></span>${item.issueKey ? `<a class="tr-issue-key" href="/story/${encodeURIComponent(item.issueKey)}" title="Open ${h(item.issueKey)}" target="_blank" rel="noopener noreferrer">${h(item.issueKey)} ${icon('link', 10)}</a>` : ''}</div>
        ${state.filters.lineId === 'all' || incoming ? `<div class="tr-route">${h(origin?.name || 'Unknown line')}${target ? ` ${icon('arrow', 12)} ${h(target.name)}` : ''}${item.adopted ? '<span>Adopted by receiving line</span>' : ''}</div>` : target ? `<div class="tr-route">${icon('arrow', 12)} Requested from ${h(target.name)} · ${item.adopted ? 'Adopted' : 'Awaiting their review'}</div>` : ''}
        <div class="tr-card-actions">${incoming && item.canAdopt && !history ? `<button type="button" class="tr-adopt" data-tr-adopt="${h(item.id)}">${icon('plus', 14)} Adopt for our line</button>` : canTrack && !incoming ? `<label class="tr-progress-label"><span class="tr-sr">Progress for ${h(item.title)}</span><select data-tr-status="${h(item.id)}" aria-label="Progress for ${h(item.title)}">${Object.entries(STATUSES).map(([value, label]) => option(value, label, item.status)).join('')}</select></label>` : `<span class="tr-readonly">${history ? 'Archived daily focus' : incoming ? 'Receiving supervisor reviews' : 'Progress tracked by owner'}</span>`}${canEdit && !incoming ? `<button type="button" data-tr-edit="${h(item.id)}" class="tr-text-button">Edit</button>` : ''}${history && item.status !== 'done' && item.canRenew ? `<button type="button" data-tr-renew="${h(item.id)}" class="tr-text-button">${icon('refresh', 13)} Renew today</button>` : ''}</div>
      </article>`;
    }

    function render() {
      if (state.disposed || !host.isConnected) return;
      if (state.dialog?.open) return;
      host.className = 'trending';
      if (!state.payload && state.loading) { host.innerHTML = `<div class="tr-loading" role="status"><span class="tr-loading-dot"></span> Loading today’s focus…</div>`; return; }
      if (!state.payload) { host.innerHTML = `<div class="tr-failure">${icon('alert', 30)}<h2>Daily focus could not load</h2><p>${h(state.error)}</p><button type="button" data-tr-reload>Try again</button></div>`; bind(); return; }
      const allItems = state.payload.items || [];
      const scoped = allItems.filter(item => matchesItem(item, { lineId: state.filters.lineId, team: state.filters.team }));
      const incoming = sortItems(allItems.filter(item => incomingFor(item) && matchesItem(item, state.filters, username())));
      const visible = sortItems(allItems.filter(item => matchesItem(item, state.filters, username()) && !(state.filters.lineId !== 'all' && String(item.lineId) !== String(state.filters.lineId))));
      const focus = scoped.filter(item => state.filters.lineId === 'all' || String(item.lineId) === String(state.filters.lineId));
      const active = focus.filter(item => item.status !== 'done');
      const done = focus.filter(item => item.status === 'done').length;
      const critical = active.filter(item => item.grade === 'A').length;
      const blocked = active.filter(item => item.status === 'blocked').length;
      const percent = focus.length ? Math.round(done / focus.length * 100) : 0;
      const current = selectedLine();
      const teams = current?.teams || [...new Set(lines().flatMap(row => row.teams || []))];
      const canSubmit = isToday() && lines().some(row => row.canSubmit !== false);
      host.innerHTML = `
        <section class="tr-hero"><div class="tr-hero-copy"><div class="tr-kicker"><span class="tr-live-dot"></span>${isToday() ? 'TODAY’S SIGNAL' : 'DAILY HISTORY'}<span class="tr-kicker-line"></span>${h(state.payload.timezone || 'Asia/Tehran')}</div><h2>What matters <em>${isToday() ? 'today.' : 'that day.'}</em></h2><p>A clear signal for every line. Give the right work attention, then keep it moving.</p></div><div class="tr-hero-aside"><span class="tr-day-label">${h(dateLabel(state.day))}</span><div class="tr-date-nav"><button type="button" data-tr-day="${h(shiftDay(state.day, -1))}" aria-label="Previous day">${icon('left', 17)}</button><input type="date" value="${h(state.day)}" max="${h(today())}" data-tr-date aria-label="Daily focus date"><button type="button" data-tr-day="${h(shiftDay(state.day, 1))}" aria-label="Next day"${state.day >= today() ? ' disabled' : ''}>${icon('right', 17)}</button></div><div class="tr-day-tools">${!isToday() ? '<button type="button" data-tr-today>Back to today</button>' : `<span>${icon('clock', 13)} Priorities expire at midnight</span>`}<button type="button" data-tr-reload aria-label="Refresh daily focus" title="Refresh daily focus">${icon('refresh', 14)}</button></div></div></section>
        <div data-tr-notice></div>
        ${!isToday() ? `<div class="tr-history-note">${icon('clock', 17)} <span>This is the record for ${h(state.day)}. Unfinished work needs an explicit renewal to become today’s focus.</span></div>` : ''}
        <div class="tr-layout"><aside class="tr-sidebar"><div class="tr-side-heading"><span>OPERATING LINES</span>${state.payload.canManageLines ? `<button type="button" data-tr-new-line aria-label="Create a line" title="Create a line">${icon('plus', 15)}</button>` : ''}</div><nav class="tr-lines" aria-label="Filter daily focus by line"><button type="button" data-tr-line="all" class="${state.filters.lineId === 'all' ? 'is-selected' : ''}"${state.filters.lineId === 'all' ? ' aria-current="true"' : ''}><span class="tr-line-icon">${icon('spark', 16)}</span><span>All lines<small>The whole picture</small></span><b>${allItems.length}</b></button>${lines().map(row => `<button type="button" data-tr-line="${h(row.id)}" class="${String(row.id) === String(state.filters.lineId) ? 'is-selected' : ''}"${String(row.id) === String(state.filters.lineId) ? ' aria-current="true"' : ''}><span class="tr-line-icon">${h(row.name?.slice(0, 1) || 'L')}</span><span>${h(row.name)}<small>${h((row.teams || []).join(' · ') || 'No teams assigned')}</small></span><b>${allItems.filter(item => String(item.lineId) === String(row.id)).length}</b></button>`).join('')}</nav><div class="tr-grade-key"><strong>A shared language</strong>${Object.entries(GRADES).map(([grade, info]) => `<div><span class="tr-grade-letter grade-${grade.toLowerCase()}">${grade}</span><span>${info.label}<small>${info.hint}</small></span></div>`).join('')}<p>Each line decides what earns a grade. Tomorrow starts fresh.</p></div>${current ? `<div class="tr-line-rules"><div><strong>${h(current.name)} rules</strong>${current.canManage || state.payload.canManageLines ? `<button type="button" data-tr-config="${h(current.id)}" aria-label="Configure ${h(current.name)}">${icon('settings', 15)}</button>` : ''}</div><p dir="auto">${h(current.rules || 'Supervisors set the daily signal. Specialists add work and track progress.')}</p>${current.supervisors?.length ? `<small>Supervisors · ${h(current.supervisors.join(', '))}</small>` : ''}</div>` : ''}</aside>
        <section class="tr-main" aria-label="Daily focus workspace">${newsPanel()}<div class="tr-stat-grid"><div class="tr-stat"><span>${isToday() ? 'Today’s focus' : 'Daily focus'}</span><strong>${active.length}<small>open items</small></strong><div class="tr-completion-track"><span style="width:${percent}%"></span></div><small>${done} of ${focus.length} completed</small></div><div class="tr-stat tr-stat-critical"><span>${icon('flag', 16)} Critical</span><strong>${critical}<small>must move today</small></strong><small>Grade A · highest attention</small></div><div class="tr-stat tr-stat-attention"><span>${icon('alert', 16)} Needs attention</span><strong>${blocked}<small>waiting for help</small></strong><small>Unblock the next step</small></div></div>
        <div class="tr-board-head"><div><div class="tr-section-kicker">DAILY FOCUS BOARD</div><h3>${h(current?.name || 'Across all lines')}<span>${visible.length}</span></h3></div><div class="tr-board-buttons"><button type="button" data-tr-query-toggle aria-expanded="${state.queryOpen}" class="${state.queryOpen ? 'is-selected' : ''}">${icon('code', 16)} Live JQL</button><button type="button" data-tr-new-attention${canSubmit ? '' : ' disabled'}>${icon('alert', 15)} Raise attention</button><button type="button" class="tr-primary" data-tr-new${canSubmit ? '' : ' disabled'}>${icon('plus', 16)} Add focus</button></div></div>
        ${state.queryOpen ? queryPanel() : ''}
        <div class="tr-filters"><div class="tr-filter-pills" role="group" aria-label="Filter focus items"><button type="button" data-tr-mine="false" class="${!state.filters.mine ? 'is-active' : ''}" aria-pressed="${!state.filters.mine}">Everyone</button><button type="button" data-tr-mine="true" class="${state.filters.mine ? 'is-active' : ''}" aria-pressed="${state.filters.mine}">My work</button></div><select data-tr-filter="team" aria-label="Filter by team">${option('all', 'All teams', state.filters.team)}${teams.map(value => option(value, value, state.filters.team)).join('')}</select><select data-tr-filter="grade" aria-label="Filter by grade">${option('all', 'All grades', state.filters.grade)}${Object.entries(GRADES).map(([value, info]) => option(value, `${value} · ${info.label}`, state.filters.grade)).join('')}</select><select data-tr-filter="status" aria-label="Filter by progress">${option('all', 'All progress', state.filters.status)}${Object.entries(STATUSES).map(([value, label]) => option(value, label, state.filters.status)).join('')}</select><label class="tr-search">${icon('search', 15)}<input type="search" data-tr-search value="${h(state.filters.search)}" placeholder="Find work or a person" aria-label="Search daily focus"></label></div>
        ${incoming.length ? `<section class="tr-incoming"><div class="tr-incoming-heading"><span>${icon('arrow', 17)} Requests from other lines <b>${incoming.length}</b></span><small>The receiving supervisor chooses whether to adopt and grade.</small></div><div class="tr-cards">${incoming.map(item => itemCard(item, true)).join('')}</div></section>` : ''}
        <div class="tr-cards" data-tr-cards>${visible.map(item => itemCard(item)).join('')}</div>
        ${!visible.length ? `<div class="tr-empty">${icon(lines().length ? 'spark' : 'flag', 34)}<h3>${!lines().length ? 'Give every team a home.' : allItems.length ? 'No focus items match.' : isToday() ? 'A fresh day. A clear focus.' : 'No focus was recorded.'}</h3><p>${!lines().length ? 'Create an operating line, group its teams, and name the supervisors who set its daily priorities.' : allItems.length ? 'Adjust the filters to see more work.' : isToday() ? 'Add the work that matters today, or use live JQL to discover the next signal.' : 'Choose another day to browse the daily record.'}</p>${!lines().length && state.payload.canManageLines ? '<button type="button" class="tr-primary" data-tr-new-line>Create first line</button>' : canSubmit ? '<button type="button" class="tr-primary" data-tr-new>Add today’s first focus</button>' : ''}</div>` : ''}
        <div class="tr-board-foot"><span>${icon('clock', 13)} ${h(isToday() ? 'Today only · renew deliberately tomorrow' : 'Daily history · preserved for tracking')}</span><span>Updated ${h(state.lastRefresh)} · refreshes every minute</span></div></section></div>`;
      renderNotice();
      bind();
    }

    function newsPanel() {
      const team = options.team || '';
      const home = lines().find(row => row.teams?.includes(team));
      const posts = postsForTeam(state.payload.posts, lines(), team);
      const shown = state.allNews ? posts : posts.slice(0, 3);
      const when = value => { try { return new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };
      const card = post => `<article class="tr-news-card"><div class="tr-news-top"><h4 dir="auto">${h(post.title)}</h4>${post.canEdit ? `<span class="tr-news-actions"><button type="button" class="tr-text-button" data-tr-post-edit="${h(post.id)}">Edit</button><button type="button" class="tr-text-button" data-tr-post-delete="${h(post.id)}">Delete</button></span>` : ''}</div>${post.body ? `<p dir="auto">${h(post.body)}</p>` : ''}<small>${h(post.authorName || post.createdBy)} · ${h(when(post.createdAt))} · ${h(post.teams?.length ? post.teams.join(', ') : 'Whole line')}</small></article>`;
      const empty = !home ? `${h(team || 'This team')} is not in a line yet, so it has no news.` : `No news for ${h(team)} yet.`;
      return `<section class="tr-news" aria-label="What’s new for ${h(team)}"><div class="tr-news-head"><h3>${icon('news', 17)} What’s new <span>for ${h(team || '—')}</span></h3>${home?.canWrite ? `<button type="button" class="tr-primary" data-tr-post-new>${icon('plus', 15)} Write</button>` : ''}</div>${posts.length ? `<div class="tr-news-list">${shown.map(card).join('')}</div>${posts.length > 3 ? `<button type="button" class="tr-text-button tr-news-more" data-tr-news-more>${state.allNews ? 'Show less' : `Show all ${posts.length}`}</button>` : ''}` : `<p class="tr-news-empty">${empty}</p>`}</section>`;
    }

    function postDialog(post = null) {
      const home = post ? line(post.lineId) : lines().find(row => row.teams?.includes(options.team));
      if (!home) return;
      const teams = [...new Set([...(home.teams || []), ...(post?.teams || [])])];
      const chosen = post ? post.teams || [] : [];
      const content = `<div class="tr-form-grid">${formField('Title', `<input name="title" value="${h(post?.title || '')}" maxlength="180" required autofocus dir="auto">`, '', true)}${formField('Text', `<textarea name="body" rows="5" maxlength="4000" dir="auto">${h(post?.body || '')}</textarea>`, '', true)}<fieldset class="tr-team-choices tr-field-wide"><legend>Which teams see it?</legend>${teams.map(value => `<label><input type="checkbox" name="teams" value="${h(value)}"${chosen.includes(value) ? ' checked' : ''}><span>${h(value)}</span></label>`).join('')}<p class="tr-form-note">Leave all unticked for the whole ${h(home.name)}.</p></fieldset></div>`;
      const dialog = createDialog(post ? 'Edit post' : `What’s new · ${home.name}`, 'Teams see posts in Trending for the team they choose at the top of the page.', content, post ? 'Save' : 'Post', 'WHAT’S NEW');
      dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        const fields = new FormData(event.target);
        const body = { lineId: home.id, title: fields.get('title'), body: fields.get('body'), teams: fields.getAll('teams') };
        if (post) { body.id = post.id; body.version = post.version; }
        dialog.querySelector('[type="submit"]').disabled = true;
        await savePost(body, post ? 'Post saved.' : 'Posted to What’s new.', dialog);
      };
    }

    async function savePost(body, successText, dialog = null) {
      try {
        await request('/api/trending/posts', body);
        if (state.disposed || !host.isConnected) return;
        if (dialog) closeDialog(dialog);
        state.success = successText;
        state.error = '';
        await load({ quiet: true });
      } catch (error) {
        if (state.disposed) return;
        if (dialog) dialogError(dialog, error.message);
        else { announce(error.message, true); render(); }
      }
    }

    function queryPanel() {
      const results = state.queryResults;
      const count = results?.issues?.length || 0;
      const more = Number(results?.total) > count;
      const presets = `${selectedLine()?.jql ? '<button type="button" data-tr-preset="line">Line’s saved query</button>' : ''}${jqlPresets(state.day, today()).map((preset, index) => `<button type="button" data-tr-preset="${index}">${h(preset.name)}</button>`).join('')}`;
      const table = results?.issues?.length ? `<div class="tr-result-table-wrap"><table class="tr-result-table"><thead><tr><th>Key</th><th>Summary</th><th>Status</th><th>Assignee</th><th><span class="tr-sr">Add to daily focus</span></th></tr></thead><tbody>${results.issues.map((issue, index) => `<tr><td>${safeURL(issue.url) ? `<a href="${h(safeURL(issue.url))}" target="_blank" rel="noopener noreferrer">${h(issue.key)}</a>` : h(issue.key)}</td><td dir="auto">${h(issue.summary)}</td><td><span class="tr-jql-status">${h(issue.status || '—')}</span></td><td>${h(issue.assignee || 'Unassigned')}</td><td><button type="button" data-tr-add-result="${index}"${isToday() ? '' : ' disabled'} title="Add to today’s focus">${icon('plus', 13)} Focus</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="tr-query-empty">No issues match this query.</p>';
      return `<section class="tr-query" aria-label="Search Jira with JQL">
        <form data-tr-query-form class="tr-jql-bar">
          <span class="tr-jql-state" data-tr-jql-state aria-hidden="true">${icon('search', 16)}</span>
          <label class="tr-sr" for="tr-jql-input">JQL query</label>
          <textarea id="tr-jql-input" name="jql" rows="1" spellcheck="false" autocomplete="off" placeholder="Search with JQL, or type an issue key such as DEV-101 for its linked issues, subtasks or parent" title="Tip: type just an issue key (DEV-101) and pick a quick search such as Linked issues of DEV-101. It runs at once.">${h(state.jql)}</textarea>
          <button type="submit" class="tr-primary tr-jql-run"${state.queryBusy || !lines().length ? ' disabled' : ''}>${state.queryBusy ? 'Searching…' : 'Search'}</button>
        </form>
        <p class="tr-jql-hint" data-tr-jql-hint role="status"></p>
        <div class="tr-jql-sub"><div class="tr-query-presets" title="Today presets use Jira’s timezone; the board uses Tehran time.">${presets}</div><span class="tr-jql-scope">${h(line(currentLineId())?.name || 'Selected line')} only · read-only</span></div>
        ${results ? `<div class="tr-query-results"><div class="tr-results-count"><strong>${count}${more ? ` of ${h(results.total)}` : ''} issues</strong><span>Checked ${h(state.lastQueryAt)}</span><label class="tr-jql-auto" title="Runs every 5 minutes while this tab is visible. Editing the query stops it."><input type="checkbox" data-tr-live-results${state.liveResults ? ' checked' : ''}> Auto-refresh</label></div>${results.message ? `<p class="tr-query-message">${h(results.message)}</p>` : ''}${table}${more ? '<p class="tr-query-limit">Showing the first 50. Narrow the query to see the rest.</p>' : ''}</div>` : ''}
      </section>`;
    }

    // The icon at the start of the JQL bar: a tick when the query is complete, a cross and a hint when it has a mistake.
    function showJqlState(result) {
      const node = host.querySelector('[data-tr-jql-state]');
      const hint = host.querySelector('[data-tr-jql-hint]');
      if (!node || !hint) return;
      node.dataset.state = result.state;
      node.innerHTML = icon(result.state === 'valid' ? 'check' : result.state === 'invalid' ? 'alert' : 'search', 16);
      node.title = result.state === 'valid' ? 'Looks like complete JQL' : result.state === 'invalid' ? 'This JQL has a mistake' : '';
      hint.textContent = result.state === 'invalid' ? `Check the JQL near “${result.near}”.` : '';
    }

    function bind() {
      host.querySelectorAll('[data-tr-reload]').forEach(el => el.onclick = () => load());
      host.querySelectorAll('[data-tr-dismiss]').forEach(el => el.onclick = () => { state.error = ''; state.success = ''; renderNotice(); });
      host.querySelectorAll('[data-tr-day]').forEach(el => el.onclick = () => changeDay(el.dataset.trDay));
      host.querySelector('[data-tr-date]')?.addEventListener('change', event => changeDay(event.target.value));
      host.querySelector('[data-tr-today]')?.addEventListener('click', () => changeDay(today()));
      host.querySelectorAll('[data-tr-line]').forEach(el => el.onclick = () => {
        state.filters.lineId = el.dataset.trLine;
        state.filters.team = 'all';
        resetQuery();
        state.jql = selectedLine()?.jql || state.jql || jqlPresets(state.day, today())[0].jql;
        render();
      });
      host.querySelectorAll('[data-tr-filter]').forEach(el => el.onchange = () => { state.filters[el.dataset.trFilter] = el.value; render(); });
      host.querySelectorAll('[data-tr-mine]').forEach(el => el.onclick = () => { state.filters.mine = el.dataset.trMine === 'true'; render(); });
      host.querySelector('[data-tr-search]')?.addEventListener('input', event => {
        const position = event.target.selectionStart;
        state.filters.search = event.target.value;
        render();
        const input = host.querySelector('[data-tr-search]');
        input?.focus();
        try { input?.setSelectionRange(position, position); } catch { /* Search inputs vary across browsers. */ }
      });
      host.querySelectorAll('[data-tr-new]').forEach(el => el.onclick = () => itemDialog());
      host.querySelectorAll('[data-tr-new-attention]').forEach(el => el.onclick = () => itemDialog({ status: 'blocked' }));
      host.querySelectorAll('[data-tr-new-line]').forEach(el => el.onclick = () => lineDialog());
      const post = id => (state.payload.posts || []).find(row => String(row.id) === id);
      host.querySelector('[data-tr-post-new]')?.addEventListener('click', () => postDialog());
      host.querySelectorAll('[data-tr-post-edit]').forEach(el => el.onclick = () => postDialog(post(el.dataset.trPostEdit)));
      host.querySelectorAll('[data-tr-post-delete]').forEach(el => el.onclick = () => {
        const row = post(el.dataset.trPostDelete);
        // A second click confirms, so no browser dialog blocks the page.
        if (el.dataset.confirm !== '1') { el.dataset.confirm = '1'; el.textContent = 'Delete for everyone?'; return; }
        el.disabled = true;
        savePost({ id: row.id, version: row.version, action: 'delete' }, 'Post deleted.');
      });
      host.querySelector('[data-tr-news-more]')?.addEventListener('click', () => { state.allNews = !state.allNews; render(); });
      host.querySelectorAll('[data-tr-config]').forEach(el => el.onclick = () => lineDialog(line(el.dataset.trConfig)));
      host.querySelectorAll('[data-tr-edit]').forEach(el => el.onclick = () => itemDialog(state.payload.items.find(item => String(item.id) === el.dataset.trEdit)));
      host.querySelectorAll('[data-tr-deadline]').forEach(el => el.onclick = () => { itemDialog(state.payload.items.find(item => String(item.id) === el.dataset.trDeadline)); state.dialog?.querySelector('[name="deadline"]')?.focus(); });
      host.querySelectorAll('[data-tr-status]').forEach(el => el.onchange = async () => {
        const item = state.payload.items.find(row => String(row.id) === el.dataset.trStatus);
        el.disabled = true;
        await saveItem({ id: item.id, version: item.version, action: 'status', status: el.value }, `Progress updated to ${STATUSES[el.value].toLowerCase()}.`);
      });
      host.querySelectorAll('[data-tr-renew]').forEach(el => el.onclick = () => renewDialog(state.payload.items.find(item => String(item.id) === el.dataset.trRenew)));
      host.querySelectorAll('[data-tr-adopt]').forEach(el => el.onclick = () => adoptDialog(state.payload.items.find(item => String(item.id) === el.dataset.trAdopt)));
      host.querySelector('[data-tr-query-toggle]')?.addEventListener('click', () => { state.queryOpen = !state.queryOpen; render(); if (state.queryOpen) host.querySelector('[name="jql"]')?.focus(); });
      host.querySelectorAll('[data-tr-preset]').forEach(el => el.onclick = () => {
        state.jql = el.dataset.trPreset === 'line' ? selectedLine()?.jql || '' : jqlPresets(state.day, today())[Number(el.dataset.trPreset)].jql;
        resetQuery();
        render();
      });
      host.querySelector('[name="jql"]')?.addEventListener('input', event => { state.jql = event.target.value; resetQuery(); host.querySelector('.tr-query-results')?.remove(); });
      const jqlField = host.querySelector('[name="jql"]');
      if (jqlField) window.PIPlannerJqlAutocomplete?.attach(jqlField, { loadData: jqlData, loadValues: jqlValues, valueCache: jqlValueCache, highlight: true, autoGrow: 168, onState: showJqlState, onEnter: () => jqlField.form?.requestSubmit() });
      host.querySelector('[data-tr-live-results]')?.addEventListener('change', event => { state.liveResults = event.target.checked; });
      host.querySelector('[data-tr-query-form]')?.addEventListener('submit', runQuery);
      host.querySelectorAll('[data-tr-add-result]').forEach(el => el.onclick = () => {
        const issue = state.queryResults.issues[Number(el.dataset.trAddResult)];
        itemDialog({ title: issue.summary, issueKey: issue.key, owner: issue.assigneeUsername || '', deadline: issue.deadline || '', whyToday: '', status: 'todo' });
      });
    }

    function changeDay(day) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today()) return;
      state.day = day;
      resetQuery();
      state.jql = selectedLine()?.jql || jqlPresets(day, today())[0].jql;
      state.success = '';
      load();
    }

    async function saveItem(body, successText, dialog = null) {
      try {
        await request('/api/trending/items', body);
        if (state.disposed || !host.isConnected) return false;
        if (dialog) closeDialog(dialog);
        state.success = successText;
        state.error = '';
        await load({ quiet: true });
        return true;
      } catch (error) {
        if (state.disposed) return false;
        if (dialog) dialogError(dialog, error.message);
        else { announce(error.message, true); render(); }
        return false;
      }
    }

    async function runQuery(event = null) {
      if (event) { event.preventDefault(); state.jql = trim(new FormData(event.target).get('jql')); }
      if (!state.jql) { announce('Write a JQL query or choose a preset first.', true); return; }
      if (state.queryBusy) return;
      const queryId = ++state.queryRequestId;
      state.queryBusy = true;
      render();
      try {
        const results = await request('/api/trending/jql', { lineId: currentLineId(), jql: state.jql, startAt: 0 });
        if (state.disposed || !host.isConnected || queryId !== state.queryRequestId) return;
        state.queryResults = results;
        state.lastQueryMs = Date.now();
        state.lastQueryAt = new Date(results.fetchedAt || state.lastQueryMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        state.error = '';
      } catch (error) {
        if (state.disposed || queryId !== state.queryRequestId) return;
        state.error = error.message;
        state.liveResults = false;
      }
      state.queryBusy = false;
      render();
    }

    function createDialog(title, description, content, action, kicker = 'DAILY FOCUS') {
      const dialog = document.createElement('dialog');
      dialog.className = 'tr-dialog';
      dialog.style.width = 'min(1080px, calc(100vw - 32px))';
      dialog.style.maxWidth = 'calc(100vw - 32px)';
      dialog.innerHTML = `<form><div class="tr-dialog-head"><div><div class="tr-section-kicker">${h(kicker)}</div><h2>${h(title)}</h2></div><button type="button" data-tr-close aria-label="Close dialog">×</button></div><p class="tr-dialog-description">${h(description)}</p><div class="tr-dialog-error" role="alert" hidden></div>${content}<div class="tr-dialog-actions"><button type="button" data-tr-close>Cancel</button><button type="submit" class="tr-primary">${h(action)}</button></div></form>`;
      host.append(dialog);
      state.dialog = dialog;
      dialog.querySelectorAll('[data-tr-close]').forEach(el => el.onclick = () => closeDialog(dialog));
      dialog.addEventListener('cancel', event => { event.preventDefault(); closeDialog(dialog); });
      dialog.showModal();
      return dialog;
    }
    function closeDialog(dialog) { dialog.trDeadlinePicker?.destroy(); dialog.close(); dialog.remove(); if (state.dialog === dialog) state.dialog = null; }
    function dialogError(dialog, message) { const error = dialog.querySelector('.tr-dialog-error'); error.hidden = false; error.textContent = message; dialog.querySelector('[type="submit"]').disabled = false; }
    const formField = (label, field, hint = '', wide = false) => `<label class="tr-field${wide ? ' tr-field-wide' : ''}"><span>${label}</span>${field}${hint ? `<small>${hint}</small>` : ''}</label>`;
    const deadlineField = (wide = false) => formField('Deadline · Persian calendar', '<input name="deadline" type="text" placeholder="1405/07/29" maxlength="10" autocomplete="off" spellcheck="false" dir="ltr">', 'Choose a Persian date or type YYYY/MM/DD. Leave blank for no deadline.', wide);
    function gradeChoices(value, disabled = false, readOnly = false) {
      return `<fieldset class="tr-grade-picker"><legend>Today’s importance</legend>${Object.entries(GRADES).map(([grade, info]) => `<label><input type="radio" name="grade" value="${grade}"${value === grade ? ' checked' : ''}${readOnly || disabled && grade !== 'C' ? ' disabled' : ''}><span class="grade-${grade.toLowerCase()}"><b>${grade}</b><strong>${info.label}</strong><small>${info.hint}</small></span></label>`).join('')}</fieldset>`;
    }

    function itemDialog(item = {}) {
      const editing = !!item.id;
      const draftedDay = state.day;
      let chosenLine = line(item.lineId || currentLineId());
      if (!chosenLine) return;
      const canGrade = editing ? item.canGrade : chosenLine.canManage;
      const selectedTeam = editing ? item.team : item.team || options.team;
      const teamsFor = selected => [...new Set([...(selected?.teams || []), ...(editing && item.team ? [item.team] : [])])];
      const content = `<div class="tr-form-grid">${formField('What needs to move?', `<input name="title" value="${h(item.title || '')}" maxlength="180" placeholder="A clear, actionable title" required autofocus dir="auto">`, '', true)}${formField('Why does it matter today?', `<textarea name="whyToday" rows="3" maxlength="2000" placeholder="What happens if this waits until tomorrow?" required dir="auto">${h(item.whyToday || '')}</textarea>`, 'Give the owner enough context to act.', true)}${formField('Owning line', `<select name="lineId"${editing ? ' disabled' : ''}>${lines().filter(row => row.canSubmit !== false || String(row.id) === String(item.lineId)).map(row => option(row.id, row.name, chosenLine.id)).join('')}</select>`)}${formField('Team', `<select name="team">${option('', 'Whole line / no team', item.team)}${teamsFor(chosenLine).map(team => option(team, team, selectedTeam)).join('')}</select>`)}${formField('Owner · Jira username', `<input name="owner" value="${h(item.owner || '')}" maxlength="100" placeholder="e.g. jane.doe" autocomplete="off">`)}${formField('Jira issue · optional', `<input name="issueKey" value="${h(item.issueKey || '')}" maxlength="50" placeholder="PROJ-123" spellcheck="false">`)}${deadlineField(false)}${formField('Progress', `<select name="status">${Object.entries(STATUSES).map(([value, label]) => option(value, label, item.status || 'todo')).join('')}</select>`)}${formField('Ask another line · optional', `<select name="targetLineId"><option value="">Keep within this line</option>${lines().filter(row => String(row.id) !== String(chosenLine.id)).map(row => option(row.id, row.name, item.targetLineId)).join('')}</select>`, 'Their supervisor adopts and grades the request.', true)}</div><div data-tr-grade-picker>${gradeChoices(editing ? item.grade : canGrade ? item.grade || 'C' : 'C', !canGrade, editing && !canGrade)}</div><p class="tr-form-note" data-tr-grade-note>${!canGrade ? editing ? 'The supervisor’s grade is locked. You can refine the context and track progress.' : 'Specialists submit at Watch (C). The line supervisor sets higher grades.' : 'Grades apply to this day only. Receiving lines choose their own grades.'}</p>`;
      const dialog = createDialog(editing ? 'Refine today’s focus' : item.status === 'blocked' ? 'Raise something that needs attention' : 'Add today’s focus', `${dateLabel(state.day)} · Saved in PI Planner. Daily progress does not change the Jira issue.`, content, editing ? 'Save focus' : 'Add to today');
      const form = dialog.querySelector('form');
      const deadlinePicker = window.PIPlannerPersianCalendar.attach(form.elements.deadline, { value: item.deadline || '', today: today(), label: 'Task deadline' });
      dialog.trDeadlinePicker = deadlinePicker;
      function updateGrade() {
        const manager = editing ? item.canGrade : chosenLine.canManage;
        const cross = !!form.elements.targetLineId.value;
        const checked = form.querySelector('[name="grade"]:checked')?.value || 'C';
        form.querySelector('[data-tr-grade-picker]').innerHTML = gradeChoices(editing && !manager ? item.grade : manager ? checked : 'C', !manager, editing && !manager);
        form.querySelector('[data-tr-grade-note]').textContent = cross ? 'This grade applies to your line. The receiving supervisor chooses an independent grade on adoption.' : manager ? 'Choose how much attention this work deserves today.' : editing ? 'The supervisor’s grade is locked. You can refine the context and track progress.' : 'Specialists submit at Watch (C). The line supervisor sets higher grades.';
      }
      form.elements.lineId.onchange = () => {
        chosenLine = line(form.elements.lineId.value);
        form.elements.team.innerHTML = option('', 'Whole line / no team', '') + teamsFor(chosenLine).map(value => option(value, value, '')).join('');
        form.elements.targetLineId.innerHTML = option('', 'Keep within this line', '') + lines().filter(row => String(row.id) !== String(chosenLine.id)).map(row => option(row.id, row.name, '')).join('');
        updateGrade();
      };
      form.elements.targetLineId.onchange = updateGrade;
      form.onsubmit = async event => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(form));
        try { values.deadline = deadlinePicker.getValue(); } catch (error) { dialogError(dialog, error.message); return; }
        values.lineId = chosenLine.id;
        values.day = draftedDay;
        if (editing) { values.id = item.id; values.version = item.version; if (!item.canGrade) delete values.grade; }
        form.querySelector('[type="submit"]').disabled = true;
        await saveItem(values, editing ? 'Today’s focus saved.' : values.targetLineId ? 'Request shared. The receiving supervisor can adopt and grade it.' : 'Added to today’s focus.', dialog);
      };
    }

    function renewDialog(item) {
      const canAdjustDeadline = line(item.lineId)?.canManage || state.payload.canManageLines || item.createdBy?.toLowerCase() === username().toLowerCase();
      const dialog = createDialog('Does this still matter today?', 'Renewal creates a fresh entry for today. The original day keeps its history.', `<div class="tr-renew-preview"><strong dir="auto">${h(item.title)}</strong><small>From ${h(item.day || item.date)}</small></div>${formField('Why is it important today?', `<textarea name="whyToday" rows="3" required maxlength="2000" dir="auto">${h(item.whyToday || '')}</textarea>`, 'Update the reason so today’s team can make a fresh decision.')}<p class="tr-form-note">Renewed work starts at To do. Specialists renew at Watch (C); supervisors retain the original grade.</p>`, 'Renew for today');
      let deadlinePicker;
      if (canAdjustDeadline) {
        dialog.querySelector('.tr-form-note').insertAdjacentHTML('beforebegin', deadlineField());
        deadlinePicker = window.PIPlannerPersianCalendar.attach(dialog.querySelector('[name="deadline"]'), { value: item.deadline || '', today: today(), label: 'Task deadline' });
        dialog.trDeadlinePicker = deadlinePicker;
      } else if (item.deadline) {
        dialog.querySelector('.tr-renew-preview').insertAdjacentHTML('beforeend', `<small>Deadline · <bdi dir="ltr">${h(deadlineInfo(item.deadline, state.day)?.persian || item.deadline)}</bdi> · retained on renewal</small>`);
      }
      dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        const body = { id: item.id, version: item.version, action: 'renew', whyToday: new FormData(event.target).get('whyToday') };
        try { if (deadlinePicker) body.deadline = deadlinePicker.getValue(); } catch (error) { dialogError(dialog, error.message); return; }
        dialog.querySelector('[type="submit"]').disabled = true;
        const okay = await saveItem(body, 'Renewed for today. The original day is preserved.', dialog);
        if (okay) changeDay(today());
      };
    }

    function adoptDialog(item) {
      const target = line(item.targetLineId);
      const dialog = createDialog(`Adopt for ${target?.name || 'our line'}`, 'Create an independent focus item for your line. You choose its importance and track its progress.', `<div class="tr-renew-preview"><strong dir="auto">${h(item.title)}</strong><p dir="auto">${h(item.whyToday)}</p><small>Requested by ${h(line(item.lineId)?.name || 'another line')}</small></div>${gradeChoices('C')}`, 'Adopt for today');
      dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        dialog.querySelector('[type="submit"]').disabled = true;
        await saveItem({ id: item.id, version: item.version, action: 'adopt', grade: new FormData(event.target).get('grade') }, `Adopted into ${target?.name || 'your line'} with its own grade and progress.`, dialog);
      };
    }

    function lineDialog(row = null) {
      const admin = state.payload.canManageLines;
      const teams = [...new Set([...(state.payload.teams || []), ...(row?.teams || [])])];
      const content = `<div class="tr-form-grid">${formField('Line name', `<input name="name" value="${h(row?.name || '')}" maxlength="80" required${admin ? '' : ' readonly'} placeholder="e.g. Digital banking">`, '', true)}${admin ? `<fieldset class="tr-team-choices tr-field-wide"><legend>Teams in this line</legend>${teams.length ? teams.map(team => `<label><input type="checkbox" name="teams" value="${h(team)}"${row?.teams?.includes(team) ? ' checked' : ''}><span>${h(team)}</span></label>`).join('') : '<p>Teams will be available after planner data is imported.</p>'}</fieldset>${formField('Supervisor usernames', `<input name="supervisors" value="${h((row?.supervisors || []).join(', '))}" placeholder="jane.doe, ali.reza" maxlength="2000">`, 'Separate Jira usernames with commas.', true)}${formField('What’s new author usernames', `<input name="authors" value="${h((row?.authors || []).join(', '))}" placeholder="sara.k, reza.m" maxlength="2000">`, 'They can write What’s new posts for this line’s teams. Supervisors can too.', true)}` : `<p class="tr-form-note tr-field-wide">Teams, supervisors and authors are assigned by an access administrator.</p>`}${formField('How does this line choose today’s focus?', `<textarea name="rules" rows="4" maxlength="4000" placeholder="A: Production or customer impact that must move today.\nB: A delivery commitment or dependency due today.\nC: Watch, investigate, or review with the team." dir="auto">${h(row?.rules || '')}</textarea>`, 'Make A, B, and C meaningful for this line.', true)}${formField('Default live JQL · optional', `<textarea name="jql" rows="3" maxlength="8000" spellcheck="false" placeholder="project = YOURPROJECT AND updated >= startOfDay() ORDER BY priority DESC">${h(row?.jql || '')}</textarea>`, 'Saved as a starting point. Running it reads Jira and shows results; it does not automatically publish priorities.', true)}</div>`;
      const dialog = createDialog(row ? `${row.name} · line settings` : 'Create an operating line', 'Group teams around a shared daily signal, with rules owned by their line supervisors.', content, row ? 'Save line settings' : 'Create line');
      dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        const fields = new FormData(event.target);
        const body = { name: fields.get('name'), rules: fields.get('rules'), jql: fields.get('jql') };
        if (row) { body.id = row.id; body.version = row.version; }
        if (admin) { body.teams = fields.getAll('teams'); body.supervisors = String(fields.get('supervisors') || '').split(/[,;\n]+/).map(trim).filter(Boolean); body.authors = String(fields.get('authors') || '').split(/[,;\n]+/).map(trim).filter(Boolean); }
        dialog.querySelector('[type="submit"]').disabled = true;
        try {
          const result = await request('/api/trending/lines', body);
          if (state.disposed || !host.isConnected) return;
          closeDialog(dialog);
          if (!row && result.savedId) state.filters.lineId = String(result.savedId);
          state.success = 'Line settings saved.';
          resetQuery();
          await load({ quiet: true });
          state.jql = selectedLine()?.jql || jqlPresets(state.day, today())[0].jql;
          render();
        } catch (error) { if (!state.disposed && host.isConnected) dialogError(dialog, error.message); }
      };
    }

    function dispose() {
      state.disposed = true;
      state.requestId++;
      resetQuery();
      clearInterval(interval);
      if (state.dialog) closeDialog(state.dialog);
    }
    mounted = { dispose };
    load({ initial: true });
    interval = setInterval(() => {
      if (!host.isConnected || state.disposed) { dispose(); return; }
      if (document.visibilityState === 'hidden' || editingForm()) return;
      if (state.liveResults && !state.queryBusy && state.lastQueryMs && Date.now() - state.lastQueryMs >= 300000) runQuery();
      load({ quiet: true, background: true });
    }, 60000);
    return { dispose, refresh: () => load({ quiet: true }) };
  }
  // The same JQL search bar for the Planning page's JQL button: all of Jira (the caller's own access), read-only.
  function searchBox(host) {
    if (!host) return;
    const day = dayInTimezone();
    const box = { jql: '', results: null, busy: false, at: '', error: '' };
    function render() {
      const results = box.results;
      const count = results?.issues?.length || 0;
      const more = Number(results?.total) > count;
      host.innerHTML = `<div class="trending tr-jql-standalone"><section class="tr-query" aria-label="Search Jira with JQL">
        <form data-tr-query-form class="tr-jql-bar">
          <span class="tr-jql-state" data-tr-jql-state aria-hidden="true">${icon('search', 16)}</span>
          <label class="tr-sr" for="planner-jql-input">JQL query</label>
          <textarea id="planner-jql-input" name="jql" rows="1" spellcheck="false" autocomplete="off" dir="ltr" placeholder="Search with JQL, or type an issue key such as DEV-101 for its linked issues, subtasks or parent" title="Tip: type just an issue key (DEV-101) and pick a quick search such as Linked issues of DEV-101. It runs at once.">${h(box.jql)}</textarea>
          <button type="submit" class="tr-primary tr-jql-run"${box.busy ? ' disabled' : ''}>${box.busy ? 'Searching…' : 'Search'}</button>
        </form>
        <p class="tr-jql-hint" data-tr-jql-hint role="status">${h(box.error)}</p>
        <div class="tr-jql-sub"><div class="tr-query-presets" title="Today presets use Jira’s timezone.">${jqlPresets(day, day).map((preset, index) => `<button type="button" data-tr-preset="${index}">${h(preset.name)}</button>`).join('')}</div><span class="tr-jql-scope">All of Jira you can see · read-only · <a href="${((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '')}/issues/?jql=${encodeURIComponent(box.jql)}" target="_blank" rel="noopener noreferrer">Open in Jira ↗</a></span></div>
        ${results ? `<div class="tr-query-results"><div class="tr-results-count"><strong>${count}${more ? ` of ${h(results.total)}` : ''} issues</strong><span>Checked ${h(box.at)}</span></div>${results.message ? `<p class="tr-query-message">${h(results.message)}</p>` : ''}${count ? `<div class="tr-result-table-wrap"><table class="tr-result-table"><thead><tr><th>Key</th><th>Summary</th><th>Status</th><th>Assignee</th></tr></thead><tbody>${results.issues.map(issue => `<tr><td>${safeURL(issue.url) ? `<a href="${h(safeURL(issue.url))}" target="_blank" rel="noopener noreferrer">${h(issue.key)}</a>` : h(issue.key)}</td><td dir="auto">${h(issue.summary)}</td><td><span class="tr-jql-status">${h(issue.status || '—')}</span></td><td>${h(issue.assignee || 'Unassigned')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="tr-query-empty">No issues match this query.</p>'}${more ? '<p class="tr-query-limit">Showing the first 50. Narrow the query or open it in Jira to see the rest.</p>' : ''}</div>` : ''}
      </section></div>`;
      const field = host.querySelector('textarea');
      const hint = host.querySelector('[data-tr-jql-hint]');
      const link = host.querySelector('.tr-jql-scope a');
      field.addEventListener('input', () => { box.jql = field.value; box.error = ''; link.href = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '') + '/issues/?jql=' + encodeURIComponent(field.value.trim()); });
      host.querySelectorAll('[data-tr-preset]').forEach(button => button.onclick = () => { box.jql = jqlPresets(day, day)[Number(button.dataset.trPreset)].jql; run(); });
      host.querySelector('form').addEventListener('submit', event => { event.preventDefault(); box.jql = trim(field.value); run(); });
      window.PIPlannerJqlAutocomplete?.attach(field, { loadData: jqlData, loadValues: jqlValues, valueCache: jqlValueCache, highlight: true, autoGrow: 168,
        onEnter: () => field.form?.requestSubmit(),
        onState: result => {
          const node = host.querySelector('[data-tr-jql-state]');
          node.dataset.state = result.state;
          node.innerHTML = icon(result.state === 'valid' ? 'check' : result.state === 'invalid' ? 'alert' : 'search', 16);
          hint.textContent = box.error || (result.state === 'invalid' ? `Check the JQL near “${result.near}”.` : '');
        } });
      return field;
    }
    async function run() {
      if (!box.jql) { box.error = 'Write a JQL query or choose a preset first.'; render().focus(); return; }
      if (box.busy) return;
      box.busy = true; box.error = '';
      render();
      try {
        box.results = await request('/api/trending/jql', { scope: 'all', jql: box.jql, startAt: 0 });
        box.at = new Date(box.results.fetchedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } catch (error) { box.error = error.message; }
      box.busy = false;
      render();
    }
    return render();
  }
  window.PIPlannerTrending = { mount, helpers, searchBox, unmount() { if (mounted) { mounted.dispose(); mounted = null; } } };
})();
