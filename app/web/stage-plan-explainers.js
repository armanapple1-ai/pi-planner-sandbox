/* Planning › Suggestion mode: hover or keyboard focus on a preference name (Stage gap, Capacity, ...) opens a small
 * card with what the preference means, a short looping animation of its effect on a five-stage track, and what its
 * importance (weight) means.
 * The card is one fixed element on <body>, so the sidebar's scroll box cannot clip it. Read-only: it changes no
 * setting, draft or Jira value. The animation stops under prefers-reduced-motion (planning-suggestions.css).
 */
(() => {
  'use strict';
  const STAGES = 5;
  // Each chip: text, kind (pred = predecessor, good = the story the preference moves, other = for comparison),
  // row, from and to (stage index 0-4). A chip whose from equals to stays put.
  const SCENES = {
    P01: { caption: 'B depends on A, which is not finished yet. The best stage for B is the one right after A.',
      chips: [{ t: 'A', k: 'pred', row: 0, from: 1, to: 1 }, { t: 'B', k: 'good', row: 1, from: 1, to: 2 }] },
    P02: { caption: 'Story X has 30 h of dependent Dev work waiting on it, so it moves earlier than Y. Only dependent stories of this basket count. Hours are compared with the PI’s range, taken from this PI’s own stories; it moves with them until an admin freezes it.',
      chips: [{ t: 'X · 30h waiting', k: 'good', row: 0, from: 3, to: 0, wide: true }, { t: 'Y · 4h', k: 'other', row: 1, from: 1, to: 2, wide: true }] },
    P03: { caption: 'The story of the Change ranked 1 gets an earlier Dev Stage than the one ranked 3. Ranks 1, 2, 3 and 10, 20, 40 score the same: by position in the basket.',
      chips: [{ t: 'Rank 1', k: 'good', row: 0, from: 3, to: 0, wide: true }, { t: 'Rank 3', k: 'other', row: 1, from: 0, to: 2, wide: true }] },
    P04: { caption: 'More Test Time means an earlier Dev Stage, leaving room to finish testing. The PI’s range comes from this PI’s own stories.',
      chips: [{ t: 'Test 12h', k: 'good', row: 0, from: 3, to: 1, wide: true }, { t: 'Test 2h', k: 'other', row: 1, from: 1, to: 3, wide: true }] },
    P05: { caption: 'More Dev Time means an earlier Dev Stage. The PI’s range comes from this PI’s own stories.',
      chips: [{ t: 'Dev 10h', k: 'good', row: 0, from: 3, to: 0, wide: true }, { t: 'Dev 2h', k: 'other', row: 1, from: 0, to: 2, wide: true }] },
    P06: { caption: 'Stage 02 is already full, so the story goes to stage 03, which has free hours. The cost grows with the square: at 120 % it is 4 times the cost at 110 %.',
      chips: [{ t: 'S', k: 'good', row: 1, from: 1, to: 2 }], capacity: [55, 100, 35, 70, 45] },
    P07: { caption: 'A story with Analysis Level "No Need" skips analysis and can start Dev earlier.',
      chips: [{ t: 'No analysis', k: 'good', row: 0, from: 2, to: 0, wide: true }, { t: 'Use Case', k: 'other', row: 1, from: 2, to: 2, wide: true }] }
  };

  // What a preference's importance (its weight, 0-100) means: the same meaning as the caption in Settings › Stage suggestions.
  const IMPORTANCE = {
    P01: 'Importance is the points for the ideal gap.',
    P03: 'Importance is the points the story of the best-ranked Change earns for each stage earlier.',
    P06: 'Importance is the points lost when a team reaches the overload point (110 % unless changed in Settings); more overload costs more, with the square.',
    P07: 'Importance is the points a story with Analysis Level No Need earns for each stage earlier.'
  };
  const importance = id => IMPORTANCE[id] || 'Importance is the points a story at the top of the range earns for each stage earlier.';

  let card = null, owner = null, hideTimer = 0;
  const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const criterion = id => (typeof STAGE_PLAN_CRITERIA !== 'undefined' ? STAGE_PLAN_CRITERIA : []).find(c => c.id === id);

  function sceneHtml(id) {
    const scene = SCENES[id];
    if (!scene) return '';
    const heads = Array.from({ length: STAGES }, (_, i) => `<span>${String(i + 1).padStart(2, '0')}</span>`).join('');
    const bars = scene.capacity ? `<div class="explainer-capacity">${scene.capacity.map(p =>
      `<i class="${p >= 100 ? 'full' : ''}" style="--fill:${p}%"></i>`).join('')}</div>` : '';
    const chips = scene.chips.map(c => `<span class="explainer-chip ${c.k}${c.wide ? ' wide' : ''}${c.from === c.to ? ' still' : ''}" style="--from:${c.from};--to:${c.to};--row:${c.row}">${escape(c.t)}</span>`).join('');
    return `<div class="explainer-scene" aria-hidden="true"><div class="explainer-stages">${heads}</div>${bars}<div class="explainer-lanes">${chips}</div></div>
      <p class="explainer-caption">${escape(scene.caption)}</p>`;
  }

  function ensureCard() {
    if (card?.isConnected) return card;
    card = document.createElement('div');
    card.id = 'stage-plan-explainer';
    card.className = 'stage-plan-explainer';
    card.setAttribute('role', 'tooltip');
    card.hidden = true;
    card.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    card.addEventListener('mouseleave', () => hide());
    document.body.append(card);
    return card;
  }

  function show(label) {
    const id = label.dataset.stagePlanExplain, c = criterion(id);
    if (!c) return;
    clearTimeout(hideTimer);
    const box = ensureCard();
    if (owner !== label) {
      box.innerHTML = `<strong>${escape(c.name)}</strong><p>${escape(c.text)}</p>${sceneHtml(id)}<p class="explainer-caption">${escape(importance(id))}</p>`;
      owner = label;
    }
    box.hidden = false;
    place(label, box);
  }
  // Left of the sidebar when there is room; otherwise below the label. Kept inside the viewport.
  function place(label, box) {
    const r = label.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight, gap = 12, margin = 8;
    let left = r.left - w - gap, top = r.top - 8;
    if (left < margin) { left = Math.min(Math.max(margin, r.left), innerWidth - w - margin); top = r.bottom + 6; }
    top = Math.min(Math.max(margin, top), innerHeight - h - margin);
    box.style.left = Math.round(left) + 'px';
    box.style.top = Math.round(top) + 'px';
  }
  function hide(now) {
    clearTimeout(hideTimer);
    const close = () => { if (card) card.hidden = true; owner = null; };
    if (now) close(); else hideTimer = setTimeout(close, 120);
  }

  const labelOf = target => target?.closest?.('[data-stage-plan-explain]');
  const labelForSlider = target => {
    const slider = target?.closest?.('#suggestion-sidebar [data-stage-plan-weight]');
    return slider ? document.querySelector(`#suggestion-sidebar [data-stage-plan-explain="${slider.dataset.stagePlanWeight}"]`) : null;
  };
  document.addEventListener('mouseover', e => { const label = labelOf(e.target); if (label) show(label); });
  document.addEventListener('mouseout', e => {
    const label = labelOf(e.target);
    if (label && !label.contains(e.relatedTarget) && !card?.contains(e.relatedTarget)) hide();
  });
  // Keyboard users get the same card while a slider has focus.
  document.addEventListener('focusin', e => { const label = labelForSlider(e.target); if (label && e.target.matches(':focus-visible')) show(label); });
  document.addEventListener('focusout', e => { if (labelForSlider(e.target)) hide(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && card && !card.hidden) hide(true); });
  addEventListener('scroll', () => hide(true), true);
  addEventListener('resize', () => hide(true));

  window.PIPlannerStagePlanExplainers = { scenes: SCENES, show, hide };
})();
