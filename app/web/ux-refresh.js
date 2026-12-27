/* UX refresh layer (12 November 2026). Adds, without changing planning data, drafts, permissions or Jira:
   - shadcn-style tooltips for the top bar and the floating table controls (in place of the slow native titles),
   - a Keyboard shortcuts dialog (press ?) and extra actions in the Ctrl+K command menu (modern-ui.js reads them),
   - Copy issue key (hover button next to a key, or Ctrl+C on a focused key) with a toast,
   - offline / back online toasts, a Back to top button and a "Skip to main content" link,
   - the pending-change count in the browser tab title, with a dot on the tab icon,
   - a clearer empty state with "Clear search", and a Current marker on the current sprint's capacity card.
   Styles: ux-refresh.css. Load it last; removing both tags removes everything it adds. */
(() => {
  'use strict';
  if (window.PIPlannerUX || !document.body) return;
  const doc = document, root = doc.documentElement, body = doc.body;
  const MOD = /Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘' : 'Ctrl';
  const lessMotion = () => root.dataset.motion === 'light' || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const editable = el => !!el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
  const shown = el => !!el?.isConnected && el.getClientRects().length > 0;
  const norm = value => String(value ?? '').replace(/\s+/g, ' ').trim();

  // Lucide icon paths (ISC licence), drawn at 24x24.
  const ICON = {
    success: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    error: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    offline: '<path d="M12 20h.01"/><path d="M8.5 16.43a5 5 0 0 1 7 0"/><path d="M5 12.86a10 10 0 0 1 5.17-2.69"/><path d="M19 12.86a10 10 0 0 0-2-1.52"/><path d="M2 8.82a15 15 0 0 1 4.18-2.64"/><path d="M22 8.82a15 15 0 0 0-11.29-3.76"/><path d="m2 2 20 20"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    arrowUp: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    code: '<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>',
    sparkles: '<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96l-6.14 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"/>',
    panel: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
    maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
    keyboard: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10"/>',
    searchX: '<path d="m13.5 8.5-5 5"/><path d="m8.5 8.5 5 5"/><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>'
  };
  const svg = (name, size = 16) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON[name] || ''}</svg>`;
  function make(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function iconButton(className, label, icon, size) {
    const button = make('button', className);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.innerHTML = svg(icon, size);
    return button;
  }
  const kbd = text => make('kbd', 'ux-kbd', text);

  /* ---------- Toasts (Sonner) ---------- */
  const toaster = make('section', 'ux-toaster');
  toaster.setAttribute('aria-label', 'Notifications');
  toaster.setAttribute('aria-live', 'polite');
  function dismiss(item) {
    if (!item?.isConnected || item.classList.contains('is-leaving')) return;
    clearTimeout(item.uxTimer);
    item.uxExpire?.();
    if (lessMotion()) { item.remove(); return; }
    item.classList.add('is-leaving');
    item.addEventListener('animationend', () => item.remove(), { once: true });
    setTimeout(() => item.remove(), 400);
  }
  // action: { label, run } adds a button (Undo) that runs once and closes the toast. onExpire runs when the
  // toast leaves without its action being used (timed out, closed or pushed out by newer toasts).
  function toast(title, { tone = 'success', description = '', duration = 3500, id = '', action = null, onExpire = null } = {}) {
    if (id) toaster.querySelectorAll(`[data-toast-id="${id}"]`).forEach(node => { node.uxExpire?.(); node.remove(); });
    const item = make('div', 'ux-toast');
    item.dataset.tone = tone;
    if (id) item.dataset.toastId = id;
    if (tone === 'warning' || tone === 'error') item.setAttribute('role', 'alert');
    const icon = make('span', 'ux-toast-icon');
    icon.innerHTML = svg(id === 'ux-offline' ? 'offline' : tone, 18);
    const text = make('div', 'ux-toast-text');
    text.append(make('strong', '', title));
    if (description) text.append(make('span', '', description));
    const close = iconButton('ux-toast-close', 'Dismiss notification', 'x', 14);
    let settled = false;
    item.uxExpire = () => { if (settled) return; settled = true; try { onExpire?.(); } catch (error) { console.error(error); } };
    close.addEventListener('click', () => dismiss(item));
    item.append(icon, text);
    if (action?.label && typeof action.run === 'function') {
      const button = make('button', 'ux-toast-action', action.label);
      button.type = 'button';
      button.addEventListener('click', () => {
        if (settled) return;
        settled = true;
        dismiss(item);
        try { action.run(); } catch (error) { console.error(error); }
      });
      item.append(button);
      item.classList.add('has-action');
    }
    item.append(close);
    toaster.append(item);
    while (toaster.children.length > 3) { toaster.firstElementChild.uxExpire?.(); toaster.firstElementChild.remove(); }
    // Timed toasts wait while pointed at or focused, like Planning's own notices.
    const start = () => { clearTimeout(item.uxTimer); if (Number.isFinite(duration)) item.uxTimer = setTimeout(() => dismiss(item), duration); };
    const pause = () => clearTimeout(item.uxTimer);
    item.addEventListener('pointerenter', pause);
    item.addEventListener('pointerleave', start);
    item.addEventListener('focusin', pause);
    item.addEventListener('focusout', start);
    start();
    return item;
  }

  /* ---------- Tooltips (shadcn Tooltip, below the control) ----------
     The rail keeps its own tooltips (layout-controls.js). A control's title moves aside while ours shows,
     so the browser's native tooltip doesn't appear on top, and comes back when ours hides. */
  const tip = make('div', 'ux-tip');
  tip.id = 'ux-tip';
  tip.setAttribute('role', 'tooltip');
  const TIP_TARGETS = '.workspace > header :is(button, summary, a, .current-sprint-chip), .story-floating-actions button, .ux-totop, .ux-copy-key';
  const NO_TIP = 'details > :not(summary), .tb-menu, .sp-stage-menu, .tb-jira-controls';
  let tipFor = null, tipTimer = 0, tipHiddenAt = 0;
  function tipText(el) {
    const text = el.dataset.uxTitle ?? el.getAttribute('title') ?? el.getAttribute('aria-label') ?? '';
    // Nothing to add when it would only repeat the visible label.
    return norm(text).toLowerCase() === norm(el.textContent).toLowerCase() ? '' : String(text);
  }
  function tipTarget(node) {
    const el = node?.closest?.(TIP_TARGETS);
    if (!el || el.closest(NO_TIP) || el.matches('[aria-expanded="true"], details[open] > summary')) return null;
    return el;
  }
  function placeTip(el) {
    const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    const side = r.bottom + 8 + h <= innerHeight - 8 || r.top - 8 - h < 8 ? 'bottom' : 'top';
    const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8));
    tip.dataset.side = side;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(side === 'bottom' ? r.bottom + 8 : r.top - 8 - h)}px`;
    tip.style.setProperty('--ux-tip-arrow', `${Math.round(Math.max(10, Math.min(w - 10, r.left + r.width / 2 - left)))}px`);
  }
  function showTip(el) {
    const lines = tipText(el).split('\n').map(norm).filter(Boolean).slice(0, 4);
    if (!lines.length || !shown(el) || tipFor !== el) return;
    tip.replaceChildren(...lines.map(line => make('span', 'ux-tip-line', line)));
    if (el.dataset.uxShortcut) tip.firstChild.append(kbd(el.dataset.uxShortcut));
    placeTip(el);
    el.setAttribute('aria-describedby', tip.id);
    tip.classList.add('is-on');
  }
  function hideTip() {
    clearTimeout(tipTimer);
    if (tip.classList.contains('is-on')) tipHiddenAt = performance.now();
    tip.classList.remove('is-on');
    const el = tipFor;
    tipFor = null;
    if (!el) return;
    if ('uxTitle' in el.dataset) {
      // The app may have set a fresh title meanwhile (Refresh does); keep that one.
      if (!el.hasAttribute('title') && el.dataset.uxTitle) el.setAttribute('title', el.dataset.uxTitle);
      delete el.dataset.uxTitle;
    }
    if ('uxDescribedby' in el.dataset) {
      const before = el.dataset.uxDescribedby;
      if (before) el.setAttribute('aria-describedby', before); else el.removeAttribute('aria-describedby');
      delete el.dataset.uxDescribedby;
    }
  }
  function queueTip(el, delay) {
    hideTip();
    if (!tipText(el)) return;
    tipFor = el;
    if (el.hasAttribute('title')) { el.dataset.uxTitle = el.getAttribute('title'); el.removeAttribute('title'); }
    el.dataset.uxDescribedby = el.getAttribute('aria-describedby') || '';
    if (delay) tipTimer = setTimeout(() => showTip(el), delay); else showTip(el);
  }
  doc.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const el = tipTarget(event.target);
    if (el === tipFor) return;
    if (!el) { if (tipFor) hideTip(); return; }
    // Moving straight from one control to the next skips the delay (Radix skipDelayDuration).
    queueTip(el, tip.classList.contains('is-on') || performance.now() - tipHiddenAt < 300 ? 0 : 450);
  });
  doc.addEventListener('pointerout', event => { if (!event.relatedTarget && tipFor) hideTip(); });
  doc.addEventListener('focusin', event => {
    const el = tipTarget(event.target);
    if (el && el !== tipFor && el.matches(':focus-visible')) queueTip(el, 0);
    else if (!el && tipFor) hideTip();
  });
  doc.addEventListener('pointerdown', () => { if (tipFor) hideTip(); }, true);
  doc.addEventListener('keydown', event => { if (tipFor && event.key !== 'Tab' && event.key !== 'Shift') hideTip(); }, true);
  doc.addEventListener('scroll', () => { if (tipFor) hideTip(); }, { capture: true, passive: true });
  window.addEventListener('blur', () => { if (tipFor) hideTip(); });
  window.addEventListener('resize', () => { if (tipFor) hideTip(); });

  /* ---------- Hover pill & copy issue key ---------- */
  const KEY_LINK = ':is(table.stories, table.story-hierarchy-table) a.issue-link';
  const keyHover = make('div', 'ux-key-hover');
  keyHover.setAttribute('role', 'tooltip');
  const keyHoverCode = make('span', 'ux-key-hover-code');
  keyHoverCode.dir = 'ltr';
  const keyHoverSep = make('span', 'ux-key-hover-sep');
  keyHoverSep.setAttribute('aria-hidden', 'true');
  const copyButton = iconButton('ux-copy-key', 'Copy issue key', 'copy', 13);
  copyButton.tabIndex = -1; // keyboard users press Ctrl+C on the focused key instead
  keyHover.append(keyHoverCode, keyHoverSep, copyButton);
  let copyFor = null, copyHideTimer = 0, copyDoneTimer = 0;
  const keyOf = link => {
    if (!link) return '';
    if (link.dataset.issueKey) return link.dataset.issueKey;
    const fromHref = /\/browse\/([A-Z][A-Z0-9_]*-\d+)/i.exec(link.href || '');
    if (fromHref) return fromHref[1];
    return (norm(link.textContent).match(/^[A-Z][A-Z0-9_]*-\d+$/i) || [''])[0];
  };
  async function copyText(text) {
    try {
      if (window.isSecureContext && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* fall back below */ }
    const focused = doc.activeElement, area = make('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    body.append(area);
    area.select();
    let ok = false;
    try { ok = doc.execCommand('copy'); } catch { ok = false; }
    area.remove();
    focused?.focus?.({ preventScroll: true });
    return ok;
  }
  async function copyKey(key) {
    if (!key) return false;
    const ok = await copyText(key);
    if (ok) toast(`Copied ${key}`, { tone: 'success', duration: 2200, id: 'ux-copy' });
    else toast('Could not copy', { tone: 'error', duration: 4000, id: 'ux-copy', description: `Select the key and copy it yourself: ${key}` });
    return ok;
  }
  function restoreKeyTitle(el) {
    if (el && 'uxKeyTitle' in el.dataset) {
      if (!el.hasAttribute('title') && el.dataset.uxKeyTitle) el.setAttribute('title', el.dataset.uxKeyTitle);
      delete el.dataset.uxKeyTitle;
    }
  }
  function showCopy(link) {
    clearTimeout(copyHideTimer);
    const key = keyOf(link);
    if (!key || link.closest('.dependency-ghosts')) return;
    if (copyFor && copyFor !== link) restoreKeyTitle(copyFor);
    copyFor = link;
    const numbered = link.classList.contains('is-row-index');
    keyHover.classList.toggle('is-copy-only', !numbered);
    keyHoverCode.textContent = key;
    copyButton.setAttribute('aria-label', `Copy ${key}`);
    if (!copyButton.classList.contains('is-done')) copyButton.innerHTML = svg('copy', 13);
    if (numbered && link.hasAttribute('title')) {
      link.dataset.uxKeyTitle = link.getAttribute('title');
      link.removeAttribute('title');
    }
    const r = link.getBoundingClientRect();
    keyHover.classList.add('is-on');
    if (numbered) {
      const w = keyHover.offsetWidth, h = keyHover.offsetHeight;
      const above = r.top - h - 6 >= 8;
      const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8));
      keyHover.dataset.side = above ? 'top' : 'bottom';
      keyHover.style.left = `${Math.round(left)}px`;
      keyHover.style.top = `${Math.round(above ? r.top - h - 6 : r.bottom + 6)}px`;
      keyHover.style.setProperty('--ux-key-arrow', `${Math.round(Math.max(10, Math.min(w - 10, r.left + r.width / 2 - left)))}px`);
    } else {
      delete keyHover.dataset.side;
      keyHover.style.left = `${Math.round(Math.min(r.right + 4, innerWidth - 30))}px`;
      keyHover.style.top = `${Math.round(r.top + r.height / 2 - 11)}px`;
    }
  }
  function hideCopy() {
    clearTimeout(copyHideTimer);
    if (copyFor) restoreKeyTitle(copyFor);
    copyFor = null;
    keyHover.classList.remove('is-on');
  }
  doc.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const link = event.target.closest?.(KEY_LINK);
    if (link) { if (link !== copyFor || !keyHover.classList.contains('is-on')) showCopy(link); else clearTimeout(copyHideTimer); return; }
    if (event.target.closest?.('.ux-key-hover')) { clearTimeout(copyHideTimer); return; }
    if (copyFor) { clearTimeout(copyHideTimer); copyHideTimer = setTimeout(hideCopy, 220); }
  });
  doc.addEventListener('focusin', event => {
    const link = event.target.closest?.(KEY_LINK);
    if (link && link.classList.contains('is-row-index') && link.matches(':focus-visible')) showCopy(link);
    else if (copyFor && !event.target.closest?.('.ux-key-hover')) hideCopy();
  });
  doc.addEventListener('pointerdown', event => { if (copyFor && !event.target.closest?.('.ux-key-hover')) hideCopy(); }, true);
  doc.addEventListener('scroll', () => { if (copyFor) hideCopy(); }, { capture: true, passive: true });
  window.addEventListener('blur', () => { if (copyFor) hideCopy(); });
  window.addEventListener('resize', () => { if (copyFor) hideCopy(); });
  copyButton.addEventListener('click', async event => {
    event.preventDefault(); event.stopPropagation();
    const ok = await copyKey(keyOf(copyFor));
    if (!ok) return;
    clearTimeout(copyDoneTimer);
    copyButton.classList.add('is-done');
    copyButton.innerHTML = svg('check', 13);
    copyDoneTimer = setTimeout(() => { copyButton.classList.remove('is-done'); copyButton.innerHTML = svg('copy', 13); }, 1400);
  });
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape' && copyFor) { hideCopy(); return; }
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== 'c' && event.code !== 'KeyC') return;
    const link = doc.activeElement?.closest?.(KEY_LINK);
    if (!link || norm(window.getSelection?.())) return; // a real text selection copies as usual
    const key = keyOf(link);
    if (!key) return;
    event.preventDefault();
    copyKey(key);
  });

  /* ---------- Offline / back online ---------- */
  const offline = () => toast('You are offline', {
    tone: 'warning', id: 'ux-offline', duration: Infinity,
    description: 'Jira refresh and Apply will not work until the connection returns.'
  });
  window.addEventListener('offline', offline);
  window.addEventListener('online', () => {
    toaster.querySelectorAll('[data-toast-id="ux-offline"]').forEach(dismiss);
    toast('Back online', { tone: 'success', duration: 2500, id: 'ux-online' });
  });

  /* ---------- Back to top (the page, or the long table/panel that was scrolled) ---------- */
  const topButton = iconButton('ux-totop', 'Back to top', 'arrowUp', 16);
  const NOT_A_PAGE = '.rail, dialog, .sp-stage-menu, .tb-menu, .mui-cmdk, .column-panel, .col-filter-panel, .pending-review-panel, .field-editor, .ux-toaster';
  let lastScroller = null;
  const scroller = () => lastScroller && lastScroller.isConnected && lastScroller.scrollTop > 480 ? lastScroller : null;
  function toTop() {
    const target = scroller() || doc.scrollingElement;
    const keyboard = topButton.matches(':focus-visible');
    target.scrollTo({ top: 0, behavior: lessMotion() ? 'auto' : 'smooth' });
    if (keyboard) focusMain();
  }
  topButton.addEventListener('click', toTop);

  /* ---------- Pinned planning header: a soft edge while rows scroll underneath ---------- */
  function updateStuck() {
    const stack = doc.querySelector('.planning-side-stack');
    if (!stack) return;
    const stuck = doc.scrollingElement.scrollTop > 0 && stack.getBoundingClientRect().top <= 1 && getComputedStyle(stack).position === 'sticky';
    if (stuck !== stack.classList.contains('ux-stuck')) stack.classList.toggle('ux-stuck', stuck);
  }
  let scrollQueued = false;
  doc.addEventListener('scroll', event => {
    const target = event.target === doc ? doc.scrollingElement : event.target;
    if (target instanceof Element && (target === doc.scrollingElement || (target.clientHeight >= 320 && !target.closest(NOT_A_PAGE)))) {
      if (target.scrollTop > 480) lastScroller = target;
      else if (target === lastScroller) lastScroller = null;
    }
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      topButton.classList.toggle('is-on', !!scroller());
      updateStuck();
    });
  }, { capture: true, passive: true });

  /* ---------- Skip link ---------- */
  function focusMain() {
    const main = doc.getElementById('content') || doc.querySelector('main');
    if (!main) return;
    if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
    main.focus({ preventScroll: true });
  }
  const skip = make('a', 'ux-skip', 'Skip to main content');
  skip.href = '#content';
  skip.addEventListener('click', event => {
    event.preventDefault();
    focusMain();
    (doc.getElementById('content') || doc.querySelector('main'))?.scrollIntoView({ block: 'start' });
  });

  /* ---------- Keyboard shortcuts dialog ---------- */
  const modern = () => root.dataset.theme === 'modern';
  // [what it does, [alternative key combinations], shown only when]
  const SHORTCUTS = [
    ['General', [
      ['Open the command menu', [[MOD, 'K']], modern],
      ['Show or hide the sidebar', [[MOD, 'B']]],
      ['Show keyboard shortcuts', [['?']]],
      ['Close a menu, dialog or popup', [['Esc']]],
      ['Leave fullscreen stories', [['Esc'], ['F11']]]
    ]],
    ['Stories', [
      ['Search stories', [['/']]],
      ['Clear the story search', [['Esc']]],
      ['Edit the focused cell or open its stage menu', [['Enter'], ['Space']]],
      ['Save a field edit', [['Enter']]],
      ['New line in a long text field', [['Shift', 'Enter']]],
      ['Copy the focused issue key', [[MOD, 'C']]],
      ['Next or previous story row', [['J'], ['K'], ['↓'], ['↑']]],
      ['Preview the focused story', [['P']]],
      ['Pick a story for bulk actions (Planning)', [['X'], [MOD, 'Click']]],
      ['Pick a range of stories', [['Shift', 'Click'], ['Shift', 'X']]],
      ['Clear the picked stories', [['Esc']]]
    ]],
    ['Menus and pickers', [
      ['Move between options', [['↑'], ['↓']]],
      ['First or last option', [['Home'], ['End']]],
      ['Jump to an option by typing its name', [['A–Z']]],
      ['Choose the highlighted option', [['Enter']]],
      ['Add or remove a team in the team menu', [[MOD, 'Click']]]
    ]]
  ];
  let shortcutsDialog = null, shortcutsReturn = null;
  function buildShortcuts() {
    const dialog = make('dialog', 'ux-shortcuts');
    dialog.setAttribute('aria-labelledby', 'ux-shortcuts-title');
    const head = make('div', 'ux-shortcuts-head');
    const heading = make('div');
    const title = make('h2', '', 'Keyboard shortcuts');
    title.id = 'ux-shortcuts-title';
    heading.append(title, make('p', '', 'Move around PI Planner without the mouse.'));
    const close = iconButton('ux-shortcuts-close', 'Close', 'x', 16);
    close.addEventListener('click', () => dialog.close());
    head.append(heading, close);
    const foot = make('div', 'ux-shortcuts-foot');
    foot.append('Press', kbd('?'), 'on any page to open this list.');
    dialog.append(head, make('div', 'ux-shortcuts-body'), foot);
    // A click on the backdrop lands on the dialog itself.
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => {
      const back = shortcutsReturn;
      shortcutsReturn = null;
      if (back?.isConnected) back.focus({ preventScroll: true });
    });
    body.append(dialog);
    return dialog;
  }
  function openShortcuts() {
    shortcutsDialog = shortcutsDialog || buildShortcuts();
    if (shortcutsDialog.open) return;
    const groups = SHORTCUTS.map(([name, rows]) => {
      const group = make('section', 'ux-shortcuts-group');
      const list = make('dl');
      rows.filter(([, , when]) => !when || when()).forEach(([label, combos]) => {
        const row = make('div', 'ux-shortcuts-row');
        const keys = make('dd');
        combos.forEach((combo, i) => {
          if (i) keys.append(make('span', '', 'or'));
          combo.forEach(part => keys.append(kbd(part)));
        });
        row.append(make('dt', '', label), keys);
        list.append(row);
      });
      group.append(make('h3', '', name), list);
      return group;
    });
    shortcutsDialog.querySelector('.ux-shortcuts-body').replaceChildren(...groups);
    shortcutsReturn = doc.activeElement && doc.activeElement !== body ? doc.activeElement : null;
    hideTip();
    shortcutsDialog.showModal();
    shortcutsDialog.querySelector('.ux-shortcuts-close').focus();
  }
  doc.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if ((event.key === '?' || event.key === '؟') && !editable(event.target) && !doc.querySelector('dialog[open]')) {
      event.preventDefault();
      openShortcuts();
    }
  });

  /* ---------- Command menu actions (Ctrl+K, Modern theme; see modern-ui.js) ---------- */
  const usable = selector => () => { const el = doc.querySelector(selector); return shown(el) && !el.disabled; };
  const press = selector => () => doc.querySelector(selector)?.click();
  const actions = window.PIPlannerCommandActions = window.PIPlannerCommandActions || [];
  actions.push(
    { name: 'Refresh Jira', keywords: 'reload sync update stories', paths: ICON.refresh, available: usable('.tb-jira-refresh'), run: press('.tb-jira-refresh') },
    { name: 'Export to Excel', keywords: 'download xlsx spreadsheet table', paths: ICON.download, available: usable('#excel-export'), run: press('#excel-export') },
    { name: 'Search Jira with JQL', keywords: 'query find issues', paths: ICON.code, available: usable('#jql-search-open'), run: press('#jql-search-open') },
    { name: 'Chat with AI about this page', keywords: 'assistant ask question', paths: ICON.sparkles, available: usable('#ai-open'), run: press('#ai-open') },
    { name: 'Show or hide the sidebar', keywords: 'navigation rail collapse expand', paths: ICON.panel, shortcut: `${MOD} B`, available: () => typeof window.PIPlannerLayout?.toggleSidebar === 'function', run: () => window.PIPlannerLayout.toggleSidebar() },
    { get name() { return doc.getElementById('stories-fullscreen')?.getAttribute('aria-pressed') === 'true' ? 'Exit fullscreen stories' : 'Fullscreen stories'; }, keywords: 'focus maximize table', paths: ICON.maximize, available: usable('#stories-fullscreen'), run: press('#stories-fullscreen') },
    { name: 'Back to top', keywords: 'scroll up start', paths: ICON.arrowUp, available: () => !!scroller(), run: toTop },
    { name: 'Keyboard shortcuts', keywords: 'keys help hotkeys', paths: ICON.keyboard, shortcut: '?', run: openShortcuts }
  );

  /* ---------- Pending changes in the browser tab: "(2) PI Planner" and a dot on the icon ---------- */
  const COUNT = /^\(\d+\)\s+/;
  const iconLink = doc.querySelector('link[rel~="icon"]');
  const iconHref = iconLink?.getAttribute('href') || '';
  let dotHref = '', dotLoading = false, dotWanted = false;
  function pendingCount() {
    const control = [...doc.querySelectorAll('.jira-sync-control[data-pending]')].find(shown);
    return control ? Number(control.dataset.pending) || 0 : 0;
  }
  function syncIcon(on) {
    dotWanted = on;
    if (!iconLink || !iconHref) return;
    const want = on ? dotHref : iconHref;
    if (want && iconLink.getAttribute('href') !== want) iconLink.setAttribute('href', want);
    if (!on || dotHref || dotLoading) return;
    dotLoading = true;
    fetch(iconHref).then(response => response.ok ? response.text() : '').then(text => {
      if (!/viewBox="0 0 32 32"/.test(text) || !/<\/svg>\s*$/.test(text)) return;
      dotHref = 'data:image/svg+xml,' + encodeURIComponent(text.replace(/<\/svg>\s*$/, '<circle cx="25.5" cy="6.5" r="6" fill="#f59e0b" stroke="#fff" stroke-width="2.5"/></svg>'));
      if (dotWanted) iconLink.setAttribute('href', dotHref);
    }).catch(() => {});
  }
  function syncTab() {
    const count = pendingCount();
    const plain = doc.title.replace(COUNT, '');
    const want = count ? `(${count}) ${plain}` : plain;
    if (doc.title !== want) doc.title = want;
    syncIcon(count > 0);
  }

  /* ---------- Empty state (shadcn Empty) and the current sprint card ---------- */
  function decorateEmpty() {
    doc.querySelectorAll(':is(table.stories, table.story-hierarchy-table) td.empty:not([data-ux-empty])').forEach(cell => {
      const text = norm(cell.textContent);
      if (cell.children.length || !text) { cell.dataset.uxEmpty = 'skip'; return; }
      cell.dataset.uxEmpty = '';
      const [, first, rest] = text.match(/^(.+?[.!?])\s+(.+)$/) || [null, text, ''];
      const box = make('div', 'ux-empty');
      box.dataset.noHighlight = ''; // search-highlight.js: don't mark the search term inside "Clear search"
      const media = make('div', 'ux-empty-media');
      media.innerHTML = svg('searchX', 20);
      box.append(media, make('div', 'ux-empty-title', first.replace(/\.$/, '')));
      if (rest) box.append(make('div', 'ux-empty-text', rest));
      const search = doc.getElementById('search'), term = norm(search?.value);
      if (term) {
        const clear = make('button', 'ux-empty-action');
        clear.type = 'button';
        clear.innerHTML = svg('x', 14);
        clear.append(`Clear search “${term.length > 28 ? term.slice(0, 27) + '…' : term}”`);
        clear.addEventListener('click', () => {
          search.value = '';
          search.dispatchEvent(new Event('input', { bubbles: true }));
          search.focus({ preventScroll: true });
        });
        box.append(clear);
      }
      // Say what would bring stories back: clear the column filters, or load stories from Jira.
      const actions = [];
      const filtered = typeof columnFilters !== 'undefined' && columnFilters.size > 0;
      if (filtered && cell.closest('.hierarchy-table[data-hierarchy-editable="true"]')) {
        actions.push(['Clear column filters', 'x', () => { columnFilters.clear(); if (typeof render === 'function') render(); }]);
      }
      const nothingLoaded = !term && !filtered && typeof planningBaseStories === 'function' && !planningBaseStories().length;
      if (nothingLoaded) {
        const connect = doc.getElementById('jira-open'), reload = doc.getElementById('jira-refresh');
        if (typeof jiraInfo !== 'undefined' && !jiraInfo && !window.PIPlannerSandbox && connect) actions.push(['Connect Jira', 'refresh', () => connect.click()]);
        else if (reload && !reload.disabled) actions.push(['Refresh Jira', 'refresh', () => reload.click()]);
      }
      actions.forEach(([label, icon, run]) => {
        const button = make('button', 'ux-empty-action');
        button.type = 'button';
        button.innerHTML = svg(icon, 14);
        button.append(label);
        button.addEventListener('click', run);
        box.append(button);
      });
      cell.replaceChildren(box);
    });
  }
  // Runs straight from the MutationObserver (before paint) as well as in refresh(): a redrawn card gets its
  // highlight in the same frame, without the border fade, so redraws (Suggestion mode sliders) do not blink it.
  const markedCards = new WeakSet();
  function markCurrentSprint() {
    const chip = doc.getElementById('current-sprint-chip');
    const current = chip && !chip.hidden ? norm(chip.querySelector('.sprint-current-code')?.textContent) : '';
    doc.querySelectorAll('.framework-sprint[data-capacity-key]').forEach(card => {
      const on = !!current && card.dataset.capacityKey === current, fresh = !markedCards.has(card);
      markedCards.add(card);
      if (on === card.hasAttribute('data-ux-current')) return;
      if (fresh) card.style.transition = 'none';
      card.toggleAttribute('data-ux-current', on);
      if (fresh) { void card.offsetWidth; card.style.transition = ''; }
    });
  }

  // One pass after the page redraws. setTimeout, not requestAnimationFrame, so the tab title still
  // updates while the tab is in the background.
  let refreshQueued = false;
  function refresh() {
    refreshQueued = false;
    decorateEmpty();
    markCurrentSprint();
    syncTab();
    updateStuck();
    if (tipFor && !tipFor.isConnected) hideTip();
    if (copyFor && !copyFor.isConnected) hideCopy();
  }
  const queueRefresh = () => { if (!refreshQueued) { refreshQueued = true; setTimeout(refresh, 30); } };

  function mount() {
    body.prepend(skip);
    body.append(tip, toaster, topButton, keyHover);
    const watch = new MutationObserver(() => { markCurrentSprint(); queueRefresh(); });
    const content = doc.getElementById('content');
    if (content) watch.observe(content, { childList: true, subtree: true });
    const header = doc.querySelector('.workspace > header');
    if (header) watch.observe(header, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-pending', 'hidden'] });
    const titleEl = doc.querySelector('head > title');
    if (titleEl) new MutationObserver(syncTab).observe(titleEl, { childList: true, characterData: true, subtree: true });
    if (navigator.onLine === false) offline();
    refresh();
  }
  window.PIPlannerUX = { toast, openShortcuts, copyText };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', mount, { once: true }); else mount();
})();
