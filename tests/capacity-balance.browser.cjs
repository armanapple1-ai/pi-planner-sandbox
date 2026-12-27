// The Framework sandbox has both spare and overloaded sprints.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';

(async () => {
  const browser = await chromium.launch({channel:'msedge', headless:true});
  try {
    const page = await browser.newPage({reducedMotion:'reduce'});
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
    const strip = page.locator('.planning-side .framework-bars');
    const rows = strip.locator('.balance-row');
    await strip.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const amber = ['rgb(151, 84, 0)', 'rgb(233, 154, 33)'];
    const red = ['rgb(194, 30, 48)', 'rgb(225, 45, 64)'];
    const colors = elements => elements.map(row => [
      getComputedStyle(row.querySelector(':is(.capacity-mini-label,.basket-total-label) > :last-child')).color,
      getComputedStyle(row.querySelector('.balance-track > span')).backgroundColor
    ]);
    // Both percentages round to 120%. The actual hours determine severity.
    await strip.evaluate(el => {
      const fixture = document.createElement('div');
      fixture.className = 'framework-sprint balance-test';
      fixture.innerHTML = [120,120.1].map(used =>
        frameworkBalanceRow({stage:'2603-01',tech:'java',used,limit:100}, 30)).join('');
      el.append(fixture);
    });
    const fixture = strip.locator('.balance-test');
    assert.deepEqual(await fixture.locator('.balance-row').evaluateAll(colors), [amber, red]);
    await fixture.evaluate(el => el.remove());
    async function check() {
      const values = await rows.evaluateAll(elements => elements.map(row => {
        const track = row.querySelector('.balance-track');
        const fill = track.querySelector(':scope > span');
        const box = track.getBoundingClientRect(), bar = fill.getBoundingClientRect();
        return {
          used:+row.dataset.used, limit:+row.dataset.limit, scale:+row.dataset.scale,
          basket:!!row.closest('.balance-basket'),
          over:row.classList.contains('balance-over'), width:box.width, height:bar.height,
          left:bar.left-box.left, right:bar.right-box.left, length:bar.width
        };
      }));
      for (const basket of [false, true]) {
        const group = values.filter(v => v.basket === basket);
        assert.equal(group.length, basket ? 2 : 12, 'two technologies for each sprint and basket');
        assert.equal(new Set(group.map(v => v.scale)).size, 1, 'uniform scale within each group');
      }
      assert.ok(values.some(v => v.used > v.limit) && values.some(v => v.used < v.limit));
      const actual = await rows.evaluateAll(colors);
      values.forEach(({used, limit}, index) => {
        if (used > limit) assert.deepEqual(actual[index], used > limit * 1.2 ? red : amber, 'row ' + index);
      });
      for (const v of values) {
        const delta = v.used - v.limit;
        const details = JSON.stringify(v);
        assert.ok(v.width > 0 && v.height > 0 && v.scale >= Math.abs(delta), details);
        assert.equal(v.over, delta > 0, details);
        assert.ok(Math.abs((v.over ? v.left : v.right) - v.width/2) < 1, details);
        assert.ok(Math.abs(v.length - v.width/2 * Math.abs(delta)/v.scale) < 1, details);
      }
      return values.map(v => v.used);
    }
    for (const width of [1707, 1369, 760]) {
      await page.setViewportSize({width, height:900});
      await check();
      await page.screenshot({path:path.resolve('artifacts', 'capacity-balance-' + width + '.png')});
    }
    await page.setViewportSize({width:1707, height:900});
    const before = await check();
    const stage = page.locator('.story-panel select.stage').first();
    const original = await stage.inputValue();
    async function move(value) {
      // The visible stage picker wraps a hidden native select.
      await stage.selectOption(value, {force:true});
      await page.waitForFunction(() => !stageSaving);
      return check();
    }
    assert.notDeepEqual(await move('2603-03'), before);
    assert.deepEqual(await move(original), before);
    assert.deepEqual(errors, []);
    console.log('PASS: Framework balance direction, scale, responsive widths and stage changes.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
