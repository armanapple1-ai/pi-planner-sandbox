// Browser verification for Epic cleaner compact cards, RTL Persian Change headings/icons,
// icon-only Columns chooser placement, zero horizontal overflow, checkboxes + quick-move,
// Reset moves, and sandbox cleanup completion with manual assignments.
const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');

const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
const waitMs = (page, ms = 350) => page.eval(`await new Promise(r => setTimeout(r, ${ms}));`);

async function inspectCards(page) {
  return page.eval(`
    const ids = ['basket', 'future', 'untouched'];
    return ids.map(id => {
      const card = document.getElementById('ec-group-' + id);
      if (!card) return { id, present: false };
      const scroller = card.querySelector('.table-scroll');
      const table = card.querySelector('table.story-hierarchy-table:not(.story-floating-clone)');
      const titleWrap = card.querySelector('.ec-group-title');
      const eyebrow = titleWrap ? [...titleWrap.querySelectorAll('p')].map(p => p.textContent.trim()) : [];
      const hiddenChecks = {};
      for (const sel of ['.legend', '.hierarchy-group-actions', '.story-time-total']) {
        const el = card.querySelector(sel);
        hiddenChecks[sel] = el ? getComputedStyle(el).display : 'missing';
      }
      const btn = card.querySelector('.column-chooser-btn');
      const label = btn?.querySelector('.column-chooser-label');
      const meta = card.querySelector('.ec-group-meta');
      const metaCount = meta?.querySelector('.ec-count');
      const btnRect = btn?.getBoundingClientRect() || null;
      const metaRect = meta?.getBoundingClientRect() || null;
      const metaCountRect = metaCount?.getBoundingClientRect() || null;
      const icon = card.querySelector('.ec-change-icon');
      const h3 = card.querySelector('h3');
      const nameWrap = card.querySelector('.ec-name-with-icon');
      const cardRect = card.getBoundingClientRect();
      const wrapRect = nameWrap?.getBoundingClientRect() || null;
      const titleRect = h3?.getBoundingClientRect() || null;
      const iconRect = icon?.getBoundingClientRect() || null;
      const h3Style = h3 ? getComputedStyle(h3) : null;
      return {
        id,
        present: true,
        tableScrollWidth: table ? Math.ceil(table.scrollWidth) : 0,
        scrollerClientWidth: scroller ? Math.floor(scroller.clientWidth) : 0,
        eyebrow,
        hiddenChecks,
        hasBtn: !!btn,
        btnWidth: btnRect ? btnRect.width : 0,
        btnHeight: btnRect ? btnRect.height : 0,
        btnLeft: btnRect ? btnRect.left : 0,
        labelDisplay: label ? getComputedStyle(label).display : 'missing',
        metaRight: metaRect ? metaRect.right : 0,
        metaCountRight: metaCountRect ? metaCountRect.right : 0,
        cardCenter: (cardRect.left + cardRect.right) / 2,
        wrapCenter: wrapRect ? (wrapRect.left + wrapRect.right) / 2 : null,
        titleRight: titleRect ? titleRect.right : null,
        iconLeft: iconRect ? iconRect.left : null,
        hasIcon: !!icon,
        h3Lang: h3?.getAttribute('lang') || '',
        h3Dir: h3Style?.direction || '',
        h3FontStyle: h3Style?.fontStyle || '',
        h3LetterSpacing: h3Style?.letterSpacing || '',
        h3TextTransform: h3Style?.textTransform || '',
        countText: metaCount?.textContent.trim() || '',
        keys: [...card.querySelectorAll('tr.story-row[data-hierarchy-key]')].map(r => r.dataset.hierarchyKey),
        picks: [...card.querySelectorAll('input.hierarchy-pick[data-pick-key]')].map(i => i.dataset.pickKey)
      };
    });
  `);
}

