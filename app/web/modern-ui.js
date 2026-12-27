/* Modern theme interface layer: grouped sidebar with line icons and a Ctrl+K command menu.
   Loaded by themes.js only for the Modern theme; everything it adds is marked data-mui and removed on switching away. */
(() => {
  'use strict';
  if (window.PIPlannerModernUI) return;
  const NS = 'http://www.w3.org/2000/svg';
  const icons = {
    'Planning': '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
    'AI Agents': '<path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
    'Trending': '<path d="m3 17 6-6 4 4 8-10M15 5h6v6"/>',
    'Sprint': '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18M17 14h-6M13 18H7"/>',
    'Meeting notes': '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    'Basket Planner': '<path d="M3 3v18h18"/><path d="M7 15h3v3H7zM12 10h3v8h-3zM17 6h3v12h-3z"/>',
    'Basket Plan Change': '<path d="M8 3 4 7l4 4M4 7h16M16 21l4-4-4-4M20 17H4"/>',
    'Batch Issue Creator': '<path d="M11 12H3M16 6H3M16 18H3M18 9v6M21 12h-6"/>',
    'CTO Approval': '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
    'Mover': '<path d="M12 2v20M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M5 9l-3 3 3 3M9 5l3-3 3 3"/>',
    'Capacity calculator': '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 12h1m3 0h1m3 0h1M8 16h1m3 0h1m3 0h1"/>',
    'Report': '<path d="M3 3v16a2 2 0 0 0 2 2h16M18 17V9M13 17V5M8 17v-3"/>',
    'Performance': '<path d="m12 14 4-4M3.34 19a10 10 0 1 1 17.32 0"/>',
    'Basket Balance': '<rect x="3" y="3" width="18" height="18" rx="1"/><path d="M12 3v18M12 12h9M3 14h9"/>',
    'Access': '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    'Polls': '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m9 12 2 2 4-4"/>',
    'Suggestions': '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5M9 18h6M10 22h4"/>',
    'Community': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    'Combiner': '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>',
    'Confluence': '<path d="M12 7v14M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
    'Settings': '<path d="M20 7h-9M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
    'Tools': '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
    'search': '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    'arrow': '<path d="M5 12h14M12 5l7 7-7 7"/>'
  };
  const groups = window.PIPlannerLanguage?.groups || [];
  const groupOf = window.PIPlannerLanguage?.groupOf || (() => [1, 50]);
  function icon(name, cls, paths) {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', cls || 'mui-icon'); svg.dataset.mui = '';
    svg.innerHTML = paths || icons[name === 'Confluence' ? 'Tools' : name] || icons.Tools;
    return svg;
  }
  const itemName = el => (el.querySelector('.rail-label')?.textContent || el.getAttribute('aria-label') || el.textContent).replace(/\s+/g, ' ').replace(/^[^\p{L}]+|[^\p{L}.]+$/gu, '').trim();
  const navItems = () => [...document.querySelectorAll('.rail nav, .poll-rail nav')].flatMap(nav => [...nav.children].filter(el => el.matches('a,button')));

  function decorateNav() {
    document.querySelectorAll('.rail nav, .poll-rail nav').forEach(nav => {
      nav.classList.add('mui-nav');
      const used = new Set();
      [...nav.children].filter(el => el.matches('a,button')).forEach(el => {
        const name = itemName(el);
        const id = el.dataset.view || el.dataset.screen || name;
        const [g, i] = groupOf(id);
        used.add(g);
        el.style.order = String(g * 100 + 10 + i);
        el.dataset.muiOrder = '';
        if (!el.querySelector(':scope > .mui-icon')) el.prepend(icon(id));
      });
      groups.forEach(([label], g) => {
        let head = nav.querySelector(`:scope > .mui-nav-label[data-group="${g}"]`);
        if (!used.has(g)) { head?.remove(); return; }
        if (!head) {
          head = document.createElement('div');
          head.className = 'mui-nav-label'; head.dataset.mui = ''; head.dataset.group = String(g);
          head.setAttribute('aria-hidden', 'true'); head.textContent = label;
          nav.append(head);
        }
        head.style.order = String(g * 100);
      });
    });
  }

  // Command menu (shadcn Command): jump to any page or search stories.
  let menu = null, active = 0, entries = [];
  function commands(query) {
    const q = query.trim().toLowerCase();
    const list = navItems().map(el => ({name: itemName(el), icon: el.dataset.view || el.dataset.screen || itemName(el), group: 'Go to', run: () => el.click()}))
      .filter((c, i, all) => c.name && all.findIndex(x => x.name === c.name) === i);
    const search = document.querySelector('#search');
    const extra = [];
    if (search && q) extra.push({name: `Search stories for “${query.trim()}”`, group: 'Stories', icon: 'search', run: () => {
      search.value = query.trim(); search.dispatchEvent(new Event('input', {bubbles: true})); search.focus();
    }});
    const theme = document.querySelector('[data-theme-select]');
    if (!theme) extra.push({name: 'Appearance settings', group: 'Settings', icon: 'Settings', run: () => navItems().find(el => itemName(el) === 'Settings')?.click()});
    // Page actions other scripts offer (ux-refresh.js): {name, keywords, paths, shortcut, available(), run()}.
    const actions = (window.PIPlannerCommandActions || []).filter(a => { try { return !a.available || a.available(); } catch { return false; } })
      .map(a => ({name: a.name, group: 'Actions', paths: a.paths, shortcut: a.shortcut, keywords: a.keywords || '', run: a.run}))
      .filter(c => !q || (c.name + ' ' + c.keywords).toLowerCase().includes(q));
    return list.filter(c => !q || c.name.toLowerCase().includes(q)).concat(actions, extra);
  }
  function render() {
    const input = menu.querySelector('input');
    entries = commands(input.value);
    active = Math.min(active, Math.max(entries.length - 1, 0));
    const listEl = menu.querySelector('.mui-cmdk-list');
    listEl.replaceChildren();
    let lastGroup = '';
    entries.forEach((entry, i) => {
      if (entry.group !== lastGroup) {
        const h = document.createElement('div'); h.className = 'mui-cmdk-group'; h.textContent = entry.group; listEl.append(h); lastGroup = entry.group;
      }
      const row = document.createElement('div');
      row.className = 'mui-cmdk-item'; row.setAttribute('role', 'option'); row.id = 'mui-cmdk-' + i;
      row.setAttribute('aria-selected', String(i === active));
      row.append(icon(entry.icon || entry.name, '', entry.paths), Object.assign(document.createElement('span'), {textContent: entry.name}));
      if (entry.shortcut) row.append(Object.assign(document.createElement('kbd'), {className: 'ux-kbd', textContent: entry.shortcut}));
      row.addEventListener('mousemove', () => { if (active !== i) { active = i; sync(); } });
      row.addEventListener('click', () => choose(i));
      listEl.append(row);
    });
    if (!entries.length) listEl.append(Object.assign(document.createElement('div'), {className: 'mui-cmdk-empty', textContent: 'No results found.'}));
    sync();
  }
  function sync() {
    menu.querySelectorAll('.mui-cmdk-item').forEach((row, i) => row.setAttribute('aria-selected', String(i === active)));
    const current = menu.querySelector('#mui-cmdk-' + active);
    menu.querySelector('input').setAttribute('aria-activedescendant', current ? current.id : '');
    current?.scrollIntoView({block: 'nearest'});
  }
  function choose(i) { const entry = entries[i]; closeMenu(); entry?.run(); }
  function openMenu() {
    if (!menu) {
      menu = document.createElement('div');
      menu.className = 'mui-cmdk-backdrop'; menu.dataset.mui = '';
      menu.innerHTML = '<div class="mui-cmdk" role="dialog" aria-modal="true" aria-label="Command menu"><div class="mui-cmdk-input"></div><div class="mui-cmdk-list" role="listbox"></div><div class="mui-cmdk-foot"><span><kbd>↑</kbd><kbd>↓</kbd> to move</span><span><kbd>Enter</kbd> to open</span><span><kbd>Esc</kbd> to close</span></div></div>';
      const box = menu.querySelector('.mui-cmdk-input');
      const input = document.createElement('input');
      input.setAttribute('aria-label', 'Type a command or search'); input.placeholder = 'Type a command or search…';
      input.setAttribute('role', 'combobox'); input.setAttribute('aria-controls', 'mui-cmdk-list'); input.setAttribute('aria-expanded', 'true');
      menu.querySelector('.mui-cmdk-list').id = 'mui-cmdk-list';
      box.append(icon('search'), input);
      input.addEventListener('input', () => { active = 0; render(); });
      input.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown') { active = Math.min(active + 1, entries.length - 1); sync(); event.preventDefault(); }
        else if (event.key === 'ArrowUp') { active = Math.max(active - 1, 0); sync(); event.preventDefault(); }
        else if (event.key === 'Enter') { choose(active); event.preventDefault(); }
        else if (event.key === 'Escape') { closeMenu(); event.preventDefault(); }
      });
      menu.addEventListener('mousedown', event => { if (event.target === menu) closeMenu(); });
      document.body.append(menu);
    }
    menu.hidden = false; active = 0;
    const input = menu.querySelector('input'); input.value = '';
    render(); input.focus();
  }
  function closeMenu() { if (menu) menu.hidden = true; }
  function onKey(event) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (menu && !menu.hidden) closeMenu(); else openMenu();
    }
  }
  function decorateCommandTrigger() {
    const plannerNav = document.querySelector('.rail:has(#stories-fullscreen) > nav');
    const host = plannerNav?.parentElement || document.querySelector('.workspace > header');
    if (!host || host.querySelector('.mui-cmdk-trigger')) return;
    const trigger = document.createElement('button');
    trigger.type = 'button'; trigger.className = 'mui-cmdk-trigger'; trigger.dataset.mui = '';
    trigger.setAttribute('aria-label', 'Open command menu (Ctrl+K)');
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
    trigger.append(icon('search'), Object.assign(document.createElement('span'), {textContent: 'Search or jump to…'}), Object.assign(document.createElement('kbd'), {textContent: mac ? '⌘K' : 'Ctrl K'}));
    trigger.addEventListener('click', openMenu);
    host.insertBefore(trigger, plannerNav);
  }

  let observer = null, mounted = false, queued = false;
  function refresh() {
    queued = false;
    if (!mounted) return;
    observer?.disconnect();
    decorateNav(); decorateCommandTrigger();
    observe();
  }
  function observe() {
    observer = observer || new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(refresh); } });
    document.querySelectorAll('.rail nav, .poll-rail nav, .workspace > header').forEach(el => observer.observe(el, {childList: true}));
  }
  function mount() {
    if (mounted) return;
    mounted = true;
    document.documentElement.classList.add('mui');
    document.addEventListener('keydown', onKey);
    refresh();
  }
  function unmount() {
    if (!mounted) return;
    mounted = false;
    observer?.disconnect();
    document.documentElement.classList.remove('mui');
    document.removeEventListener('keydown', onKey);
    document.querySelectorAll('[data-mui]').forEach(el => el.remove());
    document.querySelectorAll('[data-mui-order]').forEach(el => { el.style.order = ''; delete el.dataset.muiOrder; });
    document.querySelectorAll('.mui-nav').forEach(el => el.classList.remove('mui-nav'));
    menu = null;
  }
  function syncTheme() { (document.documentElement.dataset.theme === 'modern' ? mount : unmount)(); }
  window.PIPlannerModernUI = {mount, unmount, open: openMenu};
  new MutationObserver(syncTheme).observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', syncTheme, {once: true}); else syncTheme();
})();
