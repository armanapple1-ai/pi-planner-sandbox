/* Welcome page: the page moves at one steady speed, however fast or slow the wheel or keys are used.
   Input only sets where to go; the page glides there at a fixed speed, easing in and out at the ends.
   Touch, the scrollbar and reduced-motion users keep normal scrolling. */
(() => {
  'use strict';
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const root = document.documentElement;
  const SPEED = 0.9;  // viewport heights per second while cruising
  const ACCEL = 10;   // viewport heights per second², a short ease when starting and stopping
  const LEAD = 1.2;   // how far ahead of the page input may queue, in viewport heights
  const MIN_STEP = 0.25; // a gentle wheel turn still glides this far, so it moves at the same speed
  let target = scrollY, pos = scrollY, vel = 0, frame = 0, last = 0;

  const maxY = () => Math.max(0, root.scrollHeight - innerHeight);
  const clamp = y => Math.min(maxY(), Math.max(0, y));

  function step(now) {
    const dt = last ? Math.min((now - last) / 1000, 0.1) : 1 / 60;
    last = now;
    const h = innerHeight, gap = target - pos, dir = Math.sign(gap);
    // Fastest speed that can still stop at the target, capped at the cruising speed.
    const want = dir * Math.min(SPEED * h, Math.sqrt(2 * ACCEL * h * Math.abs(gap)));
    const dv = ACCEL * h * dt;
    vel = Math.abs(want - vel) <= dv ? want : vel + Math.sign(want - vel) * dv;
    pos += vel * dt;
    if (Math.abs(target - pos) < 0.5 || Math.sign(target - pos) !== dir) { pos = target; vel = 0; }
    window.scrollTo({ top: Math.round(pos), behavior: 'instant' });
    if (pos === target) { frame = 0; last = 0; return; }
    frame = requestAnimationFrame(step);
  }

  function go(y) {
    const h = innerHeight;
    if (!frame) { pos = scrollY; target = scrollY; }
    target = clamp(Math.min(pos + LEAD * h, Math.max(pos - LEAD * h, y)));
    if (!frame) frame = requestAnimationFrame(step);
  }
  // Each input adds at least a minimum glide in its direction, so slow and fast turns look the same.
  const by = dy => {
    if (!frame) { pos = scrollY; target = scrollY; }
    go(target + Math.sign(dy) * Math.max(Math.abs(dy), MIN_STEP * innerHeight));
  };

  const active = () => !reduced?.matches;
  addEventListener('wheel', event => {
    if (!active() || event.ctrlKey) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? innerHeight : 1;
    by(event.deltaY * unit);
  }, { passive: false });

  addEventListener('keydown', event => {
    if (!active() || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target.closest?.('input, textarea, select, [contenteditable]')) return;
    const h = innerHeight;
    const moves = { ArrowDown: 120, ArrowUp: -120, PageDown: h * 0.9, PageUp: -h * 0.9, ' ': event.shiftKey ? -h * 0.9 : h * 0.9 };
    if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); go(event.key === 'Home' ? 0 : maxY()); return; }
    if (!(event.key in moves)) return;
    event.preventDefault();
    by(moves[event.key]);
  });

  // Route dots and "Ride the route" glide to their stop at the same speed.
  document.addEventListener('click', event => {
    const link = event.target.closest?.('a[href^="#"]');
    if (!active() || !link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const stop = document.getElementById(link.getAttribute('href').slice(1));
    if (!stop) return;
    event.preventDefault();
    history.replaceState(null, '', link.getAttribute('href'));
    const box = stop.getBoundingClientRect();
    // Long jumps are queued in steps so the glide keeps going until the stop is reached.
    const dest = clamp(box.top + scrollY);
    const chase = () => { go(dest); if (Math.abs(target - dest) > 1) setTimeout(chase, 250); };
    chase();
  });

  // Scrollbar drags, touch and find-in-page take over from a glide in progress.
  addEventListener('scroll', () => {
    if (Math.abs(scrollY - Math.round(pos)) <= 1) return;
    if (frame) { cancelAnimationFrame(frame); frame = 0; last = 0; vel = 0; }
    pos = target = scrollY;
  }, { passive: true });

  // The page glides itself, so the browser's own smooth scrolling must not add a second ease.
  root.style.scrollBehavior = 'auto';
})();
