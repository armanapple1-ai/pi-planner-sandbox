/* "AI" in the issue right-click menu (issue-preview.js): the left sidebar's menu slides away and the AI agents'
 * answer for that issue slides in, in the same place, in English and left to right;
 * the agents' report text keeps its own language and direction (dir="auto"). The back button (or Esc)
 * slides the menu back.
 * The answer is the issue-story agents' latest run for the key (GET /api/ai-agents/runs and /run, ai_agents.py):
 * the official report when it is done, the live progress while the agents work, or how to start a run.
 * Read-only. Where there is no sidebar (the story page) the panel floats on the left edge instead.
 */
(() => {
  'use strict';
  const POLL_MS = 4000;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const T = {
    title: 'AI answer', back: 'Back to menu', close: 'Close', loading: 'Loading…',
    done: 'Done', working: round => `Working · round ${num(round)}`, stopped: 'Stopped',
    important: 'Key point', facts: 'Key facts', decision: 'Decision needed',
    workingHead: 'The agents are working', workingNote: "The answer shows here once the analyst's report has passed review.",
    lookedUp: 'looked up', open: 'Open the full conversation', exportSheet: 'Export Official Sheet', stoppedNote: 'This investigation stopped before its report was ready. Open it to see what the agents did.',
    none: key => `No AI investigation for ${key} yet.`,
    noneNote: 'Ask the agents in Hermes. They read your Jira, PI Planner, code, builds, Confluence and Outlook, and report back here.',
    setup: 'The AI agents are not set up on this computer yet.',
    setupNote: 'Set the agents\' cases folder in app\issue-story.local.json and restart PI Planner.',
    copy: 'Copy', copied: 'Copied', copyFailed: 'Copy failed',
    start: 'Start AI investigation', orCommand: 'Or use a command in Hermes', starting: 'Starting the investigation…',
    startSteps: ['Request sent to Hermes', 'The agents open the case', 'Progress shows here'],
    failed: 'Hermes stopped this investigation.', retry: 'Try again',
    notReady: { case_server: ['The case server is not running.', 'In a CMD window, run this and enter your tokens:', 'py -3 issue_case.py serve --config config.issue.local.json --ask-tokens'],
      hermes: ['Hermes is not reachable.', 'Start the Hermes service:', 'hermes gateway'],
      hermes_key: ['Hermes did not accept its key.', 'Make hermes_api_key in app\issue-story.local.json match the API_SERVER_KEY of your Hermes profile.', ''],
      hermes_url: ['Hermes must run on this computer.', 'In app\issue-story.local.json, set hermes_url to http://127.0.0.1:8642.', ''],
      not_configured: ['The agents are not set up yet.', 'Set the cases folder (cases_dir) in app\issue-story.local.json.', ''] },
    fictional: 'Demo data (not real)', mailHidden: 'Email evidence hidden (needs mail permission)',
    kinds: { finding: 'Finding', lead: 'Lead', question: 'Question', answer: 'Answer', candidate: 'Claim', verdict: 'Verdict' },
  };
  const NAMES = { 'ic-jira': 'Jira', 'ic-planner': 'PI Planner', 'ic-bitbucket': 'Bitbucket', 'ic-bamboo': 'Bamboo', 'ic-confluence': 'Confluence',
    'ic-outlook': 'Outlook', 'ic-analyst': 'Analyst', 'ic-evidence-review': 'Reviewer', 'ic-issue-story': 'Coordinator' };
  const SPARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>';
  const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';  // ai-rail.css mirrors it left to right, so "back" points left
  let panel = null, rail = null, key = '', timer = null, lastFocus = null, leavingPanel = null, starting = false, generation = 0, lastRunData = null;

  function num(n) { return Number(n).toLocaleString('en-GB'); }
  const when = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) + ', '
    + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); };  // 4 December, 17:41
  async function api(url) {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Error ${response.status} from PI Planner`);
    return data;
  }
  function skeleton() { return `<div class="air-skel"><i></i><i></i><i class="short"></i></div><div class="air-skel"><i></i><i class="short"></i></div>`; }
  // While the agents work the answer refreshes every few seconds: an unchanged answer is left alone, and a changed one
  // of the same kind (more progress) is swapped in place, keeping the panel's scroll and without replaying the
  // cards' entrance, so the panel doesn't jump or flicker under the reader. A new kind of answer still animates in.
  function body(html) {
    const b = panel?.querySelector('.air-body'); if (!b || b.dataset.html === html) return;
    const kind = h => (h.match(/class="air-card[^"]*"/) || [''])[0], same = b.dataset.html != null && kind(b.dataset.html) === kind(html);
    const top = panel.scrollTop;
    b.classList.toggle('air-settled', same); b.innerHTML = html; b.dataset.html = html;
    if (same) panel.scrollTop = top;
  }
  function setStatus(html) { const s = panel?.querySelector('.air-status'); if (s) s.innerHTML = html; }
  // Report text keeps its language. Its block carries the direction (dir="auto" would skip children with their own dir):
  // mostly Persian text is right to left as a whole, so a sentence that opens with an issue key keeps its order.
  const persianText = t => { const x = String(t ?? ''); return (x.match(/[؀-ۿ]/g) || []).length > (x.match(/[A-Za-z]/g) || []).length; };
  const said = x => persianText(x.withheld ? '' : x.text) ? 'dir="rtl" lang="fa"' : 'dir="auto"';
  const text = (x, lang) => {
    const official = window.PIPlannerOfficialReport;
    const val = (!x.withheld && official && x.text) ? official.convertDatesInProse(x.text, lang) : x.text;
    return `<span class="air-text ${x.withheld ? 'air-withheld' : ''}">${esc(x.withheld ? T.mailHidden : val)}</span>`;
  };
  const cites = c => (c || []).slice(0, 3).map(id => `<span class="air-ev" dir="ltr">${esc(id)}</span>`).join('');

  function startHTML(configured) {
    if (!configured) return `<div class="air-card air-quiet"><b>${T.setup}</b><p>${T.setupNote}</p></div>`;
    const command = `/ic-issue-story ${key}`;
    return `<div class="air-card air-quiet"><div class="air-big">${esc(T.none(key))}</div><p>${T.noneNote}</p></div>
      <button type="button" class="air-open air-start" data-air-start>${SPARK}<span>${T.start}</span></button>
      <details class="air-alt"><summary>${T.orCommand}</summary>
        <div class="air-cmd"><code dir="ltr">${esc(command)}</code><button type="button" class="air-btn" data-air-copy="${esc(command)}">${T.copy}</button></div></details>`;
  }
  function startingHTML(step = 0) {
    return `<section class="air-card air-starting" style="--d:0ms"><div class="air-orbit" aria-hidden="true"><i></i><i></i><i></i></div>
      <div class="air-big">${T.starting}</div><ol class="air-steps">${T.startSteps.map((x, i) => `<li class="${i < step ? 'is-done' : i === step ? 'is-now' : ''}">${x}</li>`).join('')}</ol></section>`;
  }
  function notReadyHTML(code, message) {
    const [title, how, command] = T.notReady[code] || [message, '', ''];
    return `<div class="air-card air-quiet air-problem"><b>${esc(title)}</b>${how ? `<p>${esc(how)}</p>` : ''}
      ${command ? `<div class="air-cmd"><code dir="ltr">${esc(command)}</code><button type="button" class="air-btn" data-air-copy="${esc(command)}">${T.copy}</button></div>` : ''}</div>
      <button type="button" class="air-btn air-retry" data-air-start>${T.retry}</button>`;
  }
  async function requestStart() {
    const opened = generation;
    starting = true; body(startingHTML(0)); setStatus('');
    try {
      const response = await fetch('/api/ai-agents/start', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ key }) });
      const data = await response.json().catch(() => ({}));
      if (opened !== generation) return;
      if (!response.ok) {
        starting = false; stopPoll();
        const code = String(data.code || '').replace(/^AI_AGENTS_/, '').toLowerCase();
        return body(notReadyHTML(code, data.error || `Error ${response.status}`));
      }
      body(startingHTML(1)); startPoll(); setTimeout(() => { if (opened === generation) load(false); }, 1200);
    } catch (error) {
      if (opened !== generation) return;
      starting = false; body(notReadyHTML('', error.message));
    }
  }
  function reportHTML(report) {
    const official = window.PIPlannerOfficialReport;
    const lang = report.language === 'en' ? 'en' : 'fa';
    const parts = [];
    if (report.headline?.text) {
      parts.push(`<section class="air-card air-headline" style="--d:0ms"><div class="air-label">${T.important}</div><div class="air-big" ${said(report.headline)}>${text(report.headline, lang)}</div><div class="air-cites">${cites(report.headline.cites)}</div></section>`);
    }
    const factsHtml = (report.facts || []).map(f => {
      const titleStr = (!f.withheld && f.title && official) ? official.convertDatesInProse(f.title, lang) : (f.title || '');
      const titleHtml = titleStr ? `<strong class="air-fact-title">${esc(f.withheld ? T.mailHidden : titleStr)}</strong>` : '';
      return `<li ${said(f)}>${titleHtml}${text(f, lang)}<div class="air-cites">${cites(f.cites)}</div></li>`;
    }).join('');
    parts.push(`<section class="air-card" style="--d:${parts.length ? 60 : 0}ms"><div class="air-label">${T.facts}</div><ol class="air-facts">${factsHtml}</ol></section>`);
    if (report.decision?.text) {
      parts.push(`<section class="air-card air-decision" style="--d:120ms"><div class="air-label">${T.decision}</div><div ${said(report.decision)}>${text(report.decision, lang)}</div><div class="air-cites">${cites(report.decision.cites)}</div></section>`);
    }
    return parts.join('');
  }
  function progressHTML(data) {
    const events = (data.events || []).slice(-4).reverse();
    return `<section class="air-card" style="--d:0ms"><div class="air-label">${T.workingHead}</div>
      <div class="air-progress"><i style="width:${Math.min(96, 12 + (data.run.round || 1) * 18)}%"></i></div>
      <ul class="air-feed">${events.map(e => `<li><b>${esc(NAMES[e.agent] || e.agent)}</b> ${e.type === 'query' ? `${T.lookedUp} <code dir="ltr">${esc(e.source)} ${esc(e.op)}</code>` : esc(T.kinds[e.kind] || e.kind)}
        <span class="air-text" ${said({ text: e.type === 'query' ? e.why : e.text })}>${esc((e.type === 'query' ? e.why : e.text || '').slice(0, 110))}</span></li>`).join('')}</ul>
      <p class="air-muted">${T.workingNote}</p></section>`;
  }
  async function load(first) {
    if (!panel) return;
    const opened = generation;
    try {
      const list = await api('/api/ai-agents/runs');
      if (opened !== generation) return;
      const run = (list.runs || []).find(r => r.key === key);
      if (!list.configured || !run) {
        if (starting && list.configured) {
          const state = await api('/api/ai-agents/start?key=' + encodeURIComponent(key)).catch(() => ({ state: 'starting' }));
          if (opened !== generation) return;
          if (state.state === 'failed') { starting = false; stopPoll(); return body(notReadyHTML('', state.message || T.failed)); }
          if (state.state !== 'none') { body(startingHTML(1)); startPoll(); return; }
          starting = false;
        }
        body(startHTML(list.configured)); setStatus(''); stopPoll(); return;
      }
      starting = false;
      const data = await api('/api/ai-agents/run?case=' + encodeURIComponent(run.case));
      if (opened !== generation) return;
      const done = data.run.state === 'done' && data.report;
      lastRunData = done ? data : null;
      setStatus(done ? `<span class="air-state air-done">${T.done}</span><span class="air-when">${esc(when(data.run.updated))}</span>`
        : data.run.state === 'running' ? `<span class="air-state air-live">${T.working(data.run.round || 1)}</span>`
        : `<span class="air-state air-stopped">${T.stopped}</span>`);
      const notes = (data.brief?.fictional ? `<div class="air-note">${T.fictional}</div>` : '') + (data.can_mail ? '' : `<div class="air-note">${T.mailHidden}</div>`);
      const exportBtn = done && window.PIPlannerOfficialReport
        ? `<button type="button" class="air-btn air-export" data-air-official-export>${T.exportSheet}</button>`
        : '';
      body((done ? reportHTML(data.report) : data.run.state === 'running' ? progressHTML(data) : `<div class="air-card air-quiet">${T.stoppedNote}</div>`)
        + notes + `<div class="air-actions"><button type="button" class="air-open" data-air-open="${esc(run.case)}">${SPARK}<span>${T.open}</span></button>${exportBtn}</div>`);
      if (data.run.state === 'running') startPoll(); else stopPoll();
    } catch (error) {
      if (opened !== generation) return;
      body(`<div class="air-card air-quiet air-error">${esc(error.message)}</div>`); stopPoll();
    }
    if (first) panel?.querySelector('.air-back')?.focus({ preventScroll: true });
  }
  function startPoll() { if (!timer) timer = setInterval(() => load(false), POLL_MS); }
  function stopPoll() { clearInterval(timer); timer = null; }

  function open(issueKey) {
    if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(issueKey || '')) return;
    const opened = ++generation;
    leavingPanel?.remove(); leavingPanel = null;
    lastFocus = document.activeElement;
    rail = document.querySelector('aside.rail');
    const layout = window.PIPlannerLayout;
    if (rail && layout?.isSidebarOpen && !layout.isSidebarOpen()) layout.setSidebar?.(true);
    key = issueKey; lastRunData = null;
    if (!panel) {
      panel = document.createElement('section');
      panel.className = 'air-panel' + (rail ? '' : ' air-float');
      panel.dir = 'ltr'; panel.lang = 'en';
      panel.setAttribute('role', 'complementary'); panel.setAttribute('aria-label', T.title);
      panel.addEventListener('click', onClick); panel.addEventListener('keydown', onKey);
      (rail || document.body).append(panel);
      if (rail) { const brand = rail.querySelector('.brand'); panel.style.top = (brand ? brand.offsetTop + brand.offsetHeight + 6 : 8) + 'px'; }
    }
    const label = rail ? T.back : T.close;
    panel.innerHTML = `<header class="air-head">
        <button type="button" class="air-back" aria-label="${label}" title="${label} (Esc)">${BACK}</button>
        <span class="air-mark">${SPARK}</span>
        <span class="air-titles"><b>${T.title}</b><span class="air-sub"><span class="air-key" dir="ltr">${esc(key)}</span><span class="air-status"><span class="air-when">${T.loading}</span></span></span></span>
      </header><div class="air-body">${skeleton()}</div>`;
    requestAnimationFrame(() => { if (opened !== generation) return; rail?.classList.add('air-on'); panel.classList.add('is-in'); });
    stopPoll(); lastRunData = null; starting = false; load(true);
  }
  function close(restore = true) {
    if (!panel) return;
    stopPoll(); lastRunData = null;
    generation++;
    const leaving = panel; panel = null; leavingPanel = leaving;
    leaving.classList.remove('is-in'); rail?.classList.remove('air-on');
    setTimeout(() => { leaving.remove(); if (leavingPanel === leaving) leavingPanel = null; }, 320);
    if (restore && lastFocus?.isConnected) lastFocus.focus({ preventScroll: true });
  }
  function onKey(event) { if (event.key === 'Escape') { event.preventDefault(); close(); } }
  async function onClick(event) {
    const t = event.target.closest('.air-back,[data-air-copy],[data-air-open],[data-air-start],[data-air-official-export]'); if (!t) return;
    if ('airOfficialExport' in t.dataset) { if (lastRunData?.report) window.PIPlannerOfficialReport?.download(lastRunData); return; }
    if ('airStart' in t.dataset) return requestStart();
    if (t.classList.contains('air-back')) return close();
    if (t.dataset.airCopy) {
      try { await navigator.clipboard.writeText(t.dataset.airCopy); t.textContent = T.copied; setTimeout(() => { t.textContent = T.copy; }, 1400); }
      catch { t.textContent = T.copyFailed; }
      return;
    }
    if (t.dataset.airOpen) {
      try { sessionStorage.setItem('pi-planner-ai-agents-case', t.dataset.airOpen); } catch {}
      const nav = document.querySelector('#nav [data-view="AI Agents"]');
      close(false);
      if (nav) nav.click(); else window.open('/planner.html', '_blank', 'noopener');
    }
  }
  window.PIPlannerAIRail = { open, close, isOpen: () => !!panel };
})();
