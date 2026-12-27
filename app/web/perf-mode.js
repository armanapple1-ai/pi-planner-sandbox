/* Performance tab and Performance check mode.
 * The server always times local API requests, Jira calls, database work and Jira refresh stages
 * (perf.py). Performance check mode adds the browser's side: page load, screen renders, API waits
 * as the browser sees them, freezes (long tasks) and memory. Those samples are sent to
 * POST /api/perf/samples every few seconds; the tab reads everything from GET /api/perf.
 * Only timings, counts and paths are sent: never issue text, search words or credentials.
 * The mode is a per-browser choice (localStorage); while it is on, a small badge shows health on every tab.
 */
(() => {
  'use strict';
  // Storage names keep the pre-rename "Story Planner" spelling so saved settings survive.
  const MODE_KEY = 'storyPlanner.perfMode';
  const FLUSH_MS = 8000, POLL_MS = 5000, BADGE_MS = 15000, BUFFER_MAX = 200, BATCH_MAX = 80;
  const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---- Pure helpers (tested in tests/perf-mode.test.cjs) ----------------------------------------

  /** 84 ms · 1.4 s · 2m 05s */
  function fmtMs(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '—';
    const n = Number(ms);
    if (n < 1000) return `${Math.round(n)} ms`;
    if (n < 60000) return `${(n / 1000).toFixed(n < 10000 ? 2 : 1)} s`;
    const s = Math.round(n / 1000);
    return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }
  function fmtBytes(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }
  function fmtValue(row) {
    if (row.value == null) return '—';
    if (row.unit === 'ms') return fmtMs(row.value);
    if (row.unit === '%') return `${row.value}%`;
    if (row.unit === 'MB') return `${row.value} MB`;
    return Number(row.value).toLocaleString('en-US');
  }
  function fmtUptime(sec) {
    const s = Math.max(0, Math.round(sec || 0)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
  }
  /** The API path a browser request is reported under, or null for anything not tracked. */
  function trackedPath(url) {
    let path;
    try { path = new URL(String(url), 'http://local').pathname; } catch { return null; }
    if (!path.startsWith('/api/') || path.startsWith('/api/perf')) return null;
    return path.replace(/\/[A-Za-z][A-Za-z0-9_]*-\d+(?=\/|$)/g, '/:key');
  }
  /** Page load samples from a PerformanceNavigationTiming entry; nothing until the page has loaded. */
  function navigationSamples(entry) {
    if (!entry || !(entry.loadEventEnd > 0)) return [];
    return [
      { name: 'client.ttfb', durationMs: Math.max(0, entry.responseStart - entry.startTime) },
      { name: 'client.page_load', durationMs: Math.max(0, entry.loadEventEnd - entry.startTime) },
    ];
  }
  /** Bounded sample buffer: the newest BUFFER_MAX are kept, sent in batches of at most BATCH_MAX. */
  function createBuffer(max = BUFFER_MAX) {
    const items = [];
    return {
      push(sample) { items.push(sample); if (items.length > max) items.splice(0, items.length - max); },
      take(n = BATCH_MAX) { return items.splice(0, n); },
      unshift(batch) { items.unshift(...batch); if (items.length > max) items.length = max; },
      get size() { return items.length; },
    };
  }
  /* Browser copy of perf.py's KPI engine (same budgets, rollups and tiles), used by Sandbox mode so the
   * Performance tab works without a server. Keep the two in step when a budget or tile changes. */
  const BUDGETS = {
    'workspace.load': 800, 'workspace.read': 300, 'workspace.visibility': 3000,
    'import.file': 3000, 'export.xlsx': 4000, 'outlook.search': 15000, 'outlook.message': 8000,
    'jira.call': 3000, 'sqlite.unit': 250, 'client.render': 250, 'client.search_render': 250, 'client.workspace_load': 1500,
    'client.page_load': 3000, 'client.ttfb': 500, 'client.api': 800, 'client.longtask': 200,
    'jira.refresh.total_refresh': 60000, 'jira.refresh.story_fetch': 30000, 'jira.refresh.dependency_fetch': 240000, 'jira.refresh.sqlite_update': 2000,
  };
  const HTTP_BUDGETS = { '/api/jira/refresh': 60000, '/api/jira/preview': 60000, '/api/jira/import': 30000, '/api/jira/resources': 30000,
    '/api/jira/bugs': 60000, '/api/jira/connect': 5000, '/api/jira/batch/run': 60000, '/api/import': 3000, '/api/export.xlsx': 4000 };
  const httpBudget = (method, path) => HTTP_BUDGETS[path] ?? (path.startsWith('/api/outlook/') ? 15000 : path.startsWith('/api/jira/') ? 5000 : method === 'GET' ? 500 : 800);
  function percentile(values, p) {
    if (!values.length) return null;
    const o = [...values].sort((a, b) => a - b), rank = p / 100 * (o.length - 1), lo = Math.floor(rank), hi = Math.ceil(rank);
    return Math.round((lo === hi ? o[lo] : o[lo] * (hi - rank) + o[hi] * (rank - lo)) * 10) / 10;
  }
  function tone(value, warn, bad) { return value == null ? 'idle' : value >= bad ? 'bad' : value >= warn ? 'warn' : 'good'; }
  function createStore({ now = () => Date.now() / 1000, perName = 300 } = {}) {
    let series = new Map(), slowList = [], recent = [], client = {}, started = now();
    const groupKey = s => s.name === 'http' ? `http ${s.method || '?'} ${s.path || '/'}` : s.name === 'jira.call' ? `jira ${s.op || 'other'}` : s.name;
    const budgetFor = s => s.name === 'http' ? httpBudget(s.method || 'GET', s.path || '/') : BUDGETS[s.name];
    const failed = s => s.ok === false || (s.status || 0) >= 500;
    function record(name, durationMs, fields = {}) {
      const d = Number(durationMs);
      if (!/^[a-z][a-z0-9._]{0,80}$/.test(String(name)) || !Number.isFinite(d) || d < 0 || d > 600000) return null;
      const sample = { name, durationMs: Math.round(d * 10) / 10, t: now() };
      for (const [k, v] of Object.entries(fields)) {
        if (['stories', 'dependencies', 'results', 'bytes', 'status', 'retry'].includes(k) && Number.isFinite(v)) sample[k] = Math.max(0, Math.trunc(v));
        else if (['method', 'path', 'code', 'op'].includes(k) && typeof v === 'string' && v) sample[k] = k === 'path' ? trackedPath(v) || v.slice(0, 160) : v.slice(0, 160);
        else if (k === 'ok' && typeof v === 'boolean') sample.ok = v;
      }
      const key = groupKey(sample), list = series.get(key) || [];
      list.push(sample); if (list.length > perName) list.shift(); series.set(key, list);
      recent.push(sample); if (recent.length > 40) recent.shift();
      const budget = budgetFor(sample);
      if (failed(sample) || (budget && d > budget)) { slowList.push({ ...sample, budgetMs: budget }); if (slowList.length > 60) slowList.shift(); }
      return sample;
    }
    function ingest(body) {
      if (!Array.isArray(body?.samples)) throw Error('Send a list of client samples.');
      let accepted = 0;
      for (const item of body.samples) if (item && /^client\.[a-z][a-z0-9._]{0,60}$/.test(item.name) && record(item.name, item.durationMs, item)) accepted++;
      if (body.gauges && typeof body.gauges === 'object') {
        client = {};
        for (const k of ['heapMb', 'heapLimitMb', 'domNodes', 'stories', 'dependencies']) if (Number.isFinite(body.gauges[k])) client[k] = Math.round(body.gauges[k] * 10) / 10;
      }
      return { accepted };
    }
    function summarize(key, items) {
      const ds = items.map(x => x.durationMs), last = items.at(-1), budget = budgetFor(last), p95 = percentile(ds, 95);
      const errors = items.filter(failed).length, slow = !!(budget && (p95 > budget || last.durationMs > budget));
      const row = { name: key, count: items.length, errors, lastMs: last.durationMs, minMs: Math.min(...ds), maxMs: Math.max(...ds),
        meanMs: Math.round(ds.reduce((a, b) => a + b, 0) / ds.length * 10) / 10, p50Ms: percentile(ds, 50), p95Ms: p95, budgetMs: budget ?? null,
        overBudget: ds.filter(d => budget && d > budget).length, health: errors * 20 > items.length ? 'error' : slow ? 'slow' : 'ok', lastAt: last.t };
      for (const f of ['stories', 'dependencies', 'bytes', 'results', 'status']) if (f in last) row[f] = last[f];
      return row;
    }
    function rollup(items) {
      const ds = items.map(x => x.durationMs), errors = items.filter(failed).length;
      return { count: items.length, p50Ms: percentile(ds, 50), p95Ms: percentile(ds, 95), maxMs: ds.length ? Math.max(...ds) : null,
        totalMs: Math.round(ds.reduce((a, b) => a + b, 0) * 10) / 10, errors, errorRate: items.length ? Math.round(errors / items.length * 1000) / 10 : 0,
        overBudget: items.filter(x => budgetFor(x) && x.durationMs > budgetFor(x)).length };
    }
    function snapshot(gauges = {}) {
      const family = prefix => [...series].filter(([k]) => k.startsWith(prefix)).flatMap(([, v]) => v);
      const get = name => series.get(name) || [];
      const api = family('http '), jira = family('jira '), sqlite = get('sqlite.unit'), refresh = get('jira.refresh.total_refresh');
      const render = get('client.render'), longtasks = get('client.longtask'), page = get('client.page_load');
      const kpis = [...series].filter(([, v]) => v.length).map(([k, v]) => summarize(k, v));
      const rank = { error: 0, slow: 1, ok: 2 };
      kpis.sort((a, b) => rank[a.health] - rank[b.health] || b.count - a.count || a.name.localeCompare(b.name));
      const apiR = rollup(api), jiraR = { ...rollup(jira), retries: jira.reduce((a, x) => a + (x.retry || 0), 0) };
      const sqliteR = { ...rollup(sqlite), lockErrors: sqlite.filter(x => x.code === 'SQLITE_BUSY').length };
      const renderP95 = percentile(render.map(x => x.durationMs), 95), memory = gauges.memory || {};
      const lastRefresh = refresh.at(-1), browserSeen = longtasks.length || render.length;
      const overview = [
        { id: 'api_p95', label: 'Local API p95', value: apiR.p95Ms, unit: 'ms', hint: `${apiR.count} requests · budget 500 ms reads`, tone: tone(apiR.p95Ms, 500, 1500) },
        { id: 'error_rate', label: 'Request error rate', value: api.length ? apiR.errorRate : null, unit: '%', hint: `${apiR.errors} failed (5xx)`, tone: tone(api.length ? apiR.errorRate : null, 1, 5) },
        { id: 'jira_p95', label: 'Jira call p95', value: jiraR.p95Ms, unit: 'ms', hint: `${jiraR.count} calls · ${jiraR.errors} failed · ${jiraR.retries} retried`, tone: jiraR.errorRate >= 5 ? 'bad' : tone(jiraR.p95Ms, 3000, 10000) },
        { id: 'refresh', label: 'Last Jira refresh', value: lastRefresh?.durationMs ?? null, unit: 'ms', hint: lastRefresh && 'stories' in lastRefresh ? `${lastRefresh.stories} stories` : 'Budget 60 s', tone: tone(lastRefresh?.durationMs, 30000, 60000) },
        { id: 'sqlite_p95', label: 'Database work p95', value: sqliteR.p95Ms, unit: 'ms', hint: `${sqliteR.count} units · ${sqliteR.lockErrors} lock waits`, tone: sqliteR.lockErrors ? 'bad' : tone(sqliteR.p95Ms, 100, 250) },
        { id: 'render_p95', label: 'Screen render p95', value: renderP95, unit: 'ms', hint: render.length ? `${render.length} renders` : '0 renders · needs Performance check mode', tone: tone(renderP95, 100, 250) },
        { id: 'page_load', label: 'Page load', value: page.at(-1)?.durationMs ?? null, unit: 'ms', hint: 'Last full page load in the browser', tone: tone(page.at(-1)?.durationMs, 1500, 3000) },
        { id: 'longtasks', label: 'Browser freezes', value: browserSeen ? longtasks.length : null, unit: '', hint: `Long tasks over 50 ms · ${Math.round(longtasks.reduce((a, x) => a + x.durationMs, 0))} ms blocked`, tone: tone(browserSeen ? longtasks.filter(x => x.durationMs > 200).length : null, 1, 5) },
        { id: 'memory', label: 'Server memory', value: memory.workingSetMb ?? null, unit: 'MB', hint: memory.hint || (memory.peakMb ? `Peak ${memory.peakMb} MB` : 'Not reported on this system'), tone: tone(memory.workingSetMb, 300, 800) },
      ];
      if (client.heapMb != null) overview.push({ id: 'heap', label: 'Browser memory', value: client.heapMb, unit: 'MB', hint: `${Number(client.domNodes || 0).toLocaleString('en-US')} page elements`, tone: tone(client.heapMb, 300, 800) });
      const tones = new Set(overview.map(r => r.tone));
      return { uptimeSec: Math.round((now() - started) * 10) / 10, sampleCount: [...series.values()].reduce((a, v) => a + v.length, 0),
        health: tones.has('bad') ? 'bad' : tones.has('warn') ? 'warn' : tones.has('good') ? 'good' : 'idle', overview,
        rollups: { api: apiR, jira: jiraR, sqlite: sqliteR },
        kpis: kpis.filter(r => !r.name.startsWith('http ') && !r.name.startsWith('jira ')),
        endpoints: kpis.filter(r => r.name.startsWith('http ')).slice(0, 30), jira: kpis.filter(r => r.name.startsWith('jira ')),
        slow: [...slowList].reverse().slice(0, 30), recent: [...recent].reverse().slice(0, 25), gauges: { ...gauges, client }, budgets: BUDGETS };
    }
    function reset() { series = new Map(); slowList = []; recent = []; client = {}; started = now(); }
    return { record, ingest, snapshot, reset };
  }
  const HEALTH_TEXT = { good: 'Healthy', warn: 'Watch', bad: 'Needs attention', idle: 'No data yet' };
  const ROW_HEALTH = { ok: ['good', 'OK'], slow: ['warn', 'Slow'], error: ['bad', 'Failing'] };

  // ---- Mode -------------------------------------------------------------------------------------

  function enabled() { try { return localStorage.getItem(MODE_KEY) === '1'; } catch { return false; } }
  function setEnabled(on) {
    try { on ? localStorage.setItem(MODE_KEY, '1') : localStorage.removeItem(MODE_KEY); } catch { /* private window */ }
    if (on) start(); else stop();
  }

  // ---- Collector (browser only) -------------------------------------------------------------------

  const buffer = createBuffer();
  let installed = false, flushTimer = null, navigationSent = false, nativeFetch = null;
  const push = sample => { if (enabled() && Number.isFinite(sample.durationMs)) buffer.push({ ...sample, durationMs: Math.round(sample.durationMs * 10) / 10 }); };

  function wrapGlobal(name, sampleName, extra) {
    const original = window[name];
    if (typeof original !== 'function' || original.spPerfWrapped) return;
    const wrapped = function (...args) {
      if (!enabled()) return original.apply(this, args);
      const started = performance.now();
      const done = () => push({ name: sampleName(), durationMs: performance.now() - started, ...extra() });
      const result = original.apply(this, args);
      if (result && typeof result.then === 'function') result.then(done, done); else done();
      return result;
    };
    wrapped.spPerfWrapped = true;
    window[name] = wrapped;
  }
  const loadedStories = () => { try { return data.stories.length; } catch { return undefined; } }; // eslint-disable-line no-undef
  const currentQuery = () => { try { return query; } catch { return ''; } }; // eslint-disable-line no-undef

  function install() {
    if (installed || typeof window.fetch !== 'function') return;
    installed = true;
    nativeFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const path = enabled() ? trackedPath(typeof input === 'string' ? input : input?.url) : null;
      if (!path) return nativeFetch(input, init);
      const started = performance.now(), method = (init?.method || 'GET').toUpperCase();
      return nativeFetch(input, init).then(response => {
        push({ name: 'client.api', durationMs: performance.now() - started, path, method, status: response.status, ok: response.ok });
        return response;
      }, error => {
        push({ name: 'client.api', durationMs: performance.now() - started, path, method, status: 0, ok: false, code: 'NETWORK' });
        throw error;
      });
    };
    wrapGlobal('render', () => currentQuery() ? 'client.search_render' : 'client.render', () => ({ stories: loadedStories() }));
    wrapGlobal('refresh', () => 'client.workspace_load', () => ({ stories: loadedStories() }));
    try {
      new PerformanceObserver(list => { for (const e of list.getEntries()) push({ name: 'client.longtask', durationMs: e.duration }); })
        .observe({ type: 'longtask', buffered: true });
    } catch { /* not supported in this browser */ }
  }
  function gauges() {
    const memory = performance.memory, out = { domNodes: document.getElementsByTagName('*').length };
    if (memory?.usedJSHeapSize) { out.heapMb = memory.usedJSHeapSize / 1048576; out.heapLimitMb = memory.jsHeapSizeLimit / 1048576; }
    const stories = loadedStories();
    if (stories != null) out.stories = stories;
    return out;
  }
  async function flush() {
    if (!enabled()) return;
    if (!navigationSent) {
      const samples = navigationSamples(performance.getEntriesByType?.('navigation')?.[0]);
      if (samples.length) { navigationSent = true; samples.forEach(push); }
    }
    const batch = buffer.take();
    try {
      await (nativeFetch || fetch)('/api/perf/samples', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify({ samples: batch, gauges: gauges() }) });
    } catch { buffer.unshift(batch); }
  }
  function start() {
    install();
    clearInterval(flushTimer);
    flushTimer = setInterval(flush, FLUSH_MS);
    setTimeout(flush, 1500);
    badge();
  }
  function stop() { clearInterval(flushTimer); flushTimer = null; buffer.take(BUFFER_MAX); badge(); }

  // ---- Floating badge while the mode is on ---------------------------------------------------------

  let badgeTimer = null;
  async function badge() {
    let el = document.getElementById('sp-perf-badge');
    clearTimeout(badgeTimer);
    if (!enabled()) { el?.remove(); return; }
    if (!el) {
      el = document.createElement('button');
      el.id = 'sp-perf-badge'; el.type = 'button'; el.className = 'sp-perf-badge';
      el.title = 'Performance check mode is on. Open the Performance tab.';
      el.onclick = () => openTab();
      document.body.append(el);
    }
    try {
      const snap = await (await (nativeFetch || fetch)('/api/perf')).json();
      const get = id => snap.overview?.find(x => x.id === id);
      el.dataset.tone = snap.health || 'idle';
      el.innerHTML = `<span class="sp-perf-dot" aria-hidden="true"></span><strong>${escHtml(HEALTH_TEXT[snap.health] || 'Performance')}</strong><span>API ${escHtml(fmtMs(get('api_p95')?.value))}</span><span>Render ${escHtml(fmtMs(get('render_p95')?.value))}</span>`;
    } catch {
      el.dataset.tone = 'idle';
      el.innerHTML = '<span class="sp-perf-dot" aria-hidden="true"></span><strong>Performance</strong><span>Waiting for server</span>';
    }
    badgeTimer = setTimeout(badge, BADGE_MS);
  }
  function openTab() {
    try { view = 'Performance'; render(); } catch { /* not on the planner page */ } // eslint-disable-line no-undef
  }

  // ---- Performance tab ---------------------------------------------------------------------------------

  let pollTimer = null, lastSnapshot = null;
  const tile = row => `<article class="sp-perf-tile" data-tone="${escHtml(row.tone)}"><span class="sp-perf-tile-label">${escHtml(row.label)}</span><strong>${escHtml(fmtValue(row))}</strong><small>${escHtml(row.hint || '')}</small></article>`;
  const health = row => { const [toneName, text] = ROW_HEALTH[row.health] || ROW_HEALTH.ok; return `<span class="sp-perf-pill" data-tone="${toneName}">${text}</span>`; };
  const KPI_LABELS = {
    'workspace.load': 'Workspace load (server)', 'sqlite.unit': 'Database unit of work', 'import.file': 'Excel / CSV import',
    'export.xlsx': 'Excel export', 'outlook.search': 'Outlook search', 'outlook.message': 'Outlook message',
    'client.render': 'Screen render',
    'workspace.read': 'Read saved workspace', 'workspace.visibility': 'Visibility and capacity',
    'client.search_render': 'Search render', 'client.workspace_load': 'Workspace load (browser)',
    'client.api': 'API wait in browser', 'client.longtask': 'Browser freeze (long task)', 'client.page_load': 'Page load', 'client.ttfb': 'Time to first byte',
  };
  const kpiLabel = name => KPI_LABELS[name] || (name.startsWith('jira.refresh.') ? 'Jira refresh · ' + name.slice(13).replace(/_/g, ' ') : name);
  function table(rows, { first = 'Name', label = r => r.name, empty, extra } = {}) {
    if (!rows?.length) return `<p class="sp-perf-empty">${escHtml(empty || 'No samples yet.')}</p>`;
    return `<div class="sp-perf-table-wrap"><table class="sp-perf-table"><thead><tr><th>${first}</th><th>Count</th><th>Last</th><th>p50</th><th>p95</th><th>Max</th><th>Budget</th><th>Errors</th>${extra ? `<th>${extra.head}</th>` : ''}<th>Health</th></tr></thead><tbody>${rows.map(r =>
      `<tr><td>${escHtml(label(r))}</td><td>${r.count}</td><td>${fmtMs(r.lastMs)}</td><td>${fmtMs(r.p50Ms)}</td><td><strong>${fmtMs(r.p95Ms)}</strong></td><td>${fmtMs(r.maxMs)}</td><td>${r.budgetMs ? fmtMs(r.budgetMs) : '—'}</td><td>${r.errors || 0}${r.overBudget ? ` <small class="muted">· ${r.overBudget} slow</small>` : ''}</td>${extra ? `<td>${extra.cell(r)}</td>` : ''}<td>${health(r)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function eventName(e) {
    if (e.name === 'http') return `${e.method} ${e.path}`;
    if (e.name === 'jira.call') return `Jira ${e.op}`;
    return kpiLabel(e.name);
  }
  function systemRows(snap) {
    const g = snap.gauges || {}, db = g.database || {}, client = g.client || {};
    return [
      ['Server uptime', fmtUptime(snap.uptimeSec)],
      ['Server memory', g.memory?.workingSetMb != null ? `${g.memory.workingSetMb} MB (peak ${g.memory.peakMb} MB)` : g.memory?.peakMb != null ? `peak ${g.memory.peakMb} MB` : '—'],
      ['Server threads', g.threads ?? '—'],
      ['Signed-in Jira sessions', g.sessions ?? '—'],
      ['Jira refresh running', g.refreshRunning ? 'Yes' : 'No'],
      ['Database file', db.databaseMb != null ? `${db.databaseMb} MB` : '—'],
      ['Database journal', db.journalMb != null ? `${db.journalMb} MB` : 'None'],
      ['Saved stories', db.stories ?? '—'],
      ['Dependency stories', db.dependency_stories ?? '—'],
      ['Archived stories', db.archived_stories ?? '—'],
      ['Browser memory', client.heapMb != null ? `${client.heapMb} MB of ${client.heapLimitMb ?? '?'} MB` : 'Turn on Performance check mode'],
      ['Page elements (DOM)', client.domNodes != null ? Number(client.domNodes).toLocaleString('en-US') : '—'],
      ['Samples kept', Number(snap.sampleCount || 0).toLocaleString('en-US')],
    ];
  }
  function view_(snap) {
    const on = enabled();
    const kpis = snap.kpis || [];
    const refresh = kpis.filter(r => r.name.startsWith('jira.refresh.'));
    const other = kpis.filter(r => !r.name.startsWith('jira.refresh.'));
    return `<div class="sp-perf">
      <section class="panel sp-perf-head" data-tone="${escHtml(snap.health)}">
        <div class="sp-perf-status"><span class="sp-perf-dot" aria-hidden="true"></span><div><strong>${escHtml(HEALTH_TEXT[snap.health] || '')}</strong><small>Up ${escHtml(fmtUptime(snap.uptimeSec))} · ${Number(snap.sampleCount || 0).toLocaleString('en-US')} samples · updates every ${POLL_MS / 1000} s</small></div></div>
        <label class="sp-perf-switch"><input type="checkbox" id="sp-perf-mode" ${on ? 'checked' : ''}><span>Performance check mode</span><small>${on ? 'On: this browser is also measured' : 'Off: server timings only'}</small></label>
        <div class="sp-perf-actions"><button type="button" id="sp-perf-copy" title="Copy the KPIs as JSON to share">Copy report</button><button type="button" id="sp-perf-reset" data-needs="settings" title="Clear every counter on the server">Reset counters</button></div>
      </section>
      ${snap.sandbox ? '<p class="sp-perf-sandbox"><strong>Sandbox.</strong> This tab’s API answers, renders, freezes and browser memory are measured for real. Jira calls, Jira refreshes and database work are simulated, because the sandbox has no Jira or database. Press Refresh Jira to add a simulated refresh.</p>' : ''}
      <section class="sp-perf-tiles" aria-label="Key performance indicators">${(snap.overview || []).map(tile).join('')}</section>
      <section class="panel"><h2>Slow and failed events</h2>${snap.slow?.length ? `<div class="sp-perf-table-wrap"><table class="sp-perf-table"><thead><tr><th>Time</th><th>What</th><th>Took</th><th>Budget</th><th>Result</th></tr></thead><tbody>${snap.slow.map(e =>
        `<tr><td>${new Date(e.t * 1000).toLocaleTimeString()}</td><td>${escHtml(eventName(e))}</td><td><strong>${fmtMs(e.durationMs)}</strong></td><td>${e.budgetMs ? fmtMs(e.budgetMs) : '—'}</td><td>${e.ok === false || e.status >= 500 ? `<span class="sp-perf-pill" data-tone="bad">${escHtml(e.code || 'Failed ' + (e.status || ''))}</span>` : '<span class="sp-perf-pill" data-tone="warn">Slow</span>'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="sp-perf-empty">Nothing slow or failing.</p>'}</section>
      <section class="panel"><h2>Local API requests</h2>${table(snap.endpoints, { first: 'Request', label: r => r.name.slice(5), empty: 'No requests yet.', extra: { head: 'Size', cell: r => fmtBytes(r.bytes) } })}</section>
      <section class="panel"><h2>Jira calls</h2>${table(snap.jira, { first: 'Call', label: r => r.name.slice(5), empty: 'No Jira calls yet. Refresh Jira to measure them.' })}</section>
      <section class="panel"><h2>Jira refresh stages</h2>${table(refresh, { first: 'Stage', label: r => kpiLabel(r.name), empty: 'No refresh yet.', extra: { head: 'Stories', cell: r => r.stories ?? '—' } })}</section>
      <section class="panel"><h2>Workspace, database and browser</h2>${table(other, { first: 'Operation', label: r => kpiLabel(r.name), empty: 'No samples yet.', extra: { head: 'Size', cell: r => r.bytes != null ? fmtBytes(r.bytes) : r.stories != null ? `${r.stories} stories` : '—' } })}${on ? '' : '<p class="sp-perf-note">Turn on Performance check mode to add page load, renders, freezes and browser memory.</p>'}</section>
      <section class="panel"><h2>System</h2><dl class="sp-perf-system">${systemRows(snap).map(([k, v]) => `<div><dt>${escHtml(k)}</dt><dd>${escHtml(v)}</dd></div>`).join('')}</dl></section>
    </div>`;
  }
  async function load(host) {
    if (!host.isConnected) { clearTimeout(pollTimer); return; }
    try {
      const response = await (nativeFetch || fetch)('/api/perf');
      const snap = await response.json();
      if (!response.ok) throw Error(snap.message || snap.error || 'Could not read performance counters.');
      lastSnapshot = snap;
      const scroll = window.scrollY;
      host.innerHTML = view_(snap);
      window.scrollTo(0, scroll);
      bind(host);
    } catch (error) {
      host.innerHTML = `<div class="panel sp-perf-empty">Could not read performance counters. ${escHtml(error.message)}</div>`;
    }
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => load(host), POLL_MS);
  }
  function bind(host) {
    host.querySelector('#sp-perf-mode').onchange = e => { setEnabled(e.target.checked); load(host); };
    host.querySelector('#sp-perf-reset').onclick = async () => {
      await (nativeFetch || fetch)('/api/perf/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      load(host);
    };
    host.querySelector('#sp-perf-copy').onclick = async e => {
      try { await navigator.clipboard.writeText(JSON.stringify(lastSnapshot, null, 2)); e.target.textContent = 'Copied'; }
      catch { e.target.textContent = 'Copy failed'; }
      setTimeout(() => { e.target.textContent = 'Copy report'; }, 1600);
    };
  }
  function mount(host) { if (host) { host.innerHTML = '<div class="panel sp-perf-empty">Reading performance counters…</div>'; load(host); } }

  window.PIPlannerPerf = { mount, enabled, setEnabled, createStore, percentile, fmtMs, fmtBytes, fmtValue, fmtUptime, trackedPath, navigationSamples, createBuffer };
  if (typeof document !== 'undefined' && document.body && enabled()) start();
})();
