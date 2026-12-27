// Reproduce the Planning disclosure at the reported window size, including
// another click before the previous branch has finished closing.
const assert = require('node:assert/strict');
const {launch} = require('./cdp-edge.cjs');
const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1048, 781);
    await page.addInitScript("localStorage.setItem('sandbox:sp-story-pin-width-v2','1'); localStorage.setItem('sandbox:sp-story-columns', JSON.stringify({density:'compact', widths:{summary:155}}))");
    await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning', 25000);
    await page.waitFor('!plannerStarting && document.querySelector(".story-panel tr.story-row [data-dependency-toggle]")', 25000);
    const result = await page.eval(`
      await document.fonts.ready;
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      await sleep(400);
      const table = document.querySelector('.story-panel .story-hierarchy-surface > table');
      const scroller = table.closest('.table-scroll');
      const root = () => table.querySelector('tr.story-row[data-key="DEMO-101"] [data-dependency-toggle]');
      const nested = () => table.querySelector('tr[data-flow-path][data-hierarchy-key="DEMO-103"] [data-dependency-toggle]');
      const widths = () => [...table.tHead.rows[0].cells].map(cell => cell.offsetWidth).join(',');
      const initial = widths(), original = root().getBoundingClientRect();
      const failures = new Set();
      let frames = 0, closings = 0;
      async function toggle(find, expanded, duration) {
        const start = find().getBoundingClientRect();
        find().click();
        await PIPlannerStoryHierarchy.pendingTransition;
        if (expanded) {
          const cells = table.querySelectorAll('td.dependency-tree-summary');
          if (!cells.length || !table.classList.contains('density-compact')) failures.add('missing compact dependencies');
          for (const cell of cells) {
            const text = cell.querySelector(':scope > span[dir="auto"]');
            if (!text || text.clientWidth < 60) failures.add('no room for summary');
            if (text && getComputedStyle(text).direction !== 'rtl') failures.add('incorrect Persian direction');
            if (cell.scrollWidth > cell.clientWidth + 1) failures.add('clipped dependency badges');
          }
        }
        const until = performance.now() + duration;
        do {
          frames++;
          const button = find(), rect = button.getBoundingClientRect();
          if (button.getAttribute('aria-expanded') !== String(expanded)) failures.add('wrong disclosure state');
          if (document.activeElement !== button) failures.add('focus lost');
          if (Math.abs(rect.top - start.top) > 1 || Math.abs(rect.left - start.left) > 1 ||
              Math.abs(root().getBoundingClientRect().top - original.top) > 1) failures.add('control moved');
          if (widths() !== initial) failures.add('columns changed');
          if (scroller.querySelector('table') !== table) failures.add('temporary copy took table position');
          if (scroller.querySelector('.dependency-ghosts')) {
            closings++;
            if (scroller.scrollHeight > scroller.clientHeight + 1) failures.add('closing layer enlarged scroll area');
          }
          await new Promise(requestAnimationFrame);
        } while (performance.now() < until);
      }
      await toggle(root, true, 300);
      await toggle(nested, true, 250);
      await toggle(nested, false, 40);
      await toggle(root, false, 40);
      await toggle(root, true, 40);
      await toggle(root, false, 350);
      return {failures:[...failures],frames,closings,
        remaining:scroller.querySelectorAll('tr[data-flow-path],.dependency-ghosts,.dependency-flow-leaving,.dependency-flow-layer').length};
    `);
    assert.deepEqual(result.failures, []);
    assert.ok(result.closings > 0);
    assert.equal(result.remaining, 0);
    assert.deepEqual(page.errors, []);
    console.log('PASS dependency toggle stability', result.frames, 'frames');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
