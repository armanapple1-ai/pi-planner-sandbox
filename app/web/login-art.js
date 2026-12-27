/* Decorative sign-in artwork only. No session, credentials or workspace access. */
(() => {
  'use strict';
  const root = document.documentElement;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  const glyph = (paths, extra = '') => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" ${extra}>${paths}</svg>`;
  const pauseIcon = '<path d="M9 5v14M15 5v14"/>';
  const playIcon = '<path d="m9 5 10 7-10 7z"/>';

  function mount() {
    const panel = document.querySelector('.entry-hero-logo');
    const stage = panel?.querySelector('.entry-logo-stage');
    if (!stage) return false;
    if (panel.dataset.artReady) return true;
    panel.dataset.artReady = 'true';

    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    const orgLabel = String(window.PIPlannerConfig?.orgShortName || 'NORTHSTAR').toUpperCase();
    const chrome = document.createElement('div');
    chrome.className = 'entry-art-chrome';
    chrome.innerHTML = `<span class="entry-art-signature" aria-hidden="true"><i></i>${esc(orgLabel)}<span> / </span>PI PLANNER</span>
      <button type="button" class="entry-art-motion" aria-label="Pause artwork animation" title="Pause artwork animation" aria-pressed="false">${glyph(pauseIcon, 'aria-hidden="true"')}</button>`;
    panel.prepend(chrome);

    const details = document.createElement('div');
    details.className = 'entry-art-details';
    details.setAttribute('aria-hidden', 'true');
    details.innerHTML = `<svg class="entry-art-traces" viewBox="0 0 600 600" fill="none">
      <g class="entry-art-trace-base"><path d="M105 133h53q18 0 18 18v40l55 55"/><path d="M432 339h47q18 0 18 18v62l-32 32"/><path d="M170 424h-44q-18 0-18-18v-53"/></g>
      <g class="entry-art-trace-light"><path d="M105 133h53q18 0 18 18v40l55 55"/><path d="M432 339h47q18 0 18 18v62l-32 32"/><path d="M170 424h-44q-18 0-18-18v-53"/></g>
      <g class="entry-art-terminals"><circle cx="105" cy="133" r="4"/><circle cx="465" cy="451" r="4"/><circle cx="108" cy="353" r="4"/></g>
    </svg>
    <div class="entry-art-tile entry-art-stack">
      <span class="entry-art-tile-icon">${glyph('<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>')}</span>
      <span class="entry-art-stack-lines"><i></i><i></i><i></i></span>
      <span class="entry-art-tile-dot"></span>
    </div>
    <div class="entry-art-tile entry-art-board">
      <div class="entry-art-board-top"><span></span><i></i><i></i><i></i></div>
      <div class="entry-art-board-lanes"><span><i></i><i></i></span><span><i></i></span><span><i></i><i></i></span></div>
    </div>
    <div class="entry-art-tile entry-art-signal">
      ${glyph('<path d="m4 13 4 4L20 5"/>')}
      <span><i></i><i></i><i></i><i></i><i></i></span>
    </div>`;
    stage.append(details);
    // Trace glowing lanes over the brand emblem (image mask when an <img> is present,
    // circular clip mask for the inline geometric SVG emblem).
    const disc = stage.querySelector('.entry-logo-disc');
    const visual = disc?.querySelector('img, .entry-brand-emblem, svg');
    if (!visual) return false;
    const isBitmap = visual.tagName === 'IMG';
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'entry-logo-trigger';
    trigger.setAttribute('aria-label', 'PI Planner emblem. Activate for an energy pulse; three quick activations release a burst');
    trigger.title = 'Tap to energize. Triple-tap for a bigger burst';
    visual.replaceWith(trigger);
    trigger.append(visual);
    const lanes = ['M596 383H680', 'M516 414H676', 'M468 445H902', 'M416 477H870', 'M380 509H830', 'M347 540H787', 'M573 573H732', 'M573 602H675'];
    const currents = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    currents.setAttribute('viewBox', '0 0 1254 1254');
    currents.setAttribute('class', 'entry-logo-currents');
    currents.setAttribute('aria-hidden', 'true');
    const currentMaskDef = isBitmap
      ? `<filter id="entry-circuit-white"><feComponentTransfer><feFuncR type="discrete" tableValues="0 0 0 1"/><feFuncG type="discrete" tableValues="0 0 0 1"/><feFuncB type="discrete" tableValues="0 0 0 1"/></feComponentTransfer></filter><mask id="entry-circuit-mask" x="0" y="0" width="1254" height="1254" maskUnits="userSpaceOnUse" style="mask-type:luminance"><image href="${visual.getAttribute('src')}" width="1254" height="1254" filter="url(#entry-circuit-white)"/></mask>`
      : `<clipPath id="entry-circuit-clip"><circle cx="627" cy="627" r="560"/></clipPath>`;
    const currentWrapAttr = isBitmap ? 'mask="url(#entry-circuit-mask)"' : 'clip-path="url(#entry-circuit-clip)"';
    currents.innerHTML = `<defs>
      ${currentMaskDef}
      <filter id="entry-current-glow" x="-50%" y="-100%" width="200%" height="300%"><feGaussianBlur stdDeviation="4"/></filter>
    </defs><g ${currentWrapAttr}>
      <g class="entry-logo-current-halo" filter="url(#entry-current-glow)">${lanes.map((lane, i) => `<path d="${lane}" pathLength="100" style="--lane:${i}"/>`).join('')}</g>
      <g class="entry-logo-current-core">${lanes.map((lane, i) => `<path d="${lane}" pathLength="100" style="--lane:${i}"/>`).join('')}</g>
    </g>`;
    trigger.append(currents);
    // A miniature 2D train rides the logo's blue ring. CSS motion paths keep
    // its wheels on the ring and share the artwork's pause/reduced-motion rules.
    const railway = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    railway.setAttribute('viewBox', '0 0 1254 1254');
    railway.setAttribute('class', 'entry-logo-railway');
    railway.setAttribute('aria-hidden', 'true');
    // Each carriage has its own phase on the same route so the longer train
    // bends around the ring instead of sticking out in a straight line.
    const railPhase = behind => `--train-start:${(12.5 - behind / 3428 * 100).toFixed(3)}%;--train-delay:${(-4 + behind / 3428 * 32).toFixed(3)}s`;
    const coaches = Array.from({ length: 4 }, (_, i) => `<g class="entry-mini-coach" style="${railPhase(42 + i * 62)}">
      <g class="entry-mini-train-carriages" stroke="#174d7d" stroke-width="2" stroke-linejoin="round">
        <path d="M26-14h9" fill="none"/>
        <rect x="-26" y="-31" width="52" height="25" rx="6" fill="#f3faff"/>
        <path d="M-24-12h48" fill="none" stroke="#53b7df" stroke-width="3"/>
        <g fill="#739fc5" stroke="none"><rect x="-19" y="-25" width="8" height="7" rx="1.5"/><rect x="-7" y="-25" width="8" height="7" rx="1.5"/><rect x="5" y="-25" width="8" height="7" rx="1.5"/></g>
        <path d="M-20-29h38" stroke="#fff"/>
        <g fill="#234b6d" stroke="#fff" stroke-width="1"><circle cx="-14" cy="-3" r="4"/><circle cx="14" cy="-3" r="4"/></g>
      </g>
    </g>`).join('');
    const clouds = Array.from({ length: 9 }, (_, i) => `<g class="entry-train-plume" style="${railPhase(268 + i * 27)}">
      <g class="entry-train-cloud" style="--cloud-delay:${(-i * .51).toFixed(2)}s"><path d="M-14-42c-8 0-9-11-2-14 0-11 16-14 21-5 10-3 19 11 9 17-6 4-20 5-28 2Z"/></g>
    </g>`).join('');
    railway.innerHTML = `${clouds}${coaches}<g class="entry-mini-train">
      <g class="entry-mini-train-carriages" stroke="#174d7d" stroke-width="2" stroke-linejoin="round">
        <path d="M-5-32h27c17 0 33 13 40 24H-5a6 6 0 0 1-6-6v-12a6 6 0 0 1 6-6Z" fill="#f3faff"/>
        <path d="M-9-12h65" fill="none" stroke="#53b7df" stroke-width="3"/>
        <g fill="#739fc5" stroke="none"><rect x="0" y="-26" width="8" height="8" rx="1.5"/><rect x="13" y="-26" width="8" height="8" rx="1.5"/><path d="M28-26c9 2 17 7 23 13H29Z" fill="#244f78"/></g>
        <path d="M-3-30h24" stroke="#fff" stroke-width="2"/>
        <g fill="#234b6d" stroke="#fff" stroke-width="1"><circle cx="3" cy="-3" r="4"/><circle cx="38" cy="-3" r="4"/></g>
        <circle cx="56" cy="-10" r="2" fill="#ffe4a1" stroke="none"/>
      </g>
    </g>`;
    trigger.append(railway);
    const reaction = document.createElement('div');
    reaction.className = 'entry-logo-reaction';
    reaction.setAttribute('aria-hidden', 'true');
    reaction.innerHTML = '<i class="entry-energy-wave"></i><i class="entry-energy-wave"></i>' + Array.from({ length: 8 }, (_, i) => `<i class="entry-energy-spark" style="--spark-angle:${i * 45}deg"></i>`).join('');
    stage.append(reaction);
    const tapGlow = document.createElement('i');
    tapGlow.className = 'entry-logo-tap-glow';
    tapGlow.setAttribute('aria-hidden', 'true');
    disc.append(tapGlow);
    const tapWave = document.createElement('i');
    tapWave.className = 'entry-logo-tap-wave';
    reaction.append(tapWave);
    const hint = document.createElement('div');
    hint.className = 'entry-logo-charge';
    hint.setAttribute('aria-hidden', 'true');
    hint.innerHTML = '<span>Tap · ×3 burst</span><i></i><i></i><i></i>';
    stage.append(hint);
    const status = document.createElement('span');
    status.className = 'entry-art-status';
    status.setAttribute('role', 'status');
    panel.append(status);

    // Decorations never intercept input. The real button also supports Enter/Space.
    const button = chrome.querySelector('button');
    let userPaused = false;
    let frame = 0;
    let pointer = null;
    let taps = 0;
    let firstTap = 0;
    let chargeTimer = 0;
    let reactionTimer = 0;
    let reacting = false;
    let tapTimer = 0;
    let tapAnimations = [];
    const TAP_WINDOW = 1600;
    const preferencesReduce = () => reduced.matches || root.dataset.motion === 'light';
    const stopped = () => userPaused || preferencesReduce() || document.hidden;
    function clearTapReaction() {
      clearTimeout(tapTimer);
      tapTimer = 0;
      tapAnimations.forEach(animation => animation.cancel());
      tapAnimations = [];
      tapGlow.style.opacity = '';
      panel.classList.remove('is-art-tapped');
    }
    function showTapReaction() {
      clearTapReaction();
      panel.classList.add('is-art-tapped');
      if (stopped()) {
        tapGlow.style.opacity = '.85';
      } else {
        tapAnimations = [
          tapGlow.animate([{ opacity: 0 }, { opacity: .95, offset: .2 }, { opacity: 0 }], { duration: 650, easing: 'ease-out' }),
          tapWave.animate([{ opacity: .65, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(1.22)' }], { duration: 650, easing: 'ease-out' })
        ];
      }
      tapTimer = setTimeout(clearTapReaction, 650);
    }
    function resetCharge() {
      taps = 0;
      firstTap = 0;
      clearTimeout(chargeTimer);
      hint.dataset.charge = '0';
    }
    function endReaction() {
      clearTimeout(reactionTimer);
      reacting = false;
      panel.classList.remove('is-art-powered', 'is-art-still-reaction');
      hint.querySelector('span').textContent = 'Tap · ×3 burst';
      status.textContent = '';
    }
    trigger.addEventListener('click', () => {
      if (document.hidden) return;
      showTapReaction();
      if (reacting) return;
      const now = performance.now();
      if (!firstTap || now - firstTap > TAP_WINDOW) { resetCharge(); firstTap = now; }
      taps += 1;
      hint.dataset.charge = String(taps);
      clearTimeout(chargeTimer);
      if (taps < 3) {
        status.textContent = `Energy ${taps} of 3`;
        chargeTimer = setTimeout(() => { resetCharge(); status.textContent = ''; }, Math.max(0, TAP_WINDOW - (now - firstTap)));
        return;
      }
      resetCharge();
      reacting = true;
      stage.style.setProperty('--burst-start', `${(stage.clientWidth * .345).toFixed(1)}px`);
      stage.style.setProperty('--burst-end', `${(stage.clientWidth * .48).toFixed(1)}px`);
      panel.classList.add(stopped() ? 'is-art-still-reaction' : 'is-art-powered');
      hint.querySelector('span').textContent = 'Energized';
      status.textContent = 'Energy released!';
      reactionTimer = setTimeout(endReaction, 1700);
    });
    // Native keyboard activation stays one press at a time, even if a key is held.
    trigger.addEventListener('keydown', event => {
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    });
    function resetPointer() {
      pointer = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      stage.style.removeProperty('--art-x');
      stage.style.removeProperty('--art-y');
      panel.style.removeProperty('--art-light-x');
      panel.style.removeProperty('--art-light-y');
    }
    function updateMotion() {
      const disabled = preferencesReduce();
      panel.classList.toggle('is-art-paused', stopped());
      button.disabled = disabled;
      button.setAttribute('aria-pressed', String(userPaused || disabled));
      const label = disabled ? 'Artwork motion disabled by your preferences' : userPaused ? 'Resume artwork animation' : 'Pause artwork animation';
      button.setAttribute('aria-label', label);
      button.title = label;
      button.innerHTML = glyph(userPaused || disabled ? playIcon : pauseIcon, 'aria-hidden="true"');
      if (stopped()) {
        resetPointer();
        if (tapTimer) {
          tapAnimations.forEach(animation => animation.cancel());
          tapAnimations = [];
          tapGlow.style.opacity = '.85';
        }
        if (reacting) {
          panel.classList.remove('is-art-powered');
          panel.classList.add('is-art-still-reaction');
        }
      }
      if (document.hidden) { clearTapReaction(); resetCharge(); endReaction(); status.textContent = ''; }
    }
    button.addEventListener('click', () => { userPaused = !userPaused; updateMotion(); });
    panel.addEventListener('pointermove', event => {
      if (stopped() || !finePointer.matches || event.target.closest('.entry-art-motion')) return;
      pointer = { x: event.clientX, y: event.clientY };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!pointer || stopped()) return;
        const box = panel.getBoundingClientRect();
        const x = Math.max(-1, Math.min(1, (pointer.x - box.left) / box.width * 2 - 1));
        const y = Math.max(-1, Math.min(1, (pointer.y - box.top) / box.height * 2 - 1));
        stage.style.setProperty('--art-x', x.toFixed(3));
        stage.style.setProperty('--art-y', y.toFixed(3));
        panel.style.setProperty('--art-light-x', `${((x + 1) * 50).toFixed(1)}%`);
        panel.style.setProperty('--art-light-y', `${((y + 1) * 50).toFixed(1)}%`);
      });
    });
    panel.addEventListener('pointerleave', resetPointer);
    reduced.addEventListener('change', updateMotion);
    finePointer.addEventListener('change', resetPointer);
    document.addEventListener('visibilitychange', updateMotion);
    const preferences = new MutationObserver(updateMotion);
    preferences.observe(root, { attributes: true, attributeFilter: ['data-motion'] });
    updateMotion();
    return true;
  }
  // The form mounts after the session check; initialize once when its artwork is present.
  if (!mount()) {
    const observer = new MutationObserver(() => { if (mount()) observer.disconnect(); });
    observer.observe(document.getElementById('login-root'), { childList: true, subtree: true });
  }
})();
