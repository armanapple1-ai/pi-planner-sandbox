// Narrow-screen sidebar drawer (< 768px): the toggle stays in one spot and becomes a close (X) button, brand and
// buttons share one row, the page behind is inert and does not scroll, Tab stays in the drawer, closing never leaves
// focus on a hidden item, Fullscreen stories closes the drawer, and screens with an old icon rail (Meeting notes)
// keep their labels. Desktop keeps its non-modal sidebar. Needs a running server (TEMPORARY_TEST_URL).
const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');

(async () => {
  const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
  const url = base + '/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning';
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(440, 717);
    await page.goto(url, 20000);
    await page.waitFor('!document.documentElement.classList.contains("planner-starting") && document.body.classList.contains("sb-mobile") && document.querySelector(".planning-layout")', 30000);
    const settle = () => page.eval('await new Promise(r => setTimeout(r, 350)); return true;');
    const rect = sel => page.eval(`const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height), Math.round(r.bottom)];`);
    const state = () => page.eval(`const rail = document.querySelector('.rail'), t = document.querySelector('#rail-toggle');
      return { open: document.body.classList.contains('sb-mobile-open'), label: t.getAttribute('aria-label'), x: !!t.querySelector('path[d="M18 6 6 18"]'),
        inert: document.querySelector('.workspace').inert, role: rail.getAttribute('role'), modal: rail.getAttribute('aria-modal'),
        overflow: getComputedStyle(document.documentElement).overflowY, navVisibility: getComputedStyle(rail.querySelector('nav')).visibility,
        active: document.activeElement?.id || '', activeInRail: rail.contains(document.activeElement),
        backdropEvents: getComputedStyle(document.querySelector('.sb-backdrop')).pointerEvents };`);

    // Closed: the floating toggle; the hidden drawer's items are not reachable.
    const closedToggle = await rect('#rail-toggle');
    let s = await state();
    assert.equal(s.open, false); assert.equal(s.label, 'Show sidebar'); assert.equal(s.x, false);
    assert.equal(s.navVisibility, 'hidden', 'closed drawer items are hidden, so Tab never lands on them');
    assert.equal(s.inert, false); assert.equal(s.role, null);

    // Open: same spot, now an X; modal; page locked.
    await page.eval(`document.querySelector('#rail-toggle').click(); return true;`); await settle();
    s = await state();
    assert.equal(s.open, true);
    assert.deepEqual(await rect('#rail-toggle'), closedToggle, 'the close button is where the open button was');
    assert.equal(s.label, 'Close sidebar'); assert.equal(s.x, true, 'X icon while the drawer is open');
    assert.equal(s.inert, true, 'page behind the drawer is inert'); assert.equal(s.role, 'dialog'); assert.equal(s.modal, 'true');
    assert.equal(s.overflow, 'hidden', 'page behind the drawer does not scroll');
    assert.equal(s.backdropEvents, 'auto');
    const brand = await rect('.rail .brand'), tools = await rect('.rail .rail-tools');
    assert(brand[1] < tools[4] && tools[1] < brand[4], 'brand and buttons share one row');
    assert((await rect('.rail .brand .logo'))[0] >= tools[0] + tools[2], 'brand logo starts after the buttons');
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.rail .brand-label')).display`), 'block');
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.rail .mui-cmdk-trigger kbd')).display`), 'none', 'no Ctrl K hint in the drawer');
    const firstItem = await rect('.rail > .mui-cmdk-trigger');
    assert(firstItem[1] >= brand[4] - 1, 'search sits below the header row');
    assert(firstItem[1] <= 72, 'one header row: search starts near the top (was 105px)');
    // Scrolled to the bottom, the buttons still sit over the sticky brand row, not over a menu item.
    assert.equal(await page.eval(`const rail = document.querySelector('.rail'); rail.scrollTop = rail.scrollHeight; await new Promise(r => requestAnimationFrame(r));
      const f = document.querySelector('#stories-fullscreen').getBoundingClientRect(), b = document.querySelector('.rail .brand').getBoundingClientRect();
      const hit = document.elementFromPoint(f.left + f.width / 2, f.top + f.height / 2);
      // The first menu item still showing starts below the brand row, so it is never under the buttons.
      const shown = [...document.querySelectorAll('#nav > *')].find(n => n.getBoundingClientRect().bottom > b.bottom);
      const ok = rail.scrollTop > 0 && hit.closest('#stories-fullscreen') && b.top <= 0 && b.bottom >= f.bottom
        && getComputedStyle(document.querySelector('.rail .brand')).backgroundColor !== 'rgba(0, 0, 0, 0)';
      rail.scrollTop = 0; return ok ? 'ok' : JSON.stringify({ top: b.top, bottom: b.bottom, f: f.bottom, hit: hit.className, shown: !!shown });`), 'ok');

    // Tab from the last item wraps to the first one in the drawer.
    await page.eval(`const items = [...document.querySelector('.rail').querySelectorAll('a[href], button:not([disabled])')].filter(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'); items.at(-1).focus(); return true;`);
    await page.key('Tab');
    s = await state(); assert.equal(s.activeInRail, true, 'Tab stays inside the open drawer');
    assert.equal(await page.eval(`return document.activeElement.matches('.rail > .brand')`), true, 'wraps to the first item (the brand link)');

    // Choosing a screen closes the drawer and puts focus on the toggle.
    await page.eval(`document.querySelector('#nav [data-view="Sprint"]').focus(); document.querySelector('#nav [data-view="Sprint"]').click(); return true;`); await settle();
    s = await state();
    assert.equal(s.open, false); assert.equal(s.active, 'rail-toggle', 'focus returns to the visible toggle');
    assert.equal(s.inert, false); assert.notEqual(s.overflow, 'hidden'); assert.equal(s.role, null); assert.equal(s.backdropEvents, 'none');

    // Escape closes and returns focus to the toggle.
    await page.eval(`PIPlannerLayout.setSidebar(true); document.querySelector('#nav [data-view="Planning"]').click(); return true;`); await settle();
    await page.eval(`PIPlannerLayout.setSidebar(true); document.querySelector('#nav [data-view="Settings"]').focus(); return true;`); await settle();
    await page.key('Escape'); await settle();
    s = await state(); assert.equal(s.open, false); assert.equal(s.active, 'rail-toggle');
    await page.waitFor('document.querySelector(".planning-layout")');

    // Fullscreen stories from the open drawer closes it: no backdrop over the stories, and it stays closed after.
    await page.eval(`PIPlannerLayout.setSidebar(true); return true;`); await settle();
    await page.eval(`document.querySelector('#stories-fullscreen').click(); return true;`);
    await page.waitFor('document.body.classList.contains("stories-focus")');
    s = await state(); assert.equal(s.open, false, 'drawer closes for fullscreen stories'); assert.equal(s.backdropEvents, 'none'); assert.equal(s.inert, false);
    await page.eval(`document.querySelector('#stories-fullscreen').click(); return true;`);
    await page.waitFor('!document.body.classList.contains("stories-focus")');
    s = await state(); assert.equal(s.open, false, 'drawer stays closed after fullscreen stories');

    // Meeting notes' old narrow-screen icon rail no longer hides the drawer's labels.
    await page.eval(`document.querySelector('#nav [data-view="Meeting notes"]').click(); return true;`);
    await page.waitFor('document.body.classList.contains("meeting-notes-view")');
    await page.eval(`PIPlannerLayout.setSidebar(true); return true;`); await settle();
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('#nav .rail-label')).display`), 'block', 'labels in the Meeting notes drawer');
    assert.equal((await rect('.rail'))[2], 280);
    await page.eval(`PIPlannerLayout.setSidebar(false); return true;`);

    // Desktop: an ordinary, non-modal sidebar.
    await page.size(1280, 800); await page.waitFor('!document.body.classList.contains("sb-mobile")'); await settle();
    await page.eval(`PIPlannerLayout.setSidebar(true); return true;`); await settle();
    s = await state();
    assert.equal(s.inert, false); assert.equal(s.role, null); assert.notEqual(s.overflow, 'hidden'); assert.equal(s.x, false);
    assert.equal(s.label, 'Hide sidebar'); assert.equal(s.navVisibility, 'visible');
    assert.equal((await rect('.rail'))[0], 0);
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('#nav .rail-label')).display`), 'block');
    assert.deepEqual(page.errors, []);
    console.log('PASS: narrow drawer (fixed X toggle, one header row, modal + scroll lock, Tab wrap, focus return, Escape, fullscreen closes it, Meeting notes labels) and desktop sidebar unchanged; no browser errors.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
