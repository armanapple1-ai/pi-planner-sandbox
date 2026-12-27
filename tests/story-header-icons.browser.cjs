// Check the real shared table after filtering and resizing controls are attached.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';

(async () => {
  const browser = await chromium.launch({channel:'msedge', headless:true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    for (const width of [1707, 1048, 760]) {
      await page.setViewportSize({width, height:850});
      await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
      const table = page.getByRole('table', {name:'Story planning'});
      const summary = table.getByRole('button', {name:'Filter or sort Summary'});
      await summary.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const columns = await table.locator('thead th').evaluateAll(headers => headers.map(th => {
        const key = th.dataset.col;
        const icons = th.querySelectorAll('.story-heading-icon');
        const icon = icons[0], svg = icon?.matches('svg') ? icon : icon?.querySelector('svg');
        if (icons.length !== 1 || !svg || !svg.checkVisibility({opacityProperty:true,visibilityProperty:true}))
          return {key, error:'expected one visible SVG icon'};
        const filter = th.querySelector('.col-filter-btn');
        if (key !== 'relationship' && !filter) return {key, error:'missing filter'};
        const box = th.getBoundingClientRect();
        const parts = [icon, filter].filter(Boolean).map(el => el.getBoundingClientRect());
        const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (!node.textContent.trim() || node.parentElement.closest('button,svg,.story-heading-icon,.col-resizer')) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          parts.push(...Array.from(range.getClientRects()).filter(rect => rect.width > 0));
        }
        for (const [i, rect] of parts.entries()) {
          if (!rect.width || !rect.height || rect.left < box.left-1 || rect.top < box.top-1 ||
              rect.right > box.right+1 || rect.bottom > box.bottom+1) return {key, error:'clipped content'};
          if (parts.slice(0, Math.min(i, 2)).some(other =>
            rect.left < other.right-1 && rect.right > other.left+1 &&
            rect.top < other.bottom-1 && rect.bottom > other.top+1)) return {key, error:'overlapping content'};
        }
        return {key, shape:svg.innerHTML, accent:getComputedStyle(icon).color};
      }));
      assert.ok(columns.some(col => col.key === 'relationship'));
      assert.ok(columns.length >= 8);
      assert.deepEqual(columns.filter(col => col.error), [], width + 'px headers');
      for (const field of ['shape','accent'])
        assert.equal(new Set(columns.map(col => col[field])).size, columns.length, 'distinct ' + field);
      const palette = await page.evaluate(() => {
        const html = document.documentElement, initial = html.dataset.theme;
        const colors = {};
        for (const theme of ['modern','dark']) {
          html.dataset.theme = theme;
          colors[theme] = [...document.querySelectorAll('.story-hierarchy-table thead th[data-heading-kind]')].map(th => {
            const s = getComputedStyle(th);
            return [s.backgroundColor, s.backgroundImage, s.borderBottomColor, s.color].join('|');
          });
        }
        html.dataset.theme = initial;
        return colors;
      });
      for (const [theme, headers] of Object.entries(palette)) {
        assert.ok(headers.length >= columns.length);
        assert.equal(new Set(headers).size, 1, theme + ' header and pinned copy share one palette');
      }
      assert.notEqual(palette.modern[0].split('|')[0], palette.dark[0].split('|')[0]);
      await summary.click();
      await page.locator('.col-filter-sort').first().waitFor();
      await page.keyboard.press('Escape');
    }
    assert.deepEqual(errors, []);
    console.log('PASS: story header icons, uniform light and dark backgrounds, geometry and filters at 1707px, 1048px and 760px.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
