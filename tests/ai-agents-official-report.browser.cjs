const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { launch } = require('./cdp-edge.cjs');

(async () => {
  const browser = await launch();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-official-report-'));
  try {
    const builderPage = await browser.newPage();
    await builderPage.eval(fs.readFileSync(path.join(__dirname, '../app/web/ai-agents-report.js'), 'utf8'));
    const demo = JSON.parse(fs.readFileSync(path.join(__dirname, '../app/web/ai-agents-demo.json'), 'utf8'));
    const fontB64 = fs.readFileSync(path.join(__dirname, '../app/web/b-nazanin-bold.woff2')).toString('base64');
    const fontUrl = `data:font/woff2;base64,${fontB64}`;

    // 1. Export Persian Official Sheet (with quotes) & English Official Sheet & Quote-free Sheet
    const htmlFa = await builderPage.eval(
      `return window.PIPlannerOfficialReport.buildStandaloneHtml(${JSON.stringify(demo.run)}, { quoteFree: false, lang: 'fa' }, ${JSON.stringify(fontUrl)});`
    );
    const htmlEn = await builderPage.eval(
      `return window.PIPlannerOfficialReport.buildStandaloneHtml(${JSON.stringify(demo.run)}, { quoteFree: false, lang: 'en' }, ${JSON.stringify(fontUrl)});`
    );
    const htmlQuoteFree = await builderPage.eval(
      `return window.PIPlannerOfficialReport.buildStandaloneHtml(${JSON.stringify(demo.run)}, { quoteFree: true, lang: 'fa' }, ${JSON.stringify(fontUrl)});`
    );
    assert.ok(!htmlQuoteFree.includes('نسخه‌ی تلاش مجدد حالا رسید پرداخت را به فارسی'), 'Quote-free export must strip raw email quote text');
    assert.ok(htmlQuoteFree.includes('بدون نقل‌قول مستقیم ایمیل'), 'Quote-free export shows badge');

    // Mail-withheld export redacts withheld titles and body text
    const withheldRun = JSON.parse(JSON.stringify(demo.run));
    withheldRun.can_mail = false;
    withheldRun.report.facts[1] = {
      label: 'F2',
      withheld: true,
      title: 'Email evidence hidden (needs mail permission)',
      text: 'Email evidence hidden (needs mail permission)',
      quote_free_text: 'Email evidence hidden (needs mail permission)',
      cites: [],
    };
    const htmlWithheld = await builderPage.eval(
      `return window.PIPlannerOfficialReport.buildStandaloneHtml(${JSON.stringify(withheldRun)}, { quoteFree: false, lang: 'fa' }, '');`
    );
    assert.ok(!htmlWithheld.includes('افزودن خروجی رسید'), 'Withheld fact title must not leak into offline HTML');

    // 2. Open Persian offline .html over file:// and inspect rendered DOM, RTL, fonts, dates, icon alignment, popovers
    const faFile = path.join(tmpDir, 'demo-fa.html');
    fs.writeFileSync(faFile, htmlFa, 'utf8');
    const faPage = await browser.newPage();
    await faPage.goto(pathToFileURL(faFile).href);
    await faPage.waitFor('document.querySelectorAll(".ed-facts > li").length === 4');

    const faCheck = await faPage.eval(`
      const facts = [...document.querySelectorAll('.ed-facts > li')];
      const olStyle = getComputedStyle(document.querySelector('.ed-facts'));
      const sheetText = document.querySelector('.report-sheet').innerText;
      const iconsRightOfTitles = facts.every((li) => {
        const title = li.querySelector('.ed-fact-title').getBoundingClientRect();
        const btn = li.querySelector('.detail-btn').getBoundingClientRect();
        return btn.left >= title.right - 2;
      });
      const tlDates = [...document.querySelectorAll('.ed-tl-date')].map(el => el.textContent.trim());
      const tlGaps = [...document.querySelectorAll('.day-gap')].map(el => el.textContent.trim());
      // Hovering title text must NOT open #hover-pop
      const firstTitle = facts[0].querySelector('.ed-fact-title');
      firstTitle.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const popHiddenOnTitleHover = document.getElementById('hover-pop').hidden;
      // Clicking/hovering .detail-btn MUST open #hover-pop within viewport bounds
      const firstBtn = facts[0].querySelector('.detail-btn');
      firstBtn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const pop = document.getElementById('hover-pop');
      const popRect = pop.getBoundingClientRect();
      return {
        dir: document.documentElement.dir,
        lang: document.documentElement.lang,
        listStyle: olStyle.listStyleType,
        direction: olStyle.direction,
        fontFamily: olStyle.fontFamily,
        hasHeadlineOrDecision: Boolean(sheetText.match(/مهم‌ترین نکته|تصمیم لازم|Most important|Decision needed/)),
        hasRawIso: /2026-/.test(sheetText),
        iconsRightOfTitles,
        firstDate: tlDates[0],
        lastDate: tlDates[tlDates.length - 1],
        hasStartGap: tlGaps.includes('شروع'),
        hasFiveDayGap: tlGaps.includes('۵ روز بعد'),
        popHiddenOnTitleHover,
        popOpenOnBtnHover: !pop.hidden,
        popInViewport: popRect.left >= 0 && popRect.right <= window.innerWidth && popRect.top >= 0 && popRect.bottom <= window.innerHeight,
        popHasCite: pop.innerText.includes('JR-002'),
      };
    `);
    assert.equal(faCheck.dir, 'rtl');
    assert.equal(faCheck.lang, 'fa');
    assert.equal(faCheck.listStyle, 'persian');
    assert.equal(faCheck.direction, 'rtl');
    assert.match(faCheck.fontFamily, /Planner Persian/);
    assert.equal(faCheck.hasHeadlineOrDecision, false);
    assert.equal(faCheck.hasRawIso, false, 'Persian rendered report must convert all 2026-* ISO dates in code');
    assert.equal(faCheck.iconsRightOfTitles, true, '.detail-btn must sit to the physical right of titles in RTL');
    assert.equal(faCheck.firstDate, '۱۲ آبان');
    assert.equal(faCheck.lastDate, '۲۵ آبان');
    assert.equal(faCheck.hasStartGap, true);
    assert.equal(faCheck.hasFiveDayGap, true);
    assert.equal(faCheck.popHiddenOnTitleHover, true, 'Title hover must not open popover');
    assert.equal(faCheck.popOpenOnBtnHover, true, '.detail-btn hover must open popover');
    assert.equal(faCheck.popInViewport, true, 'Popover must clamp within viewport');
    assert.equal(faCheck.popHasCite, true);
    assert.deepEqual(faPage.errors, []);

    // 3. Open English offline .html over file:// and check icon right-alignment + LTR dates
    const enFile = path.join(tmpDir, 'demo-en.html');
    fs.writeFileSync(enFile, htmlEn, 'utf8');
    const enPage = await browser.newPage();
    await enPage.goto(pathToFileURL(enFile).href);
    await enPage.waitFor('document.querySelectorAll(".ed-facts > li").length === 4');
    const enCheck = await enPage.eval(`
      const facts = [...document.querySelectorAll('.ed-facts > li')];
      return {
        dir: document.documentElement.dir,
        iconsRightOfTitles: facts.every((li) => {
          const title = li.querySelector('.ed-fact-title').getBoundingClientRect();
          const btn = li.querySelector('.detail-btn').getBoundingClientRect();
          return btn.left >= title.right - 2;
        }),
        firstDate: document.querySelector('.ed-tl-date').textContent.trim(),
        has5d: [...document.querySelectorAll('.day-gap')].some(el => el.textContent.trim() === '+5d'),
      };
    `);
    assert.equal(enCheck.dir, 'ltr');
    assert.equal(enCheck.iconsRightOfTitles, true, '.detail-btn must sit to the physical right of titles in LTR too');
    assert.equal(enCheck.firstDate, 'Nov 03');
    assert.equal(enCheck.has5d, true);
    assert.deepEqual(enPage.errors, []);
    assert.deepEqual(builderPage.errors, []);
    console.log('Verified Official Sheet standalone export (fa RTL + en LTR, code dates, day gaps, right-aligned .detail-btn, quote-free & mail privacy).');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