function assertCompactLayout(cards, label) {
  for (const c of cards) {
    assert.equal(c.present, true, `${label}: #ec-group-${c.id} should be rendered`);
    assert.ok(
      c.tableScrollWidth <= c.scrollerClientWidth + 1,
      `${label}: #ec-group-${c.id} overflows horizontally (${c.tableScrollWidth} > ${c.scrollerClientWidth})`
    );
    assert.deepEqual(c.eyebrow, [], `${label}: #ec-group-${c.id} must not have eyebrow <p> inside .ec-group-title`);
    for (const [sel, display] of Object.entries(c.hiddenChecks)) {
      assert.equal(display, 'none', `${label}: #ec-group-${c.id} ${sel} should be hidden, got ${display}`);
    }
    assert.equal(c.hasBtn, true, `${label}: #ec-group-${c.id} missing .column-chooser-btn`);
    assert.ok(c.btnWidth > 0 && c.btnWidth <= 32, `${label}: #ec-group-${c.id} btnWidth=${c.btnWidth}`);
    assert.ok(c.btnHeight > 0 && c.btnHeight <= 32, `${label}: #ec-group-${c.id} btnHeight=${c.btnHeight}`);
    assert.equal(c.labelDisplay, 'none', `${label}: #ec-group-${c.id} .column-chooser-label must be display:none`);
    assert.ok(
      c.btnLeft >= c.metaCountRight - 1,
      `${label}: #ec-group-${c.id} .column-chooser-btn (${c.btnLeft}) overlaps .ec-count (${c.metaCountRight})`
    );
  }
}

async function checkRoutes(page) {
  return page.eval(`
    return ['basket', 'future'].map(route => {
      const el = document.querySelector('.ec-route[data-route="' + route + '"]');
      const count = el?.querySelector('.ec-count')?.textContent.trim() || '';
      const span = el?.querySelector('.ec-route-name > span');
      const icon = el?.querySelector('.ec-route-name .ec-change-icon');
      const spanRect = span?.getBoundingClientRect() || null;
      const iconRect = icon?.getBoundingClientRect() || null;
      const style = span ? getComputedStyle(span) : null;
      return {
        route,
        present: !!el,
        count,
        hasIcon: !!icon,
        spanRight: spanRect ? spanRect.right : null,
        iconLeft: iconRect ? iconRect.left : null,
        lang: span?.getAttribute('lang') || '',
        dir: style?.direction || '',
        fontStyle: style?.fontStyle || '',
        letterSpacing: style?.letterSpacing || '',
        textTransform: style?.textTransform || ''
      };
    });
  `);
}

