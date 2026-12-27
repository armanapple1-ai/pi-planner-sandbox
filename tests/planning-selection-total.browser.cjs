const assert = require('node:assert/strict');
const {launch} = require('./cdp-edge.cjs');

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.goto((process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30') +
      '/planner.html?team=Framework&basket=2603&sandbox=1');
    const footer = "document.querySelector('.story-panel [data-hierarchy-total]').textContent";
    await page.waitFor(footer + ".includes('14 shown')");
    assert.equal(await page.eval("return !!document.querySelector('.planning-main > .resource-notice')"), false);
    const click = (key, options = '') => page.eval(
      "document.querySelector('.story-row[data-key=\"" + key + "\"]').dispatchEvent(new MouseEvent('click',{bubbles:true," + options + "}));"
    );
    await page.eval("document.querySelector('[data-intro-skip]')?.click()");
    await page.waitFor("!document.documentElement.classList.contains('planner-starting') && document.querySelector('.flow-views-btn')");
    await click('DEMO-101');
    await click('DEMO-103', 'shiftKey:true');
    assert.match(await page.eval('return ' + footer), /3 selected .*Total Dev Time: 96h/);
    await click('DEMO-501', 'ctrlKey:true');
    assert.match(await page.eval('return ' + footer), /4 selected .*Total Dev Time: 96h \(1 missing estimate\)/);
    await page.eval("document.querySelector('[data-flow-bulk=clear]').click()");
    await page.waitFor(footer + ".includes('14 shown')");
    console.log('PASS: range, selected hours, missing estimate, clear and Planning capacity notice');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

