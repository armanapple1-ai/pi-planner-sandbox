/* Same-origin page transitions only; no session or planner-state changes.
 * Pages whose <body> has data-depart-label play the "next station" departure when they navigate:
 * a navy panel sweeps in with a train riding into view, then the next page opens mid-scene and
 * the train carries on out of frame as the panel slides away.
 */
(() => {
  const ARRIVAL = 'sp-arrival';
  // The full "next station" departure plays once per browser tab session; later navigations use the short fade,
  // so moving between screens never waits on the 0.8 s scene again.
  const SEEN = 'sp-departure-seen';
  const departureSeen = () => { try { return sessionStorage.getItem(SEEN) === '1'; } catch { return false; } };
  // themes.js (loaded after this file) answers for Light animations too; it is in place before any click.
  const reduce = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || !!window.PIPlannerMotion?.light();
  const root = document.documentElement;
  let navigating = false;

  // Decide before first paint whether this page arrives mid-transition (script runs in <head>).
  let arrival = null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(ARRIVAL) || 'null');
    sessionStorage.removeItem(ARRIVAL);
    if (saved && Date.now() - saved.at < 15000 && !reduce()) { arrival = saved; root.classList.add('sp-arriving', 'sp-no-fade'); }
  } catch {}

  const TRAIN = `<svg class="sp-depart-train" viewBox="0 0 240 64" aria-hidden="true" focusable="false">
    <path class="sp-depart-body" d="M6 44V24a10 10 0 0 1 10-10h150c26 0 48 12 64 28v2z"/>
    <path class="sp-depart-stripe" d="M6 34h216"/>
    <g class="sp-depart-windows"><rect x="22" y="20" width="22" height="8" rx="2"/><rect x="52" y="20" width="22" height="8" rx="2"/><rect x="82" y="20" width="22" height="8" rx="2"/><rect x="112" y="20" width="22" height="8" rx="2"/><rect x="142" y="20" width="22" height="8" rx="2"/><path d="M176 20h16c9 3 16 7 22 12h-38z"/></g>
    <circle class="sp-depart-lamp" cx="226" cy="40" r="2.4"/>
    <g class="sp-depart-wheels"><circle cx="30" cy="48" r="5"/><circle cx="56" cy="48" r="5"/><circle cx="160" cy="48" r="5"/><circle cx="186" cy="48" r="5"/></g>
  </svg>`;

  function scene(label, state) {
    const el = document.createElement('div');
    el.className = `sp-depart ${state}`;
    el.setAttribute('role', 'status');
    el.innerHTML = `<div class="sp-depart-copy"><small>Next station</small><strong>${String(label).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}</strong></div>
      <div class="sp-depart-line"><span class="sp-depart-speed"></span>${TRAIN}</div><div class="sp-depart-rail" aria-hidden="true"></div>`;
    return el;
  }

  function depart(url, label) {
    document.querySelector('.sp-depart')?.remove();
    const el = scene(label, 'is-departing');
    document.body.append(el);
    try { sessionStorage.setItem(ARRIVAL, JSON.stringify({ label, at: Date.now() })); sessionStorage.setItem(SEEN, '1'); } catch {}
    setTimeout(() => window.location.assign(url.href), 820);
  }

  function arrive() {
    if (!arrival) return;
    const el = scene(arrival.label, 'is-arriving');
    document.body.append(el);
    // Hold one frame fully covered, then run the exit.
    const reveal=()=>requestAnimationFrame(() => requestAnimationFrame(() => {
      el.classList.add('is-leaving');
      root.classList.remove('sp-arriving');
      setTimeout(() => el.remove(), 900);
    }));
    if(document.body.hasAttribute('data-wait-for-workspace')&&window.PIPlannerReady)Promise.resolve(window.PIPlannerReady).then(reveal,reveal);
    else reveal();
  }

  function go(target) {
    if (navigating) return;
    const url = new URL(target, window.location.href);
    if (url.origin !== window.location.origin) return;
    navigating = true;
    const label = document.body?.dataset.departLabel;
    if (label && !reduce() && !departureSeen()) return depart(url, label);
    if (reduce() || 'CSSViewTransitionRule' in window) window.location.assign(url.href);
    else {
      root.classList.add('sp-page-leaving');
      setTimeout(() => window.location.assign(url.href), 160);
    }
  }

  document.addEventListener('click', event => {
    const link = event.target.closest?.('a[data-page-transition]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.target || link.hasAttribute('download')) return;
    if (new URL(link.href).origin !== location.origin) return;
    event.preventDefault(); go(link.href);
  });
  window.addEventListener('pageshow', () => {
    navigating = false;
    root.classList.remove('sp-page-leaving');
    document.querySelector('.sp-depart.is-departing')?.remove(); // back/forward cache restores the old page
  });
  // The departure scene replaces the browser's own cross-page fade, which would flicker the train.
  window.addEventListener('pageswap', e => { if (document.querySelector('.sp-depart.is-departing')) e.viewTransition?.skipTransition(); });
  window.addEventListener('pagereveal', e => { if (arrival) e.viewTransition?.skipTransition(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arrive); else arrive();
  window.PIPlannerNavigation = { go };
})();
