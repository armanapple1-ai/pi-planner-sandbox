// Uses only fictional data in a disposable sandbox browser context.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';

(async () => {
  const browser = await chromium.launch({channel:'msedge', headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1369, height:800}});
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
    const table = page.getByRole('table', {name:'Story planning'});
    const roots = table.locator('tr.story-row[data-hierarchy-key]');
    const keys = () => roots.evaluateAll(rows => rows.map(row => row.dataset.hierarchyKey));
    await roots.first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const first = await keys();
    assert.equal(first.length, 10);
    await table.getByRole('button', {name:/expand .*dependencies of DEMO-101/i}).click();
    const children = table.locator('tr.dependency-column-row');
    await children.nth(1).waitFor();
    assert.deepEqual(await keys(), first, 'expanded rows do not consume story slots');
    const heights = await children.evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
    assert.ok(heights.every(h => h > 0 && h <= 60), 'dependency heights ' + heights);
    for (const rows of [roots, children]) {
      const directions = await rows.locator('[lang="fa"][dir="rtl"]').evaluateAll(
        blocks => blocks.map(block => getComputedStyle(block).direction));
      assert.ok(directions.length && directions.every(value => value === 'rtl'), 'Persian direction in ' + rows);
    }
    await page.getByRole('button', {name:/next page/i}).click();
    await roots.nth(4).waitFor({state:'detached'});
    const last = await keys();
    assert.equal(last.length, 4);
    assert.equal(new Set([...first, ...last]).size, 14, 'all sandbox stories appear exactly once');
    await page.getByRole('button', {name:/previous page/i}).click();
    await roots.nth(9).waitFor();
    assert.deepEqual(await keys(), first);
    await children.nth(1).waitFor();
    await page.getByLabel('Items per page').selectOption('0');
    await roots.nth(13).waitFor();
    assert.deepEqual(await keys(), [...first,...last]);
    await page.getByLabel('Items per page').selectOption('10');
    await page.getByRole('button', {name:/next page/i}).click();
    await page.locator('#search').fill(first[0]);
    await table.locator('tr.story-row[data-key="DEMO-101"]').waitFor();
    await page.locator('#search').fill('');
    await roots.nth(9).waitFor();
    assert.deepEqual(await keys(),first);
    await page.evaluate(() => jumpToPendingChange('DEMO-303','Priority'));
    await table.locator('tr.story-row[data-key="DEMO-303"]').waitFor();
    assert.deepEqual(await keys(),last);
    assert.deepEqual(errors, []);
    console.log('PASS: Planning pages, expanded dependencies, compact heights ' + heights + ' and Persian direction.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
