const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');

async function run() {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1251, 763);
    const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
    await page.goto(`${base}/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning`);
    await page.waitFor('!document.documentElement.classList.contains("planner-starting") && document.querySelector(".story-panel")');
    await page.eval(`document.querySelector('[data-intro-skip]')?.click();`);

    const trigger = 'button[aria-label="Team and basket"]';
    const option = value => `.sp-pair-menu [data-value="${value}"]`;
    const click = selector => page.eval(`document.querySelector(${JSON.stringify(selector)}).click();`);
    const scope = () => page.eval(`return [selectedPlanningTeams(), basket];`);
    // What the person sees, not only the [hidden] attribute: styles that force display must not win over search.
    const shown = column => page.eval(`
      return [...document.querySelectorAll('.sp-pair-${column} .sp-stage-item')]
        .filter(item => getComputedStyle(item).display !== 'none').map(item => item.dataset.value);
    `);
    const shownGroups = () => page.eval(`
      return [...document.querySelectorAll('.sp-pair-team [data-team-group]')]
        .filter(heading => getComputedStyle(heading).display !== 'none')
        .map(heading => [heading.dataset.teamGroup, heading.querySelector('.team-line-dot') ? 'line' : (heading.querySelector('.team-group-icon svg') ? heading.querySelector('.team-group-icon').dataset.group : '')]);
    `);
    const railLines = () => page.eval(`
      return [...document.querySelectorAll('.sp-line-rail .sp-line-item')]
        .map(btn => [btn.dataset.lineFilter, btn.getAttribute('aria-selected'), btn.querySelector('.sp-line-badge')?.textContent || '']);
    `);
    const search = (column, term) => page.eval(`
      const input = document.querySelector('.sp-pair-${column} input');
      input.focus(); input.value = ${JSON.stringify(term)}; input.dispatchEvent(new Event('input'));
    `);
    await click(trigger);
    assert.equal(await page.eval(`return document.activeElement.getAttribute('aria-label');`), 'Search teams');
    // 3-pane Line rail + Teams + Basket: teams are grouped by delivery Line with compact Analysis/Development/Test badges.
    assert.deepEqual(await shownGroups(), [['Framework', 'line'], ['Core', 'line'], ['Modern', 'line'], ['Interbank', 'line']], 'Teams are grouped under their delivery Lines');
    assert.deepEqual(await railLines(), [
      ['', 'true', '1/10'], ['Framework', 'false', '1/3'], ['Core', 'false', '1'], ['Modern', 'false', '5'], ['Interbank', 'false', '1']
    ], 'Line rail shows All lines and every delivery Line with selected/total counts');
    assert.equal(await page.eval(`return new Set([...document.querySelectorAll('.sp-pair-team .sp-stage-item .team-group-icon.is-compact')].map(el => el.dataset.group)).size;`), 3, 'Compact Analysis, Development and Test badges remain visible on teams');
    // Clicking a Line in the left rail scopes the middle pane to that Line; Select all selects every team in it.
    await click('.sp-line-rail [data-line-filter="Modern"]');
    assert.deepEqual(await shown('team'), ['ApiGateway', 'WebPortal', 'Mobile', 'MobileApp', 'BackOffice'], 'Clicking a Line filters the Teams pane to that Line');
    assert.deepEqual(await shownGroups(), [], 'Single-line view hides the redundant list heading');
    await click('.sp-line-toggle-all');
    assert.equal(await page.eval(`return document.querySelector('.sp-pair-count').textContent;`), '6 teams selected', 'Select all adds every team in the active Line');
    await click('.sp-line-toggle-all');
    assert.equal(await page.eval(`return document.querySelector('.sp-pair-count').textContent;`), '1 team selected', 'Clicking Clear removes that Line’s teams');
    // Searching spans all lines even while a single Line is selected on the rail.
    await search('team', 'inter');
    assert.deepEqual(await shown('team'), ['Payments'], 'Searching by Line matches across all lines');
    await search('team', 'web');
    assert.deepEqual(await shown('team'), ['WebPortal'], 'Searching by name matches across all lines');
    await search('team', 'mobile');
    assert.deepEqual(await shown('team'), ['Mobile', 'MobileApp'], 'Search hides the teams that do not match');
    await search('team', 'Mobile App');
    assert.deepEqual(await shown('team'), ['MobileApp'], 'Spaces in the search are ignored');
    await search('team', 'team-api-gate');
    assert.deepEqual(await shown('team'), ['ApiGateway'], 'The team- prefix and hyphens are ignored');
    await search('team', 'zzz');
    assert.deepEqual(await shown('team'), []);
    assert.deepEqual(await shownGroups(), [], 'A group with no matching team hides its heading');
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.sp-pair-team .sp-team-no-results')).display !== 'none';`), true);
    await click('.sp-line-rail [data-line-filter=""]');
    assert.equal(await page.eval(`return document.querySelector('.sp-pair-team input').value;`), '', 'Clicking All lines clears search');
    await search('team', 'zzz');
    await page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));`);
    assert.equal(await page.eval(`return !!document.querySelector('.sp-pair-menu') && document.querySelector('.sp-pair-team input').value;`), '', 'Escape clears a search first and keeps the menu open');
    assert.equal((await shown('team')).length, 10, 'every sandbox team, QA, Analysts and Gateway included');
    await search('basket', '2604');
    assert.deepEqual(await shown('basket'), ['2604'], 'Basket search hides the baskets that do not match');
    await search('basket', '');
    await page.eval(`document.querySelector('.sp-pair-team input').focus();`);
    await click(option('Payments'));
    await page.eval(`
      const search = document.querySelector('.sp-pair-team input');
      search.value = 'mobile';
      search.dispatchEvent(new Event('input'));
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    `);
    assert.equal(await page.eval(`return document.querySelector('.sp-pair-count').textContent;`), '3 teams selected');
    assert.equal(await page.eval(`return document.querySelector('.sp-pair-team input').value;`), 'mobile');
    assert.deepEqual(await scope(), [['Framework'], '2603']);
    await click(option('2604'));
    assert.equal(await page.eval(`return !!document.querySelector('.sp-pair-active');`), false);
    await click('.sp-pair-actions .primary');
    assert.deepEqual(await scope(), [['Framework', 'Payments', 'Mobile'], '2604']);
    assert.deepEqual(await page.eval(`return [...document.querySelectorAll('.planning-team-result h2')].filter(el=>el.parentElement.classList.contains('planning-team-result')).map(el=>el.textContent);`), ['team-Framework','team-Payments','team-Mobile']);

    await click(trigger);
    await click(option('Payments'));
    await click(option('Framework'));
    await click(option('Mobile'));
    assert.equal(await page.eval(`return document.querySelector('.sp-pair-actions .primary').disabled;`), true);
    await page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    assert.equal(await page.eval(`return document.activeElement.getAttribute('aria-label');`), 'Team and basket');
    assert.deepEqual(await scope(), [['Framework', 'Payments', 'Mobile'], '2604']);

    await page.size(390, 660);
    await click(trigger);
    assert(await page.eval(`
      const bounds = document.querySelector('.sp-pair-menu').getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
    `), 'The team picker fits on a narrow screen');
    await click(option('Payments'));
    await click('.sp-pair-actions .primary');
    assert.deepEqual(await scope(), [['Framework', 'Mobile'], '2604']);

    // Role search ("test", "analy") still finds teams by their Analysis/Development/Test role inside Line grouping.
    await page.eval(`data.teamGroups = { Mobile: 'Analysis', Payments: 'Test' }; render();`);
    await click(trigger);
    await search('team', 'test');
    assert.deepEqual(await shown('team'), ['Payments'], 'Typing a role name lists teams with that role');
    assert.deepEqual(await shownGroups(), [['Interbank', 'line']]);
    await search('team', 'analy');
    // Mobile by its role here; the sandbox's Analysts team by its name.
    assert.deepEqual(await shown('team'), ['Analysts', 'Mobile']);
    await search('team', 'mob');
    assert.deepEqual(await shown('team'), ['Mobile', 'MobileApp']);
    assert.deepEqual(await shownGroups(), [['Modern', 'line']]);
    await page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));`);
    await page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));`);
    assert.equal(await page.eval(`return !!document.querySelector('.sp-pair-menu');`), false, 'A second Escape closes the menu');
    // Fallback: without teamLines, the picker still falls back cleanly to Analysis/Development/Test headings with icons.
    await page.eval(`data.teamLines = {}; render();`);
    await click(trigger);
    assert.deepEqual(await shownGroups(), [['Analysis', 'Analysis'], ['Development', 'Development'], ['Test', 'Test']]);
    await page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));`);
    assert.deepEqual(page.errors, []);
    console.log('Team picker passed: 3-pane line grouping, line rail, select-all, role/line search, narrow screens, and fallback.');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
