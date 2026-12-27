/* Presentation-only adapters for the supplied Progress / DropdownMenu examples.
 * No React runtime, network requests, storage, or stage calculations.
 * The original select remains the source of options, values and change events.
 */
(() => {
  'use strict';
  let interval, dismissal, progress = 0, activeMenu = null, sequence = 0, pair = null;
  const widgets = new Map();
  const progressHost = () => document.querySelector('#jira-refresh-progress');
  function paintProgress(state = 'loading') {
    const host = progressHost();
    if (!host) return;
    host.hidden = false;
    host.dataset.state = state;
    const result = host.querySelector('.sp-refresh-result');
    if (result) result.textContent = state === 'success' ? '✓ Refreshed successfully' : state === 'error' ? 'Refresh needs attention' : 'Refreshing Jira…';
    const bar = host.querySelector('[role="progressbar"]');
    // Jira supplies no numeric progress. Animation is indeterminate until success.
    bar.removeAttribute('aria-valuenow');
    bar.setAttribute('aria-valuetext', state === 'loading' ? 'Refreshing Jira' : state === 'success' ? 'Jira refresh successful' : 'Jira refresh failed');
    if (state === 'success') bar.setAttribute('aria-valuenow', '100');
    host.querySelector('.sp-progress-fill').style.transform = `translateX(${progress - 100}%)`;
  }
  function startRefresh() {
    clearInterval(interval); clearTimeout(dismissal);
    progress = 0; paintProgress();
    interval = setInterval(() => {
      progress = Math.min(90, progress + (progress < 75 ? 25 : 3));
      paintProgress();
    }, 2000);
  }
  function finishRefresh(success) {
    clearInterval(interval);
    if (success) progress = 100;
    paintProgress(success ? 'success' : 'error');
    dismissal = setTimeout(() => { if (progressHost()) progressHost().hidden = true; }, 4000);
  }
  // Team and basket search ignores case, spaces, hyphens and the configured team prefix (e.g. "team-mobile-app"),
  // like the Choose team page. Matches team names, line names (2+ chars) and role groups ("ana", "dev", "test").
  const teamPrefixRe = () => {
    const p = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
    return p ? new RegExp('^\\s*' + String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  };
  const searchKey = text => {
    const re = teamPrefixRe();
    const raw = String(text || '').toLowerCase();
    return (re ? raw.replace(re, '') : raw).replace(/[^\p{L}\p{N}]/gu, '');
  };
  function searchable(item, name, group = '', line = '') {
    item.dataset.searchName = searchKey(name);
    if (group) item.dataset.searchGroup = searchKey(group);
    if (line) item.dataset.searchLine = searchKey(line);
  }
  function rowMatchesTerm(row, term) {
    if (!term) return true;
    if ((row.dataset.searchName || '').includes(term)) return true;
    if (term.length >= 2 && (row.dataset.searchLine || '').startsWith(term)) return true;
    if (term.length >= 3 && (row.dataset.searchGroup || '').startsWith(term)) return true;
    return false;
  }
  // Hides the rows that do not match and the group headings left with no row; returns whether anything matched.
  function filterList(container, text, activeLine = '') {
    const term = searchKey(text);
    const rows = [...container.querySelectorAll('.sp-stage-item')];
    const lineScoped = !term && !!activeLine;
    rows.forEach(row => {
      row.hidden = lineScoped ? row.dataset.line !== activeLine : !rowMatchesTerm(row, term);
    });
    container.querySelectorAll('[data-team-group]').forEach(heading => {
      if (lineScoped) { heading.hidden = true; return; }
      let next = heading.nextElementSibling, visible = false;
      while (next && !next.hasAttribute('data-team-group')) { if (next.matches('.sp-stage-item') && !next.hidden) visible = true; next = next.nextElementSibling; }
      heading.hidden = !visible;
    });
    return rows.some(row => !row.hidden && !row.disabled);
  }
  function groupHeading(group, { byLine = false, count = 0, onToggleGroup = null } = {}) {
    const heading = document.createElement('div');
    heading.className = 'sp-stage-menu-label'; heading.dataset.teamGroup = group; heading.setAttribute('role', 'presentation');
    if (byLine) {
      heading.classList.add('is-line-heading');
      const dot = window.PITeamLines?.dotElement(group);
      if (dot) heading.append(dot);
      const name = document.createElement('span'); name.className = 'sp-group-name'; name.textContent = group;
      heading.append(name);
      if (count) {
        const badge = document.createElement('span'); badge.className = 'sp-group-count'; badge.textContent = String(count);
        heading.append(badge);
      }
      if (onToggleGroup) {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'sp-group-toggle'; btn.tabIndex = -1;
        btn.dataset.toggleLine = group; btn.textContent = 'All';
        btn.setAttribute('aria-label', `Select all teams in ${group}`);
        btn.addEventListener('click', event => { event.stopPropagation(); onToggleGroup(group); });
        heading.append(btn);
      }
      return heading;
    }
    const icon = window.PITeamGroupIcons?.element(group);
    if (icon) heading.append(icon);
    heading.append(group);
    return heading;
  }
  // Escape in a search with text clears the text and keeps the menu open; a second Escape closes the menu.
  function clearSearch(input) {
    if (!input?.matches?.('.sp-team-search') || !input.value) return false;
    input.value = ''; input.dispatchEvent(new Event('input'));
    return true;
  }
  function closeMenu(restoreFocus = false) {
    if (!activeMenu) return;
    const { menu, trigger, cleanup } = activeMenu;
    activeMenu = null;
    cleanup(); menu.remove(); trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    if (restoreFocus && trigger.isConnected) trigger.focus({preventScroll:true});
  }
  function sync(select, widget) {
    widget.label.textContent = select.selectedOptions[0]?.textContent || (widget.isTeam ? 'No team' : widget.isBasket ? 'No basket' : 'No stage');
    if(widget.isTeam){const re=teamPrefixRe();if(re)widget.label.textContent=widget.label.textContent.replace(re,'');}
    if(select.id==='team'&&window.PIPlannerTeamPicker){
      const chosen=window.PIPlannerTeamPicker.selected();
      widget.label.textContent=chosen.length>1?`${chosen[0]} +${chosen.length-1}`:chosen[0]||'Choose team';
      widget.trigger.title=chosen.join(', ') || 'Choose a team';
    }
    widget.text = widget.label.textContent;
    widget.trigger.disabled = select.disabled;
    if (select.disabled && activeMenu?.trigger === widget.trigger) closeMenu();
    if (pair && (widget === pair.team.widget || widget === pair.basket.widget)) paintPair();
  }
  function openMenu(select, widget, fromEnd = false) {
    if (select.disabled) return;
    closeMenu();
    if (widget.isTeam && select.dataset.groupMode === 'line' && window.PITeamLines) {
      openSingleTeamMenu(select, widget);
      return;
    }
    const trigger = widget.trigger;
    const isTeam = widget.isTeam;
    const multiTeam=select.id==='team'&&!!window.PIPlannerTeamPicker;
    // Team and Basket open as a searchable list; stages open as a menu.
    const isList = isTeam || widget.isBasket;
    const menu = document.createElement('div');
    menu.className = 'sp-stage-menu'; menu.id = `sp-stage-menu-${++sequence}`;
    if (isList) menu.classList.add('sp-team-menu');
    menu.setAttribute('role', isList ? 'listbox' : 'menu');
    menu.setAttribute('aria-label', trigger.getAttribute('aria-label'));
    const heading = document.createElement('div');
    heading.className = 'sp-stage-menu-label'; heading.textContent = 'Development stage';
    heading.setAttribute('role', 'presentation'); if (!isList) menu.append(heading);
    const separator = document.createElement('div');
    separator.className = 'sp-stage-menu-separator'; separator.setAttribute('role', 'separator');
    if (!isList) menu.append(separator);
    if(multiTeam){
      menu.setAttribute('aria-multiselectable','true');
    }
    const items = [];
    let previousGroup='';
    for (const option of select.options) {
      if (option.hidden) continue;
      const optionGroup=multiTeam&&option.parentElement.tagName==='OPTGROUP'?option.parentElement.label:'';
      if(optionGroup&&optionGroup!==previousGroup){
        previousGroup=optionGroup;
        menu.append(groupHeading(optionGroup));
      }
      const optionSelected=multiTeam?window.PIPlannerTeamPicker.selected().includes(option.value):option.selected;
      const item = document.createElement('button');
      item.type = 'button'; item.className = 'sp-stage-item'; item.tabIndex = -1;
      item.setAttribute('role', isList ? 'option' : 'menuitemradio');
      item.setAttribute(isList ? 'aria-selected' : 'aria-checked', String(optionSelected));
      item.disabled = option.disabled;
      const label = document.createElement('span'); label.textContent = option.textContent || (isTeam ? 'No team' : 'No stage');
      if (isTeam) {
        const re=teamPrefixRe();if(re)label.textContent=label.textContent.replace(re,'');
        if (!option.value) {
          const detail = document.createElement('small');
          detail.className = 'sp-team-support';
          detail.textContent = 'Unassigned stories';
          label.append(detail);
        }
      }
      const check = document.createElement('span'); check.className = 'sp-stage-check';
      check.textContent = optionSelected ? '✓' : ''; check.setAttribute('aria-hidden', 'true');
      item.append(label, check);
      if (isList) searchable(item, label.textContent, optionGroup);
      item.addEventListener('click', event => {
        event.stopPropagation();
        if (select.disabled) { closeMenu(true); return; }
        if(multiTeam){
          const extend=event.ctrlKey||event.metaKey;
          const term=teamSearch?.value||'';
          closeMenu(true);
          window.PIPlannerTeamPicker.choose(option.value,extend);
          if(extend){openMenu(select,widget);const search=activeMenu?.menu.querySelector('.sp-team-search');if(search){search.value=term;search.dispatchEvent(new Event('input'));}}
          return;
        }
        const changed = select.value !== option.value;
        closeMenu(true);
        select.value = option.value; sync(select, widget);
        // Exactly the same local-save handler / form value as the native select.
        if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      menu.append(item);
      if (!item.disabled) items.push(item);
    }
    let teamSearch;
    if(isList){
      const things=isTeam?'teams':'baskets';
      teamSearch=document.createElement('input');
      teamSearch.type='search';teamSearch.className='sp-team-search';
      teamSearch.placeholder=`Search ${things}…`;teamSearch.setAttribute('aria-label',`Search ${things}`);
      const empty=document.createElement('div');empty.className='sp-team-no-results';empty.textContent=`No ${things} found`;empty.hidden=true;
      teamSearch.addEventListener('input',()=>{ empty.hidden=filterList(menu,teamSearch.value); });
      teamSearch.addEventListener('keydown',event=>{
        if(event.key==='Escape'){event.preventDefault();if(!clearSearch(teamSearch))closeMenu(true);}
        else if(event.key==='ArrowDown'){event.preventDefault();items.find(item=>!item.hidden)?.focus();}
        else if(event.key==='Tab'){return;}
        event.stopPropagation();
      });
      menu.prepend(teamSearch);menu.append(empty);
    }
    menu.dataset.menuMeasuring = 'true';
    // Keep modal menus in the dialog's top layer; portal other menus out of tables.
    (select.closest('dialog') || document.body).append(menu);
    trigger.setAttribute('aria-expanded', 'true'); trigger.setAttribute('aria-controls', menu.id);
    const rect = trigger.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const onTop = below < Math.min(menu.scrollHeight, 320) && above > below;
    menu.style.maxHeight = `${Math.max(80, Math.min(320, onTop ? above : below))}px`;
    menu.style.width = `${Math.min(isList ? Math.max(isTeam ? 240 : 180, rect.width) : 224, window.innerWidth - 16)}px`;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${onTop ? Math.max(8, rect.top - menu.offsetHeight - 6) : rect.bottom + 6}px`;
    menu.dataset.side = onTop ? 'top' : 'bottom';
    menu.dataset.align = left + 4 < rect.left ? 'end' : 'start';
    let search = '', searchTimer;
    const outside = event => { if (!menu.contains(event.target) && !trigger.contains(event.target)) closeMenu(); };
    const scroll = event => { if (!menu.contains(event.target)) closeMenu(); };
    const resize = () => closeMenu();
    const focusOut = event => { if (!menu.contains(event.target) && !trigger.contains(event.target)) closeMenu(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', scroll, true);
    document.addEventListener('focusin', focusOut);
    window.addEventListener('resize', resize);
    activeMenu = { menu, trigger, cleanup() {
      clearTimeout(searchTimer);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', scroll, true);
      document.removeEventListener('focusin', focusOut);
      window.removeEventListener('resize', resize);
    }};
    menu.addEventListener('click', event => event.stopPropagation());
    menu.addEventListener('keydown', event => {
      const visibleItems=items.filter(item=>!item.hidden);
      const index = visibleItems.indexOf(document.activeElement);
      let next;
      if (event.key === 'ArrowDown') next = (index + 1) % visibleItems.length;
      if (event.key === 'ArrowUp') next = (index - 1 + visibleItems.length) % visibleItems.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = visibleItems.length - 1;
      if (next !== undefined) { event.preventDefault(); event.stopPropagation(); visibleItems[next]?.focus(); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); }
      else if (event.key === 'Tab') { closeMenu(true); }
      else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== ' ') {
        search += event.key.toLowerCase(); clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { search = ''; }, 700);
        const match = items.find(item => item.textContent.toLowerCase().startsWith(search));
        if (match) { event.preventDefault(); match.focus(); }
      }
    });
    const initialFocus = fromEnd ? items.at(-1) : items.find(item => item.getAttribute(isList ? 'aria-selected' : 'aria-checked') === 'true') || items[0];
    if (initialFocus) {
      if (menu.scrollHeight > menu.clientHeight) {
        const targetTop = initialFocus.offsetTop - Math.max(0, (menu.clientHeight - initialFocus.offsetHeight) / 2);
        menu.scrollTop = Math.max(0, Math.min(targetTop, menu.scrollHeight - menu.clientHeight));
      }
      initialFocus.focus({ preventScroll: true });
    }
    teamSearch?.focus({ preventScroll: true });
    delete menu.dataset.menuMeasuring;
  }
  // Team and Basket share one header button and one menu with two lists side by side (8 November 2026):
  // teams on the left, baskets on the right. Both native selects stay the source of options and change events.
  function pairHeader() {
    if (!document.body.classList.contains('rto-toolbar') || !window.PIPlannerTeamPicker) return;
    let team, basket;
    for (const [select, widget] of widgets) {
      if (!select.isConnected || !select.closest('.workspace > header')) continue;
      if (select.id === 'team') team = { select, widget };
      if (select.id === 'basket') basket = { select, widget };
    }
    if (!team || !basket) return;
    if (!pair || pair.team.widget !== team.widget || pair.basket.widget !== basket.widget) {
      pair = { team, basket };
      team.widget.paired = true;
      team.widget.trigger.setAttribute('aria-label', 'Team and basket');
      team.widget.trigger.setAttribute('aria-haspopup', 'dialog');
      team.widget.trigger.closest('label')?.classList.add('sp-pair-label');
      basket.widget.trigger.closest('label')?.classList.add('sp-pair-hidden');
    }
    paintPair();
  }
  function paintPair() {
    const { team, basket } = pair;
    const part = (className, text) => Object.assign(document.createElement('span'), { className, textContent: text });
    const number = (basket.widget.text || '').replace(/^Basket\s+/i, '');
    const chosen = window.PIPlannerTeamPicker.selected();
    const label = chosen.length > 1 ? `${chosen[0]} +${chosen.length - 1}` : team.widget.text || '';
    team.widget.label.replaceChildren(part('sp-pair-team', label), part('sp-pair-sep', '/'), part('sp-pair-basket', number));
    const context = `${chosen.join(', ')} · ${basket.widget.text || 'No basket'}`;
    team.widget.trigger.title = chosen.length ? context : 'Choose teams and a basket';
    team.widget.trigger.setAttribute('aria-description', team.widget.trigger.title);
  }
  function buildTeamBrowser(select, { multi = true, onChoose, onToggleVisible }) {
    const byLine = select.dataset.groupMode === 'line' && !!window.PITeamLines;
    const column = document.createElement('div'); column.className = 'sp-pair-column sp-pair-team';
    const head = document.createElement('div'); head.className = 'sp-pair-head';
    const title = document.createElement('div'); title.className = 'sp-pair-title'; title.id = `sp-pair-title-${++sequence}`;
    title.textContent = 'Teams';
    head.append(title);
    let toggleAllBtn = null;
    if (multi && onToggleVisible) {
      toggleAllBtn = document.createElement('button');
      toggleAllBtn.type = 'button'; toggleAllBtn.className = 'sp-line-toggle-all';
      toggleAllBtn.textContent = 'Select all';
      head.append(toggleAllBtn);
    }
    const search = document.createElement('input'); search.type = 'search'; search.className = 'sp-team-search';
    search.placeholder = byLine ? 'Search teams, lines, or roles…' : 'Search teams…';
    search.setAttribute('aria-label', 'Search teams');
    const list = document.createElement('div'); list.className = 'sp-pair-list';
    list.setAttribute('role', 'listbox'); list.setAttribute('aria-labelledby', title.id);
    if (multi) list.setAttribute('aria-multiselectable', 'true');
    const empty = document.createElement('div'); empty.className = 'sp-team-no-results'; empty.textContent = 'No teams found'; empty.hidden = true;
    const items = [];
    const lineMembers = new Map();
    const visibleOptions = [...select.options].filter(o => !o.hidden);
    if (byLine) {
      for (const option of visibleOptions) {
        const line = option.dataset.line || (option.parentElement.tagName === 'OPTGROUP' ? option.parentElement.label : 'Other');
        if (!lineMembers.has(line)) lineMembers.set(line, []);
        lineMembers.get(line).push(option.value);
      }
    }
    let group = '';
    for (const option of visibleOptions) {
      const optionGroup = option.parentElement.tagName === 'OPTGROUP' ? option.parentElement.label : '';
      const roleGroup = option.dataset.group || (byLine ? 'Development' : optionGroup);
      const lineName = byLine ? (option.dataset.line || optionGroup || 'Other') : '';
      if (optionGroup && optionGroup !== group) {
        group = optionGroup;
        list.append(groupHeading(group, {
          byLine,
          count: byLine ? (lineMembers.get(group)?.length || 0) : 0,
          onToggleGroup: multi && byLine && onToggleVisible ? line => onToggleVisible(lineMembers.get(line) || []) : null
        }));
      }
      const item = document.createElement('button');
      item.type = 'button'; item.className = 'sp-stage-item'; item.tabIndex = -1; item.disabled = option.disabled;
      item.setAttribute('role', 'option'); item.dataset.value = option.value;
      if (lineName) item.dataset.line = lineName;
      if (roleGroup) item.dataset.roleGroup = roleGroup;
      if (option.title) item.title = option.title;
      const label = document.createElement('span'); label.className = 'sp-team-item-name';
      const re=teamPrefixRe();label.textContent = re ? (option.textContent || 'No team').replace(re, '') : (option.textContent || 'No team');
      const roleIcon = byLine && window.PITeamGroupIcons ? window.PITeamGroupIcons.element(roleGroup, { compact: true }) : null;
      const check = document.createElement('span'); check.className = 'sp-stage-check'; check.setAttribute('aria-hidden', 'true');
      if (multi) {
        item.append(check, label);
        if (roleIcon) item.append(roleIcon);
      } else {
        item.append(label);
        if (roleIcon) item.append(roleIcon);
        item.append(check);
      }
      searchable(item, label.textContent, roleGroup, lineName);
      item.addEventListener('click', () => onChoose(option.value));
      list.append(item);
      if (!item.disabled) items.push(item);
    }
    let activeLine = '';
    let rail = null;
    const railButtons = [];
    if (byLine && lineMembers.size) {
      rail = document.createElement('div'); rail.className = 'sp-line-rail';
      const railTitle = document.createElement('div'); railTitle.className = 'sp-pair-title'; railTitle.id = `sp-line-title-${++sequence}`;
      railTitle.textContent = 'Lines';
      const railList = document.createElement('div'); railList.className = 'sp-line-list';
      railList.setAttribute('role', 'listbox'); railList.setAttribute('aria-labelledby', railTitle.id);
      const makeRailButton = (line, labelText, total) => {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'sp-line-item'; btn.setAttribute('role', 'option');
        btn.dataset.lineFilter = line; btn.tabIndex = line === '' ? 0 : -1;
        btn.setAttribute('aria-selected', String(line === activeLine));
        if (line) {
          const dot = window.PITeamLines.dotElement(line);
          if (dot) btn.append(dot);
        }
        const name = document.createElement('span'); name.className = 'sp-line-name'; name.textContent = labelText;
        const badge = document.createElement('span'); badge.className = 'sp-line-badge'; badge.textContent = String(total);
        btn.append(name, badge);
        btn.addEventListener('click', () => {
          activeLine = line;
          if (search.value) search.value = '';
          applyFilter();
          list.scrollTop = 0;
        });
        railList.append(btn);
        railButtons.push(btn);
      };
      makeRailButton('', 'All lines', visibleOptions.length);
      for (const [line, members] of lineMembers) makeRailButton(line, line, members.length);
      rail.append(railTitle, railList);
    }
    let lastValues = new Set();
    function paintTitle() {
      const searching = !!searchKey(search.value);
      if (!byLine || searching || !activeLine) {
        title.replaceChildren(searching ? 'Matching teams' : 'Teams');
      } else {
        const dot = window.PITeamLines.dotElement(activeLine);
        title.replaceChildren(...(dot ? [dot] : []), document.createTextNode(activeLine));
      }
      if (toggleAllBtn) {
        const visibleValues = items.filter(i => !i.hidden && !i.disabled).map(i => i.dataset.value);
        toggleAllBtn.hidden = !visibleValues.length;
        const allOn = visibleValues.length > 0 && visibleValues.every(v => lastValues.has(v));
        toggleAllBtn.textContent = allOn ? 'Clear' : (activeLine && !searching ? `Select all (${visibleValues.length})` : 'Select all');
      }
    }
    function setTabStop(preferred) {
      const visible = items.filter(item => !item.hidden);
      const stop = preferred || visible.find(item => item.getAttribute('aria-selected') === 'true') || visible[0];
      items.forEach(item => { item.tabIndex = item === stop ? 0 : -1; });
    }
    function applyFilter() {
      const term = search.value;
      const searching = !!searchKey(term);
      empty.hidden = filterList(list, term, activeLine);
      if (rail) {
        rail.classList.toggle('is-searching', searching);
        railButtons.forEach(btn => {
          const on = !searching && btn.dataset.lineFilter === activeLine;
          btn.setAttribute('aria-selected', String(on));
          btn.tabIndex = on ? 0 : -1;
        });
      }
      paintTitle();
      setTabStop();
    }
    if (toggleAllBtn) {
      toggleAllBtn.addEventListener('click', () => {
        const visibleValues = items.filter(i => !i.hidden && !i.disabled).map(i => i.dataset.value);
        if (visibleValues.length) onToggleVisible(visibleValues);
      });
    }
    list.addEventListener('focusin', event => { if (items.includes(event.target)) setTabStop(event.target); });
    search.addEventListener('input', applyFilter);
    column.append(head, search, list, empty);
    return {
      byLine, rail, railButtons, column, items, search,
      getActiveLine: () => activeLine,
      paintSelection(values) {
        lastValues = new Set(values);
        list.querySelectorAll('.sp-stage-item').forEach(item => {
          const on = values.has(item.dataset.value);
          item.setAttribute('aria-selected', String(on));
          item.querySelector('.sp-stage-check').textContent = on ? '✓' : '';
        });
        if (rail) {
          for (const btn of railButtons) {
            const line = btn.dataset.lineFilter;
            const members = line ? (lineMembers.get(line) || []) : visibleOptions.map(o => o.value);
            const selectedCount = members.filter(v => values.has(v)).length;
            const badge = btn.querySelector('.sp-line-badge');
            if (!badge) continue;
            if (multi) {
              badge.textContent = selectedCount > 0 ? `${selectedCount}/${members.length}` : String(members.length);
              badge.classList.toggle('has-selected', selectedCount > 0);
            } else {
              badge.textContent = String(members.length);
              badge.classList.toggle('has-selected', line !== '' && selectedCount > 0);
            }
          }
        }
        if (multi && byLine) {
          list.querySelectorAll('.sp-group-toggle').forEach(btn => {
            const members = lineMembers.get(btn.dataset.toggleLine) || [];
            const allOn = members.length > 0 && members.every(v => values.has(v));
            btn.textContent = allOn ? 'Clear' : 'All';
            btn.setAttribute('aria-label', `${allOn ? 'Clear' : 'Select all'} teams in ${btn.dataset.toggleLine}`);
          });
        }
        paintTitle();
        setTabStop(items.includes(document.activeElement) ? document.activeElement : null);
      }
    };
  }
  function pairColumn(select, kind, onChoose) {
    const isTeam = kind === 'team';
    const things = isTeam ? 'teams' : 'baskets';
    const column = document.createElement('div'); column.className = `sp-pair-column sp-pair-${kind}`;
    const title = document.createElement('div'); title.className = 'sp-pair-title'; title.id = `sp-pair-title-${++sequence}`;
    title.textContent = isTeam ? 'Teams' : 'Basket';
    const search = document.createElement('input'); search.type = 'search'; search.className = 'sp-team-search';
    search.placeholder = `Search ${things}…`; search.setAttribute('aria-label', `Search ${things}`);
    const list = document.createElement('div'); list.className = 'sp-pair-list';
    list.setAttribute('role', 'listbox'); list.setAttribute('aria-labelledby', title.id);
    if (isTeam) list.setAttribute('aria-multiselectable', 'true');
    const empty = document.createElement('div'); empty.className = 'sp-team-no-results'; empty.textContent = `No ${things} found`; empty.hidden = true;
    const items = [];
    let group = '';
    for (const option of select.options) {
      if (option.hidden) continue;
      const optionGroup = isTeam && option.parentElement.tagName === 'OPTGROUP' ? option.parentElement.label : '';
      if (optionGroup && optionGroup !== group) {
        group = optionGroup;
        list.append(groupHeading(group));
      }
      const item = document.createElement('button');
      item.type = 'button'; item.className = 'sp-stage-item'; item.tabIndex = -1; item.disabled = option.disabled;
      item.setAttribute('role', 'option'); item.dataset.value = option.value;
      if (option.title) item.title = option.title;
      const label = document.createElement('span');
      const re=teamPrefixRe();label.textContent = isTeam ? (re ? (option.textContent || 'No team').replace(re, '') : (option.textContent || 'No team')) : (option.textContent || 'No basket').replace(/^Basket\s+/i, '');
      const check = document.createElement('span'); check.className = 'sp-stage-check'; check.setAttribute('aria-hidden', 'true');
      if (isTeam) item.append(check, label); else item.append(label, check);
      searchable(item, label.textContent, optionGroup);
      item.addEventListener('click', () => onChoose(option.value));
      list.append(item);
      if (!item.disabled) items.push(item);
    }
    function setTabStop(preferred) {
      const visible = items.filter(item => !item.hidden);
      const stop = preferred || visible.find(item => item.getAttribute('aria-selected') === 'true') || visible[0];
      items.forEach(item => { item.tabIndex = item === stop ? 0 : -1; });
    }
    list.addEventListener('focusin', event => { if (items.includes(event.target)) setTabStop(event.target); });
    search.addEventListener('input', () => {
      empty.hidden = filterList(list, search.value);
      setTabStop();
    });
    column.append(title, search, list, empty);
    return { column, items, search, paintSelection(values) {
      list.querySelectorAll('.sp-stage-item').forEach(item => {
        const on = values.has(item.dataset.value);
        item.setAttribute('aria-selected', String(on));
        item.querySelector('.sp-stage-check').textContent = on ? '✓' : '';
      });
      setTabStop(items.includes(document.activeElement) ? document.activeElement : null);
    }};
  }
  function wireMenuNavigation(menu, panes, onEscapeClose) {
    const focusPane = index => {
      const pane = panes[index];
      if (!pane) return;
      const visible = pane.items.filter(item => !item.hidden);
      (visible.find(item => item.getAttribute('aria-selected') === 'true') || visible[0] || pane.search)?.focus();
    };
    menu.addEventListener('click', event => event.stopPropagation());
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (!clearSearch(document.activeElement)) onEscapeClose();
        return;
      }
      const index = panes.findIndex(p => p.el.contains(document.activeElement));
      if (index < 0) return;
      const pane = panes[index], visible = pane.items.filter(item => !item.hidden);
      if (pane.search && document.activeElement === pane.search) {
        if (event.key === 'ArrowDown') { event.preventDefault(); visible[0]?.focus(); }
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); visible[0]?.click(); }
        event.stopPropagation();
        return;
      }
      const at = visible.indexOf(document.activeElement);
      let next;
      if (event.key === 'ArrowDown') next = (at + 1) % visible.length;
      if (event.key === 'ArrowUp') next = at <= 0 ? (pane.search ? -1 : visible.length - 1) : at - 1;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = visible.length - 1;
      if (next !== undefined) {
        event.preventDefault(); event.stopPropagation();
        (next < 0 ? pane.search : visible[next])?.focus();
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault(); event.stopPropagation();
        const target = event.key === 'ArrowRight' ? Math.min(panes.length - 1, index + 1) : Math.max(0, index - 1);
        if (target !== index) focusPane(target);
      }
    });
  }
  function openSingleTeamMenu(select, widget) {
    const trigger = widget.trigger;
    const menu = document.createElement('div');
    menu.className = 'sp-stage-menu sp-team-menu sp-pair-menu sp-single-team-menu'; menu.id = `sp-stage-menu-${++sequence}`;
    menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-label', trigger.getAttribute('aria-label') || 'Team');
    const browser = buildTeamBrowser(select, {
      multi: false,
      onChoose(value) {
        const changed = select.value !== value;
        closeMenu(true);
        select.value = value; sync(select, widget);
        if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    if (browser.rail) {
      menu.classList.add('has-line-rail');
      const div = document.createElement('div'); div.className = 'sp-pair-divider'; div.setAttribute('aria-hidden', 'true');
      menu.append(browser.rail, div, browser.column);
    } else {
      menu.append(browser.column);
    }
    browser.paintSelection(new Set(select.value ? [select.value] : []));
    menu.dataset.menuMeasuring = 'true';
    (select.closest('dialog') || document.body).append(menu);
    trigger.setAttribute('aria-expanded', 'true'); trigger.setAttribute('aria-controls', menu.id);
    const viewport = window.visualViewport;
    function position() {
      const rect = trigger.getBoundingClientRect();
      const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
      const room = Math.max(160, Math.min(440, bottom - rect.bottom - 14));
      menu.style.setProperty('--sp-pair-room', `${room}px`);
      menu.style.setProperty('--sp-pair-list-max', `${Math.max(110, room - 96)}px`);
      menu.style.width = `${Math.min(browser.rail ? 470 : 280, window.innerWidth - 16)}px`;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${rect.bottom + 6}px`;
      menu.dataset.side = 'bottom';
      menu.dataset.align = left + 4 < rect.left ? 'end' : 'start';
    }
    position();
    const outside = event => { if (!menu.contains(event.target) && !trigger.contains(event.target)) closeMenu(); };
    const scroll = event => { if (!menu.contains(event.target)) position(); };
    const focusOut = event => { if (!menu.contains(event.target) && !trigger.contains(event.target)) closeMenu(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', scroll, true);
    document.addEventListener('focusin', focusOut);
    window.addEventListener('resize', position);
    viewport?.addEventListener('resize', position);
    activeMenu = { menu, trigger, cleanup() {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', scroll, true);
      document.removeEventListener('focusin', focusOut);
      window.removeEventListener('resize', position);
      viewport?.removeEventListener('resize', position);
    }};
    const panes = [
      ...(browser.rail ? [{ el: browser.rail, items: browser.railButtons, search: null }] : []),
      { el: browser.column, items: browser.items, search: browser.search }
    ];
    wireMenuNavigation(menu, panes, () => closeMenu(true));
    if (window.matchMedia('(pointer: coarse)').matches) {
      menu.tabIndex = -1; menu.focus({ preventScroll: true });
    } else browser.search.focus({ preventScroll: true });
    delete menu.dataset.menuMeasuring;
  }
  function openPairMenu() {
    if (!pair || pair.team.select.disabled) return;
    closeMenu();
    const trigger = pair.team.widget.trigger;
    const menu = document.createElement('div');
    menu.className = 'sp-stage-menu sp-team-menu sp-pair-menu'; menu.id = `sp-stage-menu-${++sequence}`;
    menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-label', 'Team and basket');
    const picker = window.PIPlannerTeamPicker;
    const teams = new Set(picker.selected());
    let basketValue = pair.basket.select.value;
    const teamBrowser = buildTeamBrowser(pair.team.select, {
      multi: true,
      onChoose(value) {
        if (teams.has(value)) teams.delete(value); else teams.add(value);
        paintSelection();
      },
      onToggleVisible(values) {
        const allOn = values.every(v => teams.has(v));
        if (allOn) values.forEach(v => teams.delete(v));
        else values.forEach(v => teams.add(v));
        paintSelection();
      }
    });
    const basketColumn = pairColumn(pair.basket.select, 'basket', value => {
      basketValue = value;
      basketColumn.paintSelection(new Set([basketValue]));
    });
    const divider = () => { const d = document.createElement('div'); d.className = 'sp-pair-divider'; d.setAttribute('aria-hidden', 'true'); return d; };
    const footer = document.createElement('div'); footer.className = 'sp-pair-footer';
    const count = document.createElement('span'); count.className = 'sp-pair-count'; count.setAttribute('role', 'status');
    const actions = document.createElement('div'); actions.className = 'sp-pair-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => closeMenu(true));
    const apply = document.createElement('button'); apply.type = 'button'; apply.className = 'primary'; apply.textContent = 'Apply selection';
    apply.addEventListener('click', () => {
      closeMenu(true);
      if (!pair.team.select.disabled) picker.apply(teams, basketValue);
    });
    actions.append(cancel, apply);
    footer.append(count, actions);
    function paintSelection() {
      teamBrowser.paintSelection(teams);
      count.textContent = `${teams.size} ${teams.size === 1 ? 'team' : 'teams'} selected`;
      apply.disabled = !teams.size;
    }
    paintSelection();
    basketColumn.paintSelection(new Set([basketValue]));
    if (teamBrowser.rail) {
      menu.classList.add('has-line-rail');
      menu.append(teamBrowser.rail, divider(), teamBrowser.column, divider(), basketColumn.column, footer);
    } else {
      menu.append(teamBrowser.column, divider(), basketColumn.column, footer);
    }
    menu.dataset.menuMeasuring = 'true';
    document.body.append(menu);
    trigger.setAttribute('aria-expanded', 'true'); trigger.setAttribute('aria-controls', menu.id);
    const viewport = window.visualViewport;
    function position() {
      const rect = trigger.getBoundingClientRect();
      const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
      const room = Math.max(80, Math.min(500, bottom - rect.bottom - 14));
      menu.style.setProperty('--sp-pair-room', `${room}px`);
      menu.style.setProperty('--sp-pair-list-max', `${Math.max(92, room - 156)}px`);
      menu.style.width = `${Math.min(teamBrowser.rail ? 710 : 500, window.innerWidth - 16)}px`;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${rect.bottom + 6}px`;
      menu.dataset.side = 'bottom';
      menu.dataset.align = left + 4 < rect.left ? 'end' : 'start';
    }
    position();
    const outside = event => { if (!menu.contains(event.target) && !trigger.contains(event.target)) closeMenu(); };
    const scroll = event => { if (!menu.contains(event.target)) position(); };
    const focusOut = event => { if (!menu.contains(event.target) && !trigger.contains(event.target)) closeMenu(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', scroll, true);
    document.addEventListener('focusin', focusOut);
    window.addEventListener('resize', position);
    viewport?.addEventListener('resize', position);
    activeMenu = { menu, trigger, cleanup() {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', scroll, true);
      document.removeEventListener('focusin', focusOut);
      window.removeEventListener('resize', position);
      viewport?.removeEventListener('resize', position);
    }};
    const panes = [
      ...(teamBrowser.rail ? [{ el: teamBrowser.rail, items: teamBrowser.railButtons, search: null }] : []),
      { el: teamBrowser.column, items: teamBrowser.items, search: teamBrowser.search },
      { el: basketColumn.column, items: basketColumn.items, search: basketColumn.search }
    ];
    wireMenuNavigation(menu, panes, () => closeMenu(true));
    if (window.matchMedia('(pointer: coarse)').matches) {
      menu.tabIndex = -1;
      menu.focus({ preventScroll: true });
    } else teamBrowser.search.focus({ preventScroll: true });
    delete menu.dataset.menuMeasuring;
  }
  function enhanceStages() {
    for (const [select, widget] of widgets) {
      if (!select.isConnected) { widget.observer.disconnect(); widgets.delete(select); }
      else sync(select, widget);
    }
    document.querySelectorAll('select.stage, select[name="Dev Stage"], select#team, select[name="Team"], select#pi-plan-team, header select#basket').forEach(select => {
      if (widgets.has(select)) return;
      const isTeam = select.id === 'team' || select.name === 'Team' || select.id === 'pi-plan-team';
      const isBasket = select.id === 'basket';
      const wrapper = document.createElement('span'); wrapper.className = 'sp-stage-control';
      const trigger = document.createElement('button'); trigger.type = 'button';
      trigger.className = 'sp-stage-trigger'; trigger.setAttribute('aria-haspopup', 'menu');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.setAttribute('aria-label', select.getAttribute('aria-label') || (isTeam ? 'Team' : 'Dev Stage'));
      if (isBasket) {
        wrapper.classList.add('sp-team-control', 'sp-basket-control');
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.title = 'Choose the basket to plan';
      }
      if (isTeam) {
        wrapper.classList.add('sp-team-control');
        if (select.id === 'pi-plan-team') wrapper.classList.add('sp-team-inline');
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.title = 'Choose the team for your stories';
      }
      const label = document.createElement('span');
      const chevron = document.createElement('span'); chevron.className = 'sp-stage-chevron';
      chevron.textContent = '⌄'; chevron.setAttribute('aria-hidden', 'true');
      trigger.append(label, chevron);
      select.before(wrapper); wrapper.append(select, trigger);
      if (isBasket && select.parentElement.parentElement?.tagName === 'LABEL') {
        trigger.id = `sp-basket-trigger-${++sequence}`;
        select.parentElement.parentElement.htmlFor = trigger.id;
      }
      if (isTeam) {
        if (select.id !== 'pi-plan-team') {
          const hint = document.createElement('small'); hint.id = `sp-team-hint-${++sequence}`;
          hint.className = 'sp-team-hint'; hint.textContent = select.id === 'team' ? 'Choose a team to view its stories.' : 'Choose the team that owns this story.';
          wrapper.append(hint); trigger.setAttribute('aria-describedby', hint.id);
        }
        if (select.parentElement.parentElement?.tagName === 'LABEL') {
          trigger.id = `sp-team-trigger-${++sequence}`;
          select.parentElement.parentElement.htmlFor = trigger.id;
        }
      }
      select.classList.add('sp-native-stage'); select.tabIndex = -1;
      const widget = { trigger, label, isTeam, isBasket, observer: new MutationObserver(() => sync(select, widget)) };
      widgets.set(select, widget);
      widget.observer.observe(select, { attributes: true, childList: true, subtree: true });
      select.addEventListener('change', () => sync(select, widget));
      trigger.addEventListener('click', event => {
        event.stopPropagation();
        if (activeMenu?.trigger === trigger) closeMenu(true); else if (widget.paired) openPairMenu(); else openMenu(select, widget);
      });
      trigger.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); event.stopPropagation();
          if (widget.paired) openPairMenu(); else openMenu(select, widget, event.key === 'ArrowUp');
        }
      });
      sync(select, widget);
    });
    pairHeader();
    enhanceTextPreviews();
  }

  let textPreview;
  function enhanceTextPreviews() {
    if (!textPreview) {
      textPreview = document.createElement('div');
      textPreview.className = 'sp-text-preview';
      textPreview.setAttribute('role', 'tooltip');
      document.body.append(textPreview);
    }
    const hide = () => textPreview.classList.remove('visible');
    const show = target => {
      const text = target.dataset.previewText;
      if (!text) return;
      textPreview.textContent = text;
      textPreview.dir = target.closest('[dir="rtl"]') ? 'rtl' : 'auto';
      textPreview.classList.add('visible');
      const rect = target.getBoundingClientRect();
      const width = Math.min(300, innerWidth - 32, Math.max(220, rect.width * 1.2));
      textPreview.style.width = `${width}px`;
      const previewRect = textPreview.getBoundingClientRect();
      const left = Math.min(innerWidth - previewRect.width - 16, Math.max(16, rect.left + rect.width / 2 - previewRect.width / 2));
      const below = rect.bottom + 12;
      const top = below + previewRect.height < innerHeight - 12 ? below : Math.max(12, rect.top - previewRect.height - 12);
      textPreview.style.left = `${left}px`;
      textPreview.style.top = `${top}px`;
    };
    document.querySelectorAll('.story-summary > span, .description-cell .edit-description').forEach(target => {
      const text = target.textContent.trim();
      target.dataset.previewText = text;
      if (target.dataset.previewReady) return;
      target.dataset.previewReady = 'true';
      target.tabIndex = target.tabIndex < 0 ? 0 : target.tabIndex;
      target.addEventListener('mouseenter', () => show(target));
      target.addEventListener('mouseleave', hide);
      target.addEventListener('focus', () => show(target));
      target.addEventListener('blur', hide);
    });
    // Column order is owned by the shared hierarchy schema.

  }
  document.querySelector('#modal')?.addEventListener('close', () => closeMenu());
  // Decorative only; keep the text out of the accessibility tree via its host.
  const decoration = document.querySelector('.sp-decoration p');
  if (decoration) {
    const phrases = [
      'Focus on the Sprint Goal.',
      'Inspect. Adapt. Improve.',
      'Deliver value together.',
      'Make progress transparent.',
      'Turn feedback into action.'
    ];
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let phrase = 0, length = 0, erasing = false, timer;
    function typePhrase() {
      const text = phrases[phrase];
      length += erasing ? -1 : 1;
      decoration.textContent = text.slice(0, length);
      let delay = erasing ? 35 : 85;
      if (!erasing && length === text.length) { erasing = true; delay = 2200; }
      else if (erasing && length === 0) {
        erasing = false; phrase = (phrase + 1) % phrases.length; delay = 400;
      }
      timer = setTimeout(typePhrase, delay);
    }
    function resetTyping() {
      clearTimeout(timer);
      phrase = 0; length = 0; erasing = false;
      decoration.textContent = phrases[0];
      if (!reducedMotion.matches && !document.hidden) {
        decoration.textContent = '';
        timer = setTimeout(typePhrase, 400);
      }
    }
    reducedMotion.addEventListener('change', resetTyping);
    document.addEventListener('visibilitychange', resetTyping);
    resetTyping();
  }
  window.PIPlannerUI = { startRefresh, finishRefresh, enhanceStages, closeMenu };
})();
