// Verifies smooth, compositor-only menu opening across Dev Stage, Team/Basket, Group, Filters,
// Sandbox, Columns, Column filter, and Scenarios menus (including bottom/top directional origins
// and reduced-motion fade fallback).
const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');
const base = process.env.BASE_URL || 'http://127.0.0.1:30';

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1420, 900);
    await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning', 25000);
    await page.waitFor('!document.documentElement.classList.contains("planner-starting") && document.querySelector(".story-panel .sp-stage-trigger")', 25000);
    await page.eval('await new Promise(r => setTimeout(r, 300))');

    // 1. Development stage menu opening downward (normal position)
    const stageDown = await page.eval(`
      const beforeY = window.scrollY;
      const trigger = document.querySelector('.story-panel .sp-stage-trigger');
      trigger.click();
      const menu = document.querySelector('.sp-stage-menu');
      const cs = getComputedStyle(menu);
      const anims = menu.getAnimations().map(a => ({ name: a.animationName, timing: a.effect?.getTiming?.().duration }));
      const out = {
        id: menu.id,
        measuring: menu.dataset.menuMeasuring || '',
        side: menu.dataset.side || '',
        align: menu.dataset.align || '',
        fromY: cs.getPropertyValue('--menu-from-y').trim(),
        animName: cs.animationName,
        animDur: cs.animationDuration,
        origin: cs.transformOrigin,
        animCount: anims.length,
        anims,
        scrollDelta: Math.abs(window.scrollY - beforeY)
      };
      window.PIPlannerUI.closeMenu(true);
      return out;
    `);
    assert.equal(stageDown.measuring, '', 'Stage menu should finish measuring before reveal');
    assert.equal(stageDown.side, 'bottom', 'Top-area stage menu should open downward');
    assert.equal(stageDown.fromY, '-8px', 'Downward stage menu should glide from -8px');
    assert.ok(stageDown.animName.includes('pi-menu-fade') && stageDown.animName.includes('pi-menu-glide'), `Expected fade+glide on stage menu, got: ${stageDown.animName}`);
    assert.equal(stageDown.animDur, '0.16s, 0.24s', `Unexpected stage menu durations: ${stageDown.animDur}`);
    assert.equal(stageDown.animCount, 2, `Expected 2 active compositor animations: ${JSON.stringify(stageDown.anims)}`);
    assert.equal(stageDown.scrollDelta, 0, 'Opening stage menu should not jump viewport scroll');

    // 2. Development stage menu opening upward (trigger near viewport bottom)
    await page.size(1420, 520);
    const stageUp = await page.eval(`
      const triggers = [...document.querySelectorAll('.story-panel .sp-stage-trigger')];
      const last = triggers[triggers.length - 1];
      last.scrollIntoView({ block: 'end' });
      const rect = last.getBoundingClientRect();
      window.scrollBy(0, rect.bottom - window.innerHeight + 24);
      last.click();
      const menu = document.querySelector('.sp-stage-menu');
      const cs = getComputedStyle(menu);
      const out = {
        side: menu.dataset.side || '',
        fromY: cs.getPropertyValue('--menu-from-y').trim(),
        originY: parseFloat(cs.transformOrigin.split(' ')[1]),
        height: menu.offsetHeight,
        animName: cs.animationName
      };
      window.PIPlannerUI.closeMenu(true);
      window.scrollTo(0, 0);
      return out;
    `);
    await page.size(1420, 900);
    assert.equal(stageUp.side, 'top', `Expected upward-flipping stage menu near viewport bottom, got: ${JSON.stringify(stageUp)}`);
    assert.equal(stageUp.fromY, '8px', 'Upward stage menu should glide up from +8px');
    assert.ok(Math.abs(stageUp.originY - stageUp.height) <= 2, `Upward stage menu origin should be at bottom edge (${stageUp.originY} vs ${stageUp.height})`);
    assert.ok(stageUp.animName.includes('pi-menu-glide'), `Upward stage menu must keep glide animation: ${stageUp.animName}`);

    // 3. Header Team/Basket pair menu (must NOT be overridden by sc-menu-in)
    const pairCheck = await page.eval(`
      const trigger = document.querySelector('.workspace > header .sp-stage-trigger');
      trigger.click();
      const menu = document.querySelector('.sp-stage-menu.sp-pair-menu');
      const cs = getComputedStyle(menu);
      const out = {
        measuring: menu.dataset.menuMeasuring || '',
        side: menu.dataset.side || '',
        animName: cs.animationName,
        animDur: cs.animationDuration,
        animCount: menu.getAnimations().length
      };
      window.PIPlannerUI.closeMenu(true);
      return out;
    `);
    assert.equal(pairCheck.measuring, '', 'Team/Basket pair menu should finish measuring');
    assert.equal(pairCheck.side, 'bottom');
    assert.ok(pairCheck.animName.includes('pi-menu-fade') && pairCheck.animName.includes('pi-menu-glide'), `Pair menu should use pi-menu-fade+glide, got: ${pairCheck.animName}`);
    assert.equal(pairCheck.animCount, 2);

    // 4. Toolbar Group, Filters, Sandbox, Columns, Column filter, and Scenarios menus
    const toolbarChecks = await page.eval(`
      const inspect = el => {
        const cs = getComputedStyle(el);
        return { animName: cs.animationName, animDur: cs.animationDuration, origin: cs.transformOrigin, width: el.offsetWidth, animCount: el.getAnimations().length };
      };
      const out = {};

      const groupDet = document.querySelector('.tb-group');
      groupDet.querySelector('summary').click();
      out.group = inspect(groupDet.querySelector('.tb-group-menu'));
      groupDet.open = false;

      const filterDet = document.querySelector('.tb-filters');
      filterDet.querySelector('summary').click();
      out.filters = inspect(filterDet.querySelector('.tb-filter-menu'));
      const statusBtn = filterDet.querySelector('#story-indicator-filter');
      if (statusBtn) {
        statusBtn.click();
        const statusMenu = document.getElementById('sp-status-menu');
        if (statusMenu) {
          out.scenarios = inspect(statusMenu);
          statusBtn.click();
        }
      }
      filterDet.open = false;

      const sbDet = document.getElementById('sandbox-chip');
      if (sbDet) {
        sbDet.querySelector('summary').click();
        out.sandbox = inspect(sbDet.querySelector('.sandbox-menu'));
        sbDet.open = false;
      }

      const colBtn = document.querySelector('.column-chooser-btn');
      colBtn.click();
      const colPanel = document.querySelector('.column-panel');
      out.columns = inspect(colPanel);
      colPanel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      const filterBtn = document.querySelector('th.filterable-th .col-filter-btn');
      filterBtn.click();
      const colFilter = document.querySelector('.col-filter-menu');
      out.colFilter = inspect(colFilter);
      colFilter.querySelector('[data-act="cancel"]')?.click();

      return out;
    `);
    for (const [name, info] of Object.entries(toolbarChecks)) {
      assert.equal(info.animDur, '0.16s, 0.24s', `${name} should use 0.16s fade + 0.24s glide, got: ${JSON.stringify(info)}`);
      assert.equal(info.animCount, 2, `${name} should have 2 active animations, got: ${JSON.stringify(info)}`);
    }
    assert.ok(toolbarChecks.sandbox && parseFloat(toolbarChecks.sandbox.origin.split(' ')[0]) >= toolbarChecks.sandbox.width - 2, `Sandbox menu should open from right corner: ${JSON.stringify(toolbarChecks.sandbox)}`);
    assert.ok(parseFloat(toolbarChecks.columns.origin.split(' ')[0]) >= toolbarChecks.columns.width - 2, `Columns panel should open from right corner: ${JSON.stringify(toolbarChecks.columns)}`);

    // 4b. Reopening a <details> menu must replay the smooth animation every time
    await page.eval('await new Promise(r => setTimeout(r, 300))');
    const reopenFilters = await page.eval(`
      const filterDet = document.querySelector('.tb-filters');
      const menu = filterDet.querySelector('.tb-filter-menu');
      const openBefore = filterDet.open;
      const animClosed = getComputedStyle(menu).animationName;
      filterDet.querySelector('summary').click();
      const openAfter = filterDet.open;
      const animOpen = getComputedStyle(menu).animationName;
      const anims = menu.getAnimations().map(a => ({ name: a.animationName, state: a.playState }));
      filterDet.open = false;
      return { openBefore, animClosed, openAfter, animOpen, anims };
    `);
    assert.equal(reopenFilters.anims.length, 2, `Reopening Filters menu must replay both animations, got: ${JSON.stringify(reopenFilters)}`);

    // 4c. Adding a column from the Columns panel animates smoothly (unveil + wash + sibling FLIP glide)
    const colAdd = await page.eval(`
      const colBtn = document.querySelector('.column-chooser-btn');
      colBtn.click();
      const assigneeBox = document.querySelector('.column-panel input[data-group="extra"][value="Assignee"]');
      assigneeBox.focus();
      assigneeBox.click();
      const th = document.querySelector('.story-panel table.story-hierarchy-table:not(.story-floating-clone) thead th[data-extra-col="Assignee"]');
      const td = document.querySelector('.story-panel table.story-hierarchy-table:not(.story-floating-clone) tbody td[data-extra-col="Assignee"]');
      const siblingAnims = [...document.querySelectorAll('.story-panel table.story-hierarchy-table:not(.story-floating-clone) thead th:not([data-extra-col="Assignee"]):not(.col-hidden)')]
        .filter(el => el.getAnimations().length > 0).length;
      const out = {
        enteringTh: th?.dataset.colEntering || '',
        thAnims: th ? th.getAnimations().map(a => a.effect?.getTiming?.().duration) : [],
        tdAnims: td ? td.getAnimations().map(a => a.effect?.getTiming?.().duration) : [],
        siblingAnims,
        focusKept: document.activeElement?.value === 'Assignee'
      };
      // Rapid second column toggle must cancel cleanly and animate the new column
      const prioBox = document.querySelector('.column-panel input[data-group="extra"][value="Priority"]');
      prioBox.click();
      const prioTh = document.querySelector('.story-panel table.story-hierarchy-table:not(.story-floating-clone) thead th[data-extra-col="Priority"]');
      out.prioThAnims = prioTh ? prioTh.getAnimations().map(a => a.effect?.getTiming?.().duration) : [];
      out.prevEnteringCleared = (document.querySelector('.story-panel table.story-hierarchy-table:not(.story-floating-clone) thead th[data-extra-col="Assignee"]')?.dataset.colEntering || '') === '';
      // Reset back to clean state
      document.querySelector('.column-panel .column-reset')?.click();
      document.querySelector('.column-panel')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return out;
    `);
    assert.equal(colAdd.enteringTh, '1', `New Assignee header should enter smoothly: ${JSON.stringify(colAdd)}`);
    assert.deepEqual(colAdd.thAnims, [300, 680], `New Assignee th should run 300ms unveil + 680ms arrival wash: ${JSON.stringify(colAdd)}`);
    assert.deepEqual(colAdd.tdAnims, [300, 680], `New Assignee td should run 300ms unveil + 680ms arrival wash: ${JSON.stringify(colAdd)}`);
    assert.ok(colAdd.siblingAnims >= 1, `Sibling columns should FLIP-glide smoothly when Assignee is added: ${JSON.stringify(colAdd)}`);
    assert.equal(colAdd.focusKept, true, 'Checkbox focus must remain on Assignee after toggling');
    assert.deepEqual(colAdd.prioThAnims, [300, 680], `Rapid second column should animate smoothly: ${JSON.stringify(colAdd)}`);
    assert.equal(colAdd.prevEnteringCleared, true, 'Previous column entering flag should clear cleanly on rapid toggle');

    assert.equal(page.errors.length, 0, `Unexpected browser errors: ${JSON.stringify(page.errors)}`);
    await browser.close();

    // 5. Reduced-motion preference: short opacity fade only, no glide transform
    const reducedBrowser = await launch({ args: ['--force-prefers-reduced-motion'] });
    try {
      const rPage = await reducedBrowser.newPage();
      await rPage.size(1420, 900);
      await rPage.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning', 25000);
      await rPage.waitFor('!document.documentElement.classList.contains("planner-starting") && document.querySelector(".story-panel .sp-stage-trigger")', 25000);
      const reduced = await rPage.eval(`
        document.querySelector('.story-panel .sp-stage-trigger').click();
        const menu = document.querySelector('.sp-stage-menu');
        const cs = getComputedStyle(menu);
        const out = { animName: cs.animationName, animDur: cs.animationDuration, animCount: menu.getAnimations().length };
        window.PIPlannerUI.closeMenu(true);
        return out;
      `);
      assert.equal(reduced.animName, 'pi-menu-fade', `Reduced motion should fade only without glide: ${JSON.stringify(reduced)}`);
      assert.equal(reduced.animDur, '0.12s', `Reduced motion should use 0.12s fade: ${JSON.stringify(reduced)}`);
      assert.equal(reduced.animCount, 1);

      const reducedCol = await rPage.eval(`
        document.querySelector('.column-chooser-btn').click();
        document.querySelector('.column-panel input[data-group="extra"][value="Assignee"]').click();
        const th = document.querySelector('.story-panel table.story-hierarchy-table:not(.story-floating-clone) thead th[data-extra-col="Assignee"]');
        const out = { thAnims: th ? th.getAnimations().map(a => a.effect?.getTiming?.().duration) : [] };
        document.querySelector('.column-panel .column-reset')?.click();
        return out;
      `);
      assert.deepEqual(reducedCol.thAnims, [140], `Reduced motion column add should use 140ms fade only: ${JSON.stringify(reducedCol)}`);
      assert.equal(rPage.errors.length, 0, `Unexpected reduced-motion browser errors: ${JSON.stringify(rPage.errors)}`);
      console.log('PASS: smooth-menus', JSON.stringify({ stageDown, stageUpSide: stageUp.side, pairCheck, menusVerified: Object.keys(toolbarChecks), reopenFiltersCount: reopenFilters.anims.length, colAdd, reduced, reducedCol }));
    } finally {
      await reducedBrowser.close();
    }
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
