// Bugs → Alpha | Beta Live (26 November 2026): clicking Bugs opens two choices right below it.
// Alpha is today's bug view; Beta Live is a placeholder that loads nothing yet.
const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');

async function run() {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1280, 800);
    const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
    await page.goto(`${base}/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning`);
    await page.waitFor('!document.documentElement.classList.contains("planner-starting") && document.querySelector(".story-panel")');
    await page.eval(`document.querySelector('[data-intro-skip]')?.click(); localStorage.removeItem('sp-bug-variant'); bugState.on=false; render();`);

    const bugsTab = '[data-bug-mode="bugs"]';
    const click = selector => page.eval(`document.querySelector(${JSON.stringify(selector)}).click();`);
    const menuItems = () => page.eval(`return [...document.querySelectorAll('.bug-variant-menu [role="menuitemradio"]')].map(item => [item.dataset.bugVariant, item.getAttribute('aria-checked'), !!item.querySelector('svg')]);`);
    const bugCalls = () => page.eval(`return performance.getEntriesByType('resource').filter(e => /\\/api\\/(jira\\/)?bugs/.test(e.name)).length;`);

    // 1. Clicking Bugs from Stories opens the two choices below the Bugs tab, and does not switch yet.
    await click(bugsTab);
    assert.equal(await page.eval(`return !!document.querySelector('.bug-variant-menu');`), true, 'Clicking Bugs opens the choices');
    assert.equal(await page.eval(`return bugState.on;`), false, 'Opening the choices does not leave Stories');
    assert.deepEqual(await menuItems(), [['alpha', 'false', true], ['beta-live', 'false', true]], 'Alpha and Beta Live, each with an icon');
    assert.equal(await page.eval(`return document.querySelector(${JSON.stringify(bugsTab)}).getAttribute('aria-expanded');`), 'true');
    assert(await page.eval(`
      const tab = document.querySelector(${JSON.stringify(bugsTab)}).getBoundingClientRect();
      const menu = document.querySelector('.bug-variant-menu').getBoundingClientRect();
      return menu.top >= tab.bottom - 1 && menu.top - tab.bottom < 16 && Math.abs(menu.left - tab.left) < 40 && menu.right <= innerWidth;
    `), 'The choices sit right below the Bugs tab');
    assert.equal(await page.eval(`return document.activeElement?.dataset.bugVariant;`), 'alpha', 'Focus moves to the first choice');

    // 2. Alpha is today's bug view.
    await click('.bug-variant-menu [data-bug-variant="alpha"]');
    await page.waitFor(`bugState.on && document.querySelector('[data-bug-filter="priority"]')`);
    assert.equal(await page.eval(`return !!document.querySelector('.bug-variant-menu');`), false, 'Choosing closes the menu');
    assert.equal(await page.eval(`return bugState.variant;`), 'alpha');
    assert.equal(await page.eval(`return !!document.querySelector('.bug-panel table') && !!document.querySelector('[data-bug-refresh]') && !!document.querySelector('[data-bug-hide-closed]');`), true, 'Alpha keeps the bug tree and its controls');
    assert.match(await page.eval(`return document.querySelector(${JSON.stringify(bugsTab)}).textContent;`), /Alpha/, 'The Bugs tab names the chosen kind');

    // 3. Beta Live is a placeholder: no bug tree, no bug controls, no bug requests.
    await click(bugsTab);
    assert.deepEqual((await menuItems()).map(([id, on]) => [id, on]), [['alpha', 'true'], ['beta-live', 'false']], 'The current choice is checked');
    const before = await bugCalls();
    await click('.bug-variant-menu [data-bug-variant="beta-live"]');
    await page.waitFor(`document.querySelector('.bug-beta-live')`);
    assert.equal(await page.eval(`return bugState.on && bugState.variant;`), 'beta-live');
    assert.equal(await page.eval(`return !!document.querySelector('.bug-panel table, [data-bug-refresh], [data-bug-hide-closed], #bug-situation-filter');`), false, 'Beta Live shows none of the Alpha bug view');
    assert.match(await page.eval(`return document.querySelector('.bug-beta-live').textContent;`), /Beta Live/);
    assert.equal(await page.eval(`return [...document.querySelectorAll('.column-chooser-btn')].filter(b => getComputedStyle(b).display !== 'none').length;`), 0, 'No Columns button without a table');
    assert.match(await page.eval(`return document.querySelector(${JSON.stringify(bugsTab)}).textContent;`), /Beta Live/);
    assert.equal(await bugCalls(), before, 'Beta Live asks the server for nothing');

    // 4. Keyboard: ↓ on Bugs opens (Enter and Space open it as a native button click), arrows move,
    //    Escape closes and returns focus to Bugs. cdp-edge sends Enter without text, so it cannot press a button here.
    await page.eval(`document.querySelector(${JSON.stringify(bugsTab)}).focus();`);
    await page.key('ArrowDown');
    assert.equal(await page.eval(`return document.activeElement?.dataset.bugVariant;`), 'beta-live', 'Focus starts on the current choice');
    await page.key('ArrowDown');
    assert.equal(await page.eval(`return document.activeElement?.dataset.bugVariant;`), 'alpha', 'Arrow keys wrap around');
    await page.key('Escape');
    assert.equal(await page.eval(`return !document.querySelector('.bug-variant-menu') && document.activeElement?.dataset.bugMode;`), 'bugs');
    assert.equal(await page.eval(`return bugState.variant;`), 'beta-live', 'Escape changes nothing');

    // 5. The choice is remembered in this browser, and Stories still leaves Bugs in one click.
    assert.equal(await page.eval(`return localStorage.getItem('sp-bug-variant');`), 'beta-live');
    await click('[data-bug-mode="stories"]');
    assert.equal(await page.eval(`return bugState.on || !!document.querySelector('.bug-variant-menu');`), false);
    await click(bugsTab);
    assert.equal(await page.eval(`return document.activeElement?.dataset.bugVariant;`), 'beta-live', 'Reopening offers the remembered choice first');
    await page.eval(`document.activeElement.click();`);
    await page.waitFor(`document.querySelector('.bug-beta-live')`);
    await page.eval(`bugState.variant='alpha'; localStorage.setItem('sp-bug-variant','alpha'); bugState.on=false; render();`);

    // 6. A narrow window keeps the menu on screen.
    await page.size(390, 700);
    await click(bugsTab);
    assert(await page.eval(`const r = document.querySelector('.bug-variant-menu').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth;`), 'The menu fits a narrow window');
    await page.key('Escape');

    assert.deepEqual(page.errors, []);
    console.log('Bug variants passed: choices below Bugs, Alpha bug view, Beta Live placeholder without requests, keyboard, remembered choice, narrow window.');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
