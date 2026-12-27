/* PI Plan screen in the browser sandbox (fictional demo data only).
 * Browser regression: npm install --prefix <temporary-directory> playwright
 * PIPLANNER_PLAYWRIGHT_MODULE may point to that installation's playwright module.
 * PIPLANNER_BROWSER may select a Chromium executable. Without Playwright the suite reports "skipped (playwright)";
 * PIPLANNER_CDP_EDGE=1 runs the same steps through tests/cdp-edge.cjs (headless Microsoft Edge) instead.
 * Run: node tests/pi-plan.browser.cjs
 * Each appearance (Modern, then Jira) gets a fresh browser profile, so the sandbox and the ticks start clean. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const web = path.resolve(__dirname, '../app/web');
const mime = {'.js':'text/javascript', '.css':'text/css', '.html':'text/html',
  '.svg':'image/svg+xml', '.png':'image/png', '.woff2':'font/woff2', '.json':'application/json'};
const host = '#pi-plan-host';
const table = `${host} .story-hierarchy-surface > table.story-hierarchy-table`;

// Drivers: the steps below use only open / js / until, so either browser driver can run them.
async function playwrightDriver() {
  let chromium;
  try { ({chromium} = require(process.env.PIPLANNER_PLAYWRIGHT_MODULE || 'playwright')); } catch { return null; }
  const localChrome = process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined;
  const browser = await chromium.launch({headless:true, executablePath:process.env.PIPLANNER_BROWSER || localChrome});
  return {
    async page(origin) {
      const context = await browser.newContext({viewport:{width:1440, height:950}});
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      return {errors, open: url => page.goto(url), js: (fn, arg) => page.evaluate(fn, arg), size: (width, height) => page.setViewportSize({width, height}),
        until: (fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, {timeout}), close: () => context.close()};
    },
    close: () => browser.close()
  };
}
async function edgeDriver() {
  const {launch} = require('./cdp-edge.cjs');
  const browsers = [];
  return {
    async page() {
      const browser = await launch(); browsers.push(browser);
      const page = await browser.newPage(); await page.size(1440, 950);
      const call = (fn, arg) => `return await (${fn})(${JSON.stringify(arg ?? null)});`;
      return {errors: page.errors, open: url => page.goto(url, 25000), js: (fn, arg) => page.eval(call(fn, arg)), size: (width, height) => page.size(width, height),
        until: (fn, arg, timeout = 15000) => page.waitFor(`await (${fn})(${JSON.stringify(arg ?? null)})`, timeout),
        close: () => browser.close()};
    },
    close: async () => { for (const browser of browsers) await browser.close(); }
  };
}

const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50))));

async function steps(page, origin, appearance) {
  const ready = () => window.PIPlannerReady && document.querySelector('#nav [data-view="Planning"]');
  await page.open(`${origin}/planner.html?sandbox=1&team=Framework&basket=2603&view=Planning`);
  await page.until(ready);
  await page.until(() => document.querySelector('.planning-main table.story-hierarchy-table tr.story-row'));
  if (appearance === 'jira') {
    // Settings → Appearance → Jira, as tests/jira-theme.browser.cjs does.
    await page.js(() => document.querySelector('.rail [data-view="Settings"]').click());
    await page.until(() => document.querySelector('[data-settings-section="appearance"]'));
    await page.js(() => document.querySelector('[data-settings-section="appearance"]').click());
    await page.until(() => document.querySelector('[data-theme-select]'));
    await page.js(() => { const s = document.querySelector('[data-theme-select]'); s.value = 'jira'; s.dispatchEvent(new Event('change', {bubbles:true})); });
    await page.js(() => document.querySelector('.rail [data-view="Planning"]').click());
    await page.until(() => document.querySelector('.planning-main table.story-hierarchy-table tr.story-row'));
    assert.equal(await page.js(() => document.documentElement.dataset.appearance), 'jira');
  } else {
    assert.equal(await page.js(() => document.documentElement.dataset.appearance || ''), '');
  }
  const planningColumns = await page.js(() => [...document.querySelectorAll('.planning-main table.story-hierarchy-table:not(.story-floating-clone) thead th[data-col]')].map(th => th.dataset.col));
  assert.equal(planningColumns.length, 8, 'Planning has eight columns: ' + planningColumns);

  // Open the PI Plan screen from the navigation.
  assert.equal(await page.js(() => !!document.querySelector('#nav [data-view="PI Plan"]')), true, 'PI Plan nav button');
  await page.js(() => document.querySelector('#nav [data-view="PI Plan"]').click());
  await page.until(sel => document.querySelector(sel + ' tr.story-row'), table);
  assert.ok(await page.js(() => {
    const blocks = [...document.querySelectorAll('#pi-plan-host [lang="fa"]')];
    return blocks.length > 0 && blocks.every(el => el.dir === 'rtl' && getComputedStyle(el).direction === 'rtl');
  }), 'Persian blocks in PI Plan have computed RTL direction');
  await page.js(settle);
  const columns = await page.js(sel => [...document.querySelector(sel).querySelectorAll('thead th[data-col]')].map(th => th.dataset.col), table);
  assert.deepEqual(columns, planningColumns, 'PI Plan uses Planning\'s eight columns');

  // Grouped search field keeps a single clean frame: inner #search and clear button stay flush inside .planning-search.
  const searchBox = await page.js(() => {
    const wrap = document.querySelector('#pi-plan-host .pi-plan-toolbar .planning-search');
    const input = wrap?.querySelector('#search');
    const clear = wrap?.querySelector('.search-clear');
    const wRect = wrap.getBoundingClientRect();
    const iRect = input.getBoundingClientRect();
    const idleStyle = getComputedStyle(input);
    const idle = {
      topOk: iRect.top >= wRect.top - 0.5,
      bottomOk: iRect.bottom <= wRect.bottom + 0.5,
      heightOk: iRect.height <= wRect.height,
      inputHeight: Math.round(iRect.height),
      wrapHeight: Math.round(wRect.height),
      bg: idleStyle.backgroundColor,
      shadow: idleStyle.boxShadow,
      borderTop: idleStyle.borderTopWidth,
    };
    input.focus();
    const focusStyle = getComputedStyle(input);
    const focused = { outline: focusStyle.outlineStyle, shadow: focusStyle.boxShadow };
    input.value = 'PIP';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const cRect = clear.getBoundingClientRect();
    const clearStyle = getComputedStyle(clear);
    const clearCheck = {
      visible: !clear.hidden && cRect.width > 0,
      fits: cRect.top >= wRect.top - 0.5 && cRect.bottom <= wRect.bottom + 0.5,
      shadow: clearStyle.boxShadow,
      borderTop: clearStyle.borderTopWidth,
    };
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.blur();
    return { idle, focused, clearCheck };
  });
  assert.ok(searchBox.idle.topOk && searchBox.idle.bottomOk && searchBox.idle.heightOk, 'PI Plan #search fits inside wrapper: ' + JSON.stringify(searchBox.idle));
  assert.equal(searchBox.idle.bg, 'rgba(0, 0, 0, 0)', 'PI Plan #search has transparent background');
  assert.equal(searchBox.idle.shadow, 'none', 'PI Plan #search has no inner shadow');
  assert.equal(searchBox.idle.borderTop, '0px', 'PI Plan #search has no inner border');
  assert.equal(searchBox.focused.outline, 'none', 'PI Plan #search delegates focus ring to wrapper');
  assert.equal(searchBox.focused.shadow, 'none', 'PI Plan #search has no inner focus shadow');
  assert.ok(searchBox.clearCheck.visible && searchBox.clearCheck.fits, 'clear button fits inside wrapper: ' + JSON.stringify(searchBox.clearCheck));
  assert.equal(searchBox.clearCheck.shadow, 'none', 'clear button has no shadow');
  assert.equal(searchBox.clearCheck.borderTop, '0px', 'clear button has no border');

  // Groups follow the demo ranks 1, 2, 0, then empty.
  const ranks = await page.js(sel => [...document.querySelectorAll(sel + ' tr.group-row .change-backlog-rank')].map(el => el.textContent.trim()), table);
  assert.deepEqual(ranks, ['Rank 1', 'Rank 2', 'Rank 0', 'Rank —']);
  // All sibling stories under candidate Changes appear: PIP-109 (already in Basket 2603) is read-only with no checkbox,
  // and PIP-601/602/603 (team-Payments) appear as selectable context rows.
  const keys = await page.js(sel => [...document.querySelectorAll(sel + ' tr[data-hierarchy-key]')].map(row => row.dataset.hierarchyKey), table);
  assert.ok(keys.includes('PIP-109'), 'already-basketed sibling PIP-109 is shown read-only: ' + keys);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' [data-pick-key="PIP-109"]'), table), false, 'already-basketed sibling has no checkbox');
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' tr[data-hierarchy-key="PIP-109"] [data-story-indicator-tooltip="Already in basket 2603 · read-only"]'), table), true);
  assert.ok(keys.includes('PIP-601') && keys.includes('PIP-602') && keys.includes('PIP-603'), 'other-team siblings shown: ' + keys);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' tr.context-row[data-hierarchy-key="PIP-601"] [data-pick-key="PIP-601"]'), table), true, 'other-team unbasketed sibling is selectable');
  assert.equal(await page.js(sel => [...document.querySelectorAll(sel + ' tr.context-row .context-team')].every(badge => !badge.getClientRects().length), table), true, 'team badges stay out of the number column');
  // Every group heading has a checkbox.
  assert.equal(await page.js(sel => document.querySelectorAll(sel + ' tr.group-row .hierarchy-pick-group').length, table), 4);

  // Compact Change Dev Time gauge sits immediately to the right of the Change badge on one line and updates live.
  const gaugeCheck = id => page.js(({sel, id}) => {
    const el = document.querySelector(`${sel} [data-pi-change-gauge="${id}"]`);
    if (!el) return null;
    const row = el.closest('tr.group-row');
    const badge = row.querySelector('.issue-type-tag.type-change');
    const gRect = el.getBoundingClientRect();
    const bRect = badge.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    const track = el.querySelector('.pi-cg-track');
    return {
      state: el.dataset.state,
      selected: el.dataset.selected,
      pct: el.querySelector('.pi-cg-pct')?.textContent || '',
      covered: el.querySelector('.pi-cg-covered')?.textContent || '',
      left: el.querySelector('.pi-cg-left')?.textContent || '',
      title: el.title,
      ariaNow: track?.getAttribute('aria-valuenow') || '',
      ariaMax: track?.getAttribute('aria-valuemax') || '',
      rightOfBadge: gRect.left >= bRect.right - 1,
      gapFromBadge: Math.round(gRect.left - bRect.right),
      sameLine: Math.abs((gRect.top + gRect.height / 2) - (bRect.top + bRect.height / 2)) <= 3,
      gaugeHeight: Math.round(gRect.height),
      rowHeight: Math.round(rRect.height)
    };
  }, {sel: table, id});
  const g100 = await gaugeCheck('change:PIP-100');
  assert.ok(g100, 'PIP-100 has a Change Dev Time gauge');
  assert.equal(g100.state, 'partial');
  assert.equal(g100.selected, '0');
  assert.equal(g100.pct, '10%');
  assert.equal(g100.covered, '12/122 h');
  assert.equal(g100.left, '110 h left');
  assert.equal(g100.ariaNow, '12');
  assert.equal(g100.ariaMax, '122');
  assert.ok(g100.rightOfBadge && g100.gapFromBadge <= 24, `gauge sits right of Change badge (${g100.gapFromBadge}px)`);
  assert.ok(g100.sameLine, 'gauge shares the single heading line');
  assert.ok(g100.gaugeHeight <= 24, `compact gauge height: ${g100.gaugeHeight}px`);
  assert.ok(g100.rowHeight <= (appearance === 'jira' ? 36 : 48), `compact row height in ${appearance}: ${g100.rowHeight}px`);
  const g200 = await gaugeCheck('change:PIP-200');
  assert.equal(g200.pct, '0%');
  assert.equal(g200.covered, '0/50 h');
  assert.equal(g200.left, '50 h left');
  assert.match(g200.title, /1 story without Dev Time/);
  // Live updates on ticking individual story & group checkbox with zero network requests.
  await page.js(() => {
    window.__gaugeApiCalls = [];
    const orig = window.fetch;
    window.fetch = (input, options) => { window.__gaugeApiCalls.push(String(typeof input === 'string' ? input : input.url)); return orig(input, options); };
    document.querySelector('[data-pick-key="PIP-101"]').click();
  });
  const g100One = await gaugeCheck('change:PIP-100');
  assert.equal(g100One.selected, '1');
  assert.equal(g100One.pct, '43%');
  assert.equal(g100One.covered, '52/122 h');
  assert.equal(g100One.left, '70 h left');
  assert.equal(g100One.ariaNow, '52');
  await page.js(() => document.querySelector('[data-pick-group="change:PIP-100"]').click());
  const g100All = await gaugeCheck('change:PIP-100');
  assert.equal(g100All.state, 'done');
  assert.equal(g100All.pct, '100%');
  assert.equal(g100All.covered, '122/122 h');
  assert.equal(g100All.left, 'All in');
  assert.equal(g100All.ariaNow, '122');
  assert.deepEqual(await page.js(() => window.__gaugeApiCalls.filter(u => u.includes('/api/'))), []);
  await page.js(() => document.querySelector('[data-pick-group="change:PIP-100"]').click());
  const g100Reset = await gaugeCheck('change:PIP-100');
  assert.equal(g100Reset.state, 'partial');
  assert.equal(g100Reset.selected, '0');
  assert.equal(g100Reset.pct, '10%');
  assert.equal(g100Reset.covered, '12/122 h');
  assert.equal(g100Reset.left, '110 h left');

  // The expanded dependency keeps its level, issue icon and badges aligned without shifting columns.
  const checkDependency = sel => page.js(async sel => {
    const grid = () => document.querySelector(sel);
    const widths = () => [...grid().tHead.rows[0].cells].map(cell => cell.offsetWidth);
    const before = widths();
    const toggle = () => grid().querySelector('tr.story-row[data-hierarchy-key="PIP-102"] .dependency-toggle').click();
    toggle();
    await PIPlannerStoryHierarchy.pendingTransition;
    const row = grid().querySelector('tr.dependency-column-row[data-hierarchy-key="PIP-101"]');
    const box = el => el.getBoundingClientRect();
    const badges = [...row.querySelectorAll('.hierarchy-level,.dependency-relation-label > *')];
    const centers = [...badges, row.querySelector('.issue-link'), row.querySelector('.sp-tree-icon')].map(el => {
      const r = box(el);
      return r.y + r.height / 2;
    });
    const result = {
      before, after: widths(),
      heights: badges.map(el => box(el).height),
      centerSpread: Math.max(...centers) - Math.min(...centers),
      fits: badges.every(el => box(el).right <= box(el.closest('td')).right && box(el).left >= box(el.closest('td')).left)
    };
    toggle();
    await PIPlannerStoryHierarchy.pendingTransition;
    return result;
  }, sel);
  const dependency = await checkDependency(table);
  assert.deepEqual(dependency.after, dependency.before);
  assert.ok(dependency.fits, 'badges fit in their columns');
  if (appearance === 'modern') {
    assert.equal(dependency.heights.length, 4);
    assert.equal(new Set(dependency.heights).size, 1, 'same height for level, relation, issue type and technology');
    assert.ok(dependency.centerSpread <= 1, 'badges align with the icon and issue key');
  }

  // A candidate brings in non-candidate siblings and unexpanded dependencies across teams.
  assert.equal(keys.length, 14);
  assert.ok(keys.includes('PIP-604'));
  const bulkState = () => page.js(() => {
    const box = document.querySelector('[data-pi-select-all]');
    return [box.checked, box.indeterminate, document.querySelector('[data-pi-apply]').textContent.trim()];
  });
  const clickAll = () => page.js(() => document.querySelector('[data-pi-select-all]').click());
  const clickChange = () => page.js(() => document.querySelector('[data-pick-group="change:PIP-200"]').click());
  await clickChange();
  assert.deepEqual(await bulkState(), [false, true, 'Apply 4 to basket 2605']);
  await clickChange();
  assert.deepEqual(await bulkState(), [false, false, 'Apply 0 to basket 2605']);
  await clickAll();
  assert.deepEqual(await bulkState(), [true, false, 'Apply 14 to basket 2605']);
  await page.js(() => document.querySelector('[data-pi-apply]').click());
  await page.until(() => document.querySelector('dialog.uxd[open] .uxd-cancel'));
  const preview = await page.js(() => [...document.querySelectorAll('dialog.uxd[open] .uxd-items li')].map(li => li.textContent.split(' ')[0]));
  assert.deepEqual(preview.sort(), [...keys.filter(k => k !== 'PIP-109'), 'PIP-901'].sort(), 'review shows every eligible story once, including hidden dependencies');
  await page.js(() => document.querySelector('dialog.uxd[open] .uxd-cancel').click());
  await page.until(() => !document.querySelector('[data-pi-select-all]').disabled);
  await clickAll();
  assert.deepEqual(await bulkState(), [false, false, 'Apply 0 to basket 2605']);

  // A filtered bulk selection covers the matching story and its collapsed dependency.
  await page.js(() => {
    document.querySelector('#pi-plan-host th .col-filter-btn').click();
    const search = document.querySelector('.col-filter-search');
    search.value = 'PIP-201';
    search.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('.col-filter-menu [data-act="ok"]').click();
  });
  await page.until(() => document.querySelector('.pi-select-all b')?.textContent === '2');
  await clickAll();
  assert.deepEqual(await bulkState(), [true, false, 'Apply 2 to basket 2605']);
  await page.js(() => {
    const search = document.querySelector('#pi-plan-host #search');
    search.value = 'no-matching-pi-story';
    search.dispatchEvent(new Event('input', {bubbles:true}));
  });
  await page.until(() => !!document.querySelector('#pi-plan-host .pi-plan-empty'));
  await page.js(() => document.querySelector('#pi-plan-host .hierarchy-table-tools [data-pi-clear-filters]').click());
  assert.equal(await page.js(() => document.querySelector('#pi-plan-host #search').value), '');
  await page.until(() => document.querySelector('.pi-select-all b')?.textContent === '14');
  assert.deepEqual(await bulkState(), [false, true, 'Apply 2 to basket 2605']);
  await clickAll();
  await clickAll();

  // The target basket's Team issue supplies the split. Only TSR hours are available for stories.
  const capacity = () => page.js(() => {
    const strip = document.querySelector('.pi-cap-strip');
    const metric = key => strip.querySelector('[data-pi-summary="' + key + '"]').textContent;
    return {
      tone: strip.parentNode.dataset.tone, percent: metric('fill-pct'), left: metric('remaining'),
      totals: ['capacity', 'bug-capacity', 'buffer-capacity', 'total-capacity'].map(metric),
      split: [...strip.querySelectorAll('.pi-allocation-track span')].map(el => Math.round(parseFloat(el.style.width))),
      selected: metric('ticked'), height: strip.offsetHeight
    };
  });
  const initial = await capacity();
  assert.deepEqual(initial.totals, ['260 h', '74 h', '37 h', '371 h']);
  assert.deepEqual(initial.split, [70, 20, 10]);
  assert.equal(initial.percent, '62%');
  assert.equal(await page.js(() => document.querySelector('.pi-cap-item[data-metric="plannable"]').textContent.trim()), '3.9 plannable FTE');
  assert.equal(initial.left, '100 h');
  const toggle = key => page.js(key => document.querySelector('[data-pick-key="' + key + '"]').click(), key);
  for (const key of ['PIP-101', 'PIP-102', 'PIP-201']) await toggle(key);
  assert.equal((await capacity()).tone, 'near');
  await toggle('PIP-301');
  const over = await capacity();
  assert.equal(over.tone, 'warning');
  assert.equal(over.percent, '106%');
  assert.equal(over.left, '16 h');
  assert.equal(over.height, initial.height);
  const ringColor = () => page.js(() => getComputedStyle(document.querySelector('.pi-load-ring')).backgroundColor);
  assert.equal(await ringColor(), 'rgb(235, 112, 9)');
  await toggle('PIP-302');
  assert.equal((await capacity()).percent, '111%');
  assert.equal((await capacity()).tone, 'over');
  assert.equal(await ringColor(), 'rgb(190, 38, 51)');
  await toggle('PIP-302');
  assert.deepEqual(await capacity(), over);
  for (const key of ['PIP-101', 'PIP-102', 'PIP-201', 'PIP-301']) await toggle(key);
  assert.deepEqual(await capacity(), initial);

  // Framework's combined view counts both technologies without replacing the table or changing ticks.
  await toggle('PIP-101');
  await toggle('PIP-103');
  const techTotals = option => page.js(option => {
    const table = document.querySelector('#pi-plan-host table.story-hierarchy-table');
    document.querySelector('[data-pi-tech="' + option + '"]').click();
    const metric = key => document.querySelector('[data-pi-summary="' + key + '"]').textContent;
    return {
      active: [...document.querySelectorAll('[data-pi-tech][aria-pressed="true"]')].map(b => b.dataset.piTech),
      filled: metric('filled'), selected: metric('ticked'), remaining: metric('remaining'),
      checked: [...document.querySelectorAll('#pi-plan-host .hierarchy-pick:checked')].map(b => b.dataset.pickKey),
      sameTable: table.isConnected
    };
  }, option);
  const selected = {checked: ['PIP-101', 'PIP-103'], sameTable: true};
  assert.deepEqual(await techTotals('dotnet'), {...selected, active: ['dotnet'], filled: '24 h', selected: '+16 h', remaining: '220 h'});
  assert.deepEqual(await techTotals('all'), {...selected, active: ['all'], filled: '184 h', selected: '+56 h', remaining: '20 h'});
  assert.equal(await page.js(() => technology), 'dotnet', 'All leaves Planning on the last individual technology');
  assert.deepEqual(await techTotals('java'), {...selected, active: ['java'], filled: '160 h', selected: '+40 h', remaining: '60 h'});
  await toggle('PIP-101');
  await toggle('PIP-103');

  // Simulate an unavailable Team issue for just one refresh.
  await page.js(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (!String(args[0]).endsWith('/api/jira/pi-plan')) return response;
      window.fetch = original;
      const result = await response.json();
      return Response.json({...result, teamCapacity: {warning: 'Missing Team issue'}, tsrCapacity: null});
    };
    document.querySelector('[data-pi-refresh]').click();
  });
  await page.until(() => document.querySelector('.pi-plan-summary[data-tone="missing"]'));
  const missing = await capacity();
  assert.equal(missing.percent, '—');
  assert.deepEqual(missing.split, []);
  await page.js(() => document.querySelector('[data-pi-refresh]').click());
  await page.until(() => document.querySelector('.pi-plan-summary[data-tone="healthy"]'));
  assert.deepEqual(await capacity(), initial);

  // The old-stage row carries its tag.
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' tr[data-hierarchy-key="PIP-201"] [data-story-indicator-tooltip="Old stage 2603-03 will be cleared"]'), table), true);

  // A 1024px window: the toolbar and summary wrap inside the host, so Apply stays on screen.
  await page.size(1024, 768);
  await page.js(settle);
  const narrow = await page.js(sel => {
    const host = document.querySelector(sel).getBoundingClientRect(), apply = document.querySelector('[data-pi-apply]').getBoundingClientRect();
    const summary = document.querySelector('.pi-plan-summary');
    return {host: [host.left, host.right], apply: [apply.left, apply.right], inner: innerWidth, scroll: summary.scrollWidth, client: summary.clientWidth};
  }, host);
  assert.ok(narrow.apply[0] >= narrow.host[0] - 1 && narrow.apply[1] <= narrow.host[1] + 1 && narrow.apply[1] <= narrow.inner, 'Apply inside the host at 1024px: ' + JSON.stringify(narrow));
  assert.ok(narrow.scroll <= narrow.client, 'summary does not overflow at 1024px: ' + JSON.stringify(narrow));
  assert.ok((await checkDependency(table)).fits, 'wrapped badges stay inside the narrow summary');
  await page.size(390, 844);
  await page.js(settle);
  assert.ok(await page.js(() => {
    const strip = document.querySelector('.pi-cap-strip');
    return strip.scrollWidth <= strip.clientWidth && strip.getBoundingClientRect().right <= innerWidth;
  }), 'capacity fits on mobile');
  await page.size(1440, 950);
  await page.js(settle);

  // Ticking two rows updates the summary without a request.
  await page.js(() => {
    window.__apiCalls = [];
    const fetch = window.fetch;
    window.fetch = (input, options) => { window.__apiCalls.push(String(typeof input === 'string' ? input : input.url)); return fetch(input, options); };
  });
  const before = await page.js(() => ({ticked: document.querySelector('[data-pi-summary="ticked"]').textContent,
    customers: document.querySelector('.pi-plan-customers').textContent}));
  assert.equal(before.ticked, '+0 h');
  const picked = await page.js(sel => {
    const boxes = [...document.querySelectorAll(sel + ' tr.story-row .hierarchy-pick')].slice(0, 2);
    boxes.forEach(box => box.click());
    return boxes.map(box => ({key: box.dataset.pickKey, hours: Number(box.closest('tr').querySelector('td[data-col="dev-time"]').textContent.replace(/[^0-9.]/g, ''))}));
  }, table);
  const after = await page.js(() => ({ticked: document.querySelector('[data-pi-summary="ticked"]').textContent,
    customers: document.querySelector('.pi-plan-customers').textContent, apply: document.querySelector('[data-pi-apply]').textContent.trim()}));
  assert.equal(after.ticked, `+${picked[0].hours + picked[1].hours} h`);
  assert.notEqual(after.customers, before.customers, 'customer list follows the ticks');
  assert.equal(after.apply, 'Apply 2 to basket 2605');
  assert.deepEqual(await page.js(() => window.__apiCalls.filter(url => url.includes('/api/'))), [], 'ticking sends no request');

  // A reload keeps the ticks (this browser only); another team has its own.
  await page.open(`${origin}/planner.html?sandbox=1&team=Framework&basket=2603`);
  await page.until(ready);
  if (!(await page.js(sel => !!document.querySelector(sel), host))) await page.js(() => document.querySelector('#nav [data-view="PI Plan"]').click());
  await page.until(sel => document.querySelector(sel + ' tr.story-row'), table);
  const checked = () => page.js(sel => [...document.querySelectorAll(sel + ' .hierarchy-pick:checked')].map(box => box.dataset.pickKey), table);
  assert.deepEqual((await checked()).sort(), picked.map(p => p.key).sort(), 'ticks persist after a reload');
  await page.js(() => { const s = document.querySelector('#pi-plan-team'); s.value = 'Payments'; s.dispatchEvent(new Event('change', {bubbles:true})); });
  await page.until(sel => document.querySelector(sel + ' tr.story-row[data-hierarchy-key^="PIP-6"]'), table);
  assert.deepEqual(await checked(), [], 'Payments has its own (empty) ticks');
  await page.js(() => { const s = document.querySelector('#pi-plan-team'); s.value = 'Framework'; s.dispatchEvent(new Event('change', {bubbles:true})); });
  await page.until(sel => document.querySelector(sel + ' tr.story-row[data-hierarchy-key="PIP-101"]'), table);
  assert.deepEqual((await checked()).sort(), picked.map(p => p.key).sort());

  // Apply: one request for the chunk even when the button is clicked twice, the button stays disabled while it runs.
  await page.js(() => {
    window.__applyCalls = 0;
    const fetch = window.fetch;
    window.fetch = (input, options) => { if (String(typeof input === 'string' ? input : input.url).includes('/api/jira/pi-plan/apply')) window.__applyCalls++; return fetch(input, options); };
    const button = document.querySelector('[data-pi-apply]');
    button.click(); button.click();
  });
  await page.until(() => document.querySelector('dialog.uxd[open] .uxd-ok'));
  assert.match(await page.js(() => document.querySelector('dialog.uxd[open] .uxd-body').textContent),
    /Set Basket 2605 on 2 stories \(\d+ h\) in Jira\..*The basket changes for every team on these stories\./s);
  await page.js(() => document.querySelector('dialog.uxd[open] .uxd-ok').click());
  assert.equal(await page.js(() => document.querySelector('[data-pi-apply]').disabled), true, 'disabled while running');
  await page.until(() => document.querySelector('dialog.pi-plan-result[open]'), null, 20000);
  const result = await page.js(() => [...document.querySelectorAll('dialog.pi-plan-result [data-outcome="moved"] li')].map(li => li.textContent));
  assert.equal(result.length, 2, 'two moved: ' + result);
  assert.equal(await page.js(() => window.__applyCalls), 1, 'one apply request for one chunk');
  await page.js(() => document.querySelector('dialog.pi-plan-result .uxd-ok').click());
  await page.until(({sel, keys}) => keys.every(k => !document.querySelector(`${sel} [data-pick-key="${k}"]`)) && document.querySelector(sel + ' tr.story-row'), {sel: table, keys: picked.map(p => p.key)});
  assert.deepEqual(await checked(), []);
  assert.equal(await page.js(() => document.querySelector('[data-pi-apply]').disabled), true, 'nothing ticked: Apply is disabled');

  // PIP-402's save is reported unconfirmed (the sandbox's stand-in for a lost answer). Check save status uses PI
  // Plan's own route: the shared stage-status check only takes Stories planned here, and PIP-402 isn't one.
  const tick = key => page.js(({sel, key}) => document.querySelector(`${sel} [data-pick-key="${key}"]`).click(), {sel: table, key});
  const applyTicked = async () => {
    await page.js(() => document.querySelector('[data-pi-apply]').click());
    await page.until(() => document.querySelector('dialog.uxd[open] .uxd-ok'));
    await page.js(() => document.querySelector('dialog.uxd[open] .uxd-ok').click());
    await page.until(() => document.querySelector('dialog.pi-plan-result[open]'), null, 20000);
  };
  await tick('PIP-402');
  await applyTicked();
  assert.equal(await page.js(() => document.querySelector('dialog.pi-plan-result [data-outcome="unconfirmed"] [data-pi-status]')?.dataset.piStatus), 'PIP-402');
  await page.js(() => {
    window.__statusCalls = [];
    const fetch = window.fetch;
    window.fetch = (input, options) => { const url = String(typeof input === 'string' ? input : input.url); if (/status/.test(url)) window.__statusCalls.push(url); return fetch(input, options); };
    document.querySelector('dialog.pi-plan-result [data-pi-status="PIP-402"]').click();
  });
  await page.until(() => /Confirmed saved in Jira\./.test(document.querySelector('dialog.pi-plan-result .pi-plan-status').textContent));
  assert.deepEqual(await page.js(() => window.__statusCalls.map(url => new URL(url, location.href).pathname)), ['/api/jira/pi-plan/status']);
  assert.equal(await page.js(async () => { try { await api('/api/jira/stage-status', {key: 'PIP-402'}); return 'answered'; } catch (error) { return error.message; } }),
    'Choose a story belonging to a configured PRD team.', 'the sandbox refuses an unstored key, as the server does');
  await page.js(() => document.querySelector('dialog.pi-plan-result .uxd-ok').click());
  await page.until(sel => !document.querySelector(sel + ' [data-pick-key="PIP-402"]') && document.querySelector(sel + ' tr.story-row'), table);

  // A story the server's gate held (an earlier save still unconfirmed) gets the Check save status button too.
  await tick('PIP-401');
  await page.js(() => {
    const fetch = window.fetch;
    window.fetch = (input, options) => String(typeof input === 'string' ? input : input.url).includes('/api/jira/pi-plan/apply')
      ? Promise.resolve(new Response(JSON.stringify({basket: '2605', results: [{key: 'PIP-401', outcome: 'failed',
        reason: 'An earlier save of this issue is unconfirmed. Check it in Jira first.', clearedStage: ''}]}), {status: 200, headers: {'Content-Type': 'application/json'}}))
      : fetch(input, options);
  });
  await applyTicked();
  assert.equal(await page.js(() => document.querySelector('dialog.pi-plan-result [data-outcome="failed"] [data-pi-status]')?.dataset.piStatus), 'PIP-401');
  await page.js(() => document.querySelector('dialog.pi-plan-result [data-pi-status="PIP-401"]').click());
  await page.until(() => /No PI Plan save to check for PIP-401\./.test(document.querySelector('dialog.pi-plan-result .pi-plan-status').textContent));
  await page.js(() => document.querySelector('dialog.pi-plan-result .uxd-ok').click());
  await page.until(() => !document.querySelector('dialog.pi-plan-result'));

  // No known account name: ticks stay in memory and never reach storage. A ticked story outside the counted
  // hours (PIP-103 is .NET; Framework counts Java) is named in the confirmation, and Cancel sends nothing.
  await page.js(() => { jiraInfo = null; workspaceAccount = ''; render(); });
  await page.until(sel => document.querySelector(sel + ' tr.story-row[data-hierarchy-key="PIP-103"]'), table);
  assert.deepEqual(await checked(), [], 'no ticks carried over from the named account');
  await page.js(sel => document.querySelector(sel + ' [data-pick-key="PIP-103"]').click(), table);
  assert.deepEqual(await checked(), ['PIP-103']);
  assert.deepEqual(await page.js(() => { const keys = []; for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i)); return keys.filter(k => k.startsWith('sp-pi-plan::')); }), [],
    'ticks without an account are not stored');
  await page.js(() => { window.__applyCalls = 0; document.querySelector('[data-pi-apply]').click(); });
  await page.until(() => document.querySelector('dialog.uxd[open] .uxd-cancel'));
  assert.match(await page.js(() => document.querySelector('dialog.uxd[open] .uxd-body').textContent),
    /Set Basket 2605 on 1 story \(0 h\) in Jira\. 1 of them isn't counted in the hours \(cancelled or other technology\)\./);
  await page.js(() => document.querySelector('dialog.uxd[open] .uxd-cancel').click());
  await page.until(() => !document.querySelector('dialog.uxd[open]') && !document.querySelector('[data-pi-apply]').disabled);
  assert.equal(await page.js(() => window.__applyCalls), 0, 'Cancel sends nothing');

  // No team available: a plain empty state, no endless loading.
  assert.equal(await page.js(async sel => {
    const teams = data.teams; data = {...data, teams: []}; render();
    await new Promise(resolve => setTimeout(resolve, 100));
    const text = document.querySelector(sel)?.textContent || '';
    data = {...data, teams}; render();
    return text.includes('No team available.') && !text.includes('Loading candidate stories');
  }, host), true);

  // Manually add a non-candidate Change (PIP-700): sign back in so storage is account-scoped.
  await page.open(`${origin}/planner.html?sandbox=1&team=Framework&basket=2603`);
  await page.until(ready);
  if (!(await page.js(sel => !!document.querySelector(sel), host))) await page.js(() => document.querySelector('#nav [data-view="PI Plan"]').click());
  await page.until(sel => document.querySelector(sel + ' tr.story-row'), table);
  await page.js(() => document.querySelector('[data-pi-add-toggle]').click());
  await page.until(() => document.querySelector('#pi-plan-change-key'));
  // Invalid key shows inline error.
  await page.js(() => {
    const input = document.querySelector('#pi-plan-change-key');
    input.value = 'not a key';
    input.dispatchEvent(new Event('input', {bubbles:true}));
    document.querySelector('[data-pi-add-form]').dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}));
  });
  await page.until(() => /Enter a Change key/.test(document.querySelector('#pi-plan-add-feedback')?.textContent || ''));
  // All-basketed Change (PIP-800) shows clear error and adds no chip.
  await page.js(() => {
    const input = document.querySelector('#pi-plan-change-key');
    input.value = 'PIP-800';
    input.dispatchEvent(new Event('input', {bubbles:true}));
    document.querySelector('[data-pi-add-form]').dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}));
  });
  await page.until(() => /PIP-800 has no unbasketed stories/.test(document.querySelector('#pi-plan-add-feedback')?.textContent || ''));
  assert.equal(await page.js(() => document.querySelectorAll('.pi-plan-manual-chip').length), 0);
  // Expanded dependent stories: unbasketed PIP-901 is selectable; basketed PIP-902 is read-only (no checkbox).
  await page.js(sel => document.querySelector(sel + ' tr.story-row[data-hierarchy-key="PIP-201"] .dependency-toggle').click(), table);
  await page.until(sel => !!document.querySelector(sel + ' tr.dependency-column-row[data-hierarchy-key="PIP-901"]'), table);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' tr.dependency-column-row[data-hierarchy-key="PIP-901"] [data-pick-key="PIP-901"]'), table), true, 'unbasketed dependency is selectable');
  await page.js(sel => document.querySelector(sel + ' tr.story-row[data-hierarchy-key="PIP-301"] .dependency-toggle').click(), table);
  await page.until(sel => !!document.querySelector(sel + ' tr.dependency-column-row[data-hierarchy-key="PIP-902"]'), table);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' tr.dependency-column-row[data-hierarchy-key="PIP-902"] [data-pick-key="PIP-902"]'), table), false, 'basketed dependency has no checkbox');
  // A second path to the same dependency shares the selection and contributes only once.
  await page.js(sel => document.querySelector(sel + ' tr.story-row[data-hierarchy-key="PIP-202"] .dependency-toggle').click(), table);
  await page.until(sel => document.querySelectorAll(sel + ' [data-pick-key="PIP-901"]').length === 2, table);
  // Ticking other-team sibling PIP-601 and dependent PIP-901 keeps Framework capacity at +0 h and notes other team.
  await page.js(() => {
    document.querySelectorAll('#pi-plan-host .hierarchy-pick:checked').forEach(box => box.click());
    document.querySelector('[data-pick-key="PIP-601"]').click();
    document.querySelector('[data-pick-key="PIP-901"]').click();
  });
  assert.equal(await page.js(() => document.querySelector('[data-pi-summary="ticked"]').textContent), '+0 h');
  assert.match(await page.js(() => document.querySelector('[data-pi-el="notes"]').textContent), /2 ticked stories belong to another team/);
  assert.equal(await page.js(() => document.querySelector('[data-pi-apply]').textContent.trim()), 'Apply 2 to basket 2605');
  // Apply PIP-601 and PIP-901 together: both move out of selectable state.
  await page.js(() => document.querySelector('[data-pi-apply]').click());
  await page.until(() => document.querySelector('dialog.uxd[open] .uxd-ok'));
  assert.match(await page.js(() => document.querySelector('dialog.uxd[open] .uxd-body').textContent), /2 stories belong to another team.*1 story is a dependent story/s);
  await page.js(() => document.querySelector('dialog.uxd[open] .uxd-ok').click());
  await page.until(() => document.querySelector('dialog.pi-plan-result[open]'), null, 20000);
  assert.equal(await page.js(() => document.querySelectorAll('dialog.pi-plan-result [data-outcome="moved"] li').length), 2);
  await page.js(() => document.querySelector('dialog.pi-plan-result .uxd-ok').click());
  await page.until(sel => !document.querySelector(sel + ' [data-pick-key="PIP-601"]'), table);
  // Collapse PIP-201 & PIP-301 cleanly.
  await page.js(async sel => {
    document.querySelector(sel + ' tr.story-row[data-hierarchy-key="PIP-201"] .dependency-toggle')?.click();
    await PIPlannerStoryHierarchy.pendingTransition;
    document.querySelector(sel + ' tr.story-row[data-hierarchy-key="PIP-301"] .dependency-toggle')?.click();
    await PIPlannerStoryHierarchy.pendingTransition;
  }, table);
  // Group checkbox for PIP-100 selects only unbasketed stories under PIP-100 (not basketed PIP-109).
  await page.until(sel => !!document.querySelector(sel + ' [data-pick-group="change:PIP-100"]'), table);
  await page.js(sel => document.querySelector(sel + ' [data-pick-group="change:PIP-100"]').click(), table);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' [data-pick-key="PIP-103"]')?.checked, table), true);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' [data-pick-key="PIP-109"]'), table), false);
  await page.js(() => document.querySelectorAll('#pi-plan-host .hierarchy-pick:checked').forEach(box => box.click()));

  // Add PIP-700 (non-candidate Change): PIP-701, PIP-702, PIP-704 (team-Payments, selectable), and PIP-703 (Basket 2603, read-only) all appear.
  await page.js(() => {
    const input = document.querySelector('#pi-plan-change-key');
    input.value = 'pip-700';
    input.dispatchEvent(new Event('input', {bubbles:true}));
    document.querySelector('[data-pi-add-form]').dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}));
  });
  await page.until(sel => document.querySelector(sel + ' tr[data-hierarchy-key="PIP-701"]'), table);
  const manualKeys = await page.js(sel => [...document.querySelectorAll(sel + ' tr[data-hierarchy-key]')].map(r => r.dataset.hierarchyKey), table);
  assert.ok(['PIP-701', 'PIP-702', 'PIP-703', 'PIP-704'].every(k => manualKeys.includes(k)), 'all sibling stories added: ' + manualKeys);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' [data-pick-key="PIP-703"]'), table), false, 'basketed PIP-703 is read-only');
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' [data-pick-key="PIP-704"]'), table), true, 'other-team PIP-704 is selectable');
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' tr[data-hierarchy-key="PIP-701"] [data-story-indicator-tooltip="Added manually · not marked Candidate in Jira"]'), table), true);
  assert.equal(await page.js(sel => !!document.querySelector(sel + ' tr[data-hierarchy-key="PIP-702"] [data-story-indicator-tooltip="Old stage 2603-04 will be cleared"]'), table), true);
  assert.equal(await page.js(() => document.querySelectorAll('.pi-plan-manual-chip').length), 1);
  // Persian summary on manually added Change uses computed RTL direction.
  assert.ok(await page.js(() => {
    const blocks = [...document.querySelectorAll('#pi-plan-host [lang="fa"]')];
    return blocks.length > 0 && blocks.every(el => el.dir === 'rtl' && getComputedStyle(el).direction === 'rtl');
  }), 'Persian blocks with manual Change have computed RTL direction');
  // Ticking PIP-701 updates summary with zero network requests (untick any leftover tick from earlier steps first).
  await page.js(() => {
    document.querySelectorAll('#pi-plan-host .hierarchy-pick:checked').forEach(box => box.click());
    window.__manualApiCalls = [];
    const orig = window.fetch;
    window.fetch = (input, options) => { window.__manualApiCalls.push(String(typeof input === 'string' ? input : input.url)); return orig(input, options); };
    document.querySelector('[data-pick-key="PIP-701"]').click();
  });
  assert.equal(await page.js(() => document.querySelector('[data-pi-summary="ticked"]').textContent), '+28 h');
  assert.deepEqual(await page.js(() => window.__manualApiCalls.filter(u => u.includes('/api/'))), []);
  // Reload keeps PIP-700 and the PIP-701 tick for Framework, not Payments.
  await page.open(`${origin}/planner.html?sandbox=1&team=Framework&basket=2603`);
  await page.until(ready);
  if (!(await page.js(sel => !!document.querySelector(sel), host))) await page.js(() => document.querySelector('#nav [data-view="PI Plan"]').click());
  await page.until(sel => document.querySelector(sel + ' tr[data-hierarchy-key="PIP-701"]'), table);
  assert.equal(await page.js(() => document.querySelector('[data-pick-key="PIP-701"]')?.checked), true);
  await page.js(() => { const s = document.querySelector('#pi-plan-team'); s.value = 'Payments'; s.dispatchEvent(new Event('change', {bubbles:true})); });
  await page.until(sel => document.querySelector(sel + ' tr.story-row[data-hierarchy-key^="PIP-6"]'), table);
  assert.equal(await page.js(() => document.querySelectorAll('.pi-plan-manual-chip').length), 0, 'Payments has no manual Changes');
  await page.js(() => { const s = document.querySelector('#pi-plan-team'); s.value = 'Framework'; s.dispatchEvent(new Event('change', {bubbles:true})); });
  await page.until(sel => document.querySelector(sel + ' tr[data-hierarchy-key="PIP-701"]'), table);
  // Apply PIP-701: confirm dialog notes non-candidate; PIP-701 becomes read-only (no checkbox) while PIP-700 chip stays for PIP-702.
  await page.js(() => document.querySelector('[data-pi-apply]').click());
  await page.until(() => document.querySelector('dialog.uxd[open] .uxd-ok'));
  assert.match(await page.js(() => document.querySelector('dialog.uxd[open] .uxd-body').textContent), /not marked Candidate in Jira\./);
  await page.js(() => document.querySelector('dialog.uxd[open] .uxd-ok').click());
  await page.until(() => document.querySelector('dialog.pi-plan-result[open]'), null, 20000);
  await page.js(() => document.querySelector('dialog.pi-plan-result .uxd-ok').click());
  await page.until(sel => !document.querySelector(sel + ' [data-pick-key="PIP-701"]') && !!document.querySelector(sel + ' [data-pick-key="PIP-702"]'), table);
  assert.equal(await page.js(() => document.querySelectorAll('.pi-plan-manual-chip').length), 1);
  // Removing the PIP-700 chip removes PIP-702 cleanly.
  await page.js(() => document.querySelector('[data-pi-remove-change="PIP-700"]').click());
  await page.until(sel => !document.querySelector(sel + ' tr[data-hierarchy-key="PIP-702"]'), table);
  assert.equal(await page.js(() => document.querySelectorAll('.pi-plan-manual-chip').length), 0);

  // Planning is unchanged: no checkboxes or PI Plan gauges anywhere.
  await page.js(() => document.querySelector('#nav [data-view="Planning"]').click());
  await page.until(() => document.querySelector('.planning-main table.story-hierarchy-table tr.story-row'));
  assert.equal(await page.js(() => document.querySelectorAll('.hierarchy-pick,.hierarchy-pick-group,.pi-change-gauge').length), 0);
  assert.deepEqual(page.errors, []);
}

async function run() {
  const driver = process.env.PIPLANNER_CDP_EDGE === '1' ? await edgeDriver() : await playwrightDriver();
  if (!driver) { console.log('pi-plan browser: skipped (playwright)'); return; }
  const server = http.createServer(async (req, res) => {
    const file = path.resolve(web, '.' + decodeURIComponent(new URL(req.url, 'http://local').pathname));
    if (!file.startsWith(web + path.sep)) return res.writeHead(403).end();
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, {'Content-Type':mime[path.extname(file)] || 'application/octet-stream'}).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const appearance of ['modern', 'jira']) {
      const page = await driver.page(origin);
      try { await steps(page, origin, appearance); } finally { await page.close(); }
      console.log(`pi-plan browser (${appearance}): ok`);
    }
  } finally {
    await driver.close();
    server.close();
  }
}

run().catch(error => { console.error(error); process.exit(1); });
