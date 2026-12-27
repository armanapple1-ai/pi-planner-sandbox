/* Layout only: no API calls, story mutations, or planning rules. */
(() => {
  const body = document.body;
  const collapse = document.querySelector('#rail-toggle');
  const fullscreen = document.querySelector('#stories-fullscreen');
  // Storage names keep the pre-rename "Story Planner" spelling so saved settings survive.
  const rail = document.querySelector('.rail');
  const sideStorageKey = 'story-planner:planning-side-collapsed';
  try { body.classList.toggle('planning-side-collapsed', localStorage.getItem(sideStorageKey) === 'true'); } catch {}
  const sandbox = new URLSearchParams(location.search);
  const sandboxLayout = sandbox.get('sandbox') === '1' || sandbox.get('demo') === '1' || window.PIPlannerConfig?.sandboxOnly !== false;
  const planningLayoutKey = (sandboxLayout ? 'sandbox:' : '') + 'pi-planner-planning-layout';
  const validLayout = value => value === 'sidebar' ? 'sidebar' : 'top';
  let planningLayout = 'top';
  try { planningLayout = validLayout(localStorage.getItem(planningLayoutKey)); } catch {}
  function applyPlanningLayout(value) {
    planningLayout = validLayout(value);
    body.classList.toggle('planning-sidebar-layout', planningLayout === 'sidebar');
    document.querySelectorAll('[data-planning-layout]').forEach(select => { select.value = planningLayout; });
  }
  applyPlanningLayout(planningLayout);
  function mount() {
    const host = document.getElementById('planning-layout-host');
    if (!host || host.querySelector('[data-planning-layout]')) return;
    const label = document.createElement('label');
    label.className = 'site-theme-picker';
    const caption = document.createElement('span');
    caption.textContent = 'People & Capacity';
    const select = document.createElement('select');
    select.dataset.planningLayout = '';
    select.setAttribute('aria-label', 'People and Capacity layout');
    for (const [value, text] of [['top', 'Top bar'], ['sidebar', 'Sidebar (classic)']]) {
      select.append(new Option(text, value));
    }
    select.value = planningLayout;
    label.append(caption, select);
    host.append(label);
    select.addEventListener('change', () => {
      applyPlanningLayout(select.value);
      try { localStorage.setItem(planningLayoutKey, planningLayout); } catch {}
      window.PIPlannerUI?.closeMenu();
      if (typeof renderSideTabs === 'function') renderSideTabs();
      sync();
      window.dispatchEvent(new Event('resize'));
    });
  }
  window.addEventListener('storage', event => {
    // demo.js isolates preferences with an additional sandbox prefix in native storage events.
    if (event.key !== planningLayoutKey && !(sandboxLayout && event.key === 'sandbox:' + planningLayoutKey) && event.key !== null) return;
    let value = event.newValue;
    try { value = localStorage.getItem(planningLayoutKey); } catch {}
    applyPlanningLayout(value);
    if (typeof renderSideTabs === 'function') renderSideTabs();
    sync();
    window.dispatchEvent(new Event('resize'));
  });
  let fallbackFocus = false, suppressed = false;

  /* Navigation sidebar, modelled on the Claude desktop app's sidebar.
     Desktop: open (pushes the workspace) or fully hidden, and the choice is remembered. The toggle stays fixed at the
     top-left in both states. While hidden, hovering the toggle or the left window edge previews the sidebar as a
     floating panel over the page (body.sb-peek); it hides again when the pointer leaves. Clicking the toggle pins it.
     Under 768px: an off-canvas drawer with a backdrop and no hover preview. Ctrl/Cmd+B toggles. */
  const sidebarStateKey = 'pi-planner:sidebar-state';
  const mobileQuery = window.matchMedia('(max-width: 767.98px)');
  let sidebarExpanded = true, mobileOpen = false, peeking = false;
  try { sidebarExpanded = localStorage.getItem(sidebarStateKey) !== 'collapsed'; } catch {}
  const svg = paths => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  const ICONS = { // lucide: panel-left, x, maximize, minimize
    close: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    panel: svg('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>'),
    maximize: svg('<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>'),
    minimize: svg('<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>')
  };
  const shortcutLabel = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘B' : 'Ctrl+B';
  const isMobile = () => mobileQuery.matches;
  const sidebarOpen = () => isMobile() ? mobileOpen : sidebarExpanded;
  body.classList.remove('rail-collapsed', 'rail-autohide', 'rail-peeked');
  body.classList.add('sb-on');
  const railHandle = document.createElement('button');
  railHandle.type = 'button'; railHandle.className = 'sb-rail'; railHandle.tabIndex = -1;
  railHandle.setAttribute('aria-label', 'Toggle sidebar. Drag to resize.');
  const backdrop = document.createElement('div');
  backdrop.className = 'sb-backdrop'; backdrop.setAttribute('aria-hidden', 'true');
  const tip = document.createElement('div');
  tip.className = 'sb-tip'; tip.id = 'sb-tip'; tip.setAttribute('role', 'tooltip');
  body.append(railHandle, backdrop, tip);

  const canPeek = () => !isMobile() && !sidebarExpanded && !body.classList.contains('stories-focus')
    && !document.documentElement.classList?.contains('planner-starting');
  function applySidebar() {
    const mobile = isMobile();
    if (!canPeek()) { peeking = false; clearTimeout(peekTimer); }
    body.classList.toggle('sb-mobile', mobile);
    body.classList.toggle('sb-mobile-open', mobile && mobileOpen);
    body.classList.toggle('sb-expanded', !mobile && sidebarExpanded);
    body.classList.toggle('sb-collapsed', !mobile && !sidebarExpanded);
    body.classList.toggle('sb-peek', peeking);
    if (rail) rail.dataset.state = sidebarOpen() ? 'expanded' : peeking ? 'peek' : 'collapsed';
    applyDrawerModal(mobile && mobileOpen);
    railHandle.title = sidebarOpen() ? 'Drag to resize · Click to hide (' + shortcutLabel + ')' : 'Click to show (' + shortcutLabel + ')';
  }
  /* Smooth open/close. Animating the workspace's margin would re-lay out the whole story table on every frame,
     so the workspace (and the header's room for the toggle) moves with compositor transforms instead, and the
     table takes its final width before the slide begins in either direction.
     Both directions apply the final layout first and hold everything where it was on screen for a few frames,
     while tables refit (the reflow itself, their ResizeObservers and scheduled redraws); then the sidebar and the
     workspace slide together from rest, so the expensive frame never eats into the motion. Everything is held and
     moved by the same paused-then-played animations, so all parts start in one frame:
     - the pinned table header (planner-polish.js) sits outside the workspace and rides with it;
     - fixed-position parts inside the workspace (the dependency layer dock, an open pending-review panel) would
       otherwise be carried off by its transform, so each keeps its own path from where it was to where it rests.
     Tables re-measure (the resize event) after the motion. */
  const workspace = document.querySelector('.workspace');
  const SLIDE_MS = 200, SLIDE_EASE = 'cubic-bezier(.2, 0, 0, 1)', SETTLE_FRAMES = 3;
  let slide = null;
  const canSlide = () => !!workspace?.animate && body.classList.contains('sb-animate') && !body.classList.contains('sb-resizing')
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const pageHeader = () => workspace?.querySelector(':scope > header') || null;
  const padLeft = el => el ? parseFloat(getComputedStyle(el).paddingLeft) || 0 : 0;
  const box = el => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top }; };
  // Fixed-position elements on screen inside the workspace. Tables are skipped: none of them holds fixed UI, and
  // walking every cell of a long table would slow the toggle down.
  function fixedParts() {
    const found = [];
    const walker = document.createTreeWalker(workspace, NodeFilter.SHOW_ELEMENT, { acceptNode(el) {
      if (el.tagName === 'TABLE') return NodeFilter.FILTER_REJECT;
      const style = getComputedStyle(el);
      if (style.display === 'none') return NodeFilter.FILTER_REJECT;
      if (style.position === 'fixed') { if (el.getClientRects().length) found.push(el); return NodeFilter.FILTER_REJECT; }
      return NodeFilter.FILTER_SKIP;
    } });
    while (walker.nextNode());
    return found;
  }
  // The workspace's current slide offset; planner-polish.js subtracts it to place the pinned header.
  function slideOffset() {
    if (!slide || !workspace) return 0;
    const transform = getComputedStyle(workspace).transform;
    return transform && transform !== 'none' ? new DOMMatrixReadOnly(transform).m41 : 0;
  }
  function finishSlide() {
    if (!slide) return;
    const current = slide; slide = null;
    cancelAnimationFrame(current.raf);
    current.stop?.();
    body.classList.remove('sb-opening', 'sb-closing', 'sb-sliding');
    current.anims.forEach(anim => anim.cancel());
    current.parts?.forEach(part => part.anim?.cancel());
    window.dispatchEvent(new Event('resize'));
  }
  /* The open narrow-screen drawer is modal: the page behind is inert (no Tab, clicks or screen reader into it)
     and does not scroll (sidebar.css). Closing it puts focus back on the toggle, never on a hidden item. */
  let drawerModal = false;
  function applyDrawerModal(on) {
    if (on === drawerModal) return;
    drawerModal = on;
    if (workspace) workspace.inert = on;
    if (!rail) return;
    if (on) { rail.setAttribute('role', 'dialog'); rail.setAttribute('aria-modal', 'true'); rail.setAttribute('aria-label', 'Navigation'); }
    else { rail.removeAttribute('role'); rail.removeAttribute('aria-modal'); rail.removeAttribute('aria-label'); }
  }
  const drawerFocusables = () => rail ? [...rail.querySelectorAll('a[href], button:not([disabled]), input, select, [tabindex]:not([tabindex="-1"])')]
    .filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden') : [];
  function setSidebar(open) {
    if (isMobile()) {
      const hadFocus = !open && !!rail?.contains(document.activeElement) && document.activeElement !== collapse;
      mobileOpen = open; applySidebar(); hideTip(); sync();
      if (hadFocus) collapse.focus({ preventScroll: true });
      return;
    }
    const animate = open !== sidebarExpanded && canSlide();
    finishSlide();
    const fromPeek = peeking; // the hover preview already shows the sidebar: pinning it moves only the workspace
    sidebarExpanded = open;
    try { localStorage.setItem(sidebarStateKey, open ? 'expanded' : 'collapsed'); } catch {}
    if (!animate) { applySidebar(); hideTip(); sync(); window.dispatchEvent(new Event('resize')); return; }
    const width = rail ? rail.getBoundingClientRect().width : 0, header = pageHeader(), padBefore = padLeft(header);
    const parts = fixedParts().map(el => ({ el, was: box(el) }));
    const current = slide = { anims: [], raf: 0, parts };
    body.classList.add('sb-sliding');
    body.classList.toggle('sb-opening', open && !fromPeek); // the sidebar waits off screen until the slide starts
    body.classList.toggle('sb-closing', !open); // the sidebar waits on screen until the slide starts
    applySidebar(); hideTip(); sync();
    window.PIPlannerHierarchyColumns?.relayoutNow?.(); // tables take their final width in this same layout
    // The final layout, measured once (this is the expensive reflow).
    const headerShift = padBefore - padLeft(header); // the header's new room for the toggle, shown as a slide
    // Where each fixed part rests after the slide, held by the window again (sb-sliding's will-change, like a
    // transform, would make the workspace hold it).
    if (parts.length) {
      workspace.style.setProperty('will-change', 'auto');
      for (const part of parts) part.rest = box(part.el);
      workspace.style.removeProperty('will-change');
    }
    const from = open ? -width : width, to = 0;
    // Keep the dock pinned between releasing the paused animations and their first shared frame.
    const timing = { duration: SLIDE_MS, easing: SLIDE_EASE, fill: 'both' };
    const hold = (el, keyframes, options = {}) => { const anim = el.animate(keyframes, { ...timing, ...options }); anim.pause(); anim.currentTime = 0; current.anims.push(anim); return anim; };
    const ride = el => hold(el, [{ transform: 'translateX(' + from + 'px)' }, { transform: 'translateX(' + to + 'px)' }]);
    const main = ride(workspace);
    if (header && headerShift) hold(header, [{ transform: 'translateX(' + headerShift + 'px)' }, { transform: 'none' }]);
    document.querySelectorAll('.story-floating-header').forEach(ride);
    // Each fixed part follows its own path, from where it was to where it rests, against the workspace's slide.
    // Placed again whenever the workspace changes size (tables refit while the slide is held) or the page scrolls,
    // since the transformed workspace, not the window, now holds them.
    const place = () => {
      const offset = slideOffset();
      for (const part of parts) {
        part.anim?.cancel();
        const now = box(part.el), at = { x: now.x + from - offset, y: now.y }; // where the workspace puts it at the start
        part.anim = part.el.animate([{ translate: (part.was.x - at.x) + 'px ' + (part.was.y - at.y) + 'px' },
          { translate: (part.rest.x - at.x + from - to) + 'px ' + (part.rest.y - at.y) + 'px' }], { ...timing, composite: 'add' });
        if (main.playState === 'paused') part.anim.pause();
        part.anim.currentTime = main.currentTime || 0;
      }
    };
    if (parts.length) {
      place();
      const resized = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (slide === current) place(); }) : null;
      resized?.observe(workspace);
      const scrolled = () => { if (slide === current) place(); };
      window.addEventListener('scroll', scrolled, { passive: true });
      current.stop = () => { resized?.disconnect(); window.removeEventListener('scroll', scrolled); };
    }
    window.PIPlannerPolish?.refresh(); // the pinned header takes the table's new place in the next frame
    main.onfinish = () => { if (slide === current) finishSlide(); };
    let frames = SETTLE_FRAMES;
    const start = () => {
      if (slide !== current) return;
      if (--frames > 0) { current.raf = requestAnimationFrame(start); return; }
      body.classList.remove('sb-opening', 'sb-closing'); // the sidebar's own slide starts in this same frame
      current.anims.forEach(anim => anim.play());
      parts.forEach(part => part.anim?.play());
    };
    current.raf = requestAnimationFrame(start);
  }
  const toggleSidebar = () => setSidebar(!sidebarOpen());

  // Hover preview. The toggle opens it at once, the left edge after a short pause (so a pointer passing by does not
  // flash it); it closes 300ms after the pointer leaves the panel, unless keyboard focus is inside the panel.
  let peekTimer = 0, peekBlocked = false, hoverInside = false;
  const inPanel = el => !!el?.closest?.('.rail, .sb-rail');
  const focusInPanel = () => !!(rail && document.activeElement && rail.contains(document.activeElement) && !document.activeElement.closest?.('.rail-tools'));
  function peekSidebar(open) {
    clearTimeout(peekTimer);
    open = !!open && canPeek();
    if (open === peeking) return;
    peeking = open;
    applySidebar();
  }
  const schedulePeek = (open, delay) => { clearTimeout(peekTimer); peekTimer = setTimeout(() => peekSidebar(open), delay); };
  const hideSoon = () => { if (peeking && !hoverInside && !focusInPanel()) schedulePeek(false, 300); };

  // Tooltips for the toggle and fullscreen buttons: dark, below the button, with the shortcut as a key chip.
  const tipTargets = '.rail .rail-tools button';
  let tipFor = null, tipTimer = 0, tipHiddenAt = 0;
  function stashTitle(el) { if (el.title) { el.dataset.sbTitle = el.title; el.removeAttribute('title'); } }
  function showTip(el) {
    const text = el.getAttribute('aria-label') || el.dataset.sbTitle || '';
    if (!text || !el.isConnected) return;
    tip.textContent = text;
    if (el === collapse) { const k = document.createElement('kbd'); k.textContent = shortcutLabel; tip.append(k); }
    const r = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, r.left + r.width / 2 - tip.offsetWidth / 2));
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(r.bottom + 6) + 'px';
    el.setAttribute('aria-describedby', tip.id);
    tip.classList.add('is-on');
  }
  function hideTip() {
    clearTimeout(tipTimer);
    if (tip.classList.contains('is-on')) tipHiddenAt = performance.now();
    tip.classList.remove('is-on');
    if (!tipFor) return;
    if (tipFor.dataset.sbTitle) { tipFor.title = tipFor.dataset.sbTitle; delete tipFor.dataset.sbTitle; }
    tipFor.removeAttribute('aria-describedby');
    tipFor = null;
  }
  function queueTip(el, delay) {
    hideTip();
    tipFor = el; stashTitle(el); // no native tooltip on top of ours
    if (delay) tipTimer = setTimeout(() => { if (tipFor === el) showTip(el); }, delay);
    else showTip(el);
  }
  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const target = event.target;
    const tipEl = target.closest?.(tipTargets) || null;
    if (tipEl !== tipFor) {
      if (!tipEl) hideTip();
      // Moving straight from one button to the next skips the delay, like Radix's skipDelayDuration.
      else queueTip(tipEl, tip.classList.contains('is-on') || performance.now() - tipHiddenAt < 300 ? 0 : 400);
    }
    if (railDrag) return;
    hoverInside = inPanel(target);
    const trigger = target.closest?.('#rail-toggle, .sb-rail');
    if (!trigger) peekBlocked = false; // a click that hid the sidebar blocks the preview until the pointer leaves
    if (peeking) { if (hoverInside) clearTimeout(peekTimer); else hideSoon(); }
    else if (trigger && !peekBlocked && canPeek()) schedulePeek(true, trigger === collapse ? 0 : 100);
    else clearTimeout(peekTimer);
  });
  document.addEventListener('pointerout', event => {
    if (event.relatedTarget || event.pointerType === 'touch') return; // the pointer left the window
    hoverInside = false; peekBlocked = false;
    if (peeking) hideSoon(); else clearTimeout(peekTimer);
  });
  document.addEventListener('focusin', event => {
    const el = event.target.closest?.(tipTargets);
    if (el && el.matches(':focus-visible')) queueTip(el, 0);
    else if (tipFor && el !== tipFor) hideTip();
    // Tabbing into the hidden sidebar shows it, so keyboard focus is never on something invisible.
    if (rail?.contains(event.target) && !event.target.closest?.('.rail-tools') && event.target.matches?.(':focus-visible') && canPeek()) peekSidebar(true);
  });
  document.addEventListener('focusout', event => {
    if (peeking && !(rail?.contains(event.relatedTarget) && !event.relatedTarget.closest?.('.rail-tools')) && !hoverInside) schedulePeek(false, 300);
  });
  document.addEventListener('pointerdown', () => hideTip(), true);
  window.addEventListener('blur', () => hideTip());

  applySidebar();
  // Transitions start after the first paint, so a reload does not animate.
  requestAnimationFrame(() => requestAnimationFrame(() => body.classList.add('sb-animate')));
  // Drag the edge handle to set the sidebar width (remembered per browser); a plain click still toggles it.
  // Dragging an open sidebar to the far left hides it; dragging the hidden sidebar's edge out shows it.
  const sidebarWidthKey = 'pi-planner:sidebar-width', SB_MIN = 180, SB_MAX = 480, SB_COLLAPSE_AT = 120;
  const clampWidth = w => Math.round(Math.min(SB_MAX, Math.max(SB_MIN, w)));
  const setSidebarWidth = w => body.style.setProperty('--sb-w', clampWidth(w) + 'px');
  try { const saved = Number(localStorage.getItem(sidebarWidthKey)); if (saved) setSidebarWidth(saved); } catch {}
  let railDrag = null, railDragged = false;
  railHandle.addEventListener('pointerdown', e => {
    if (e.button !== 0 || isMobile()) return;
    railDrag = { x: e.clientX, id: e.pointerId }; railDragged = false;
    railHandle.setPointerCapture?.(e.pointerId);
  });
  railHandle.addEventListener('pointermove', e => {
    if (!railDrag || e.pointerId !== railDrag.id) return;
    if (!railDragged) {
      if (Math.abs(e.clientX - railDrag.x) < 4) return;
      railDragged = true; hideTip();
      body.classList.add('sb-resizing'); body.classList.remove('sb-animate');
    }
    const wantOpen = e.clientX >= SB_COLLAPSE_AT;
    if (wantOpen !== sidebarExpanded) { setSidebar(wantOpen); if (!wantOpen) peekBlocked = true; }
    if (wantOpen) setSidebarWidth(e.clientX);
  });
  const endRailDrag = e => {
    if (!railDrag || e.pointerId !== railDrag.id) return;
    railDrag = null;
    if (!railDragged) return;
    body.classList.remove('sb-resizing'); body.classList.add('sb-animate');
    const width = parseInt(body.style.getPropertyValue('--sb-w'), 10);
    if (width) try { localStorage.setItem(sidebarWidthKey, String(width)); } catch {}
    window.dispatchEvent(new Event('resize')); // the story table refits its columns
  };
  railHandle.addEventListener('pointerup', endRailDrag);
  railHandle.addEventListener('pointercancel', endRailDrag);
  railHandle.addEventListener('click', () => {
    if (railDragged) { railDragged = false; return; } // the end of a drag, not a click
    window.PIPlannerUI?.closeMenu();
    const wasOpen = sidebarOpen();
    toggleSidebar();
    if (wasOpen) peekBlocked = true;
  });
  backdrop.addEventListener('click', () => setSidebar(false));
  const onBreakpoint = () => { mobileOpen = false; applySidebar(); hideTip(); sync(); };
  if (mobileQuery.addEventListener) mobileQuery.addEventListener('change', onBreakpoint);
  else mobileQuery.addListener?.(onBreakpoint);
  if (rail) {
    rail.addEventListener('scroll', () => hideTip(), { passive: true });
    rail.addEventListener('click', event => {
      const item = event.target.closest('#nav button,#nav a,.rail > .brand,.rail > .mui-cmdk-trigger');
      if (isMobile() && mobileOpen && event.target.closest('#nav button,#nav a')) setSidebar(false);
      // Choosing something from the preview goes there and puts the sidebar away, as Claude does.
      if (peeking && item) {
        peekSidebar(false); hoverInside = false;
        setTimeout(() => { if (!peeking && focusInPanel()) document.activeElement.blur(); });
      }
    }, true); // capture: the nav re-renders on click
  }

  function browserFullscreen() {
    // Screen-sized mobile viewports are not fullscreen. Use the browser signal.
    return window.matchMedia('(display-mode: fullscreen)').matches;
  }
  function setIcon(button, html) {
    const slot = button.querySelector('.rail-tool-icon');
    if (slot && slot.dataset.icon !== html) { slot.innerHTML = html; slot.dataset.icon = html; }
  }
  function sync() {
    const sideToggle = document.getElementById('planning-side-toggle');
    const sideCollapsed = body.classList.contains('planning-side-collapsed');
    if (sideToggle) {
      sideToggle.setAttribute('aria-expanded', String(!sideCollapsed));
      sideToggle.setAttribute('aria-label', (sideCollapsed ? 'Expand' : 'Collapse') + ' People and Capacity');
      sideToggle.title = sideToggle.getAttribute('aria-label');
    }
    const full = !!document.fullscreenElement || browserFullscreen();
    if (!full && !fallbackFocus) suppressed = false;
    const focused = (full || fallbackFocus) && !suppressed;
    body.classList.toggle('stories-focus', focused && !!document.querySelector('.planning-layout'));
    // Fullscreen stories hides navigation, so an open drawer closes rather than leaving its backdrop over the stories.
    if (focused && mobileOpen) { mobileOpen = false; applySidebar(); }
    if (peeking && !canPeek()) { peeking = false; body.classList.remove('sb-peek'); }
    const open = sidebarOpen();
    collapse.setAttribute('aria-expanded', String(open));
    collapse.setAttribute('aria-label', open ? 'Hide sidebar' : 'Show sidebar');
    const drawerOpen = isMobile() && open;
    if (drawerOpen) collapse.setAttribute('aria-label', 'Close sidebar');
    if (tipFor !== collapse) collapse.title = collapse.getAttribute('aria-label') + ' (' + shortcutLabel + ')';
    setIcon(collapse, drawerOpen ? ICONS.close : ICONS.panel);
    fullscreen.setAttribute('aria-pressed', String(focused));
    fullscreen.setAttribute('aria-label', focused ? 'Exit fullscreen stories' : 'Fullscreen stories');
    if (tipFor !== fullscreen) fullscreen.title = focused ? 'Exit fullscreen stories (Esc or F11)' : 'Fullscreen stories';
    setIcon(fullscreen, focused ? ICONS.minimize : ICONS.maximize);
  }
  collapse.addEventListener('click', () => {
    window.PIPlannerUI?.closeMenu();
    const wasOpen = sidebarOpen();
    toggleSidebar(); // from the preview this pins the sidebar open
    if (wasOpen && !isMobile()) peekBlocked = true;
  });
  document.addEventListener('click', event => {
    if (!event.target.closest?.('#planning-side-toggle')) return;
    body.classList.toggle('planning-side-collapsed');
    try { localStorage.setItem(sideStorageKey, String(body.classList.contains('planning-side-collapsed'))); } catch {}
    sync();
    window.dispatchEvent(new Event('resize'));
  });
  fullscreen.addEventListener('click', async () => {
    if (fullscreen.getAttribute('aria-pressed') === 'true') {
      fallbackFocus = false; suppressed = true;
      if (document.fullscreenElement) {
        try { await document.exitFullscreen(); } catch { /* Restore layout even if browser refuses. */ }
      }
    } else {
      suppressed = false;
      // Reuse the ordinary Planning view, without reloading or saving anything.
      if (view !== 'Planning') { view = 'Planning'; render(); }
      if (!document.fullscreenElement && !browserFullscreen()) {
        try { await document.documentElement.requestFullscreen(); }
        catch { fallbackFocus = true; }
      }
    }
    window.PIPlannerUI?.closeMenu(); sync();
  });
  document.addEventListener('fullscreenchange', () => { fallbackFocus = false; window.PIPlannerUI?.closeMenu(); sync(); });
  window.addEventListener('resize', sync);
  const editable = el => !!el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'b' && !editable(event.target)) {
      event.preventDefault(); window.PIPlannerUI?.closeMenu(); toggleSidebar(); return;
    }
    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey && isMobile() && mobileOpen
      && !document.querySelector('dialog[open]')) {
      const items = drawerFocusables();
      if (items.length) {
        const first = items[0], last = items[items.length - 1], active = document.activeElement;
        const inside = rail.contains(active);
        if (!inside || (event.shiftKey ? active === first : active === last)) {
          event.preventDefault(); (event.shiftKey ? last : first).focus();
        }
      }
    }
    if (event.key === 'Escape' && tip.classList.contains('is-on')) hideTip();
    if (event.key === 'Escape' && peeking && !document.querySelector('dialog[open], .sp-stage-menu, .field-editor, .cell-editor')) {
      const hadFocus = focusInPanel();
      peekSidebar(false); peekBlocked = true;
      if (hadFocus) collapse.focus({ preventScroll: true });
      event.preventDefault(); return;
    }
    if (event.key === 'Escape' && isMobile() && mobileOpen && !document.querySelector('dialog[open], .sp-stage-menu, .field-editor, .cell-editor')) {
      setSidebar(false); collapse.focus({ preventScroll: true }); event.preventDefault(); return;
    }
    if (event.key === 'Escape' && fallbackFocus && !document.querySelector('dialog[open], .sp-stage-menu')) {
      fallbackFocus = false; sync(); fullscreen.focus();
    }
  });
  window.PIPlannerLayout = { sync, mount, toggleSidebar, setSidebar, isSidebarOpen: sidebarOpen, peekSidebar, isSidebarPeeking: () => peeking, slideOffset };
  sync();
})();
