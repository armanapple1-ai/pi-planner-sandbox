// Run with TEMPORARY_TEST_URL pointing to a local planner server. Uses only the browser sandbox.
const assert = require('node:assert/strict');
const {launch} = require('./cdp-edge.cjs');
const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
const planner = base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=';
const ready = '!document.documentElement.classList.contains("planner-starting")';
const settle = `await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));`;

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    // demo.js wraps localStorage after themes.js loads. Keep access to both preference namespaces.
    await page.addInitScript('window.testStorage = localStorage;');
    await page.size(1280, 720);
    await page.goto(planner + 'Planning', 25000);
    await page.waitFor(ready + ' && document.querySelector(".story-panel tr.story-row")', 25000);
    await page.eval(`document.querySelector('[data-intro-skip]')?.click();
      window.firstStory = document.querySelector('.story-panel tr.story-row');`);

    async function measure(width, height) {
      await page.size(width, height);
      return page.eval(settle + `
        const el = selector => document.querySelector(selector);
        const rect = selector => el(selector).getBoundingClientRect();
        const root = document.documentElement;
        const cell = el('.story-panel tr.story-row td.story-summary');
        const rows = [...document.querySelectorAll('.story-panel tr.story-row')];
        return {
          choice: root.dataset.fontSize, sameRow: rows[0] === window.firstStory,
          font: parseFloat(getComputedStyle(cell).fontSize),
          padding: parseFloat(getComputedStyle(cell).paddingTop),
          button: rect('#excel-export').height, nav: rect('.rail nav button').height,
          sidebar: rect('.rail').width, workspace: rect('.workspace').left,
          summaryGap: cell.getBoundingClientRect().left - rect('.story-panel tr.story-row td[data-col="issue-key"]').right,
          direction: getComputedStyle(cell).direction, language: cell.lang,
          visible: rows.filter(row => row.offsetHeight && row.getBoundingClientRect().bottom <= innerHeight).length,
          overflow: root.scrollWidth - root.clientWidth,
          applyFits: el('#apply-jira-batch').scrollWidth <= el('#apply-jira-batch').clientWidth + 1
        };`);
    }

    const compact = await measure(1280, 720);
    const normal = await measure(1440, 900);
    const large = await measure(1920, 1080);
    const short = await measure(1920, 720);
    const wide = await measure(2560, 1440);
    const phone = await measure(390, 844);
    const narrow = await measure(320, 680);
    for (const size of [compact, normal, large, short, wide, phone, narrow]) {
      assert.equal(size.choice, 'auto');
      assert.ok(size.sameRow, 'resizing preserves story nodes');
      assert.equal(size.overflow, 0, 'wide content scrolls inside its own panel');
      assert.equal(size.direction, 'rtl', 'the Persian summary keeps its direction');
      assert.equal(size.language, 'fa');
      assert.ok(Math.abs(size.summaryGap) < 1, 'Summary stays beside Issue Key even when unpinned');
      assert.ok(size.applyFits, 'Apply label fits its button');
    }
    for (const key of ['font', 'padding', 'button', 'nav', 'sidebar']) {
      assert.ok(compact[key] < normal[key] && normal[key] < large[key] && large[key] < wide[key], key);
    }
    assert.ok(short.padding < large.padding, 'height alone can compact the layout');
    assert.ok(compact.visible > 0 && large.visible > compact.visible, 'more rows fit a larger window');
    assert.equal(phone.font, normal.font, 'phones retain normal text');
    assert.equal(phone.workspace, 0, 'the drawer leaves the phone width available');
    assert.equal(await page.eval("return testStorage.getItem('sandbox:pi-planner-font-size')"), null);

    // A saved font percentage and a dragged sidebar width remain personal choices.
    const settings = planner + 'Settings&section=appearance';
    await page.size(1440, 900);
    await page.eval(`testStorage.setItem('pi-planner-font-size', 'small');
      localStorage.setItem('pi-planner:sidebar-width', '275');`);
    async function openSettings() {
      await page.goto(settings, 25000);
      await page.waitFor(ready + ' && document.querySelector("[data-font-size-select]")', 25000);
    }
    const select = value => page.eval(`const picker = document.querySelector('[data-font-size-select]');
      picker.value = ${JSON.stringify(value)}; picker.dispatchEvent(new Event('change', {bubbles:true}));`);
    const preferences = () => page.eval(settle + `return [
      document.querySelector('[data-font-size-select]').value,
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--site-font-scale')),
      document.querySelector('.rail').offsetWidth, testStorage.getItem('pi-planner-font-size')];`);
    await openSettings();
    assert.deepEqual(await preferences(), ['auto', 1, 275, 'small']);
    await select('large');
    await page.size(1280, 720);
    assert.deepEqual(await preferences(), ['large', 1.15, 275, 'small']);
    await page.size(2560, 1440);
    await openSettings();
    assert.deepEqual(await preferences(), ['large', 1.15, 275, 'small']);
    await select('normal');
    assert.deepEqual(await preferences(), ['normal', 1, 275, 'small']);
    await select('auto');
    assert.deepEqual(await preferences(), ['auto', 1.2, 275, 'small']);
    assert.equal(await page.eval("return testStorage.getItem('sandbox:pi-planner-font-size')"), 'auto');
    await page.size(1280, 720);
    assert.deepEqual(await preferences(), ['auto', .95, 275, 'small']);
    assert.deepEqual(page.errors, []);
    console.log('PASS: automatic sizing, live resizing, narrow tables, Persian text and saved preferences.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