function assertPersianBlock(info, label) {
  assert.equal(info.lang, 'fa', `${label}: expected lang="fa", got "${info.lang}"`);
  assert.equal(info.dir, 'rtl', `${label}: expected computed direction="rtl", got "${info.dir}"`);
  assert.equal(info.fontStyle, 'normal', `${label}: expected normal fontStyle, got "${info.fontStyle}"`);
  assert.equal(info.textTransform, 'none', `${label}: expected textTransform="none", got "${info.textTransform}"`);
  assert.ok(
    info.letterSpacing === 'normal' || info.letterSpacing === '0px',
    `${label}: expected no letter-spacing, got "${info.letterSpacing}"`
  );
}

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1420, 900);
    await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1', 25000);
    await page.waitFor('document.querySelector(\'.rail [data-view="Mover"]\')', 25000);

    // Navigate to Mover -> Epic cleaner -> Use sample DEMO-900 -> Preview cleanup
    await page.eval(`document.querySelector('.rail [data-view="Mover"]').click();`);
    await page.waitFor('document.querySelector(\'[data-act="epic-cleaner"]\')', 20000);
    await page.eval(`document.querySelector('[data-act="epic-cleaner"]').click();`);
    await page.waitFor('document.querySelector(\'[data-ec-sample]\')', 20000);
    await page.eval(`document.querySelector('[data-ec-sample]').click();`);
    await page.waitFor('document.querySelector(\'[data-ec-field="epic"]\')?.value === "DEMO-900"', 10000);
    await page.eval(`document.querySelector('.ec-form button[type="submit"]').click();`);
    await page.waitFor('document.getElementById("ec-group-basket")', 20000);
    await waitMs(page, 600);

    // 1. Compact layout & zero scrollbar at 1420x900
    const cardsWide = await inspectCards(page);
    assertCompactLayout(cardsWide, '1420x900');

    // Open Columns panel on Basket Change card and dismiss with Escape
    const panelOpened = await page.eval(`
      const btn = document.querySelector('#ec-group-basket .column-chooser-btn');
      btn.click();
      await new Promise(r => setTimeout(r, 250));
      return !!document.querySelector('input[data-group="density"]');
    `);
    assert.equal(panelOpened, true, 'Columns panel should open from #ec-group-basket .column-chooser-btn');

    // Toggle Compact rows ON and verify density-compact class & .column-chooser-btn non-overlap
    const compactOn = await page.eval(`
      const input = document.querySelector('input[data-group="density"]');
      if (!input.checked) { input.click(); await new Promise(r => setTimeout(r, 400)); }
      const tables = [...document.querySelectorAll('.ec-group table.story-hierarchy-table:not(.story-floating-clone)')];
      const results = ['basket', 'future', 'untouched'].map(id => {
        const card = document.getElementById('ec-group-' + id);
        const btn = card.querySelector('.column-chooser-btn').getBoundingClientRect();
        const metaCount = card.querySelector('.ec-group-meta .ec-count').getBoundingClientRect();
        return { id, btnLeft: btn.left, metaCountRight: metaCount.right };
      });
      return { allCompact: tables.length === 3 && tables.every(t => t.classList.contains('density-compact')), results };
    `);
    assert.equal(compactOn.allCompact, true, 'Compact rows ON should add density-compact to all Epic cleaner tables');
    for (const r of compactOn.results) {
      assert.ok(
        r.btnLeft >= r.metaCountRight - 1,
        `compact rows: #ec-group-${r.id} .column-chooser-btn (${r.btnLeft}) overlaps .ec-count (${r.metaCountRight})`
      );
    }

    // Toggle Compact rows back OFF, verify density-compact removed and tooltips still present, then close via Escape
    const compactOff = await page.eval(`
      let input = document.querySelector('input[data-group="density"]');
      if (!input) {
        document.querySelector('#ec-group-basket .column-chooser-btn').click();
        await new Promise(r => setTimeout(r, 250));
        input = document.querySelector('input[data-group="density"]');
      }
      if (input && input.checked) { input.click(); await new Promise(r => setTimeout(r, 400)); }
      const tables = [...document.querySelectorAll('.ec-group table.story-hierarchy-table:not(.story-floating-clone)')];
      const summaryCell = document.querySelector('#ec-group-basket td[data-col="summary"]');
      const summaryTarget = summaryCell?.querySelector(':scope > .issue-type-tag + span, :scope > span[dir="auto"]') || summaryCell;
      if (!document.querySelector('input[data-group="density"]')) {
        document.querySelector('#ec-group-basket .column-chooser-btn').click();
        await new Promise(r => setTimeout(r, 200));
      }
      return {
        panelOpen: !!document.querySelector('input[data-group="density"]'),
        noneCompact: tables.length === 3 && tables.every(t => !t.classList.contains('density-compact')),
        summaryTitle: summaryTarget?.getAttribute('title') || ''
      };
    `);
    assert.equal(compactOff.noneCompact, true, 'Compact rows OFF should remove density-compact from all Epic cleaner tables');
    assert.ok(compactOff.summaryTitle.length > 0, 'Summary cell should keep a hover title tooltip when Compact rows is off');
    assert.equal(compactOff.panelOpen, true, 'Columns panel should be open before Escape');
    await page.key('Escape');
    await waitMs(page, 250);
    assert.equal(
      await page.eval('return !document.querySelector(\'input[data-group="density"]\');'),
      true,
      'Escape should close the Columns panel'
    );

    // 2. Narrower viewport (1040x820): zero horizontal overflow and compact layout still hold
    await page.size(1040, 820);
    await waitMs(page, 600);
    const cardsNarrow = await inspectCards(page);
    assertCompactLayout(cardsNarrow, '1040x820');

    // Return to 1420x900 for centered title check
    await page.size(1420, 900);
    await waitMs(page, 600);
    const cardsAfterResize = await inspectCards(page);

    // 2.5 Active column filter drops .hierarchy-table-tools into normal flow without overlapping the centered title
    const filterState = await page.eval(`
      const btn = document.querySelector('#ec-group-basket .col-filter-btn[data-filter-field="Status"]');
      if (!btn) return { hasBtn: false };
      btn.click();
      await new Promise(r => setTimeout(r, 200));
      const menu = document.querySelector('.col-filter-menu');
      const firstBox = menu?.querySelector('.col-filter-item:not(.col-filter-all) input');
      if (!menu || !firstBox) return { hasBtn: true, hasMenu: !!menu, hasBox: !!firstBox };
      firstBox.click();
      menu.querySelector('[data-act="ok"]').click();
      await new Promise(r => setTimeout(r, 250));
      const card = document.getElementById('ec-group-basket');
      const tools = card.querySelector('.hierarchy-table-tools');
      const title = card.querySelector('.ec-group-title');
      const toolsRect = tools.getBoundingClientRect();
      const titleRect = title.getBoundingClientRect();
      const active = {
        position: getComputedStyle(tools).position,
        hasSummary: !!tools.querySelector('.col-filter-summary'),
        toolsTop: toolsRect.top,
        titleBottom: titleRect.bottom
      };
      tools.querySelector('.col-filter-clear').click();
      await new Promise(r => setTimeout(r, 250));
      return {
        hasBtn: true,
        hasMenu: true,
        hasBox: true,
        active,
        clearedPosition: getComputedStyle(card.querySelector('.hierarchy-table-tools')).position,
        clearedHasSummary: !!card.querySelector('.col-filter-summary')
      };
    `);
    assert.equal(filterState.hasBtn && filterState.hasMenu && filterState.hasBox, true, `Expected Status filter menu in #ec-group-basket, got ${JSON.stringify(filterState)}`);
    assert.equal(filterState.active.hasSummary, true, 'Active filter should show .col-filter-summary');
    assert.equal(filterState.active.position, 'static', `Active filter should put .hierarchy-table-tools in normal flow, got ${filterState.active.position}`);
    assert.ok(filterState.active.toolsTop >= filterState.active.titleBottom - 1, `Active filter tools (${filterState.active.toolsTop}) must sit below .ec-group-title (${filterState.active.titleBottom})`);
    assert.equal(filterState.clearedHasSummary, false, 'Clearing filter should remove .col-filter-summary');
    assert.equal(filterState.clearedPosition, 'absolute', `Cleared filter should restore absolute toolbar, got ${filterState.clearedPosition}`);

    // 3. Persian typography & Change icons
    const basketCard = cardsAfterResize.find(c => c.id === 'basket');
    const futureCard = cardsAfterResize.find(c => c.id === 'future');
    const untouchedCard = cardsAfterResize.find(c => c.id === 'untouched');

    assertPersianBlock({ lang: basketCard.h3Lang, dir: basketCard.h3Dir, fontStyle: basketCard.h3FontStyle, letterSpacing: basketCard.h3LetterSpacing, textTransform: basketCard.h3TextTransform }, '#ec-title-basket');
    assertPersianBlock({ lang: futureCard.h3Lang, dir: futureCard.h3Dir, fontStyle: futureCard.h3FontStyle, letterSpacing: futureCard.h3LetterSpacing, textTransform: futureCard.h3TextTransform }, '#ec-title-future');

    assert.ok(
      Math.abs(basketCard.wrapCenter - basketCard.cardCenter) <= 24,
      `#ec-group-basket title+icon should be centered (wrapCenter=${basketCard.wrapCenter}, cardCenter=${basketCard.cardCenter})`
    );
    assert.ok(
      Math.abs(futureCard.wrapCenter - futureCard.cardCenter) <= 24,
      `#ec-group-future title+icon should be centered (wrapCenter=${futureCard.wrapCenter}, cardCenter=${futureCard.cardCenter})`
    );
    assert.equal(basketCard.hasIcon, true, '#ec-group-basket should show .ec-change-icon');
    assert.ok(
      basketCard.iconLeft >= basketCard.titleRight - 1,
      `#ec-group-basket .ec-change-icon (${basketCard.iconLeft}) must sit right of title (${basketCard.titleRight})`
    );
    assert.equal(futureCard.hasIcon, true, '#ec-group-future should show .ec-change-icon');
    assert.ok(
      futureCard.iconLeft >= futureCard.titleRight - 1,
      `#ec-group-future .ec-change-icon (${futureCard.iconLeft}) must sit right of title (${futureCard.titleRight})`
    );
    assert.equal(untouchedCard.hasIcon, false, '#ec-group-untouched must NOT have .ec-change-icon');

    const routesInitial = await checkRoutes(page);
    for (const r of routesInitial) {
      assert.equal(r.present, true, `.ec-route[data-route="${r.route}"] missing`);
      assert.equal(r.hasIcon, true, `.ec-route[data-route="${r.route}"] missing .ec-change-icon`);
      assert.ok(
        r.iconLeft >= r.spanRight - 1,
        `.ec-route[data-route="${r.route}"] .ec-change-icon (${r.iconLeft}) must sit right of name (${r.spanRight})`
      );
      assertPersianBlock(r, `.ec-route[data-route="${r.route}"] name`);
    }

    // 4. Checkboxes + Quick-Move + Reset moves + Sandbox Run
    await page.eval(`document.querySelector('#ec-group-basket input.hierarchy-pick[data-pick-key="CLEAN-101"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-basket .ec-group-left .ec-move-bar")', 10000);
    const moveBarState = await page.eval(`
      const bar = document.querySelector('#ec-group-basket .ec-group-left .ec-move-bar');
      const faSpan = bar.querySelector('[data-ec-move-to="future"] span[lang="fa"]');
      const faStyle = faSpan ? getComputedStyle(faSpan) : null;
      return {
        text: bar.textContent.trim(),
        hasFutureBtn: !!bar.querySelector('[data-ec-move-to="future"]'),
        hasOtherBtn: !!bar.querySelector('[data-ec-move-to="other"]'),
        faLang: faSpan?.getAttribute('lang') || '',
        faDir: faStyle?.direction || '',
        faFontStyle: faStyle?.fontStyle || '',
        faLetterSpacing: faStyle?.letterSpacing || '',
        faTextTransform: faStyle?.textTransform || ''
      };
    `);
    assert.ok(moveBarState.text.includes('1 selected'), `Expected "1 selected" in move bar, got "${moveBarState.text}"`);
    assert.equal(moveBarState.hasFutureBtn, true, 'Move bar should have → آتی button');
    assert.equal(moveBarState.hasOtherBtn, true, 'Move bar should have → Keep under Epic button');
    assertPersianBlock({ lang: moveBarState.faLang, dir: moveBarState.faDir, fontStyle: moveBarState.faFontStyle, letterSpacing: moveBarState.faLetterSpacing, textTransform: moveBarState.faTextTransform }, '.ec-move-btn آتی');

    // Move CLEAN-101 to Future and verify focus stays inside #ec-group-future (not document.body)
    await page.eval(`document.querySelector('#ec-group-basket [data-ec-move-to="future"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-future tr.story-row[data-hierarchy-key=\\"CLEAN-101\\"]")', 10000);
    await waitMs(page, 250);
    const focusAfterMove1 = await page.eval(`
      const el = document.activeElement;
      return {
        isBody: el === document.body,
        inFuture: !!document.getElementById('ec-group-future')?.contains(el),
        pickKey: el?.dataset?.pickKey || ''
      };
    `);
    assert.equal(focusAfterMove1.isBody, false, 'Focus must not drop to document.body after quick-move');
    assert.equal(focusAfterMove1.inFuture, true, `Focus should land inside #ec-group-future after moving CLEAN-101, got ${JSON.stringify(focusAfterMove1)}`);

    // Verify Clear keeps focus inside #ec-group-future (not document.body)
    await page.eval(`document.querySelector('#ec-group-future input.hierarchy-pick[data-pick-key="CLEAN-101"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-future [data-ec-clear-pick=\\"future\\"]")', 10000);
    await page.eval(`document.querySelector('#ec-group-future [data-ec-clear-pick="future"]').click();`);
    await waitMs(page, 200);
    const focusAfterClear = await page.eval(`
      const el = document.activeElement;
      return {
        isBody: el === document.body,
        inFuture: !!document.getElementById('ec-group-future')?.contains(el),
        hasMoveBar: !!document.querySelector('#ec-group-future .ec-move-bar')
      };
    `);
    assert.equal(focusAfterClear.hasMoveBar, false, 'Clear should dismiss the move bar');
    assert.equal(focusAfterClear.isBody, false, 'Focus must not drop to document.body after Clear');
    assert.equal(focusAfterClear.inFuture, true, `Focus should stay inside #ec-group-future after Clear, got ${JSON.stringify(focusAfterClear)}`);
    const afterMove1 = await inspectCards(page);
    const routesAfterMove1 = await checkRoutes(page);
    assert.equal(afterMove1.find(c => c.id === 'basket').countText, '1 story');
    assert.equal(afterMove1.find(c => c.id === 'future').countText, '2 stories');
    assert.equal(routesAfterMove1.find(r => r.route === 'basket').count, '1');
    assert.equal(routesAfterMove1.find(r => r.route === 'future').count, '2');
    assert.equal(await page.eval('return !!document.querySelector("[data-ec-reset-moves]");'), true, 'Reset moves should be visible');

    // Move CLEAN-104 from untouched to Basket -> untouched card disappears
    await page.eval(`document.querySelector('#ec-group-untouched input.hierarchy-pick[data-pick-key="CLEAN-104"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-untouched [data-ec-move-to=\\"basket\\"]")', 10000);
    await page.eval(`document.querySelector('#ec-group-untouched [data-ec-move-to="basket"]').click();`);
    await page.waitFor('!document.getElementById("ec-group-untouched") && document.querySelector("#ec-group-basket tr.story-row[data-hierarchy-key=\\"CLEAN-104\\"]")', 10000);

    // Click Reset moves -> CLEAN-101 back to basket, CLEAN-104 back to untouched
    await page.eval(`document.querySelector('[data-ec-reset-moves]').click();`);
    await page.waitFor('document.getElementById("ec-group-untouched") && document.querySelector("#ec-group-basket tr.story-row[data-hierarchy-key=\\"CLEAN-101\\"]") && document.querySelector("#ec-group-untouched tr.story-row[data-hierarchy-key=\\"CLEAN-104\\"]")', 10000);

    // Move CLEAN-101 to Future and CLEAN-104 to Basket again, then confirm and run sandbox cleanup
    await page.eval(`document.querySelector('#ec-group-basket input.hierarchy-pick[data-pick-key="CLEAN-101"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-basket [data-ec-move-to=\\"future\\"]")', 10000);
    await page.eval(`document.querySelector('#ec-group-basket [data-ec-move-to="future"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-future tr.story-row[data-hierarchy-key=\\"CLEAN-101\\"]")', 10000);

    await page.eval(`document.querySelector('#ec-group-untouched input.hierarchy-pick[data-pick-key="CLEAN-104"]').click();`);
    await page.waitFor('document.querySelector("#ec-group-untouched [data-ec-move-to=\\"basket\\"]")', 10000);
    await page.eval(`document.querySelector('#ec-group-untouched [data-ec-move-to="basket"]').click();`);
    await page.waitFor('!document.getElementById("ec-group-untouched") && document.querySelector("#ec-group-basket tr.story-row[data-hierarchy-key=\\"CLEAN-104\\"]")', 10000);

    await page.eval(`document.querySelector('[data-ec-confirm]').click();`);
    await page.waitFor('document.querySelector("[data-ec-run]")', 10000);
    await page.eval(`document.querySelector('[data-ec-run]').click();`);
    await page.waitFor('document.body.textContent.includes("Cleanup completed in the sandbox")', 20000);
    await waitMs(page, 300);

    const finalState = await page.eval(`
      return {
        futureKeys: [...document.querySelectorAll('#ec-group-future tr.story-row[data-hierarchy-key]')].map(r => r.dataset.hierarchyKey),
        basketKeys: [...document.querySelectorAll('#ec-group-basket tr.story-row[data-hierarchy-key]')].map(r => r.dataset.hierarchyKey),
        checkboxCount: document.querySelectorAll('.ec-page input.hierarchy-pick').length,
        untouchedPresent: !!document.getElementById('ec-group-untouched')
      };
    `);
    assert.ok(finalState.futureKeys.includes('CLEAN-101'), `Expected CLEAN-101 in #ec-group-future, got ${finalState.futureKeys}`);
    assert.ok(finalState.basketKeys.includes('CLEAN-104'), `Expected CLEAN-104 in #ec-group-basket, got ${finalState.basketKeys}`);
    assert.equal(finalState.checkboxCount, 0, 'Checkboxes must be gone once the job completes');
    assert.equal(finalState.untouchedPresent, false, '#ec-group-untouched should remain absent when 0 issues stay');

    // 5. edgeFree safety: dragged wide right-edge widths in localStorage must not clip [data-fit-width="1"] cards
    const storeInfo = await page.eval(`
      const key = window.PIPlannerTemporary === true ? 'sp-story-columns-temporary' : 'sp-story-columns';
      const prev = localStorage.getItem(key);
      const parsed = prev ? JSON.parse(prev) : { hidden: [], extras: [] };
      localStorage.setItem(key, JSON.stringify({
        ...parsed,
        edge: true,
        widths: {
          'issue-key': 220,
          summary: 680,
          'business-service': 320,
          status: 280,
          'dev-stage': 260,
          'dev-time': 180,
          description: 420
        }
      }));
      return { key, prev };
    `);
    let edgeCards;
    try {
      await page.goto(base + '/planner.html?team=Framework&basket=2603&sandbox=1', 25000);
      await page.waitFor('document.querySelector(\'.rail [data-view="Mover"]\')', 25000);
      await page.eval(`document.querySelector('.rail [data-view="Mover"]').click();`);
      await page.waitFor('document.querySelector(\'[data-act="epic-cleaner"]\')', 20000);
      await page.eval(`document.querySelector('[data-act="epic-cleaner"]').click();`);
      await page.waitFor('document.querySelector(\'[data-ec-sample]\')', 20000);
      await page.eval(`document.querySelector('[data-ec-sample]').click();`);
      await page.waitFor('document.querySelector(\'[data-ec-field="epic"]\')?.value === "DEMO-900"', 10000);
      await page.eval(`document.querySelector('.ec-form button[type="submit"]').click();`);
      await page.waitFor('document.getElementById("ec-group-basket")', 20000);
      await waitMs(page, 600);
      edgeCards = await inspectCards(page);
      assertCompactLayout(edgeCards, 'edgeFree-1420x900');
    } finally {
      await page.eval(`
        const key = ${JSON.stringify(storeInfo.key)};
        const prev = ${JSON.stringify(storeInfo.prev)};
        if (prev === null) localStorage.removeItem(key);
        else localStorage.setItem(key, prev);
      `);
    }

    assert.deepEqual(page.errors, [], `Expected 0 console/page errors, got: ${JSON.stringify(page.errors)}`);

    console.log('epic-cleaner-compact: ok', JSON.stringify({
      wide: cardsWide.map(c => ({ id: c.id, scroll: c.tableScrollWidth, client: c.scrollerClientWidth, btnW: c.btnWidth, btnH: c.btnHeight })),
      narrow: cardsNarrow.map(c => ({ id: c.id, scroll: c.tableScrollWidth, client: c.scrollerClientWidth })),
      edgeFree: edgeCards.map(c => ({ id: c.id, scroll: c.tableScrollWidth, client: c.scrollerClientWidth })),
      centerDelta: Math.round(Math.abs(basketCard.wrapCenter - basketCard.cardCenter) * 10) / 10,
      futureCenterDelta: Math.round(Math.abs(futureCard.wrapCenter - futureCard.cardCenter) * 10) / 10,
      finalState,
      errors: page.errors.length
    }));
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
