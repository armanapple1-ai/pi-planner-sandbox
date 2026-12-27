/* AI Agents (Beta): watch the issue-story agents (Hermes) investigate a Jira issue. English, left to right;
 * the agents' own text (report, findings, the issue summary) keeps its language and direction (dir="auto").
 * Reads GET /api/ai-agents/runs | run | evidence (ai_agents.py), read-only; starts a run with POST /api/ai-agents/start.
 * Two views of the same run, chosen with a switch (remembered):
 *   Round table (stored as view "map")  a bird's-eye table: the coordinator and the issue in the middle, the
 *                   agents seated around it. A desk lamp is on while an agent works (it wrote a lookup or note in the
 *                   last 2 minutes, agent-table-rules.js), a card by each seat shows its last result, recent messages
 *                   move as dots; a timeline follows the run live, or replays and scrubs through it (lamps relight).
 *   Team desk (desk)  one column per agent with its own lookups, findings and the messages it received; clicking a card
 *                   lights up the cards linked to it in other columns (the message it answers, replies, its lead).
 * A running run is re-read every few seconds.
 */
(() => {
  'use strict';
  const ORDER = ['ic-jira', 'ic-planner', 'ic-bitbucket', 'ic-bamboo', 'ic-confluence', 'ic-outlook', 'ic-analyst', 'ic-evidence-review'];
  const AGENTS = {
    'ic-jira': { name: 'Jira', glyph: 'J', color: '#1868DB', role: "The issue's official record: changes, comments, links" },
    'ic-planner': { name: 'PI Planner', glyph: 'P', color: '#0B8A8A', role: 'Planning and plan changes' },
    'ic-bitbucket': { name: 'Bitbucket', glyph: 'B', color: '#6E4BC2', role: 'Code: commits, PRs, changes and reviews' },
    'ic-bamboo': { name: 'Bamboo', glyph: 'Ba', color: '#C2410C', role: 'Builds, tests, logs and deployments' },
    'ic-confluence': { name: 'Confluence', glyph: 'C', color: '#2563EB', role: 'Documented decisions and requirements' },
    'ic-outlook': { name: 'Outlook', glyph: 'O', color: '#B45309', role: 'Emails and meetings between people' },
    'ic-analyst': { name: 'Analyst', glyph: 'A', color: '#4C4BD8', role: 'Explains the story, ranks the claims, writes the report' },
    'ic-evidence-review': { name: 'Reviewer', glyph: 'R', color: '#BE123C', role: 'Checks each claim against the evidence' },
    'ic-issue-story': { name: 'Coordinator', glyph: 'C', color: '#44546F', role: 'Runs the rounds and delivers the report' },
  };
  const STAGES = ['First look', 'Follow-up', "Analyst's questions", 'Review', 'Report'];
  const ROUND = { 1: 'Round 1, first look', 2: 'Round 2, follow-up', 3: 'Round 3, follow-up', 4: 'Round 4, analyst', 5: 'Claim review' };
  const KIND = { finding: 'Finding', lead: 'Lead', question: 'Question', answer: 'Answer', candidate: 'Claim', verdict: 'Verdict' };
  const VERDICT = { supported: 'Supported', narrow: 'Narrowed', withdraw: 'Withdrawn' };
  const STATE = { running: 'Working', done: 'Done', stopped: 'Stopped' };
  const VIEW_KEY = 'pi-planner-ai-agents-view';
  const POLL_RUN_MS = 4000, POLL_LIST_MS = 5000, PLAY_MS = 700;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const A = id => AGENTS[id] || { name: String(id || '?'), glyph: '?', color: '#626F86', role: '' };
  const num = n => Number(n || 0).toLocaleString('en-GB');
  const plural = (n, one) => `${num(n)} ${one}${Number(n) === 1 ? '' : 's'}`;  // 1 lookup, 3 lookups
  const clock = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); };
  const when = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) + ', ' + clock(iso); };  // 4 December, 17:41
  const MARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>';
  // Each app's own mark, in a 24-unit box, and drawn marks for the three AI roles, which have no app.
  const LOGOS = {
    'ic-jira': '<path fill="#2684FF" d="M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z"/>',
    'ic-planner': '<rect x="1" y="1" width="22" height="22" rx="5" fill="#0866FF"/><path d="m12 4.5 7.5 7.5-7.5 7.5L4.5 12Z" fill="none" stroke="#fff" stroke-width="2.2"/>',
    'ic-bitbucket': '<path fill="#2684FF" d="M.778 1.213a.768.768 0 0 0-.768.892l3.263 19.81c.084.5.515.868 1.022.873H19.95a.772.772 0 0 0 .77-.646l3.27-20.03a.768.768 0 0 0-.768-.891zM14.52 15.53H9.522L8.17 8.466h7.561z"/>',
    'ic-bamboo': '<path fill="#2684FF" d="M12 2.2a9.8 9.8 0 0 1 9.8 9.8h-5.1A4.7 4.7 0 0 0 12 7.3z"/><path fill="#0052CC" d="M12 21.8A9.8 9.8 0 0 1 2.2 12h5.1A4.7 4.7 0 0 0 12 16.7z"/><path fill="#2684FF" d="M12 7.3V2.2L6.3 3.9z" opacity=".55"/>',
    'ic-confluence': '<path fill="#2684FF" d="M.87 18.257c-.248.382-.53.875-.763 1.245a.764.764 0 0 0 .255 1.04l4.965 3.054a.764.764 0 0 0 1.058-.26c.199-.332.454-.763.733-1.221 1.967-3.247 3.945-2.853 7.508-1.146l4.957 2.337a.764.764 0 0 0 1.028-.382l2.364-5.346a.764.764 0 0 0-.382-1 599.851 599.851 0 0 1-4.965-2.361C10.911 10.97 5.224 11.185.87 18.257zM23.131 5.743c.249-.405.531-.875.764-1.25a.764.764 0 0 0-.256-1.034L18.675.404a.764.764 0 0 0-1.058.26c-.195.335-.451.763-.734 1.225-1.966 3.246-3.945 2.85-7.508 1.146L4.437.694a.764.764 0 0 0-1.027.382L1.046 6.422a.764.764 0 0 0 .382 1c1.039.49 3.105 1.467 4.965 2.361 6.698 3.246 12.392 3.029 16.738-4.04z"/>',
    'ic-analyst': '<rect x="1" y="1" width="22" height="22" rx="6" fill="#4C4BD8"/><path d="M5.5 18v-3.5M9.5 18v-7M13.5 18v-4.5" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/><circle cx="16" cy="8" r="3.4" fill="none" stroke="#fff" stroke-width="2"/><path d="m18.5 10.5 2.6 2.6" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/>',
    'ic-evidence-review': '<path d="M12 1.5 21 5v6.5c0 5.4-3.8 9.6-9 11-5.2-1.4-9-5.6-9-11V5z" fill="#BE123C"/><path d="m7.5 12 3.2 3.2 6-6.4" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
    'ic-issue-story': '<circle cx="12" cy="12" r="11.5" fill="#44546F"/><path d="M12 8.8V6.2M15.2 12h2.6M12 15.2v2.6M8.8 12H6.2" stroke="#fff" stroke-width="1.7"/><circle cx="12" cy="12" r="3.3" fill="#fff"/><circle cx="12" cy="4.8" r="2" fill="#fff"/><circle cx="19.2" cy="12" r="2" fill="#fff"/><circle cx="12" cy="19.2" r="2" fill="#fff"/><circle cx="4.8" cy="12" r="2" fill="#fff"/>',
    'ic-outlook': '<rect x="9" y="5" width="14" height="14" rx="1.5" fill="#28A8EA"/><path d="M9 9.5 16 14l7-4.5V19H9z" fill="#0364B8"/><rect x="1" y="3.5" width="13" height="17" rx="2" fill="#0F78D4"/><ellipse cx="7.5" cy="12" rx="3.3" ry="4" fill="none" stroke="#fff" stroke-width="2"/>',
  };
  const logo = (id, attrs, extra = '') => LOGOS[id] ? `<svg class="ag-logo${extra ? ' ' + extra : ''}" viewBox="0 0 24 24" aria-hidden="true" ${attrs}>${LOGOS[id]}</svg>` : '';
  const avatar = (id, size = 30) => `<span class="ag-avatar ${LOGOS[id] ? 'has-logo' : ''}" style="--c:${A(id).color};--s:${size}px" title="${esc(A(id).name)}">${logo(id, 'width="62%" height="62%"') || esc(A(id).glyph)}</span>`;
  const chip = id => `<button type="button" class="ag-ev" dir="ltr" data-ag-ev="${esc(id)}">${esc(id)}</button>`;
  // Agent-written text keeps its language. Mostly Persian text is right to left as a whole (dir="rtl"), so a sentence that
  // opens with an issue key or fa-IR keeps its order; other text takes its direction from its first letter (dir="auto").
  // said() goes on the block that holds the text (paragraph, list item, list), so Persian lines align right; the evidence
  // chips under a text sit on the text's own side. See docs/persian-text.md.
  const persianText = t => { const x = String(t ?? ''); return (x.match(/[؀-ۿ]/g) || []).length > (x.match(/[A-Za-z]/g) || []).length; };
  const said = t => persianText(t) ? 'dir="rtl" lang="fa"' : 'dir="auto"';
  const cites = (c, text) => (c || []).length ? `<span class="ag-cites" ${persianText(text) ? 'dir="rtl"' : ''}>${c.map(chip).join('')}</span>` : '';
  // In Persian text a Latin code (PAY-CI-52, fa-IR, retry-1.2) is one left-to-right piece that never breaks at its hyphens.
  const LATIN_CODE = /[A-Za-z0-9]+(?:[-_./][A-Za-z0-9]+)+/g;
  const fa = text => persianText(text) ? esc(text).replace(LATIN_CODE, m => `<bdi dir="ltr" class="ag-code">${m}</bdi>`) : esc(text);
  const plain = (text, withheld) => `<span class="ag-plain ${withheld ? 'is-withheld' : ''}" ${said(text)}>${fa(text)}</span>`;

  let host = null, s = null, timers = [], player = null;

  async function api(url, options) {
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers: { Accept: 'application/json', ...(options?.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error(data.error || `Error ${response.status} from PI Planner`); error.code = data.code; error.status = response.status; throw error; }
    return data;
  }
  const stored = (key, fallback) => { try { return localStorage.getItem(key) || fallback; } catch { return fallback; } };
  function wanted() { try { const c = sessionStorage.getItem('pi-planner-ai-agents-case') || ''; sessionStorage.removeItem('pi-planner-ai-agents-case'); return c; } catch { return ''; } }
  const idleStart = () => ({ key: '', busy: false, note: '', waitFor: '', runId: '' });
  function fresh() {
    return { runs: null, configured: true, error: '', current: wanted(), run: null, events: [], view: stored(VIEW_KEY, 'map') === 'desk' ? 'desk' : 'map',
      t: 0, live: true, pick: '', lit: null, quoteFree: false, start: idleStart() };
  }

  /* ---------- loading ---------- */
  async function loadRuns() {
    const page = s;
    if (!page || page.loadingList) return;
    page.loadingList = true;
    try {
      const data = await api('/api/ai-agents/runs');
      if (s !== page) return;
      const wasListed = s.runs?.some(r => r.case === s.current);
      s.configured = data.configured; s.runs = data.runs || []; s.error = '';
      if (wasListed && !s.runs.some(r => r.case === s.current)) {
        const start = s.start; choose(''); s.start = start;
      }
      if (s.start.waitFor) {
        const start = s.start;
        const query = new URLSearchParams({ key: start.waitFor, run_id: start.runId });
        const status = await api('/api/ai-agents/start?' + query);
        if (s !== page || s.start !== start) return;
        if (status.case) choose(status.case);
        else if (status.state === 'failed' || status.state === 'none') {
          s.start = { ...idleStart(), key: start.key, note: status.message || 'No case was found for this investigation. Try again.' };
        } else if (status.note) start.note = status.note;
      }
      if (!s.current && s.runs.length) s.current = s.runs[0].case;
      if (s.current && (!s.run || s.run.case !== s.current)) return loadRun();
    } catch (error) {
      if (s !== page) return;
      if ([401, 403, 404].includes(error.status)) { choose(''); s.runs = []; }
      s.error = error.message; s.runs = s.runs || [];
    } finally { page.loadingList = false; }
    render();
  }
  async function loadRun() {
    if (!s.current) return render();
    const page = s, selected = s.current;
    if (page.loadingRun?.case === selected) return;
    const request = { case: selected };
    page.loadingRun = request;
    try {
      const data = await api('/api/ai-agents/run?case=' + encodeURIComponent(selected));
      if (s !== page || page.loadingRun !== request || data.case !== selected) return;
      const same = s.run && s.run.case === data.case;
      if (same && s.run.can_mail && !data.can_mail) closeDrawer();
      if (s.runs && !s.runs.some(r => r.case === data.case)) s.runs.unshift(data.run);
      s.run = data; s.events = shape(data.events || []); s.error = '';
      if (!same || s.live) s.t = s.events.length;
      if (same && host.querySelector('.ag-export-wait') && (data.report || data.run.state !== 'running')) openReport();
    } catch (error) {
      if (s !== page || page.loadingRun !== request) return;
      closeDrawer(); s.run = null; s.events = []; s.error = error.message;
    } finally { if (page.loadingRun === request) page.loadingRun = null; }
    render();
  }
  function choose(caseName) {
    closeDrawer(); stopPlay(); s.loadingRun = null; s.start = idleStart(); s.current = caseName;
    s.run = null; s.events = []; s.t = 0; s.live = true; s.pick = ''; s.lit = null; s.quoteFree = false;
  }
  function schedule() {
    stop();
    timers.push(setInterval(() => { if (s.run && s.run.run.state === 'running') loadRun(); }, POLL_RUN_MS));
    timers.push(setInterval(() => { if (s.start.waitFor || (s.runs || []).some(r => r.state === 'running')) loadRuns(); }, POLL_LIST_MS));
  }
  function stop() { timers.forEach(clearInterval); timers = []; stopPlay(); clearTimeout(pending); pending = 0; }
  function shape(events) {
    // Notes carry no round: the round of the last lookup before them; the reviewer is the review, the analyst at least round 4.
    let round = 1;
    return events.map(e => {
      if (e.type === 'query') round = e.round || round;
      return { ...e, round: e.type === 'query' ? (e.round || round) : e.agent === 'ic-evidence-review' ? 5 : e.agent === 'ic-analyst' ? Math.max(round, 4) : round };
    });
  }
  const ref = n => n.agent + '#' + n.n;
  const notes = () => s.events.filter(e => e.type === 'note');
  const stageOf = run => run.state === 'done' ? 4 : (run.round || 1) <= 1 ? 0 : run.round <= 3 ? 1 : run.round === 4 ? 2 : 3;

  /* ---------- top: title, runs, start ---------- */
  function topHTML() {
    const chips = (s.runs || []).map(r => `<button type="button" class="ag-runchip ${r.case === s.current ? 'is-on' : ''} is-${esc(r.state)}" data-ag-run="${esc(r.case)}" title="${esc(r.summary)}">
        <i class="ag-state-dot" aria-hidden="true"></i><span class="ag-runkey" dir="ltr">${esc(r.key)}</span><span class="ag-runstate">${esc(STATE[r.state] || '')}</span></button>`).join('');
    return `<header class="ag-top">
      <div class="ag-brand"><span class="ag-mark">${MARK}</span><h2>AI Agents</h2><span class="ag-beta">Beta</span></div>
      <nav class="ag-runs" aria-label="Investigations">${chips || (s.runs === null ? '<span class="ag-dim">Loading…</span>' : '')}</nav>
      ${s.configured ? `<form class="ag-new" data-ag-start-form>
        <input name="key" dir="ltr" autocomplete="off" spellcheck="false" placeholder="DEV-101" value="${esc(s.start.key)}" aria-label="Issue key for a new investigation">
        <button type="submit" ${s.start.busy ? 'disabled' : ''}>${s.start.busy ? 'Starting…' : 'Start investigation'}</button></form>` : ''}
      ${s.start.note ? `<p class="ag-new-note" role="status">${esc(s.start.note)}</p>` : ''}
    </header>`;
  }
  function headHTML() {
    const d = s.run, run = d.run, stage = stageOf(run);
    const route = STAGES.map((x, i) => `<li class="${i < stage ? 'is-done' : i === stage ? (run.state === 'running' ? 'is-now' : run.state === 'done' ? 'is-done' : 'is-stopped') : ''}">${x}</li>`).join('');
    return `<section class="ag-head">
      <div class="ag-overview">
        <div class="ag-title"><div class="ag-meta"><span class="ag-key" dir="ltr">${esc(d.brief.key)}</span>
          <span class="ag-status is-${esc(run.state)}">${esc(STATE[run.state] || '')}${run.state === 'running' ? `, round ${num(run.round || 1)}` : ''}</span>
          ${d.brief.fictional ? '<span class="ag-flag">Demo data</span>' : ''}${d.can_mail ? '' : '<span class="ag-flag">Email evidence hidden</span>'}</div>
          <h3 class="ag-plain" ${said(d.brief.summary)}>${fa(d.brief.summary)}</h3></div>
        <button type="button" class="ag-preview" data-ag-report aria-haspopup="dialog">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8M8 17h6"/></svg>
          View export</button>
      </div>
      <div class="ag-headrow"><ol class="ag-route" aria-label="Investigation route">${route}</ol>
        <div class="ag-switch" role="tablist" aria-label="Investigation view">
          <button type="button" role="tab" aria-selected="${s.view === 'map'}" data-ag-view="map">Round table</button>
          <button type="button" role="tab" aria-selected="${s.view === 'desk'}" data-ag-view="desk">Team desk</button></div></div>
    </section>`;
  }
  function reportSummaryItem(r) {
    if (!r) return null;
    if (r.headline?.text) return r.headline;
    const first = (r.facts || []).find(f => f && (f.title || f.text));
    return first ? { ...first, text: first.title || first.text } : null;
  }
  function answerBlock(compact) {
    const r = s.run.report;
    if (!r) return `<div class="ag-answer is-waiting"><b>Answer</b><p>${s.run.run.state === 'stopped' ? 'This investigation stopped before its report was ready.' : 'Shows here once the claims are reviewed.'}</p></div>`;
    const official = window.PIPlannerOfficialReport;
    const exportBtn = official ? '<button type="button" class="ag-btn" data-ag-official-export>Export Official Sheet</button>' : '';
    const hasHeadline = Boolean(r.headline?.text);
    const hasDecision = Boolean(r.decision?.text);
    if (!hasHeadline && !hasDecision) {
      const first = (r.facts || [])[0] || null;
      const summaryTxt = first ? (first.title || first.text || '') : '';
      const count = (r.facts || []).length;
      return `<div class="ag-answer"><b>Key facts${count ? ` (${num(count)})` : ''}</b><p ${said(summaryTxt)}>${plain(summaryTxt, first?.withheld)}</p>${compact || !first ? '' : cites(first.cites, summaryTxt)}
        <div class="ag-answer-actions"><button type="button" class="ag-btn" data-ag-report>Full report</button>${exportBtn}</div></div>`;
    }
    return `<div class="ag-answer">${hasHeadline ? `<b>Key point</b><p ${said(r.headline?.text)}>${plain(r.headline?.text, r.headline?.withheld)}</p>${compact ? '' : cites(r.headline?.cites, r.headline?.text)}` : ''}
      ${hasDecision ? `<b>Decision needed</b><p ${said(r.decision?.text)}>${plain(r.decision?.text, r.decision?.withheld)}</p>` : ''}
      <div class="ag-answer-actions"><button type="button" class="ag-btn" data-ag-report>Full report</button>${exportBtn}</div></div>`;
  }

  /* ---------- view D: the round table (stored as "map") ---------- */
  // A 1000 × 700 drawing seen from above: the table's centre T, the coordinator's seat CO, seat i of ORDER at -90 + 45·i degrees.
  const T = { x: 500, y: 350 }, CO = { x: 500, y: 316 };
  const CARDS = [[390, 5], [680, 150], [742, 297], [680, 452], [390, 589], [100, 452], [38, 297], [100, 150]];
  const LABEL_ALIGN = ['center', 'start', 'start', 'start', 'center', 'end', 'end', 'end'];  // labels on the left hug their logos
  const around = (i, r) => { const a = (-90 + 45 * i) * Math.PI / 180; return { x: Math.round(T.x + r * Math.cos(a)), y: Math.round(T.y + r * Math.sin(a)) }; };
  const SEATS = Object.fromEntries(ORDER.map((id, i) => [id, { angle: -90 + 45 * i, chair: around(i, 205), lamp: around(i, 142), card: CARDS[i], align: LABEL_ALIGN[i] }]));
  const SEAT_STATE = { working: 'Working', waiting: 'Waiting', idle: 'Not started', off: 'Off', done: 'Done', stopped: 'Stopped' };
  const STEP = { start: 'Starting', analyst: 'Analyst', rank: 'Ranking the claims', review: 'Claim review' };
  const COLLECTOR = id => !['ic-analyst', 'ic-evidence-review'].includes(id);
  const TABLE_DEFS = `<defs>
      <filter id="ag-blur" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="5"/></filter></defs>`;
  const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  // Lines keep clear of the middle (the issue tag, the coordinator and its card), which would hide them: between seats they
  // run along a rail just inside the table's rim; to or from the coordinator they leave the rail level with its avatar, in
  // the gap between the tag and the card, on the nearer side. route() gives the path and a point on the rail for a still dot.
  const RAIL = 160, ENTRY = Math.asin((CO.y - T.y) / RAIL) * 180 / Math.PI;  // ENTRY ≈ -12°: the rail at the avatar's height, right side
  const railAt = deg => { const a = deg * Math.PI / 180; return { x: T.x + RAIL * Math.cos(a), y: T.y + RAIL * Math.sin(a) }; };
  const turn = (from, to) => ((to - from) % 360 + 540) % 360 - 180;  // the shorter way round, in degrees
  const xy = p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
  function lineEnd(id, otherDeg) {  // where a line meets this agent, and the rail angle it leaves the rail at
    if (id !== 'ic-issue-story') return SEATS[id] && { at: SEATS[id].lamp, deg: SEATS[id].angle };
    const right = Math.abs(turn(otherDeg, ENTRY)) <= Math.abs(turn(otherDeg, 180 - ENTRY));
    return { at: { x: CO.x + (right ? 36 : -36), y: CO.y }, deg: right ? ENTRY : 180 - ENTRY };
  }
  function route(from, to) {
    if (from === to) return null;
    const a = lineEnd(from, SEATS[to]?.angle), b = lineEnd(to, SEATS[from]?.angle); if (!a || !b) return null;
    const by = turn(a.deg, b.deg);
    return { d: `M${xy(a.at)} L${xy(railAt(a.deg))} A${RAIL},${RAIL} 0 0 ${by > 0 ? 1 : 0} ${xy(railAt(b.deg))} L${xy(b.at)}`, mid: railAt(a.deg + by / 2) };
  }
  function since(t, live, nowMs) {
    const ms = Date.parse(t); if (isNaN(ms)) return '';
    const sec = Math.max(0, Math.round((nowMs - ms) / 1000));
    return !live || sec >= 3600 ? clock(t) : sec < 60 ? `${num(sec)} s ago` : `${num(Math.floor(sec / 60))} min ago`;
  }
  const resultText = r => !r ? '' : r.kind === 'query' ? 'Lookup: ' + r.text : (r.wording && !r.withheld ? r.wording : r.text);
  function seatHTML(id, seat, view, live, nowMs, mark) {
    const a = A(id), p = SEATS[id], r = seat.result, empty = seat.state === 'idle' || seat.state === 'off';
    const label = seat.state === 'idle' && view.moment.finished ? 'No work logged' : SEAT_STATE[seat.state];
    const body = seat.state === 'off' ? '<p class="ag-dim">This source is off for this investigation.</p>' : !r ? '<p class="ag-dim">No work logged yet.</p>'
      : r.kind === 'query' ? `<p ${said(resultText(r))}>${plain(resultText(r))}</p>` : `<p ${said(resultText(r))}><span class="ag-kind">${esc(KIND[r.noteKind] || r.noteKind || '')}</span>${r.label ? ` <span class="ag-tag" dir="ltr">${esc(r.label)}</span>` : ''}${r.verdict ? ` <span class="ag-verdict is-${esc(r.verdict)}">${esc(VERDICT[r.verdict] || r.verdict)}</span>` : ''} ${plain(resultText(r), r.withheld)}</p>`;
    const foot = [r ? since(r.t, live, nowMs) : '', COLLECTOR(id) && seat.lookups ? plural(seat.lookups, 'lookup') : ''].filter(Boolean).join(' · ');
    const seatSVG = `<g class="ag-seat is-${seat.state} ${mark}" data-ag-pick="${id}" tabindex="0" role="button" aria-label="${esc([a.name, label, r?.label, r?.verdict && (VERDICT[r.verdict] || r.verdict), resultText(r)].filter(Boolean).join(', '))}">
        <circle class="ag-lampbase" cx="${p.lamp.x}" cy="${p.lamp.y}" r="12"/>${seat.state === 'working' ? `<circle class="ag-halo" cx="${p.lamp.x}" cy="${p.lamp.y}" r="15" filter="url(#ag-blur)"/>` : ''}
        <circle class="ag-bulb" cx="${p.lamp.x}" cy="${p.lamp.y}" r="6.5"/>
        ${empty ? `<circle class="ag-emptyseat" cx="${p.chair.x}" cy="${p.chair.y}" r="19"/>` : `<circle class="ag-person" cx="${p.chair.x}" cy="${p.chair.y}" r="20" stroke="${a.color}"/>`}
        ${logo(id, `x="${p.chair.x - 13}" y="${p.chair.y - 13}" width="26" height="26"`) || `<text class="ag-glyph" x="${p.chair.x}" y="${p.chair.y}" ${empty ? '' : `style="fill:${a.color}"`}>${esc(a.glyph)}</text>`}</g>`;
    const card = `<foreignObject x="${p.card[0] - (p.align === 'center' ? 21 : p.align === 'end' ? 42 : 0)}" y="${p.card[1] + 40}" width="262" height="40"><div xmlns="http://www.w3.org/1999/xhtml" dir="ltr" class="ag-seatcard is-${seat.state} ${mark}" style="--c:${a.color}" data-align="${p.align}" data-ag-pick="${id}">
        <header><i class="ag-dot"></i><b>${esc(a.name)}</b><span class="ag-pill">${esc(label)}</span></header>${body}${foot ? `<small>${foot}</small>` : ''}</div></foreignObject>`;
    return { seat: seatSVG, card };
  }
  function coordinatorHTML(view) {
    const c = view.coordinator, r = s.run.report, report = c.state === 'done' && r;
    const pill = c.state === 'done' ? (report ? 'Report ready' : 'Done') : c.state === 'stopped' ? 'Stopped' : c.step === 'round' ? ROUND[c.round] || '' : STEP[c.step];
    const lead = reportSummaryItem(r);
    const body = c.state === 'done' ? (lead ? plain(lead.text, lead.withheld) : '')
      : c.state === 'stopped' ? 'This investigation stopped before its report was ready.'
      : view.working.length ? plural(view.working.length, 'active agent') : 'No activity in the last two minutes.';
    const spokes = view.working.map(id => `<path class="ag-spoke" d="${route(id, 'ic-issue-story').d}"/>`).join('');
    const over = `<circle class="ag-coring is-${c.state}" cx="${CO.x}" cy="${CO.y}" r="34" ${c.state === 'working' ? 'filter="url(#ag-blur)"' : ''}/>
      <circle class="ag-coavatar" cx="${CO.x}" cy="${CO.y}" r="27"/>${logo('ic-issue-story', `x="${CO.x - 18}" y="${CO.y - 18}" width="36" height="36"`, 'is-coordinator')}
      ${c.state === 'done' ? `<circle class="ag-cocheck" cx="${CO.x + 20}" cy="${CO.y - 20}" r="10"/><text class="ag-glyph ag-cochecktext" x="${CO.x + 20}" y="${CO.y - 20}">✓</text>` : ''}
      <foreignObject x="418" y="240" width="164" height="40"><div xmlns="http://www.w3.org/1999/xhtml" dir="ltr" class="ag-issuetag is-${c.state}"><b dir="ltr">${esc(s.run.brief.key)}</b></div></foreignObject>
      <foreignObject x="388" y="352" width="224" height="84"><div xmlns="http://www.w3.org/1999/xhtml" dir="ltr" class="ag-coordcard is-${c.state}" ${report ? 'data-ag-report role="button" tabindex="0"' : ''}>
        <header><b>${esc(A('ic-issue-story').name)}</b><span class="ag-pill">${esc(pill)}</span></header><p>${body}</p></div></foreignObject>`;
    return { under: spokes, over };
  }
  function messagesSVG(view) {  // the lines, and the newest message's label in the empty top corner, where nothing covers it
    const still = reducedMotion(), drawn = view.messages.filter(m => route(m.from, m.to)), last = drawn[drawn.length - 1];
    const lines = drawn.map(m => {
      const { d, mid } = route(m.from, m.to);
      const dot = still ? `<circle class="ag-msgdot" cx="${mid.x.toFixed(1)}" cy="${mid.y.toFixed(1)}" r="7"/>` : `<circle class="ag-msgdot" r="7"><animateMotion dur="2.4s" repeatCount="indefinite" path="${d}"/></circle>`;
      return `<path class="ag-msg" d="${d}"/>${dot}`;
    }).join('');
    const label = last ? `<foreignObject x="660" y="22" width="320" height="30"><div xmlns="http://www.w3.org/1999/xhtml" dir="ltr" class="ag-msglabel">New message: <bdi>${esc(A(last.from).name)}</bdi> → <bdi>${esc(A(last.to).name)}</bdi></div></foreignObject>` : '';
    return { lines, label };
  }
  function tableSVG() {
    const nowMs = Date.now();
    const view = PIPlannerAgentTable.tableAt({ events: s.events, t: s.t, live: s.live, runState: s.run.run.state, nowMs,
      enabledSources: s.run.brief.enabled_sources, seats: ORDER });
    const live = view.moment.ms === nowMs, mark = id => s.pick ? (s.pick === id ? 'is-on' : 'is-dim') : '';
    const seats = ORDER.map(id => seatHTML(id, view.seats[id], view, live, nowMs, mark(id))), co = coordinatorHTML(view), msgs = messagesSVG(view);
    return `<svg viewBox="0 0 1000 700" class="ag-table" role="group" aria-label="Agents round table">${TABLE_DEFS}
      <circle class="ag-floor" cx="${T.x}" cy="${T.y}" r="255"/><circle class="ag-tabletop" cx="${T.x}" cy="${T.y}" r="168"/>
      <circle class="ag-rim" cx="${T.x}" cy="${T.y}" r="150"/>${co.under}${msgs.lines}${seats.map(x => x.seat).join('')}${co.over}${seats.map(x => x.card).join('')}${msgs.label}</svg>`;
  }
  function nowCard(e) {
    if (!e) return '<p class="ag-dim">Waiting for the first agent…</p>';
    const head = `<div class="ag-now-who">${avatar(e.agent, 28)}<b>${esc(A(e.agent).name)}</b><span class="ag-kind">${e.type === 'query' ? 'Lookup' : esc(KIND[e.kind] || e.kind)}</span>${e.to ? `<span>to ${esc(A(e.to).name)}</span>` : ''}<time>${esc(clock(e.t))}</time></div>`;
    if (e.type === 'query') return head + `<p ${said(e.why)}>${plain(e.why)}</p><p><span class="ag-op" dir="ltr">${esc(e.source)} ${esc(e.op)}</span> ${e.status === 'ok' ? plural(e.records, 'result') : '<span class="ag-bad">Error</span>'} ${chip(e.id)}</p>`;
    return head + `${e.label ? `<p><span class="ag-tag" dir="ltr">${esc(e.label)}</span>${e.verdict ? ` <span class="ag-verdict is-${esc(e.verdict)}">${esc(VERDICT[e.verdict])}</span>` : ''}</p>` : ''}
      <p ${said(e.text)}>${plain(e.text, e.withheld)}</p>${e.wording && !e.withheld ? `<p class="ag-narrowed"><small>Narrowed wording</small>${plain(e.wording)}</p>` : ''}${cites(e.cites, e.text)}${e.via ? `<p class="ag-dim">From lead ${chip(e.via)}</p>` : ''}`;
  }
  function mapSideHTML(now, cur) {
    const running = s.run.run.state === 'running';
    const list = ORDER.map(id => `<button type="button" class="ag-agentrow ${s.pick === id ? 'is-on' : ''}" data-ag-pick="${id}">${avatar(id, 24)}<span class="ag-agentname">${esc(A(id).name)}</span><small>${num(now.filter(x => x.agent === id).length)}</small></button>`).join('');
    const picked = s.pick ? now.filter(e => e.agent === s.pick || e.to === s.pick).slice(-6).reverse() : [];
    return `<h4>${s.live && running ? 'Right now' : 'At this point'}</h4><div class="ag-now">${nowCard(cur)}</div>
        ${s.run.report ? answerBlock(true) : ''}
        <h4>Agents</h4><div class="ag-agentlist">${list}</div>
        ${s.pick ? `<h4>Recent work: ${esc(A(s.pick).name)}</h4><ol class="ag-recent">${picked.map(e => `<li><time>${esc(clock(e.t))}</time>${plain(e.type === 'query' ? e.why : e.text, e.withheld)}</li>`).join('') || '<li class="ag-dim">Nothing yet.</li>'}</ol>` : ''}`;
  }
  function focusKey() {  // the focused seat, card or report button, so a redraw can give the keyboard its place back
    const el = document.activeElement, name = el && host?.contains(el) && ['agPick', 'agReport', 'agRef'].find(n => n in (el.dataset || {}));
    if (!name) return null;
    const cls = el.classList[0] ? '.' + CSS.escape(el.classList[0]) : '';
    return `${el.tagName.toLowerCase()}${cls}[data-${name.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}="${CSS.escape(el.dataset[name])}"]`;
  }
  // A redraw puts the keyboard back on the focused seat; that focus is the redraw's, not the person's, and opens no popup.
  let redrawing = false;
  const refocus = key => { if (!key) return; redrawing = true; try { host.querySelector(key)?.focus({ preventScroll: true }); } finally { redrawing = false; } };
  // A seat's details (its last result, time and lookups) show in one popup on hover or keyboard focus, above its logo, or
  // below it near the top; it follows the table's redraws (same seat, fresh text) and hides on leaving, blur or Esc.
  let tipFor = '', tipDismissed = '';  // tipDismissed: the seat whose popup Esc closed, until the pointer or focus moves to another
  function tipEl() {
    let t = host.querySelector(':scope > .ag-tip');
    if (!t) { t = document.createElement('div'); t.className = 'ag-tip'; t.setAttribute('role', 'tooltip'); t.dir = 'ltr'; t.hidden = true; host.append(t); }
    return t;
  }
  function showTip(id) {
    const q = `[data-ag-pick="${CSS.escape(id)}"]`, card = host.querySelector('.ag-seatcard' + q), seat = host.querySelector('.ag-seat' + q);
    if (!card || !seat) return hideTip();
    const t = tipEl(); tipFor = id; t.dataset.for = id;
    t.className = 'ag-tip ' + [...card.classList].filter(c => /^is-(working|waiting|idle|off|done|stopped)$/.test(c)).join(' ');
    t.innerHTML = card.innerHTML; t.style.left = t.style.top = '0px'; t.hidden = false;  // measured at the corner: its old place would narrow it
    const a = (seat.querySelector('.ag-logo') || seat).getBoundingClientRect(), b = t.getBoundingClientRect();
    const top = a.top - b.height - 10 >= 8 ? a.top - b.height - 10 : a.bottom + 10;
    t.style.left = Math.round(Math.max(8, Math.min(innerWidth - b.width - 8, a.left + a.width / 2 - b.width / 2))) + 'px';
    t.style.top = Math.round(Math.min(top, innerHeight - b.height - 8)) + 'px';
  }
  function hideTip() { tipFor = ''; const t = host?.querySelector(':scope > .ag-tip'); if (t) { t.hidden = true; delete t.dataset.for; } }
  const retip = () => { if (tipFor) showTip(tipFor); };
  const tipSeat = ev => ev.target.closest?.('.ag-table [data-ag-pick]');
  function onOver(ev) {
    const id = tipSeat(ev)?.dataset.agPick || '';
    if (id !== tipDismissed) tipDismissed = '';
    if (!id) { if (tipFor) hideTip(); } else if (!tipDismissed && id !== tipFor) showTip(id);
  }
  function onFocusIn(ev) { const id = tipSeat(ev)?.dataset.agPick; if (!id || redrawing || id === tipDismissed) return; tipDismissed = ''; showTip(id); }
  // A redraw removes the focused seat (focusout) and focuses its new copy right after, in the same task: hide only if focus
  // did not come back to that seat, and only that seat's popup (not the one under the pointer).
  function onFocusOut(ev) {
    const id = tipSeat(ev)?.dataset.agPick; if (!id) return;
    queueMicrotask(() => { if (tipFor === id && document.activeElement?.closest?.('.ag-table [data-ag-pick]')?.dataset.agPick !== id) hideTip(); });
  }
  function refreshMap() {  // the scrubber moves without rebuilding itself, so dragging keeps working
    const now = s.events.slice(0, s.t), cur = now[now.length - 1], keep = focusKey();
    const stage = host.querySelector('.ag-stage'), side = host.querySelector('.ag-mapside'); if (!stage || !side) return render();
    patch(stage, tableSVG()); patch(side, mapSideHTML(now, cur)); drawn = '';  // the screen no longer matches the last full draw
    host.querySelectorAll('.ag-tick').forEach((tick, i) => { tick.classList.toggle('is-past', i < s.t); tick.classList.toggle('is-cur', i === s.t - 1); });
    const c = host.querySelector('.ag-clock'); if (c) c.textContent = cur ? clock(cur.t) : '';
    refocus(keep); retip();
  }
  function mapHTML() {
    const now = s.events.slice(0, s.t), cur = now[now.length - 1], running = s.run.run.state === 'running';
    const ticks = s.events.map((e, i) => `<span class="ag-tick ${e.type === 'note' ? (e.to ? 'is-msg' : 'is-note') : ''} ${i < s.t ? 'is-past' : ''} ${i === s.t - 1 ? 'is-cur' : ''}" style="--c:${A(e.agent).color}"></span>`).join('');
    return `<div class="ag-mapview">
      <div class="ag-stage">${tableSVG()}</div>
      <aside class="ag-mapside">${mapSideHTML(now, cur)}</aside>
      <div class="ag-timeline">
        <button type="button" class="ag-play" data-ag-play aria-label="${player ? 'Pause' : 'Play from the start'}">${player ? '❚❚' : '▶'}</button>
        <div class="ag-ticks"><div class="ag-tickrow">${ticks}</div>
          <div class="ag-tickrounds"><span>First look</span><span>Follow-up</span><span>Analyst</span><span>Review</span></div>
          <input type="range" min="1" max="${Math.max(1, s.events.length)}" step="1" value="${Math.max(1, s.t)}" data-ag-scrub aria-label="Investigation time"></div>
        <span class="ag-clock">${esc(cur ? clock(cur.t) : '')}</span>
        ${running && !s.live ? '<button type="button" class="ag-livebtn" data-ag-live>Live</button>' : running ? '<span class="ag-liveflag">Live</span>' : ''}
      </div></div>`;
  }

  /* ---------- view B: the desk ---------- */
  function related(n) {
    const set = new Set([ref(n)]), all = notes();
    if (n.reply_to) set.add(n.reply_to);
    all.filter(x => x.reply_to === ref(n)).forEach(x => set.add(ref(x)));
    if (n.via) all.filter(x => (x.cites || []).includes(n.via)).forEach(x => set.add(ref(x)));
    all.filter(x => x.via && (n.cites || []).includes(x.via)).forEach(x => set.add(ref(x)));
    if (n.label) all.filter(x => x.label === n.label).forEach(x => set.add(ref(x)));
    return set;
  }
  function card(n, incoming) {
    const who = incoming ? `<span class="ag-from" style="--c:${A(n.agent).color}">from ${esc(A(n.agent).name)}</span>` : n.to ? `<span class="ag-from" style="--c:${A(n.to).color}">to ${esc(A(n.to).name)}</span>` : '';
    return `<div class="ag-card ${incoming ? 'is-in' : ''} is-${esc(n.relevance || 'none')} ${s.lit && s.lit.has(ref(n)) ? 'is-lit' : ''}" data-ag-ref="${esc(ref(n))}" role="button" tabindex="0">
      <div class="ag-card-top"><span class="ag-kindtxt">${esc(KIND[n.kind] || n.kind)}</span>${n.label ? `<span class="ag-tag" dir="ltr">${esc(n.label)}</span>` : ''}${n.verdict ? `<span class="ag-verdict is-${esc(n.verdict)}">${esc(VERDICT[n.verdict])}</span>` : ''}${who}<time>${esc(clock(n.t))}</time></div>
      <p ${said(n.text)}>${plain(n.text, n.withheld)}</p>${n.wording && !n.withheld ? `<p class="ag-narrowed"><small>Narrowed wording</small>${plain(n.wording)}</p>` : ''}${cites(n.cites, n.text)}</div>`;
  }
  function deskHTML() {
    const budget = s.run.brief.budget_per_agent || 150, last = s.events[s.events.length - 1], running = s.run.run.state === 'running';
    const cols = ORDER.map(id => {
      const a = A(id), mine = s.events.filter(e => e.agent === id), q = mine.filter(e => e.type === 'query');
      const items = [...mine.filter(e => e.type === 'note').map(n => ({ n, inc: false })), ...notes().filter(n => n.to === id).map(n => ({ n, inc: true }))]
        .sort((x, y) => String(x.n.t).localeCompare(String(y.n.t)));
      const collector = !['ic-analyst', 'ic-evidence-review'].includes(id);
      const busy = running && last && last.agent === id;
      return `<section class="ag-col ${busy ? 'is-busy' : ''}" style="--c:${a.color}">
        <header class="ag-col-head">${avatar(id, 34)}<div><b>${esc(a.name)}</b><small>${esc(a.role)}</small></div>
          ${collector ? `<div class="ag-meter"><span><i style="width:${Math.min(100, q.length / budget * 100)}%"></i></span>${num(q.length)} of ${plural(budget, 'lookup')}</div>` : ''}</header>
        <div class="ag-cards">${q.length ? `<details class="ag-looks"><summary>${plural(q.length, 'lookup')}</summary><ol>${q.map(x => `<li>${plain(x.why)} ${chip(x.id)}</li>`).join('')}</ol></details>` : ''}
          ${items.map(x => card(x.n, x.inc)).join('') || `<p class="ag-dim ag-none">${busy ? 'Working…' : 'No work logged.'}</p>`}</div></section>`;
    }).join('');
    return `<div class="ag-deskview ${s.lit ? 'is-focused' : ''}">
      <div class="ag-deskbar">${answerBlock(false)}<p class="ag-hint">Click a card to light up the related cards in the other columns.</p></div>
      <div class="ag-desk">${cols}</div></div>`;
  }

  /* ---------- whole screen ---------- */
  function emptyHTML() {
    if (s.runs === null) return '<div class="ag-blank"><p class="ag-dim">Loading investigations…</p></div>';
    if (!s.configured) return `<div class="ag-blank"><h3>The agents are not set up on this computer</h3>
      <p>Create <code dir="ltr">app\\issue-story.local.json</code> from <code dir="ltr">issue-story.local.example.json</code>, put the cases folder in <code dir="ltr">cases_dir</code> and restart PI Planner.</p></div>`;
    return `<div class="ag-blank"><h3>No investigations yet</h3><p>Type an issue key above and choose Start investigation, or right-click an issue key in the planning table and choose AI.</p></div>`;
  }
  // Live refreshes (every few seconds while a run works) and playback redraw the screen; they must not fight the reader.
  // - While the reader scrolls (wheel, touch, scroll keys or a dragged scrollbar, until IDLE_MS after the last one) a
  //   redraw waits, then runs once. A redraw the reader asked for (a click, typing, a key) runs at once.
  // - A redraw that would draw the same thing does nothing.
  // - The drawer and the seat popup live outside the redrawn part, so an open evidence record or report stays open.
  // - A redraw changes only what differs (patch): unchanged elements stay, so the table's glows and moving lines keep
  //   running instead of restarting (no flicker), and every scrolled box, open lookup list and focus keeps its place.
  const IDLE_MS = 700, SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
  const KEPT = '.ag-runs,.ag-mapside,.ag-desk,.ag-cards';
  let lastScroll = 0, held = false, asked = false, pending = 0, drawn = '';
  const scrolling = () => held || performance.now() - lastScroll < IDLE_MS;
  function onScrollInput(ev) {
    if (ev.type === 'keydown' && (!SCROLL_KEYS.has(ev.key) || ev.target.closest?.('input,textarea,select,button,[contenteditable],[role="button"],[data-ag-pick]'))) return;
    if (ev.type === 'pointerdown') {  // only a press on a scrollbar, not on what the box holds
      const box = ev.target; if (!box.matches?.(KEPT + ',.ag-drawer') || (ev.offsetX < box.clientWidth && ev.offsetY < box.clientHeight)) return;
      held = true;
    }
    lastScroll = performance.now();
  }
  function onPointerUp() { if (held) { held = false; lastScroll = performance.now(); } }
  function onAsk() { asked = true; setTimeout(() => { asked = false; }); }  // runs before the screen's own handlers, same task
  // Makes el's content match html by changing only what differs. An element is matched to the next one of the same
  // kind (tag, first class, and the seat, card or run it stands for), so a message line appearing or going earlier on
  // does not make everything after it look new. Matched elements are never moved, which would restart their
  // animations. A details element keeps the open state the reader gave it, and an input the reader is in keeps its value.
  function patch(el, html) { const t = document.createElement('template'); t.innerHTML = html; sync(el, t.content); }
  const kindOf = n => n.nodeType !== 1 ? '#' + n.nodeType
    : n.nodeName + '.' + ((n.getAttribute('class') || '').trim().split(/\s+/)[0]) + '|' + (n.getAttribute('data-ag-pick') ?? n.getAttribute('data-ag-ref') ?? n.getAttribute('data-ag-run') ?? '');
  function sync(a, b) {
    const was = [...a.childNodes]; let at = 0;
    for (const n of [...b.childNodes]) {
      const k = kindOf(n); let j = at;
      while (j < was.length && kindOf(was[j]) !== k) j++;
      if (j === was.length) { a.insertBefore(n, was[at] || null); continue; }  // nothing to reuse: add it here
      for (; at < j; at++) was[at].remove();  // the ones skipped over are gone
      const o = was[at++];
      if (o.nodeType === 1) { attrs(o, n); sync(o, n); } else if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
    }
    for (; at < was.length; at++) was[at].remove();
  }
  function attrs(o, n) {
    const keep = name => name === 'open' && o.tagName === 'DETAILS';
    for (const { name } of [...o.attributes]) if (!n.hasAttribute(name) && !keep(name)) o.removeAttribute(name);
    for (const { name, value } of [...n.attributes]) if (o.getAttribute(name) !== value && !keep(name)) o.setAttribute(name, value);
    if (o.tagName === 'INPUT' && o !== document.activeElement && n.hasAttribute('value') && o.value !== n.getAttribute('value')) o.value = n.getAttribute('value');
  }
  function closeDrawer() { const d = host?.querySelector(':scope > .ag-drawer'); if (d) d.hidden = true; }
  function render() {
    if (!host) return;
    if (!asked && scrolling()) {
      if (!pending) pending = setTimeout(function later() { pending = 0; if (host && scrolling()) pending = setTimeout(later, 200); else render(); }, 200);
      return;
    }
    clearTimeout(pending); pending = 0;
    const html = topHTML() + (s.error ? `<p class="ag-error" role="alert">${esc(s.error)}</p>` : '')
      + (s.run ? headHTML() + (s.view === 'desk' ? deskHTML() : mapHTML()) : emptyHTML());
    const old = host.querySelector(':scope > .ag');
    if (old && html === drawn) return;
    const focused = document.activeElement?.name === 'key' && host.contains(document.activeElement), keep = focusKey();
    if (old) patch(old, html);
    else { const screen = document.createElement('div'); screen.className = 'ag'; screen.dir = 'ltr'; screen.lang = 'en'; screen.innerHTML = html; host.prepend(screen); }
    drawn = html;
    if (!host.querySelector(':scope > .ag-drawer')) host.insertAdjacentHTML('beforeend', '<div class="ag-drawer" dir="ltr" lang="en" role="dialog" aria-label="Details" hidden></div>');
    if (keep && document.activeElement?.matches?.(keep) === false) refocus(keep);
    retip();
    if (focused) { const input = host.querySelector('[name="key"]'); input?.focus(); input?.setSelectionRange(input.value.length, input.value.length); }
  }

  /* ---------- playback ---------- */
  function stopPlay() { clearInterval(player); player = null; }
  function play() {
    if (player) { stopPlay(); return render(); }
    s.live = false; if (s.t >= s.events.length) s.t = 1;
    player = setInterval(() => { s.t++; if (s.t >= s.events.length) { s.t = s.events.length; stopPlay(); s.live = true; } render(); }, PLAY_MS);
    render();
  }

  /* ---------- drawer: one evidence record, or the full report ---------- */
  function drawer(html) { const d = host.querySelector('.ag-drawer'); d.innerHTML = `<button type="button" class="ag-x" data-ag-close aria-label="Close">×</button>${html}`; d.hidden = false; d.querySelector('.ag-x').focus(); }
  function closeDrawer() {
    s.evidenceRequest = null;
    const d = host.querySelector('.ag-drawer'); d.hidden = true; d.replaceChildren();
  }
  async function openEvidence(id) {
    const request = {}; s.evidenceRequest = request;
    drawer('<p class="ag-dim">Loading…</p>');
    try {
      const e = await api(`/api/ai-agents/evidence?case=${encodeURIComponent(s.current)}&id=${encodeURIComponent(id)}`);
      if (s?.evidenceRequest !== request) return;
      const url = /^https?:\/\//i.test(e.url || '') ? e.url : '';
      drawer(`<h3 dir="ltr">${esc(id)}</h3><p class="ag-dim">${esc(A(e.agent).name)}, round ${num(e.round)}, ${esc(when(e.requested_utc))}</p>
        <p><span class="ag-op" dir="ltr">${esc(e.source)} ${esc(e.operation)}</span></p>
        <h5>Why</h5><p ${said(e.why)}>${plain(e.why)}</p><h5>Input</h5><pre dir="ltr">${esc(JSON.stringify(e.args, null, 1))}</pre>
        <h5>Result</h5><p>${e.status === 'ok' ? `${plural((e.records || []).length, 'record')}${e.truncated ? ', cut short' : ''}` : `<span class="ag-bad">${esc(e.error || 'Error')}</span>`}</p>
        ${e.summary ? `<pre dir="auto">${esc(e.summary)}</pre>` : ''}${url ? `<a class="ag-btn" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open the original source</a>` : ''}`);
    } catch (error) { if (s?.evidenceRequest === request) drawer(`<h3 dir="ltr">${esc(id)}</h3><p class="ag-bad">${esc(error.message)}</p>`); }
  }
  function openReport() {
    s.evidenceRequest = null;
    const r = s.run.report;
    if (!r) {
      const { run, brief } = s.run;
      const message = run.state === 'running'
        ? 'The investigation is still running. The report and download options will appear here when the review is complete.'
        : run.state === 'stopped' ? 'This investigation stopped before a report was created.' : 'No report is available for this investigation.';
      drawer(`<h3>Export · <span dir="ltr">${esc(brief.key)}</span></h3>
        <p ${said(brief.summary)}>${plain(brief.summary)}</p>
        <p class="ag-export-wait" role="status">${esc(message)}</p>`);
      return;
    }
    const official = window.PIPlannerOfficialReport;
    const lang = r.language === 'en' ? 'en' : 'fa';
    const factTxt = f => {
      const raw = s.quoteFree ? (f.quote_free_text || f.text) : (f.text || f.quote_free_text);
      return (!f.withheld && official) ? official.convertDatesInProse(raw, lang) : raw;
    };
    const factTitle = f => (!f.withheld && f.title && official) ? official.convertDatesInProse(f.title, lang) : (f.title || '');
    const factsBody = (r.facts || []).map(f => {
      const bodyStr = factTxt(f);
      const titleStr = factTitle(f);
      const isFa = !f.withheld && (r.language === 'fa' || persianText(`${titleStr} ${bodyStr}`));
      const blockDir = isFa ? 'dir="rtl" lang="fa"' : said(bodyStr || titleStr);
      const titleHtml = titleStr ? `<strong class="ag-fact-title" ${blockDir}>${f.withheld ? esc(titleStr) : (isFa ? esc(titleStr).replace(LATIN_CODE, m => `<bdi dir="ltr" class="ag-code">${m}</bdi>`) : esc(titleStr))}</strong>` : '';
      return `<li ${blockDir}>${titleHtml}${plain(bodyStr, f.withheld)}${cites(f.cites, bodyStr || titleStr)}</li>`;
    }).join('');
    const tlList = official ? official.timelineWithGaps(r.timeline || []) : (r.timeline || []);
    const tlHtml = tlList.map(t => {
      const dateStr = official ? official.formatDate(t.when, lang, 'short') : when(t.when);
      const deltaStr = official && t.dayGap !== undefined ? ` (${official.formatDayDelta(t.dayGap, lang)})` : '';
      return `<li ${said(t.what)}><time>${esc(dateStr)}${esc(deltaStr)}</time>${plain(t.what)}${t.evidence ? chip(t.evidence) : ''}</li>`;
    }).join('');
    const bar = official ? `<div class="ag-report-bar">
      <button type="button" class="ag-btn" data-ag-official-open>Open Official Sheet</button>
      <button type="button" class="ag-btn ag-btn-primary" data-ag-official-export>Export Official Sheet (.html)</button>
      <label class="ag-quote-toggle"><input type="checkbox" data-ag-quote-free${s.quoteFree ? ' checked' : ''}><span>Without email quotes</span></label>
    </div>` : '';
    const headlineSec = r.headline?.text ? `<h5>Key point</h5><p class="ag-headline" ${said(r.headline.text)}>${plain(r.headline.text, r.headline.withheld)}</p>${cites(r.headline.cites, r.headline.text)}` : '';
    const decisionSec = r.decision?.text ? `<h5>Decision needed</h5><p ${said(r.decision.text)}>${plain(r.decision.text, r.decision.withheld)}</p>${cites(r.decision.cites, r.decision.text)}` : '';
    drawer(`<h3>Report <span dir="ltr">${esc(r.key)}</span></h3><p class="ag-dim" ${said(r.summary)}>${plain(r.summary)}</p>
      ${bar}${headlineSec}
      <h5>Key facts</h5><ol class="ag-keyfacts" ${said((r.facts || []).map(f => factTxt(f) || f.title).join(' '))}>${factsBody}</ol>
      ${decisionSec}
      <details><summary>Timeline (${num((r.timeline || []).length)})</summary><ol class="ag-timeline-list">${tlHtml}</ol></details>
      <details><summary>Not checked (${num((r.not_checked || []).length)})</summary><ul class="ag-gaps">${(r.not_checked || []).map(n => `<li ${said(n.detail)}>${plain(n.detail)}</li>`).join('')}</ul></details>
      <details><summary>Evidence (${num((r.evidence || []).length)})</summary><ul class="ag-gaps">${(r.evidence || []).map(e => `<li ${said(e.title)}>${chip(e.id)} ${plain(e.title)}</li>`).join('')}</ul></details>`);
  }

  /* ---------- start a new investigation ---------- */
  async function startRun(key) {
    if (s.start.busy) return;
    const start = s.start;
    key = String(key || '').trim().toUpperCase(); s.start.key = key;
    if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key)) { s.start.note = 'Write the issue key like DEV-101.'; return render(); }
    s.start.busy = true; s.start.note = ''; render();
    try {
      const data = await api('/api/ai-agents/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
      if (s?.start !== start) return;
      if (data.case) { choose(data.case); return loadRun(); }
      start.runId = data.run_id || ''; start.waitFor = key; start.note = `Hermes has the request for ${key}. The investigation shows here once its case opens.`; render(); loadRuns();
    } catch (error) {
      if (s?.start !== start) return;
      s.start.busy = false;
      const hint = { AI_AGENTS_CASE_SERVER: 'The case server is not running. In a CMD window, run: py -3 issue_case.py serve --config config.issue.local.json --ask-tokens',
        AI_AGENTS_HERMES: 'Hermes is not reachable. Run hermes gateway.', AI_AGENTS_HERMES_KEY: 'Hermes did not accept its key. Check hermes_api_key.' }[error.code];
      s.start.note = hint || error.message; render();
    }
  }

  /* ---------- events ---------- */
  function onClick(ev) {
    const t = ev.target.closest('[data-ag-run],[data-ag-view],[data-ag-pick],[data-ag-ref],[data-ag-ev],[data-ag-report],[data-ag-official-open],[data-ag-official-export],[data-ag-close],[data-ag-play],[data-ag-live]');
    if (!t || !host.contains(t)) { if (s?.lit && !ev.target.closest('.ag-drawer')) { s.lit = null; render(); } return; }
    if (t.dataset.agRun) { if (t.dataset.agRun !== s.current) { choose(t.dataset.agRun); render(); loadRun(); } return; }
    if (t.dataset.agView) { s.view = t.dataset.agView; try { localStorage.setItem(VIEW_KEY, s.view); } catch {} return render(); }
    if (t.dataset.agEv) return openEvidence(t.dataset.agEv);
    if (t.dataset.agPick) { s.pick = s.pick === t.dataset.agPick ? '' : t.dataset.agPick; return s.view === 'map' ? refreshMap() : render(); }
    if (t.dataset.agRef) { const n = notes().find(x => ref(x) === t.dataset.agRef); s.lit = s.lit && s.lit.has(t.dataset.agRef) && [...s.lit][0] === t.dataset.agRef ? null : n ? related(n) : null; return render(); }
    if ('agReport' in t.dataset) return openReport();
    if ('agOfficialOpen' in t.dataset) { if (s?.run?.report) window.PIPlannerOfficialReport?.openWindow(s.run, { quoteFree: s.quoteFree }); return; }
    if ('agOfficialExport' in t.dataset) { if (s?.run?.report) window.PIPlannerOfficialReport?.download(s.run, { quoteFree: s.quoteFree }); return; }
    if ('agClose' in t.dataset) return closeDrawer();
    if ('agPlay' in t.dataset) return play();
    if ('agLive' in t.dataset) { stopPlay(); s.live = true; s.t = s.events.length; return render(); }
  }
  function onChange(ev) {
    if ('agQuoteFree' in (ev.target?.dataset || {})) { s.quoteFree = Boolean(ev.target.checked); openReport(); }
  }
  function onInput(ev) {
    if (ev.target.name === 'key') s.start.key = ev.target.value;
    if ('agScrub' in ev.target.dataset) { stopPlay(); s.t = Number(ev.target.value); s.live = s.t >= s.events.length; refreshMap(); }
  }
  function onSubmit(ev) { if (!ev.target.matches('[data-ag-start-form]')) return; ev.preventDefault(); startRun(new FormData(ev.target).get('key')); }
  function onKey(ev) {
    if (ev.key === 'Escape' && tipFor) { tipDismissed = tipFor; hideTip(); }
    if (ev.key === 'Escape') { const d = host?.querySelector('.ag-drawer'); if (d && !d.hidden) { closeDrawer(); ev.preventDefault(); } else if (s?.lit) { s.lit = null; render(); } }
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches?.('[data-ag-ref],[data-ag-pick],[data-ag-report]') && ev.target.tagName !== 'BUTTON') { ev.preventDefault(); ev.target.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
  }

  window.PIPlannerAIAgents = {
    mount(target) {
      this.unmount(); host = target; s = fresh(); tipFor = ''; tipDismissed = ''; drawn = ''; held = false; lastScroll = 0;
      host.innerHTML = '<div class="ag" dir="ltr" lang="en"></div><div class="ag-drawer" dir="ltr" lang="en" role="dialog" aria-label="Details" hidden></div>';
      for (const type of ['click', 'input', 'submit', 'keydown']) host.addEventListener(type, onAsk, true);
      for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown']) host.addEventListener(type, onScrollInput, { passive: true });
      window.addEventListener('pointerup', onPointerUp); window.addEventListener('pointercancel', onPointerUp);
      host.addEventListener('click', onClick); host.addEventListener('change', onChange); host.addEventListener('input', onInput); host.addEventListener('submit', onSubmit); host.addEventListener('keydown', onKey);
      host.addEventListener('mouseover', onOver); host.addEventListener('mouseleave', hideTip); host.addEventListener('focusin', onFocusIn); host.addEventListener('focusout', onFocusOut);
      render(); loadRuns(); schedule();
    },
    unmount() {
      stop();
      if (host) { host.removeEventListener('click', onClick); host.removeEventListener('change', onChange); host.removeEventListener('input', onInput); host.removeEventListener('submit', onSubmit); host.removeEventListener('keydown', onKey);
        host.removeEventListener('mouseover', onOver); host.removeEventListener('mouseleave', hideTip); host.removeEventListener('focusin', onFocusIn); host.removeEventListener('focusout', onFocusOut);
        for (const type of ['click', 'input', 'submit', 'keydown']) host.removeEventListener(type, onAsk, true);
        for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown']) host.removeEventListener(type, onScrollInput, { passive: true }); }
      window.removeEventListener('pointerup', onPointerUp); window.removeEventListener('pointercancel', onPointerUp); held = false;
      host = null; s = null;
    },
  };
})();
