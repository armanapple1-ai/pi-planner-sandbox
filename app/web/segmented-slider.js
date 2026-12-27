/* Sliding highlight for segmented controls (Group by, Story skill).
 * Presentation only: buttons, click handlers and state stay owned by app.js.
 * The planner re-renders on every choice, so the last thumb position per
 * control is remembered and the new thumb glides from there to the active option.
 *
 * Performance (7 November 2026): all controls are measured first and written afterwards, values
 * are written only when they change, and page changes are handled once per frame. Interleaving
 * reads and writes per control forced a full page layout for each one, several times per click.
 */
(() => {
  'use strict';
  const last = new Map();
  const controlKey = el => {
    const b = el.querySelector('button');
    return b ? Object.keys(b.dataset).join('|') || el.getAttribute('aria-label') || 'segmented' : 'segmented';
  };
  const setVar = (thumb, name, value) => { if (thumb.style.getPropertyValue(name) !== value) thumb.style.setProperty(name, value); };

  // The planner redraws identical controls on every click. Their measurements are reused while the
  // labels, the active option, theme, window width and font scale are unchanged, so a redraw needs no
  // layout pass. Resizes and font loads measure afresh (useCache false).
  const measured = new Map();
  const signature = (el, key) => {
    const root = document.documentElement;
    return [key, el.className, root.dataset.theme || '', window.innerWidth, getComputedStyleVar(root),
      ...[...el.querySelectorAll(':scope > button')].map(b => (b.classList.contains('on') ? '*' : '') + b.textContent.trim())].join('|');
  };
  const getComputedStyleVar = root => root.style.getPropertyValue('--site-font-scale') || root.dataset.fontScale || '';
  // animate: glide from the control's last remembered position when the active option moved.
  function placeAll(controls, animate, useCache = true) {
    if (!useCache) measured.clear();
    // 1. Read: every measurement happens before any style is written (one layout pass at most).
    const plans = [];
    for (const el of controls) {
      const thumb = el.querySelector(':scope > .seg-thumb');
      const on = el.querySelector(':scope > button.on');
      if (!thumb || !on) continue;
      const key = controlKey(el), sig = signature(el, key);
      let target = measured.get(sig);
      if (!target) {
        if (!el.offsetWidth) continue;
        target = { x: on.offsetLeft, w: on.offsetWidth };
        if (target.w) measured.set(sig, target);
      }
      plans.push({ el, thumb, key, fresh: !thumb.dataset.placed, target });
    }
    // 2. Write.
    const settle = [];
    for (const p of plans) {
      const from = last.get(p.key);
      p.glides = !!(animate && from && (from.x !== p.target.x || from.w !== p.target.w) && p.fresh);
      if (p.glides) {
        p.thumb.style.transition = 'none';
        setVar(p.thumb, '--seg-x', `${from.x}px`);
        setVar(p.thumb, '--seg-w', `${from.w}px`);
        settle.push(p);
      } else if ((!animate || p.fresh) && (p.thumb.style.getPropertyValue('--seg-x') !== `${p.target.x}px` || p.thumb.style.getPropertyValue('--seg-w') !== `${p.target.w}px`)) {
        p.thumb.style.transition = 'none';
        settle.push(p);
      }
      if (!p.glides) { setVar(p.thumb, '--seg-x', `${p.target.x}px`); setVar(p.thumb, '--seg-w', `${p.target.w}px`); }
      p.thumb.dataset.placed = '1';
      last.set(p.key, p.target);
    }
    // 3. Once that state has been drawn (next frame, no forced layout): glide, or re-enable transitions.
    if (settle.length) afterPaint(() => {
      for (const p of settle) {
        p.thumb.style.transition = '';
        if (p.glides) { setVar(p.thumb, '--seg-x', `${p.target.x}px`); setVar(p.thumb, '--seg-w', `${p.target.w}px`); }
      }
    });
    return plans;
  }
  // Runs after the current state has been painted: the frame after next is always past it.
  const afterPaint = fn => requestAnimationFrame(() => requestAnimationFrame(fn));
  function enhance(root = document) {
    const controls = [...root.querySelectorAll('.segmented')];
    const fresh = new Set();
    for (const el of controls) {
      if (el.querySelector(':scope > .seg-thumb')) continue;
      const thumb = document.createElement('span');
      thumb.className = 'seg-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      el.prepend(thumb);
      el.classList.add('has-thumb');
      fresh.add(el);
    }
    const plans = placeAll(controls, true);
    // Other scripts can read the layout of a just-drawn control before it gets its thumb styles, so its labels
    // would fade from the plain colours on every redraw. Settle them at once unless the thumb is gliding.
    const still = plans.filter(p => fresh.has(p.el) && !p.glides).flatMap(p => [...p.el.querySelectorAll(':scope > button')]);
    if (still.length) {
      still.forEach(b => { b.style.transition = 'none'; });
      afterPaint(() => still.forEach(b => { b.style.transition = ''; }));
    }
  }
  // Page changes arrive in bursts; handle them once per frame, before it is painted.
  let frame = 0;
  const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; enhance(); }); };
  const observer = new MutationObserver(records => {
    // The thumbs' own changes are not page changes.
    if (records.every(r => r.target.classList?.contains('seg-thumb') || r.target.classList?.contains('has-thumb') && r.type === 'attributes')) return;
    schedule();
  });
  const start = () => {
    enhance();
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', () => placeAll(document.querySelectorAll('.segmented.has-thumb'), false, false));
    document.fonts?.ready.then(() => placeAll(document.querySelectorAll('.segmented.has-thumb'), false, false));
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
