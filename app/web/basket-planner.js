/* Basket Planner tab: analyses of the previous basket (the quarter before the header's basket), built from every
 * work log the team's people wrote in it. The work logs are read from Jira once and kept on the server per person
 * (POST /api/jira/basket-planner, basket_planner.py); later visits use the saved copy, and Refresh asks Jira only
 * for what changed. Each analysis is a pure function of that copy, listed in ANALYSES, so new ones slot in.
 * Defects in Alpha: per person, the issues with Defected Release = the previous basket and Environment Defected =
 * the chosen environment (Alpha by default), by category (Story, Bug, Critical, other types), with hours logged.
 * A subtask's work counts for its parent when the parent carries the defect fields. Nothing is written to Jira.
 */
(() => {
  'use strict';
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const ENV_KEY = 'pi-planner:basket-planner-env';
  const DEFAULT_ENV = 'Alpha';
  // Severity (or, with none, Priority) that puts an issue in the Critical category, whatever its type.
  const CRITICAL = /^(critical|blocker)$/i;
  const FIRST = ['Story', 'Bug', 'Critical'];
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const text = v => String(v ?? '').trim();
  const parts = v => String(v ?? '').split(/;\s*/).map(text).filter(Boolean);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // ---- Pure helpers (tested in tests/basket-planner.test.cjs) -----------------------------------

  function fmtHours(n) {
    const v = Number(n);
    return Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '—';
  }
  /** Whether a Defected Release value names this basket ('2602', '2602 (ASSET-1002)'), not 26021. */
  function inBasket(value, basket) {
    const re = new RegExp('^' + String(basket).replace(/\D/g, '') + '(?!\\d)');
    return !!text(basket) && parts(value).some(p => re.test(p));
  }
  function inEnvironment(value, env) {
    return parts(value).some(p => p.toLowerCase() === text(env).toLowerCase());
  }
  function isDefect(issue, basket, env) {
    return !!issue && inBasket(issue.defectRelease, basket) && inEnvironment(issue.environment, env);
  }
  /** The issue a work log counts for: the issue itself, or its parent when only the parent is the defect. */
  function defectOf(issues, key, basket, env) {
    const issue = issues[key];
    if (!issue) return null;
    if (isDefect(issue, basket, env)) return issue;
    const parent = issue.parent && issues[issue.parent];
    return isDefect(parent, basket, env) ? parent : null;
  }
  function category(issue) {
    const level = text(issue.severity) || text(issue.priority);
    if (parts(level).some(p => CRITICAL.test(p))) return 'Critical';
    return text(issue.type) || 'Unknown';
  }
  function orderCategories(list) {
    const rest = [...new Set(list)].filter(c => !FIRST.includes(c)).sort((a, b) => a.localeCompare(b));
    return [...FIRST, ...rest];
  }
  /** Every environment the saved issues carry, Alpha first. */
  function environments(data) {
    const found = new Set([DEFAULT_ENV]);
    Object.values((data && data.issues) || {}).forEach(i => parts(i.environment).forEach(e => found.add(e)));
    return [...found].sort((a, b) => (a === DEFAULT_ENV ? -1 : b === DEFAULT_ENV ? 1 : a.localeCompare(b)));
  }
  /** {basket, env, categories, rows: [{id, name, logged, cells: {category: {count, hours, issues: [{key, hours}]}},
   *  total: {count, hours}}], totals: {category: {count, hours}}, total} for the Defects analysis. */
  function defectAnalysis(data, env = DEFAULT_ENV) {
    const basket = (data && data.period && data.period.basket) || '';
    const issues = (data && data.issues) || {};
    const people = new Map(((data && data.people) || []).map(p => [p.id, { id: p.id, name: p.name, logged: 0, cells: {}, total: { count: 0, hours: 0 } }]));
    const seen = new Set();
    for (const log of (data && data.worklogs) || []) {
      const row = people.get(log.person) || people.set(log.person, { id: log.person, name: log.person, logged: 0, cells: {}, total: { count: 0, hours: 0 } }).get(log.person);
      const hours = Number(log.hours) || 0;
      row.logged += hours;
      const target = defectOf(issues, log.issue, basket, env);
      if (!target) continue;
      const cat = category(target);
      const cell = row.cells[cat] || (row.cells[cat] = { count: 0, hours: 0, issues: [] });
      let item = cell.issues.find(i => i.key === target.key);
      if (!item) { item = { key: target.key, hours: 0 }; cell.issues.push(item); cell.count++; }
      item.hours += hours; cell.hours += hours;
      if (!seen.has(row.id + '|' + target.key)) { seen.add(row.id + '|' + target.key); row.total.count++; }
      row.total.hours += hours;
    }
    const rows = [...people.values()].sort((a, b) => b.total.hours - a.total.hours || a.name.localeCompare(b.name));
    const categories = orderCategories(rows.flatMap(r => Object.keys(r.cells)));
    const totals = {}, keys = {};
    for (const cat of categories) {
      totals[cat] = { count: 0, hours: 0 }; keys[cat] = new Set();
      for (const r of rows) {
        const cell = r.cells[cat];
        if (!cell) continue;
        cell.issues.sort((a, b) => b.hours - a.hours || a.key.localeCompare(b.key));
        cell.issues.forEach(i => keys[cat].add(i.key));
        totals[cat].hours += cell.hours;
      }
      totals[cat].count = keys[cat].size;
    }
    const allKeys = new Set(Object.values(keys).flatMap(s => [...s]));
    return { basket, env, categories, rows, totals,
      total: { count: allKeys.size, hours: rows.reduce((s, r) => s + r.total.hours, 0), logged: rows.reduce((s, r) => s + r.logged, 0) } };
  }

  const ANALYSES = [{ id: 'defects', label: 'Defects by environment' }];

  // ---- Screen -------------------------------------------------------------------------------------

  const state = { host: null, root: null, team: '', basket: '', cache: new Map(), loading: false, refreshing: false, error: '',
    message: '', request: 0, env: DEFAULT_ENV, cell: '', analysis: ANALYSES[0].id };
  try { state.env = localStorage.getItem(ENV_KEY) || DEFAULT_ENV; } catch { /* default */ }
  const scopeKey = () => state.team + '|' + state.basket;
  const current = () => state.cache.get(scopeKey()) || null;

  function call(url, body) {
    if (typeof api === 'function') return api(url, body);
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(async r => { const j = await r.json(); if (!r.ok) throw Error(j.message || j.error || 'Request failed'); return j; });
  }
  async function load(action) {
    const id = ++state.request, key = scopeKey();
    state.loading = true; state.refreshing = action === 'refresh'; state.error = ''; draw();
    try {
      const result = await call('/api/jira/basket-planner', { team: state.team, basket: state.basket, action });
      if (id !== state.request) return;
      state.cache.set(key, result);
      state.message = action === 'refresh' ? result.message || '' : '';
    } catch (error) {
      if (id !== state.request) return;
      state.error = error.message || 'Work logs could not be read from Jira.';
    }
    state.loading = false; state.refreshing = false; draw();
  }

  const day = iso => { const d = new Date(String(iso) + 'T00:00:00Z'); return isNaN(d) ? String(iso || '') : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
  const when = iso => String(iso || '').replace('T', ' ').slice(0, 16) + (iso ? ' UTC' : '');
  const issueLink = key => `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener">${esc(key)}</a>`;
  const cellText = c => (c && c.count ? `<strong>${c.count}</strong><small>${fmtHours(c.hours)}h</small>` : '<span class="bp-zero">·</span>');

  function defectsView(data) {
    const a = defectAnalysis(data, state.env);
    const envs = environments(data);
    const pick = `<label class="bp-pick">Environment <select data-env>${envs.map(e => `<option ${e === state.env ? 'selected' : ''}>${esc(e)}</option>`).join('')}</select></label>`;
    const head = `<tr><th scope="col">Person</th>${a.categories.map(c => `<th scope="col" class="bp-num"${c === 'Critical' ? ' title="Severity Critical or Blocker, any issue type"' : ''}>${esc(c)}</th>`).join('')}<th scope="col" class="bp-num">Total</th><th scope="col" class="bp-num" title="Share of the hours this person logged in the basket">Share</th></tr>`;
    const share = (part, whole) => (whole > 0 ? Math.round(part / whole * 100) + '%' : '—');
    const body = a.rows.map(r => `<tr><th scope="row">${esc(r.name)}</th>${a.categories.map(c => {
      const id = r.id + '|' + c, cell = r.cells[c];
      return `<td class="bp-num">${cell ? `<button type="button" class="bp-cell${state.cell === id ? ' is-open' : ''}" data-cell="${esc(id)}" aria-expanded="${state.cell === id}">${cellText(cell)}</button>` : cellText(cell)}</td>`;
    }).join('')}<td class="bp-num bp-total">${cellText(r.total)}</td><td class="bp-num bp-share">${share(r.total.hours, r.logged)}</td></tr>`).join('');
    const foot = `<tr><th scope="row">Team</th>${a.categories.map(c => `<td class="bp-num">${cellText(a.totals[c])}</td>`).join('')}<td class="bp-num bp-total">${cellText(a.total)}</td><td class="bp-num bp-share">${share(a.total.hours, a.total.logged)}</td></tr>`;
    let detail = '';
    if (state.cell) {
      const [pid, cat] = state.cell.split('|');
      const row = a.rows.find(r => r.id === pid), cell = row && row.cells[cat];
      if (cell) detail = `<div class="bp-detail"><div class="bp-detail-head"><strong>${esc(row.name)} · ${esc(cat)}</strong><span class="bp-muted">${plural(cell.count, 'issue', 'issues')} · ${fmtHours(cell.hours)}h</span><button type="button" class="bp-quiet" data-cell-close>Close</button></div>`
        + `<table class="bp-table bp-issues"><thead><tr><th scope="col">Issue</th><th scope="col">Summary</th><th scope="col">Type</th><th scope="col">Severity</th><th scope="col">Status</th><th scope="col" class="bp-num">Hours</th></tr></thead><tbody>`
        + cell.issues.map(i => { const x = data.issues[i.key] || {}; return `<tr><td>${issueLink(i.key)}</td><td>${esc(x.summary)}</td><td>${esc(x.type)}</td><td>${esc(x.severity || (x.priority ? x.priority + ' (priority)' : ''))}</td><td>${esc(x.status)}</td><td class="bp-num">${fmtHours(i.hours)}</td></tr>`; }).join('')
        + '</tbody></table></div>';
    }
    const missing = !(data.fields && data.fields.defectRelease && data.fields.environment);
    const empty = !a.rows.length ? '<p class="bp-empty">No work logs were found for this team in the basket.</p>'
      : !a.total.count ? `<p class="bp-empty">Nobody logged work on issues with Defected Release ${esc(a.basket)} and environment ${esc(state.env)}.</p>` : '';
    return `<section class="panel bp-section"><div class="bp-title"><div><h2>Defects released in ${esc(a.basket)} · ${esc(state.env)}</h2></div>${pick}</div>`
      + (missing ? '<p class="bp-warning">Jira\'s Defected Release or Environment Defected field was not found, so no issue can match.</p>' : '')
      + (a.rows.length ? `<div class="bp-scroll"><table class="bp-table"><thead>${head}</thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>` : '') + empty + detail + '</section>';
  }

  function draw() {
    if (!state.root) return;
    const result = current(), data = result && result.data;
    const period = (result && result.previous) || (data && data.period) || null;
    const info = data ? `${plural(data.worklogs.length, 'work log', 'work logs')} · ${plural(data.people.length, 'person', 'people')}${data.peopleSource === 'worklogs' ? ' (from work logs; import Resources for the exact team)' : ''} · read from Jira ${esc(when(data.readAt))}` : '';
    const header = `<section class="panel bp-head"><div class="bp-title"><div><h2>Previous basket${period ? ' ' + esc(period.basket) : ''}</h2>`
      + `<p class="bp-muted">${[period ? `${esc(day(period.start))} – ${esc(day(period.end))}` : '', info].filter(Boolean).join(' · ')}</p></div>`
      + `<div class="bp-actions"><button type="button" class="bp-quiet" data-refresh ${state.loading || !data ? 'disabled' : ''} title="Ask Jira only for what changed since the last read">${state.refreshing ? 'Refreshing…' : '↻ Refresh from Jira'}</button></div></div>`
      + (state.message ? `<p class="bp-note" role="status">${esc(state.message)}</p>` : '')
      + ((data && data.warnings) || []).map(w => `<p class="bp-warning">${esc(w)}</p>`).join('')
      + (state.error ? `<p class="bp-error" role="alert">${esc(state.error)}</p>` : '') + '</section>';
    let body = '';
    if (state.loading && !data) body = '<section class="panel bp-section"><p class="bp-empty">Reading the previous basket\'s work logs from Jira. This happens once; later visits use the saved copy…</p></section>';
    else if (data) {
      const nav = ANALYSES.length > 1 ? `<nav class="bp-nav">${ANALYSES.map(x => `<button type="button" data-analysis="${x.id}" class="${x.id === state.analysis ? 'is-current' : ''}">${esc(x.label)}</button>`).join('')}</nav>` : '';
      body = nav + (state.analysis === 'defects' ? defectsView(data) : '');
    } else if (!state.error) body = '';
    state.root.innerHTML = header + body;
  }

  function bindOnce() {
    state.root.addEventListener('click', event => {
      const el = event.target.closest('[data-refresh],[data-cell],[data-cell-close],[data-analysis]');
      if (!el || el.disabled) return;
      if (el.hasAttribute('data-refresh')) load('refresh');
      else if (el.dataset.cell) { state.cell = state.cell === el.dataset.cell ? '' : el.dataset.cell; draw(); }
      else if (el.hasAttribute('data-cell-close')) { state.cell = ''; draw(); }
      else if (el.dataset.analysis) { state.analysis = el.dataset.analysis; state.cell = ''; draw(); }
    });
    state.root.addEventListener('change', event => {
      if (!event.target.matches('[data-env]')) return;
      state.env = event.target.value; state.cell = '';
      try { localStorage.setItem(ENV_KEY, state.env); } catch { /* not kept */ }
      draw();
    });
  }

  /** scope: {team, basket} from the header. */
  function mount(host, scope = {}) {
    if (!host) return;
    if (state.host !== host) {
      state.host = host;
      host.innerHTML = '<div class="bp"></div>';
      state.root = host.querySelector('.bp');
      bindOnce();
    }
    const team = String(scope.team || ''), basket = String(scope.basket || '');
    if (team !== state.team || basket !== state.basket) {
      state.team = team; state.basket = basket; state.cell = ''; state.error = ''; state.message = ''; state.loading = false; state.request++;
    }
    draw();
    if (!current() && !state.loading && !state.error) load('load');
  }

  window.PIPlannerBasketPlanner = { mount, inBasket, inEnvironment, defectOf, category, environments, defectAnalysis, fmtHours, ANALYSES };
})();
