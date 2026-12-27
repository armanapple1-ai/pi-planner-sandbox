(() => {
  'use strict';
  const header = document.querySelector('.workspace > header');
  const actions = document.querySelector('.page-heading .actions');
  if (!header || !actions) return;
  document.body.classList.add('rto-toolbar');

  const svg = (paths, size = 14) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const chevron = svg('<path d="m6 9 6 6 6-6"/>', 13);

  // A trigger button plus a menu panel; opened and closed by the shared handlers below.
  function menuHost(className, triggerHtml) {
    const host = document.createElement('div');
    host.className = 'tb-menu-host ' + className;
    host.innerHTML = `<button type="button" class="tb-trigger" aria-haspopup="true" aria-expanded="false">${triggerHtml}</button><div class="tb-menu" hidden></div>`;
    return host;
  }
  const moveInto = (target, ids) => ids.map(id => document.getElementById(id)).filter(Boolean).forEach(el => target.append(el));

  // Jira: one Refresh button in the header (8 November 2026; it replaced the Jira menu). The original status line,
  // Refresh and Connect controls stay in the page, hidden, so jira.js, access rules and the sandbox keep driving
  // them; this button mirrors the hidden Refresh (enabled state, busy state, tooltip) and clicks it. Refresh starts
  // the Jira sign-in when not connected, and Settings still has Connect.
  const jira = document.createElement('button');
  jira.type = 'button';
  jira.className = 'tb-trigger tb-jira tb-jira-refresh';
  jira.innerHTML = `${svg('<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>', 16)}<span>Refresh</span>`;
  const jiraControls = document.createElement('div');
  jiraControls.className = 'tb-jira-controls';
  jiraControls.hidden = true;
  moveInto(jiraControls, ['jira-refreshed', 'jira-refresh', 'jira-open']);
  header.append(jira, jiraControls);
  jira.addEventListener('click', () => document.getElementById('jira-refresh')?.click());

  // Apply to Jira / Cancel sit in the header, right of the Jira menu (7 November 2026). Planning still
  // renders the control (stage-sync.js binds its buttons by id); each fresh copy moves here with its
  // handlers and replaces the previous one. Other views have no control, so the slot empties.
  const sync = document.createElement('div');
  sync.className = 'tb-sync';
  sync.setAttribute('role', 'group');
  sync.setAttribute('aria-label', 'Pending Jira changes');
  jira.after(sync);
  const content = document.getElementById('content');
  function placeSync() {
    const fresh = content?.querySelector('.batch-panel > .jira-sync-control');
    if (fresh) {
      const pending = fresh.parentElement.querySelector('#pending-review');
      if (pending) {
        pending.classList.add('tb-dropdown', 'pending-review-menu');
        const panel = document.createElement('div');
        panel.className = 'pending-review-panel';
        while (pending.children.length > 1) panel.append(pending.children[1]);
        pending.append(panel);
        fresh.querySelector('.sp-noise-frame').after(pending);
      }
      sync.replaceChildren(fresh);
      positionPendingReview();
    } else if (!content?.querySelector('.batch-panel')) sync.replaceChildren();
  }

  // Review opens over the page, keeping the toolbar and capacity strip stationary.
  function positionPendingReview() {
    const pending = sync.querySelector('#pending-review[open]');
    if (!pending) return;
    const trigger = pending.querySelector('summary').getBoundingClientRect();
    const width = Math.min(900, window.innerWidth - 32);
    pending.style.setProperty('--pending-review-left', `${Math.max(16, Math.min(trigger.right - width, window.innerWidth - width - 16))}px`);
    pending.style.setProperty('--pending-review-top', `${Math.max(trigger.bottom, header.getBoundingClientRect().bottom) + 8}px`);
  }
  document.addEventListener('toggle', event => {
    if (event.target.id === 'pending-review') positionPendingReview();
  }, true);
  window.addEventListener('resize', positionPendingReview);
  window.addEventListener('scroll', positionPendingReview, { capture: true, passive: true });

  // Story view tools in the top bar (7 November 2026): Group, Filters, the story search and the story count.
  // Planning still renders its toolbar in .planning-top, where bind() wires it; render() moves each fresh copy
  // here (placeView) and empties the slot before the next redraw (clearView), so an old copy never shadows the
  // new one while it is wired. Other views leave the slot empty. A focused field inside keeps its focus.
  const view = document.createElement('div');
  view.className = 'tb-view';
  view.setAttribute('role', 'group');
  view.setAttribute('aria-label', 'Story view');
  (document.getElementById('current-sprint-chip') || header.lastElementChild).after(view);
  function placeView() {
    const fresh = content?.querySelector('.planning-top > :is(.group-toolbar, .bug-toolbar)');
    if (fresh) {
      const active = document.activeElement, keep = fresh.contains(active) ? active : null;
      const range = keep && typeof keep.selectionStart === 'number' ? [keep.selectionStart, keep.selectionEnd] : null;
      view.replaceChildren(fresh);
      if (keep && document.activeElement !== keep) {
        keep.focus({ preventScroll: true });
        if (range) try { keep.setSelectionRange(...range); } catch {}
      }
    } else if (!content?.querySelector('.planning-top')) view.replaceChildren();
  }
  window.PIPlannerToolbar = { clearView: () => view.replaceChildren(), placeView, sync: () => { placeSync(); placeView(); fitHeader(); } };

  if (content) new MutationObserver(() => { placeSync(); placeView(); }).observe(content, { childList: true, subtree: true });
  placeSync();
  placeView();

  // The header stays one row whenever its compact form fits; it wraps only when even that overflows.
  // Checked only when the header or one of its items changes size, from a ResizeObserver: those run
  // after layout, so the measurements cost nothing (no forced layout on every page redraw).
  function oneRowWidth() {
    const cs = getComputedStyle(header);
    const items = [...header.children].filter(k => getComputedStyle(k).position !== 'absolute' && k.getBoundingClientRect().width > 0);
    // Items that shrink (the Sprint and Sandbox chips) count at their minimum width.
    const width = items.reduce((sum, k) => {
      const s = getComputedStyle(k), w = k.getBoundingClientRect().width;
      return sum + (parseFloat(s.flexShrink) > 0 ? Math.min(w, parseFloat(s.minWidth) || w) : w);
    }, 0);
    return width + (parseFloat(cs.columnGap) || 0) * Math.max(0, items.length - 1) + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  }
  function fitHeader() {
    if (!header.classList.contains('tb-wrap')) {
      if (header.scrollWidth > header.clientWidth + 1) header.classList.add('tb-wrap');
    } else if (oneRowWidth() <= header.clientWidth) {
      header.classList.remove('tb-wrap');
    }
  }
  if (typeof ResizeObserver === 'function') {
    const sized = new ResizeObserver(fitHeader);
    const watch = () => { sized.observe(header); [...header.children].forEach(k => sized.observe(k)); };
    watch();
    new MutationObserver(watch).observe(header, { childList: true });
  } else {
    window.addEventListener('resize', fitHeader);
    fitHeader();
  }

  // Excel export sits in the header next to Jira (4 November 2026): the page heading row it lived on is now empty.
  const excel = document.getElementById('excel-export');
  if (excel) { excel.classList.add('tb-excel'); excel.innerHTML = `${svg('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>')}<span>Excel</span>`; excel.setAttribute('aria-label', 'Excel export'); header.insertBefore(excel, jira); }

  const stamp = document.getElementById('jira-refreshed');
  function syncJiraStatus() {
    const source = document.getElementById('jira-refresh');
    const loaded = typeof jiraDataTime === 'function' && !!jiraDataTime();
    const busy = !!source && /Refreshing/i.test(source.textContent);
    const status = stamp?.textContent.trim() || '';
    jira.classList.toggle('is-synced', loaded);
    jira.classList.toggle('is-busy', busy);
    jira.setAttribute('aria-busy', String(busy));
    jira.disabled = !source || source.disabled;
    jira.querySelector('span').textContent = busy ? 'Refreshing…' : 'Refresh';
    // A disabled Refresh carries the access rule's reason in its title; otherwise show when Jira was last read.
    const reason = source?.disabled && !busy ? source.title : '';
    jira.title = ['Refresh Jira stories, dependencies and resources for the selected teams and basket', status, reason].filter(Boolean).join('\n');
    jira.setAttribute('aria-label', ['Refresh Jira', status].filter(Boolean).join('. '));
  }
  new MutationObserver(syncJiraStatus).observe(jiraControls, { attributes: true, attributeFilter: ['disabled', 'title', 'hidden'], childList: true, characterData: true, subtree: true });
  syncJiraStatus();

  // Modern uses a separate command menu, so keep its AI and JQL tools in the header.
  const search = header.querySelector(':scope > .search');
  if (search) {
    const syncSearchTools = () => moveInto(
      document.documentElement.dataset.theme === 'modern' ? header : search,
      ['ai-open', 'jql-search-open']
    );
    new MutationObserver(syncSearchTools).observe(document.documentElement, {
      attributes: true, attributeFilter: ['data-theme']
    });
    syncSearchTools();
  }

  // Open/close for the header menus and the toolbar Group and Filters menus (app.js renders them as <details class="tb-dropdown">).
  function closeMenus(except) {
    for (const host of document.querySelectorAll('.tb-menu-host.is-open')) {
      if (host === except) continue;
      host.classList.remove('is-open');
      host.querySelector('.tb-menu').hidden = true;
      host.querySelector('.tb-trigger').setAttribute('aria-expanded', 'false');
    }
    for (const dropdown of document.querySelectorAll('details.tb-dropdown[open]')) if (dropdown !== except) dropdown.open = false;
  }
  document.addEventListener('click', e => {
    const trigger = e.target.closest?.('.tb-menu-host > .tb-trigger');
    if (trigger) {
      const host = trigger.parentElement, open = !host.classList.contains('is-open');
      closeMenus(host);
      host.classList.toggle('is-open', open);
      host.querySelector('.tb-menu').hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      return;
    }
    // A choice inside a menu closes it; clicks inside the Filters menu keep it open while filters are picked.
    if (e.target.closest?.('.tb-menu-host .tb-menu button')) { closeMenus(); return; }
    // The click re-rendered the toolbar (a filter was picked): the new Filters menu keeps app.js's open state.
    if (!e.target.isConnected) {
      closeMenus(document.querySelector('details.tb-filters[open]'));
      return;
    }
    closeMenus(e.target.closest?.('.tb-menu-host, details.tb-dropdown'));
  });
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.key !== 'Escape' || !document.querySelector('.tb-menu-host.is-open, details.tb-dropdown[open]')) return;
    const open = document.querySelector('.tb-menu-host.is-open > .tb-trigger, details.tb-dropdown[open] > summary');
    closeMenus();
    open?.focus();
  });
})();
