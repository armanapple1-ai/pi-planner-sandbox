/* Planning › Suggestion mode (18 November 2026), for the admin only (PIPlannerAccess.suggestions; saving also needs Manage access).
 * Shows the Priorities sliders of Settings › Stage suggestions beside Planning. While it is on, the story table's
 * "Suggested" hints follow the sliders and the capacity chart shows the hours each stage would get if the plan were
 * taken (app.js capacity()). Stages entered in Jira are kept (Rule 3), unless this browser turned on the
 * "Assume no stages are entered" what-if (stage-plan-settings.js stagePlanAssumeBlank); the mode no longer forces it
 * (26 Nov 2026). Since 30 Nov 2026 the sidebar has the same checkbox as Settings › Stage suggestions: one switch, off by
 * default, personal to this browser. The engine has no "today", so the what-if plans the basket as on its first day:
 * every stage from the first in range is open and all known capacity is free.
 * The slider values stay on screen in stagePlanDraft (shared with Settings). Nothing is saved, no draft and no Jira
 * call, until "Save for everyone" sends them to /api/stage-plan-settings, the same route Settings uses.
 * The sidebar lives in <main> after #content, so render() redraws the table and chart without rebuilding the sliders.
 * Since 30 Nov 2026 the sprint boxes become the related-team grid while the mode is on (suggestion-team-grid.js), and
 * turning the mode on fetches the basket's stories and every participating team's capacity from Jira (its ensureFresh()).
 */
