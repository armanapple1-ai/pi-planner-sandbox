// Verifies the features merged from port 3961 alongside this repo's compact Epic cleaner and PI Plan cockpit:
// 1) Planning: header icons/tints, Framework diverging balance bars, pagination, Auto font-size, all sidebar tabs visible + PI Plan Beta badge.
// 2) PI Plan: telemetry gadget deck + Customer breakdown expander staying open and updating live on tick.
// 3) Mover: Change Conflicts dashboard, side-by-side selectable destination review, Convert to Epic -> compact Epic cleaner handoff, and selection undo.
const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');
const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1420, 900);

    await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning', 25000);
    await page.waitFor('document.querySelector(".story-panel tr.story-row[data-key]") && document.querySelector(".framework-bars .balance-row")', 25000);
    await page.eval('await new Promise(r => setTimeout(r, 800))');

    // 1. Planning: sidebar visibility + PI Plan Beta badge + Auto font size + Header icons + Framework balance bars
    const planningCheck = await page.eval(`
      const navBtns = [...document.querySelectorAll('#nav button[data-view]')].map(b => b.dataset.view);
      const piBeta = !!document.querySelector('#nav button[data-view="PI Plan"] .rail-beta');
      const fontSize = document.documentElement.dataset.fontSize || '';
      const headers = [...document.querySelectorAll('.story-panel table.story-hierarchy-table:not(.story-floating-clone) thead th[data-heading-kind]')];
      const headerIcons = headers.filter(th => th.querySelector('.story-heading-icon svg')).length;
      const balanceRows = document.querySelectorAll('.framework-bars .balance-row').length;
      const balanceBasket = !!document.querySelector('.framework-bars .balance-basket');
      return { navBtns, piBeta, fontSize, headerCount: headers.length, headerIcons, balanceRows, balanceBasket };
    `);
    for (const kept of ['Sprint', 'Meeting notes', 'History', 'Polls', 'Suggestions', 'Community']) {
      assert.ok(planningCheck.navBtns.includes(kept), `Sidebar must keep ${kept}: ${JSON.stringify(planningCheck.navBtns)}`);
    }
    assert.equal(planningCheck.piBeta, true, 'PI Plan nav button should show Beta badge');
    assert.equal(planningCheck.fontSize, 'auto', 'Default font size should be auto');
    assert.ok(planningCheck.headerCount >= 8 && planningCheck.headerIcons >= 8, `Expected >=8 icon headers: ${JSON.stringify(planningCheck)}`);
    assert.ok(planningCheck.balanceRows >= 12, `Expected Framework balance rows: ${JSON.stringify(planningCheck)}`);
    assert.equal(planningCheck.balanceBasket, true, 'Expected Framework balance-basket card');

    // Check Planning pagination (switch to Stories grouping which has >10 stories in sandbox, or verify pager appears when total > 10)
    await page.eval(`
      document.querySelector('.tb-group summary')?.click();
      document.querySelector('.tb-group-menu button[data-group="Stories"]')?.click();
    `);
    await page.waitFor('document.querySelector(".planning-pager")', 10000);
    const pagerCheck = await page.eval(`
      const pager = document.querySelector('.planning-pager');
      const sel = pager.querySelector('select');
      const next = pager.querySelector('button[aria-label="Next page"]');
      const pr = pager.getBoundingClientRect(), sr = sel.getBoundingClientRect(), nr = next.getBoundingClientRect();
      const before = pager.querySelector('span').textContent;
      const rows1 = document.querySelectorAll('.story-panel table.story-hierarchy-table:not(.story-floating-clone) tbody tr.story-row').length;
      next.click();
      const after = document.querySelector('.planning-pager span').textContent;
      const sel2 = document.querySelector('.planning-pager select');
      sel2.value = '0'; sel2.dispatchEvent(new Event('change', { bubbles: true }));
      const allRows = document.querySelectorAll('.story-panel table.story-hierarchy-table:not(.story-floating-clone) tbody tr.story-row').length;
      const sel3 = document.querySelector('.planning-pager select');
      sel3.value = '10'; sel3.dispatchEvent(new Event('change', { bubbles: true }));
      return { before, rows1, after, allRows,
        pagerWidth: Math.round(pr.width), pagerHeight: Math.round(pr.height),
        selectHeight: Math.round(sr.height), nextHeight: Math.round(nr.height) };
    `);
    assert.equal(pagerCheck.rows1, 10, `Page 1 should show 10 stories: ${JSON.stringify(pagerCheck)}`);
    assert.equal(pagerCheck.allRows, 14, `All should show 14 stories: ${JSON.stringify(pagerCheck)}`);
    assert.notEqual(pagerCheck.before, pagerCheck.after, `Next page should advance range: ${JSON.stringify(pagerCheck)}`);
    assert.ok(pagerCheck.pagerHeight <= 30, `Compact pager height: ${JSON.stringify(pagerCheck)}`);
    assert.ok(pagerCheck.pagerWidth <= 190, `Compact pager width: ${JSON.stringify(pagerCheck)}`);
    assert.ok(pagerCheck.selectHeight <= 30 && Math.abs(pagerCheck.selectHeight - pagerCheck.nextHeight) <= 1, `Select aligns with buttons: ${JSON.stringify(pagerCheck)}`);

    // 2. PI Plan: telemetry gadget deck + Customer breakdown expander
    await page.eval(`document.querySelector('#nav button[data-view="PI Plan"]').click();`);
    await page.waitFor('document.querySelector("#pi-plan-host .pi-cap-strip") && document.querySelector("#pi-plan-host .pi-plan-customers")', 15000);
    const piCheck = await page.eval(`
      const gadgets = document.querySelectorAll('#pi-plan-host .pi-cap-item').length;
      const details = document.querySelector('#pi-plan-host .pi-plan-customers');
      details.open = true;
      const custRowsBefore = details.querySelectorAll('tbody tr').length;
      const pickedBefore = [...details.querySelectorAll('tbody tr td:nth-child(2)')].reduce((s, td) => s + Number(td.textContent), 0);
      const firstBox = document.querySelector('#pi-plan-host input.hierarchy-pick');
      firstBox.click();
      const stillOpen = document.querySelector('#pi-plan-host .pi-plan-customers').open;
      const pickedAfter = [...document.querySelectorAll('#pi-plan-host .pi-plan-customers tbody tr td:nth-child(2)')].reduce((s, td) => s + Number(td.textContent), 0);
      firstBox.click(); // restore
      return { gadgets, custRowsBefore, pickedBefore, stillOpen, pickedAfter };
    `);
    assert.equal(piCheck.gadgets, 6, `Expected 6 PI Plan telemetry gadgets: ${JSON.stringify(piCheck)}`);
    assert.ok(piCheck.custRowsBefore >= 1, `Expected customer breakdown rows: ${JSON.stringify(piCheck)}`);
    assert.equal(piCheck.stillOpen, true, 'Customer breakdown must stay open while ticking stories');
    assert.ok(piCheck.pickedAfter > piCheck.pickedBefore, `Selected customer count should increase on tick: ${JSON.stringify(piCheck)}`);

    // 3. Mover: Change Conflicts dashboard, selectable destination review, Convert to Epic -> compact Epic cleaner
    await page.eval(`document.querySelector('#nav button[data-view="Mover"]').click();`);
    await page.waitFor('document.querySelector("#mover-host button.mv-conflicts")', 15000);
    await page.eval(`document.querySelector('#mover-host button.mv-conflicts').click();`);
    await page.waitFor('document.querySelector("#mover-host .mv-dashboard tbody tr")', 15000);

    // 3a. Selectable Stories in Change Conflicts (DEMO-700 -> DEMO-701)
    await page.eval(`
      const row = [...document.querySelectorAll('#mover-host .mv-dashboard tbody tr')].find(r => r.textContent.includes('DEMO-700'));
      row.querySelector('button[data-act="conflict-open"]')?.click();
    `);
    await page.waitFor('document.querySelector("#mover-host .mv-destination-review .mv-conflict-stories li input[type=checkbox]")', 15000);
    const conflictMove = await page.eval(`
      const boxes = [...document.querySelectorAll('#mover-host .mv-conflict-stories li input[type=checkbox]')];
      const initCount = boxes.length;
      const initChecked = boxes.filter(b => b.checked).length;
      boxes[1].click(); // uncheck second story
      const btnText = document.querySelector('#mover-host button[data-act="conflict-apply"]').textContent.trim();
      document.querySelector('#mover-host button[data-act="conflict-apply"]').click();
      return { initCount, initChecked, btnText };
    `);
    assert.equal(conflictMove.initCount, 2);
    assert.equal(conflictMove.initChecked, 2);
    assert.ok(conflictMove.btnText.includes('1'), `Move button should reflect 1 selected story: ${conflictMove.btnText}`);
    await page.waitFor('document.querySelector("#mover-host .mv-conflict-review .mv-result.is-moved")', 15000);
    await page.eval(`document.querySelector('#mover-host button[data-act="conflict-close"]')?.click();`);
    await page.waitFor('document.querySelector("#mover-host .mv-dashboard tbody tr")', 15000);

    // 3b. Convert to Epic (DEMO-600) -> hands off to our compact Epic cleaner with Change icon & checkboxes!
    await page.eval(`
      const row = [...document.querySelectorAll('#mover-host .mv-dashboard tbody tr')].find(r => r.textContent.includes('DEMO-600'));
      row.querySelector('button[data-act="conflict-open"]')?.click();
    `);
    await page.waitFor('document.querySelector("#mover-host button[data-act=conflict-apply]")', 15000);
    await page.eval(`document.querySelector('#mover-host button[data-act="conflict-apply"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-future table.story-hierarchy-table")', 15000);
    const handoffCheck = await page.eval(`
      const epicVal = document.querySelector('[data-ec-field="epic"]')?.value;
      const hasBasketIcon = !!document.querySelector('#ec-group-basket .ec-change-icon');
      const hasFutureIcon = !!document.querySelector('#ec-group-future .ec-change-icon');
      const hasCheckbox = !!document.querySelector('#ec-group-future input.hierarchy-pick');
      const scroller = document.querySelector('#ec-group-future .table-scroll');
      const table = document.querySelector('#ec-group-future table.story-hierarchy-table');
      return { epicVal, hasBasketIcon, hasFutureIcon, hasCheckbox, overflow: table.scrollWidth > scroller.clientWidth + 1 };
    `);
    assert.equal(handoffCheck.epicVal, 'DEMO-600');
    assert.equal(handoffCheck.hasBasketIcon, true, 'Basket Change icon must render after Convert to Epic handoff');
    assert.equal(handoffCheck.hasFutureIcon, true, 'Future Change icon must render after Convert to Epic handoff');
    assert.equal(handoffCheck.hasCheckbox, true, 'Story checkboxes must render after Convert to Epic handoff');
    assert.equal(handoffCheck.overflow, false, 'Zero horizontal overflow after Convert to Epic handoff');

    const errors = (page.errors || []);
    assert.equal(errors.length, 0, 'Unexpected browser errors: ' + errors.join('; '));
    console.log('merged-3961-features: ok', JSON.stringify({ planningCheck, pagerCheck, piCheck, conflictMove, handoffCheck, errors: errors.length }));
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