(() => {
  'use strict';
  const SWITCH = 'sp-planning-suggestion-mode';
  const DELAY = 180;
  const SCENARIO_HELP = 'Ignores Analysis, UX, Dev and Test stages entered in Jira, '
    + 'including linked stories, so all known capacity is free. Status rules still apply unless combined with “Assume all viewable stories are Open”. '
    + 'Remembered in this browser only, shared with Settings › Stage suggestions. Nothing is saved to Jira or drafts.';
  const OPEN_SCENARIO_HELP = 'Treats all non-Cancelled stories in this basket (and linked basket dependencies) as Open, '
    + 'removing Closed, Reopen and in-progress status gates. Combine with “Assume no stages are entered” to plan as on day 1. '
    + 'Remembered in this browser only, shared with Settings › Stage suggestions. Nothing is saved to Jira or drafts.';
  const FIT_DETAILS = {
    P02: 'The story with the higher dependent Dev Time score meets the preference when its suggested Dev Stage is earlier.',
    P03: 'The story with the higher-ranked parent meets the preference when its suggested Dev Stage is earlier.',
    P04: 'The story with the higher Test Time score meets the preference when its suggested Dev Stage is earlier.',
    P05: 'The story with the higher Dev Time score meets the preference when its suggested Dev Stage is earlier.',
    P06: 'A capacity pool and stage meets the preference when total planned hours fit. Only known capacity with suggested work counts.'
  };
  const FIT_RATINGS = {
    above: { mark: '↑', label: 'above group average' },
    same: { mark: '=', label: 'same as group average' },
    below: { mark: '↓', label: 'below group average' }
  };
  let timer = 0, saving = false, recommendation = null;

  const remembered = () => { try { return localStorage.getItem(SWITCH) === 'on'; } catch { return false; } };
  // The admin only (access_control.SUGGESTION_USERS); saving also needs Manage access.
  const admin = () => !!window.PIPlannerAccess?.suggestions;
  function allowed() {
    return view === 'Planning' && !!basket && admin() && !(typeof bugModeActive === 'function' && bugModeActive());
  }
  const on = () => allowed() && remembered();
  const currentRecommendation = () => recommendation?.data === data && recommendation.basket === basket
    && recommendation.assumeBlank === stagePlanAssumeBlank() && recommendation.assumeOpen === stagePlanAssumeOpen()
    && recommendation.saved === data.stagePlanSettings;
  const settings = () => stagePlanDraft || (currentRecommendation() && recommendation.settings) || stagePlanSaved();
  const unsaved = () => JSON.stringify(settings()) !== JSON.stringify(stagePlanSaved());

  function toggleControl() {
    if (!allowed()) return '';
    const pressed = remembered();
    return `<div class="suggestion-mode-actions"><button type="button" id="suggestion-mode-toggle" class="suggestion-mode-toggle" role="switch" aria-checked="${pressed}" data-action-tooltip="${pressed ? 'Leave suggestion mode' : 'Try priorities on this basket'}"><span class="suggestion-switch-track" aria-hidden="true"></span>Suggestion mode</button></div>`;
  }

  function sidebarHtml() {
    return `<div class="suggestion-sidebar-head"><h2>Suggestion mode</h2></div>
      <div class="suggestion-fit-benchmark">
        <strong id="suggestion-fit-average" title="Each eligible preference counts equally. Colors compare rounded percentages.">Group average</strong>
        <div class="suggestion-fit-legend"><span class="fit-above">↑ Above</span><span class="fit-same">= Same</span><span class="fit-below">↓ Below</span></div>
        <div id="suggestion-fit-recommendation" role="status"></div>
      </div>
      ${stagePlanPrioritiesHtml(settings(), { idPrefix: 'suggestion', compact: true })}
      <div class="suggestion-scenario">
        <label class="suggestion-check" title="${SCENARIO_HELP}"><input type="checkbox" id="suggestion-assume-blank"${stagePlanAssumeBlank() ? ' checked' : ''} aria-describedby="suggestion-assume-blank-help"><span>Assume no stages are entered<small id="suggestion-assume-blank-help">Ignore entered stages · this browser only</small></span></label>
        <label class="suggestion-check" title="${OPEN_SCENARIO_HELP}"><input type="checkbox" id="suggestion-assume-open"${stagePlanAssumeOpen() ? ' checked' : ''} aria-describedby="suggestion-assume-open-help"><span>Assume all viewable stories are Open<small id="suggestion-assume-open-help">All non-Cancelled basket stories · this browser only</small></span></label>
      </div>
      <p class="suggestion-calculating" id="suggestion-calculating" role="status" ${stagePlanCache?.pending ? '' : 'hidden'}>Calculating suggestions…</p>
      <p class="stage-plan-caption" id="suggestion-note" ${unsaved() ? '' : 'hidden'}>You have unsaved priorities.</p>
      <div class="suggestion-sidebar-actions"><button type="button" class="primary" id="suggestion-mode-save" data-needs="manage_access">Save for everyone</button><button type="button" id="suggestion-mode-reset">Reset</button></div>
      <section class="suggestion-outcomes" id="suggestion-outcomes" aria-labelledby="suggestion-outcomes-title"></section>`;
  }
  /* Outcomes (6 Dec 2026): what share of the basket's stories get a suggestion, and what the table shows instead for
   * the rest. The groups match the chips of stage-plan-hints.js stagePlanDecision() and the counts of Settings ›
   * Stage suggestions (stagePlanSummary): missing estimate with dependent stories (red), missing estimate (yellow),
   * another rule, Closed, Reopen, Cancelled. Refreshed on every sync(), so it follows the sliders. */
  const OUTCOMES = [
    ['suggested', 'Suggested', '#1f845a', s => s.status === 'Suggested'],
    ['rule', 'No valid stage · rule or waiting', '#8270db', s => s.status === 'No Valid Stage' && !s.severity],
    ['closed', 'Closed', '#8590a2', s => s.status === 'Finished'],
    ['reopen', 'Reopen', '#4c9aff', s => s.status === 'Kept'],
    ['cancelled', 'Cancelled', '#44546f', s => s.status === 'Cancelled'],
  ];
  const MISSING_COLORS = { analysis: '#d97706', ux: '#e56910', dev: '#c9372c', test: '#0e7490' };
  const pct = (n, total) => { const p = n / total * 100; return (p > 0 && p < 1 ? '<1' : String(Math.round(p))) + '%'; };
  function outcomesHtml() {
    const head = '<h3 id="suggestion-outcomes-title">Outcomes</h3>';
    const plan = typeof stagePlanNow === 'function' ? stagePlanNow() : null;
    const stories = plan?.result?.stories || [];
    if (!plan) return `${head}<p class="suggestion-outcomes-note">${esc(stagePlanCache?.error ? 'Suggestions could not be calculated: ' + stagePlanCache.error : 'No suggestions calculated for this basket.')}</p>`;
    if (!stories.length) return `${head}<p class="suggestion-outcomes-note">No stories in this basket.</p>`;
    const total = stories.length;
    const groups = OUTCOMES.map(([id, label, color, test]) => {
      const n = stories.filter(test).length;
      return { id, label, color, n, share: n };
    });
    const missingStories = stories.filter(s => s.status === 'No Valid Stage' && (s.severity === 'red' || s.severity === 'yellow')).length;
    const other = total - groups.reduce((sum, g) => sum + g.n, 0) - missingStories;   // a status the groups do not know yet
    if (other > 0) groups.push({ id: 'other', label: 'Other', color: '#b3b9c4', n: other, share: other });
    const bd = typeof PIPlannerStagePlan?.missingBreakdown === 'function'
      ? PIPlannerStagePlan.missingBreakdown(plan.result) : null;
    const missingEntries = [];
    if (bd && bd.totalFields > 0) {
      for (const f of bd.fields) {
        if (!f.count) continue;
        const share = missingStories * (f.count / bd.totalFields);
        const title = f.keys.slice(0, 8).join(', ')
          + (f.keys.length > 8 ? ` +${f.keys.length - 8} more` : '')
          + ` · ${pct(f.count, bd.totalFields)} of missing fields`;
        missingEntries.push({ id: `missing-${f.id}`, label: `Missing ${f.label}`, color: MISSING_COLORS[f.id], n: f.count, share, title });
      }
    } else if (missingStories > 0) {
      missingEntries.push({ id: 'missing', label: 'Missing estimate', color: '#d97706', n: missingStories, share: missingStories });
    }
    const [suggestedGroup, ...restGroups] = groups;
    const shown = [suggestedGroup, ...missingEntries, ...restGroups].filter(g => g.n > 0);
    let at = 0;
    const stops = shown.map(g => { const from = at; at += g.share / total * 360; return `${g.color} ${from}deg ${at}deg`; }).join(',');
    const without = total - suggestedGroup.n;
    const summary = `${pct(without, total)} without a suggestion · ${without} of ${total} stories`;
    const aria = shown.map(g => `${g.label} ${pct(g.n, total)} (${g.n})`).join(', ');
    const legend = shown.map(g => `<li data-outcome="${g.id}"${g.title ? ` title="${esc(g.title)}"` : ''}><i style="background:${g.color}" aria-hidden="true"></i><span>${esc(g.label)}</span><b>${esc(pct(g.n, total))}</b><small>${g.n}</small></li>`).join('');
    const footnote = bd && bd.totalFields > missingStories
      ? `<p class="suggestion-outcomes-note suggestion-missing-footnote">${esc(`${missingStories} stories missing estimates (some miss more than one field).`)}</p>` : '';
    return `${head}<div class="suggestion-outcomes-chart"><div class="suggestion-pie" role="img" aria-label="${esc(aria)}" style="background:conic-gradient(${stops})"><span>${esc(pct(suggestedGroup.n, total))}<small>suggested</small></span></div></div>
      <p class="suggestion-outcomes-note suggestion-outcomes-summary">${esc(summary)}</p>
      <ul class="suggestion-outcomes-legend">${legend}</ul>${footnote}`;
  }
  function refreshOutcomes() {
    const box = document.getElementById('suggestion-outcomes');
    if (box) box.innerHTML = outcomesHtml();   // labels are fixed text; the error text is escaped
  }
  // What the sidebar was built from. A slider drag changes none of these, so a rebuild never interrupts one.
  const built = new WeakMap();
  const shownResults = new WeakMap();
  const source = () => ({ data, basket, saved: JSON.stringify(stagePlanSaved()) });
  function stale(aside) {
    const was = built.get(aside), now = source();
    return !was || was.data !== now.data || was.basket !== now.basket || was.saved !== now.saved;
  }
  function build(aside) {
    aside.innerHTML = sidebarHtml();   // workspace values in it are escaped by esc() or stagePlanPrioritiesHtml
    built.set(aside, source());
    shownResults.delete(aside);
    for (const slider of aside.querySelectorAll('[data-stage-plan-weight]')) {
      const host = document.createElement('div');
      host.dataset.suggestionFit = slider.dataset.stagePlanWeight;
      slider.closest('.suggestion-priority').append(host);
    }
    window.PIPlannerAccess?.sync(aside);
  }
  function showPreferenceResults(aside) {
    const result = stagePlanNow()?.result ?? null;
    if (shownResults.get(aside) === result) return;
    shownResults.set(aside, result);
    const s = settings();
    const metrics = result ? PIPlannerStagePlan.attainment(result, {
      dev: (s.devLastStage ?? 6) - (s.devFirstStage ?? 1)
    }) : null;
    aside.querySelectorAll('[data-stage-plan-attainment]').forEach(el => {
      const m = metrics?.[el.dataset.stagePlanAttainment];
      el.classList.remove('is-good', 'is-warn', 'is-low', 'is-empty');
      if (!m || m.pct == null) {
        el.textContent = '—';
        el.title = m?.detail || (stagePlanCache?.pending ? 'Calculating…' : 'No suggestions calculated for this basket.');
        el.classList.add('is-empty');
        return;
      }
      el.textContent = `${m.pct}% of target`;
      el.title = m.detail;
      el.classList.add(m.pct >= 80 ? 'is-good' : m.pct >= 50 ? 'is-warn' : 'is-low');
    });
    const stats = result ? PIPlannerStagePlan.preferenceResults(result) : null;
    const average = stats?.average;
    aside.querySelector('#suggestion-fit-average').textContent = 'Group average · ' + (average == null ? '—' : average + '%');
    const rows = new Map((stats?.rows || []).map(row => [row.id, row]));
    for (const host of aside.querySelectorAll('[data-suggestion-fit]')) {
      const id = host.dataset.suggestionFit, row = rows.get(id);
      if (row?.percent == null) {
        host.textContent = result ? 'No eligible cases' : '';
        continue;
      }
      const rating = row.percent > average ? 'above' : row.percent < average ? 'below' : 'same';
      const { mark, label } = FIT_RATINGS[rating];
      const summary = `<span class="suggestion-fit-counts">${row.met} met · ${row.unmet} unmet</span>
        <strong class="fit-${rating}" title="${label}">${row.percent}% met <span aria-hidden="true">${mark}</span><span class="suggestion-fit-sr">, ${label}</span></strong>`;
      const detail = FIT_DETAILS[id];
      const existing = host.querySelector('summary');
      if (existing) existing.innerHTML = summary;
      else host.innerHTML = detail ? `<details><summary>${summary}</summary><div class="suggestion-fit-detail">${esc(detail)}</div></details>`
        : `<div class="suggestion-fit-line">${summary}</div>`;
    }
  }
  function setRecommendation(note = '') {
    recommendation?.worker?.terminate();
    recommendation = { data, basket, assumeBlank: stagePlanAssumeBlank(), assumeOpen: stagePlanAssumeOpen(), saved: data.stagePlanSettings, note };
    return recommendation;
  }
  function showRecommendation() {
    const host = document.getElementById('suggestion-fit-recommendation');
    const note = currentRecommendation() ? recommendation.note : '';
    if (host && host.textContent !== note) host.textContent = note;
  }
  function recommend() {
    if (stagePlanDraft || saving || currentRecommendation()) return;
    if (window.PIPlannerSuggestionGrid?.fetchState().status === 'running') return;
    const activePlan = stagePlanNow()?.result;
    if (!activePlan?.suggested) return;
    const job = setRecommendation('Comparing weights…');
    const finish = (weights, note) => {
      job.worker?.terminate();
      job.worker = null;
      if (job !== recommendation || !currentRecommendation() || !on() || stagePlanDraft) return;
      job.note = note;
      if (weights) {
        job.settings = stagePlanSaved();
        for (const [id, weight] of Object.entries(weights)) job.settings.criteria[id] = { enabled: weight > 0, weight };
        rebuild();
        recalculate();
      }
      showRecommendation();
    };
    try {
      const payload = PIPlannerStagePlanInput.workerData(stagePlanInput(stagePlanSaved(), job.assumeBlank, undefined, job.assumeOpen));
      job.worker = new Worker('stage-snapshot-worker.js?v=20261206-preference-results');
      job.worker.onmessage = ({ data: result }) => {
        if (result.error) finish(null, 'Weight recommendation unavailable');
        else if (result.weights) finish(result.weights, 'Recommended weights · preview');
        else finish(null, result.tested > 1 ? 'Saved weights scored highest in this search' : '');
      };
      job.worker.onerror = () => finish(null, 'Weight recommendation unavailable');
      job.worker.postMessage({ ...payload, recommend: true });
    } catch { finish(null, 'Weight recommendation unavailable'); }
  }
  function sync() {
    const active = on();
    document.body.classList.toggle('suggestion-mode', active);
    let aside = document.getElementById('suggestion-sidebar');
    if (!active) {
      recommendation?.worker?.terminate();
      recommendation = null;
      aside?.remove();
      window.PIPlannerSuggestionGrid?.reset();
      return;
    }
    const content = document.getElementById('content');
    if (!content) return;
    if (!aside) {
      aside = document.createElement('aside');
      aside.id = 'suggestion-sidebar';
      aside.className = 'suggestion-sidebar';
      aside.setAttribute('aria-label', 'Suggestion mode priorities');
    }
    if (stale(aside)) build(aside);   // new basket, refreshed workspace or settings saved elsewhere
    if (aside.previousElementSibling !== content) content.after(aside);
    showPreferenceResults(aside);
    refreshOutcomes();
    place();
    // The related-team grid's Jira fetch: once per turn-on and basket, skipped when fetched in the last 30 minutes.
    window.PIPlannerSuggestionGrid?.ensureFresh();
    recommend();
    showRecommendation();
  }
  // On wide screens the sidebar is fixed on the right; start it below the header, whose height depends on the theme.
  function place() {
    const header = document.querySelector('.workspace > header');
    const top = Math.max(12, Math.round((header?.getBoundingClientRect().bottom || 64) + 12));
    document.body.style.setProperty('--suggestion-top', top + 'px');
  }
  addEventListener('resize', () => { if (document.getElementById('suggestion-sidebar')) place(); });
  function refreshNote() {
    const note = document.getElementById('suggestion-note');
    if (note) note.hidden = !unsaved();
  }
  /* Capacity bars flow from where they are on screen to their new width, so a slider drag reads as one continuous
   * change (the numbers do the same in planner-counts.js). render() replaces the bars, so each new one starts at the
   * width its predecessor was showing, even mid-animation, and the CSS transition (planning-suggestions.css) takes it on. */
  const BARS = '.capacity-mini-track>span,.basket-total-track>span,.balance-track>span';
  function barKey(span, i) {
    const card = span.closest('[data-capacity-key]');
    const track = span.parentElement;
    const kind = track.classList.contains('balance-track') ? 'balance-track' : track.className;
    return (card ? card.dataset.capacityKey : '') + '|' + kind + '|' + i;
  }
  // Spare hours extend left of centre, excess hours right. Tween through zero when the side changes.
  function signedWidth(span, width) {
    const track = span.parentElement;
    return track.classList.contains('balance-track') && !track.classList.contains('balance-over') ? -width : width;
  }
  function paintWidth(span, width) {
    const track = span.parentElement;
    if (track.classList.contains('balance-track')) track.classList.toggle('balance-over', width > 0);
    span.style.width = Math.abs(width) + '%';
  }
  function barWidths() {
    const out = new Map(), seen = new Map();
    document.querySelectorAll(BARS).forEach(span => {
      const track = span.parentElement.getBoundingClientRect().width;
      if (!track) return;
      const base = barKey(span, 0), n = seen.get(base) || 0;
      seen.set(base, n + 1);
      out.set(barKey(span, n), signedWidth(span, span.getBoundingClientRect().width / track * 100));
    });
    return out;
  }
  // Same clock and curve as the numbers' flow tween in planner-counts.js: starts on the first animation frame,
  // 700 ms (window.PIPlannerCountsFlowMs), ease-out cubic, so a bar and its numbers move as one.
  function flowBars(before) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const seen = new Map(), moving = [];
    document.querySelectorAll(BARS).forEach(span => {
      const base = barKey(span, 0), n = seen.get(base) || 0;
      seen.set(base, n + 1);
      const from = before.get(barKey(span, n)), to = signedWidth(span, parseFloat(span.style.width));
      if (!Number.isFinite(from) || !Number.isFinite(to) || Math.abs(from - to) < 0.1) return;
      span.classList.add('capacity-flow');
      paintWidth(span, from);
      moving.push([span, from, to]);
    });
    if (!moving.length) return;
    const duration = window.PIPlannerCountsFlowMs || 700;
    let t0 = null;
    const step = () => {
      const now = performance.now();   // not the frame time, which can predate a long render
      t0 ??= now;
      const p = Math.max(0, Math.min(1, (now - t0) / duration)), k = 1 - Math.pow(1 - p, 3);
      let live = false;
      for (const [span, from, to] of moving) if (span.isConnected) { live = true; paintWidth(span, p === 1 ? to : from + (to - from) * k); }
      if (live && p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  let ready = 0;   // when the next recalculation may run
  // Draw Planning again, the bars and numbers flowing from where they are. Also when a plan arrives from the worker
  // (stage-plan-hints.js stagePlanArrived).
  function redraw() {
    const before = barWidths();
    mode.flowing = true;   // render() asks planner-counts.js to count each number on from its old value
    try { render(); } finally { mode.flowing = false; }
    flowBars(before);
    refreshNote();
  }
  /* The plan is calculated in a worker (6 Dec 2026): this redraw asks for it and keeps showing the last plan until it
   * arrives, then stagePlanArrived() redraws again. A newer slider position replaces a plan still being calculated. */
  function recalculate() {
    clearTimeout(timer);
    const start = performance.now();
    stagePlanCache = null;
    redraw();
    // Keep the slider responsive on big baskets: leave at least twice the recalculation's own time free.
    const end = performance.now();
    ready = end + Math.max(DELAY, 2 * (end - start));
  }
  // While a slider moves the bars and numbers update as it goes, no more often than `ready` allows, and once more
  // when it stops; each update flows on from wherever the last one was.
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(recalculate, Math.max(0, ready - performance.now()));
  }
  function rebuild() {
    const aside = document.getElementById('suggestion-sidebar');
    if (aside) build(aside);
  }

  document.addEventListener('input', e => {
    const slider = e.target.closest?.('#suggestion-sidebar [data-stage-plan-weight]');
    if (!slider) return;
    slider.style.setProperty('--stage-plan-weight', slider.value + '%');
    slider.closest('.stage-plan-weight-control').querySelector('output').textContent = slider.value;
    const next = settings(), weight = Number(slider.value);
    setRecommendation();
    next.criteria[slider.dataset.stagePlanWeight] = { enabled: weight > 0, weight };
    stagePlanDraft = next;
    schedule();
  });
  // The "Assume no stages are entered" and "Assume all viewable stories are Open" what-ifs: shared with Settings › Stage suggestions.
  document.addEventListener('change', e => {
    const blankBox = e.target.closest?.('#suggestion-sidebar #suggestion-assume-blank');
    if (blankBox) {
      if (!stagePlanSetAssumeBlank(blankBox.checked)) {
        blankBox.checked = stagePlanAssumeBlank();
        message('This browser could not remember the planning assumption.', { tone: 'warning' });
        return;
      }
      recalculate();
      message(blankBox.checked ? 'Planning as though no stages are entered in Jira.' : 'Stages entered in Jira are kept again.');
      return;
    }
    const openBox = e.target.closest?.('#suggestion-sidebar #suggestion-assume-open');
    if (!openBox) return;
    if (!stagePlanSetAssumeOpen(openBox.checked)) {
      openBox.checked = stagePlanAssumeOpen();
      message('This browser could not remember the planning assumption.', { tone: 'warning' });
      return;
    }
    recalculate();
    message(openBox.checked ? 'Planning as though all non-Cancelled stories in this basket are Open.' : 'Jira story statuses are used again.');
  });
  document.addEventListener('click', async e => {
    if (e.target.closest?.('#suggestion-mode-toggle')) {
      try { localStorage.setItem(SWITCH, remembered() ? 'off' : 'on'); }
      catch { message('This browser could not remember Suggestion mode.', { tone: 'warning' }); return; }
      stagePlanCache = null;
      render();
      return;
    }
    if (e.target.closest?.('#suggestion-mode-reset')) {
      stagePlanDraft = null;
      setRecommendation();
      rebuild();
      recalculate();
      message('Priorities reset to the saved settings.');
      return;
    }
    const save = e.target.closest?.('#suggestion-mode-save');
    if (!save || saving) return;
    const values = settings(), problem = PIPlannerStagePlanInput.check(values);
    if (problem) { message(problem, { tone: 'warning' }); return; }
    saving = true; save.disabled = true;
    try {
      const result = await api('/api/stage-plan-settings', { settings: values });
      stagePlanDraft = null;
      data.stagePlanSettings = result.stagePlanSettings;
      setRecommendation();
      rebuild();
      recalculate();
      message(result.message);
    } catch (error) { message(error.message, { tone: 'warning' }); }
    finally { saving = false; const button = document.getElementById('suggestion-mode-save'); if (button) button.disabled = false; }
  });

  const mode = window.PIPlannerSuggestionMode = { allowed, on, settings, unsaved, toggleControl, sync, redraw, flowing: false };
})();
