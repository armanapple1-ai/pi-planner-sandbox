// AI Agents round table (app/web/ai-agents.js + agent-table-rules.js) in headless Edge: lamps, last results, withheld
// email text, messages, replay by scrubbing, picking a seat with the mouse and the keyboard, and that everything drawn can
// be seen at a common laptop size (1366 × 768): the table fits its stage, no lamp or message is hidden under the middle.
// Then a finished run (verdicts on the cards, the report from the keyboard) and a stopped one. The table is light and quiet:
// no boxes, each seat a name and a status; its details show in one popup on hover or keyboard focus.
// Run: node tests/ai-agents-table.browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./cdp-edge.cjs');

const web = file => fs.readFileSync(path.join(__dirname, '../app/web', file), 'utf8');

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1366, 768);
    await page.eval(`const style = document.createElement('style'); style.textContent = ${JSON.stringify(web('ai-agents.css'))}; document.head.append(style);`);
    // the app's Persian font, so text widths match the real screen
    const font = fs.readFileSync(path.join(__dirname, '../app/web/b-nazanin-bold.woff2')).toString('base64');
    await page.eval(`const face = new FontFace('Planner Persian', 'url(data:font/woff2;base64,${font})', { weight: '100 900', unicodeRange: 'U+0600-06FF,U+0750-077F,U+08A0-08FF,U+FB50-FDFF,U+FE70-FEFF' });
      document.fonts.add(await face.load());`);
    await page.eval(web('agent-table-rules.js'));
    await page.eval(web('ai-agents.js'));
    // serve(run) answers the screen's requests with one run; mount() shows it
    await page.eval(`
      window.serve = detail => {
        window.fetch = async url => {
          const reply = data => ({ ok: true, json: async () => data });
          if (url.endsWith('/runs')) return reply({ configured: true, runs: [{ ...detail.run, summary: 'Test' }] });
          if (url.includes('/run?')) return reply(detail);
          return { ok: false, json: async () => ({ error: 'not stubbed' }) };
        };
      };
      const now = Date.now(), at = ms => new Date(now - ms).toISOString();
      const kase = 'T-1-20261204T100000Z-aaaaaaaa';
      serve({ case: kase, brief: { key: 'T-1', summary: 'Retry interrupted checkouts', enabled_sources: ['jira', 'bitbucket'], budget_per_agent: 150 },
        run: { case: kase, key: 'T-1', state: 'running', round: 2 }, report: null, can_mail: false, events: [
          { type: 'note', t: at(300000), agent: 'ic-bitbucket', n: 1, kind: 'finding', text: 'PR #482 changed the session timeout', cites: [] },
          { type: 'query', t: at(60000), id: 'JR-002', agent: 'ic-jira', round: 1, source: 'jira', op: 'comments', why: 'comments after 2 Oct', status: 'ok', records: 3 },
          { type: 'note', t: at(50000), agent: 'ic-jira', n: 1, kind: 'lead', to: 'ic-bitbucket', text: 'Look at PR #482', cites: [] },
          { type: 'note', t: at(40000), agent: 'ic-jira', n: 2, kind: 'finding', text: 'Email evidence hidden (needs mail permission)', withheld: true, cites: [] },
          { type: 'note', t: at(20000), agent: 'ic-bitbucket', n: 2, kind: 'question', to: 'ic-issue-story', text: 'Which build shipped it?', cites: [] },
        ] });
      const host = document.createElement('div'); host.id = 'ai-agents-host'; document.body.append(host);
      PIPlannerAIAgents.mount(host);
    `);
    await page.waitFor('document.querySelector(".ag-table")');
    const count = selector => page.eval(`return document.querySelectorAll(${JSON.stringify(selector)}).length`);
    const has = async selector => (await count(selector)) > 0;
    const text = selector => page.eval(`return document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
    const css = (selector, prop) => page.eval(`return getComputedStyle(document.querySelector(${JSON.stringify(selector)}))[${JSON.stringify(prop)}]`);
    // text whose WCAG contrast against the nearest solid background (white past the drawing) is below 4.5
    const lowContrast = selector => page.eval(`
      const rgb = s => (s.match(/[\d.]+/g) || []).map(Number);
      const lum = c => c.slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const bgOf = el => { for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c.length >= 3 && (c[3] ?? 1) > 0.5) return c; } return [255, 255, 255]; };
      return [...document.querySelectorAll(${JSON.stringify(selector)})].flatMap(el => { const f = lum(rgb(getComputedStyle(el).color)), b = lum(bgOf(el));
        const r = (Math.max(f, b) + 0.05) / (Math.min(f, b) + 0.05); return r < 4.5 ? [el.textContent.trim().slice(0, 30) + ': ' + r.toFixed(2)] : []; });`);
    const tip = () => page.eval(`const t = document.querySelector('.ag-tip'); const r = t.getBoundingClientRect();
      return { hidden: t.hidden, for: t.dataset.for || '', text: t.textContent, bg: getComputedStyle(t).backgroundColor, l: r.left, t: r.top, r: r.right, b: r.bottom }`);
    const hover = selector => page.eval(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
    // Persian text anywhere under the selector that is not agent-written text (marked dir="auto", or lang="fa" when it is Persian)
    const persianOutside = selector => page.eval(`return [...document.querySelectorAll(${JSON.stringify(selector)})].flatMap(root => {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), out = [];
      for (let n; (n = w.nextNode());) if (/[\\u0600-\\u06FF]/.test(n.data) && !n.parentElement.closest('[dir="auto"], [lang="fa"]')) out.push(n.data.trim());
      return out; })`);
    const attr = (selector, name) => page.eval(`return document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(name)}) ?? ''`);

    assert.equal(await count('.ag-table .ag-seat'), 8);
    assert.ok(await has('.ag-seat[data-ag-pick="ic-jira"].is-working'));
    assert.ok(await has('.ag-seat[data-ag-pick="ic-bitbucket"].is-working'), 'its message 20 s ago is recent');
    assert.ok(await has('.ag-seat[data-ag-pick="ic-outlook"].is-off'));
    assert.ok(await has('.ag-seat[data-ag-pick="ic-analyst"].is-idle'));
    assert.ok(await has('.ag-seatcard.is-working .is-withheld'), 'withheld text keeps its look');
    assert.match(await attr('.ag-seat[data-ag-pick="ic-jira"]', 'aria-label'), /Email evidence hidden/);
    assert.equal(await count('.ag-msg'), 2, 'a message between seats and one to the coordinator');
    // light and quiet: a white stage, no wood, chairs or glow, seats without boxes, details hidden on the table
    assert.equal(await css('.ag-mapview', 'backgroundColor'), 'rgb(255, 255, 255)');
    assert.equal(await page.eval(`return !document.querySelector('.ag-chair, .ag-chairback, .ag-pool, #ag-wood, #ag-glow')`), true, 'no wood, chairs or glow');
    assert.equal(await css('.ag-seatcard', 'backgroundColor'), 'rgba(0, 0, 0, 0)');
    assert.equal(await css('.ag-seatcard', 'borderTopWidth'), '0px');
    assert.equal(await css('.ag-seatcard p', 'display'), 'none', 'the details live in the popup');
    assert.equal(await css('.ag-seatcard.is-working .ag-pill', 'color'), 'rgb(165, 72, 0)');
    assert.equal(await css('.ag-seatcard header', 'height') !== '80px', true);
    // English, left to right; times in a 24-hour clock with Latin digits; counts that read naturally
    assert.equal(await text('[data-ag-view="map"]'), 'Round table');
    assert.equal(await text('[data-ag-view="desk"]'), 'Team desk');
    assert.equal(await page.eval(`const a = document.querySelector('.ag'), d = document.querySelector('.ag-drawer'); return [a.dir, a.lang, d.dir, d.lang].join(' ')`), 'ltr en ltr en');
    assert.deepEqual(await page.eval(`return [...document.querySelectorAll('.ag-table foreignObject > div')].filter(d => d.dir !== 'ltr').map(d => d.className)`), [], 'the table labels read left to right');
    assert.match(await text('.ag-clock'), /^\d{2}:\d{2}$/);
    assert.match(await text('.ag-seatcard[data-ag-pick="ic-jira"] small'), /^\d+ s ago · 1 lookup$/);
    // every seat shows a logo, not a letter: each app's own, and drawn ones for the three AI roles, which have short English names
    const seats = ['ic-jira', 'ic-planner', 'ic-bitbucket', 'ic-bamboo', 'ic-confluence', 'ic-outlook', 'ic-analyst', 'ic-evidence-review'];
    assert.deepEqual(await page.eval(`return ${JSON.stringify(seats)}.filter(id => { const g = document.querySelector('.ag-seat[data-ag-pick="' + id + '"]');
      return !g.querySelector('svg.ag-logo path, svg.ag-logo rect, svg.ag-logo circle') || g.querySelector('text.ag-glyph'); })`), [], 'every seat shows a logo');
    assert.equal(await count('.ag-table text.ag-glyph'), 0, 'no letters on the table, the coordinator included');
    assert.ok(await has('.ag-table svg.ag-logo.is-coordinator'), 'the coordinator has its logo');
    assert.deepEqual(await page.eval("return ['ic-analyst', 'ic-evidence-review'].map(id => document.querySelector('.ag-seatcard[data-ag-pick=\"' + id + '\"] header b').textContent)"),
      ['Analyst', 'Reviewer']);
    assert.equal(await text('.ag-coordcard header b'), 'Coordinator');
    assert.ok(await has('.ag-agentlist [data-ag-pick="ic-bitbucket"] .ag-avatar svg.ag-logo'), 'the side panel shows the logo too');
    assert.equal(await page.eval("return getComputedStyle(document.querySelector('.ag-seat.is-off svg.ag-logo')).filter"), 'grayscale(1)', 'a turned-off app is greyed');

    // Everything drawn can be seen at 1366 × 768 (two columns: table and side panel).
    await page.eval("document.querySelector('.ag-table').scrollIntoView({ block: 'center' })");
    assert.ok(await page.eval(`const t = document.querySelector('.ag-table').getBoundingClientRect(), l = document.querySelector('.ag-timeline').getBoundingClientRect(),
      s = document.querySelector('.ag-stage').getBoundingClientRect(); return t.bottom <= l.top + 1 && t.top >= s.top - 1`), 'the table fits above the timeline');
    assert.deepEqual(await page.eval(`return [...document.querySelectorAll('.ag-seat')].filter(g => { const b = g.querySelector('.ag-bulb').getBoundingClientRect();
      return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('.ag-seat') !== g; }).map(g => g.dataset.agPick)`), [], 'every lamp can be seen');
    assert.deepEqual(await page.eval(`const box = el => { const f = el.closest('foreignObject'); return ['x', 'y', 'width', 'height'].map(k => +f.getAttribute(k)); };
      const boxes = [box(document.querySelector('.ag-issuetag')), box(document.querySelector('.ag-coordcard'))];
      return [...document.querySelectorAll('.ag-msg, .ag-spoke')].filter(p => { const n = p.getTotalLength();
        for (let i = 1; i < 40; i++) { const q = p.getPointAtLength(n * i / 40); if (boxes.some(([x, y, w, h]) => q.x > x + 1 && q.x < x + w - 1 && q.y > y + 1 && q.y < y + h - 1)) return true; }
        return false; }).map(p => p.getAttribute('class'))`), [], 'no message or spoke runs under the issue tag or the coordinator card');
    assert.ok(await page.eval(`const r = document.querySelector('.ag-msglabel').getBoundingClientRect();
      return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.ag-msglabel')`), 'the newest message label can be seen');
    assert.match(await text('.ag-msglabel'), /Bitbucket.*Coordinator/);

    // names are never cut short beside their pill. Seen in the real screen at 150% scaling («هماهنگ‌کنن…», «Confluen…»
    // with room to spare), not reproducible headless, so names must simply not shrink.
    assert.equal(await page.eval("return getComputedStyle(document.querySelector('.ag-coordcard header b')).flexShrink"), '0', 'the coordinator name does not shrink');
    assert.equal(await page.eval("return [...document.querySelectorAll('.ag-seatcard header b')].map(b => getComputedStyle(b).flexShrink).join('')"), '00000000', 'seat names do not shrink');
    assert.equal(await page.eval(`const labels = ['Working', 'Waiting', 'Not started', 'No work logged', 'Off', 'Done', 'Stopped']; let worst = 0;
      for (const h of document.querySelectorAll('.ag-seatcard header')) for (const t of labels) { h.querySelector('.ag-pill').textContent = t; worst = Math.max(worst, h.scrollWidth - h.clientWidth); }
      return worst`), 0, 'every seat name fits beside every state label');
    assert.equal(await page.eval(`const b = document.querySelector('.ag-coordcard header b'); b.nextElementSibling.textContent = 'Report ready';
      return b.scrollWidth <= b.clientWidth && b.parentElement.scrollWidth <= b.parentElement.clientWidth`), true, 'the name and the longest pill fit');

    // scrub to the first event: only Bitbucket has worked
    await page.eval("const r = document.querySelector('[data-ag-scrub]'); r.value = 1; r.dispatchEvent(new Event('input', { bubbles: true }));");
    assert.ok(await has('.ag-seat[data-ag-pick="ic-bitbucket"].is-working'));
    assert.ok(await has('.ag-seat[data-ag-pick="ic-jira"].is-idle'));

    // a popup follows the table's redraws: same agent, fresh text
    await hover('.ag-seat[data-ag-pick="ic-bitbucket"]');
    let popup = await tip();
    assert.equal(popup.hidden, false); assert.equal(popup.for, 'ic-bitbucket'); assert.ok(popup.text.includes('PR #482'), popup.text);
    await page.eval("const r = document.querySelector('[data-ag-scrub]'); r.value = 5; r.dispatchEvent(new Event('input', { bubbles: true }));");
    popup = await tip();
    assert.equal(popup.hidden, false, 'still shown after the redraw'); assert.equal(popup.for, 'ic-bitbucket');
    assert.ok(popup.text.includes('Which build shipped it?'), `fresh text after the redraw: ${popup.text}`);
    await hover('.ag-stage');
    assert.equal((await tip()).hidden, true, 'leaving the agent hides it');
    await page.eval("const r = document.querySelector('[data-ag-scrub]'); r.value = 1; r.dispatchEvent(new Event('input', { bubbles: true }));");

    // pick a seat with the mouse, then another with Enter; the keyboard keeps its place on the redrawn table
    await page.eval("document.querySelector('.ag-seat[data-ag-pick=\"ic-bitbucket\"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
    assert.ok((await text('.ag-mapside')).includes('Recent work: Bitbucket'));
    assert.ok(await has('.ag-seat[data-ag-pick="ic-jira"].is-dim'));
    await page.eval("const g = document.querySelector('.ag-seat[data-ag-pick=\"ic-jira\"]'); g.focus(); g.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
    assert.ok((await text('.ag-mapside')).includes('Recent work: Jira'));
    assert.equal(await page.eval("const a = document.activeElement; return a?.matches?.('.ag-seat') ? a.dataset.agPick : a?.tagName"), 'ic-jira', 'focus stays on the picked seat');

    // A dismissed popup stays dismissed when the table redraws (every 4 s while live), and a redraw, which puts the keyboard
    // back on the focused seat, never moves the popup there from the seat under the pointer.
    const redraw = n => page.eval(`const r = document.querySelector('[data-ag-scrub]'); r.value = ${n}; r.dispatchEvent(new Event('input', { bubbles: true }));`);
    assert.equal((await tip()).for, 'ic-jira', 'focus shows the focused seat');
    await page.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await redraw(5);
    assert.equal((await tip()).hidden, true, 'Esc, then a redraw: still hidden');
    await hover('.ag-seat[data-ag-pick="ic-jira"]');  // the browser's own mouseover after a redraw, with the pointer still on the seat
    assert.equal((await tip()).hidden, true, 'Esc, then the pointer still on that seat: still hidden');
    await hover('.ag-seat[data-ag-pick="ic-bitbucket"]');
    assert.equal((await tip()).for, 'ic-bitbucket', 'another seat shows again');
    await redraw(1);
    assert.equal((await tip()).for, 'ic-bitbucket', 'a redraw keeps the seat under the pointer, not the focused one');
    await page.eval("document.getElementById('ai-agents-host').dispatchEvent(new MouseEvent('mouseleave'))");
    assert.equal((await tip()).hidden, true);
    await redraw(5);
    assert.equal((await tip()).hidden, true, 'pointer out, then a redraw: still hidden');

    // A finished run: the reviewer's card says its verdict on which claim, and the report opens from the keyboard.
    await page.eval(`
      const kase = 'T-2-20261204T100000Z-bbbbbbbb', t = '2026-12-04T10:00:00Z';
      serve({ case: kase, brief: { key: 'T-2', summary: 'Scope grew', enabled_sources: ['jira'], budget_per_agent: 150 },
        run: { case: kase, key: 'T-2', state: 'done', round: 5 }, can_mail: false, events: [
          { type: 'query', t, id: 'JR-001', agent: 'ic-jira', round: 1, source: 'jira', op: 'issue', why: 'the issue', status: 'ok', records: 1 },
          { type: 'query', t, id: 'JR-002', agent: 'ic-jira', round: 1, source: 'jira', op: 'comments', why: 'the comments', status: 'ok', records: 4 },
          { type: 'note', t, agent: 'ic-analyst', n: 1, kind: 'candidate', label: 'F2', text: 'The estimate predates the new scope', cites: [] },
          { type: 'note', t, agent: 'ic-evidence-review', n: 1, kind: 'verdict', label: 'F2', verdict: 'supported', text: 'Checked against the cited evidence.', cites: [] },
        ], report: { key: 'T-2', summary: 'Scope grew', headline: { text: 'تنظیم fa-IR در DEV-12 دامنه را بزرگ‌تر کرد', withheld: false, cites: ['JR-001'] },
          facts: [{ text: 'برآورد پیش از دامنه‌ی تازه نوشته شد', cites: ['JR-002'] }, { text: 'DEV-12 را برای خروجی fa-IR دوباره برآورد کنید', cites: [] }],
          decision: { text: 'Email evidence hidden (needs mail permission)', withheld: true, cites: [] } } });
      PIPlannerAIAgents.mount(document.getElementById('ai-agents-host'));
    `);
    await page.waitFor('document.querySelector(".ag-coordcard.is-done")');
    assert.equal(await count('.ag-seat.is-working'), 0, 'every lamp is off');
    const reviewer = await text('.ag-seatcard[data-ag-pick="ic-evidence-review"]');
    assert.ok(reviewer.includes('F2') && reviewer.includes('Supported'), `the reviewer's card names the claim and its verdict: ${reviewer}`);
    assert.ok((await text('.ag-seatcard[data-ag-pick="ic-analyst"]')).includes('F2'), "the analyst's card names its claim");
    await page.eval("document.querySelector('.ag-table').scrollIntoView({ block: 'center' })");
    assert.equal(await css('.ag-seatcard.is-done .ag-pill', 'color'), 'rgb(33, 110, 78)');
    assert.deepEqual(await lowContrast('.ag-seatcard header b, .ag-seatcard .ag-pill, .ag-coordcard header b, .ag-coordcard .ag-pill, .ag-coordcard p, .ag-issuetag b, .ag-issuetag .ag-plain'), []);
    // the popup: hover, the reviewer's claim and verdict in full, the app's dark tooltip
    await hover('.ag-seat[data-ag-pick="ic-evidence-review"]');
    popup = await tip();
    assert.equal(popup.hidden, false); assert.ok(popup.text.includes('F2') && popup.text.includes('Checked against the cited evidence.'), popup.text);
    assert.equal(popup.bg, 'rgb(23, 43, 77)');
    assert.deepEqual(await lowContrast('.ag-tip header b, .ag-tip .ag-pill, .ag-tip p, .ag-tip .ag-verdict, .ag-tip small'), []);
    // keyboard focus shows it too; at the top and right edges it stays on screen and off the agent's logo; Esc hides it
    for (const id of ['ic-jira', 'ic-bitbucket']) {
      await page.eval(`document.querySelector('.ag-seat[data-ag-pick="${id}"]').focus()`);
      popup = await tip();
      assert.equal(popup.hidden, false, `${id} on focus`); assert.equal(popup.for, id);
      assert.ok(popup.t >= 8 && popup.b <= 768 - 8 && popup.l >= 8 && popup.r <= 1366 - 8, `${id} on screen: ${JSON.stringify(popup)}`);
      assert.equal(await page.eval(`const r = document.querySelector('.ag-seat[data-ag-pick="${id}"] .ag-logo').getBoundingClientRect(), p = document.querySelector('.ag-tip').getBoundingClientRect();
        return p.bottom <= r.top || p.top >= r.bottom || p.right <= r.left || p.left >= r.right`), true, `${id}: the popup does not cover its logo`);
    }
    await page.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    assert.equal((await tip()).hidden, true, 'Esc hides it');
    // a narrow window (one column): a popup measured where it last stood still lands on screen, centred over its logo
    await page.size(780, 768);
    for (const id of ['ic-planner', 'ic-bamboo', 'ic-bitbucket']) {
      await page.eval(`document.querySelector('.ag-tip').style.left = (innerWidth - 30) + 'px'`);
      await hover(`.ag-seat[data-ag-pick="${id}"]`);
      popup = await tip();
      assert.equal(popup.for, id);
      assert.ok(popup.l >= 8 && popup.r <= 780 - 8 && popup.t >= 8 && popup.b <= 768 - 8, `${id} on screen at 780 px: ${JSON.stringify(popup)}`);
      assert.equal(await page.eval(`const r = document.querySelector('.ag-seat[data-ag-pick="${id}"] .ag-logo').getBoundingClientRect(), p = document.querySelector('.ag-tip').getBoundingClientRect();
        return p.bottom <= r.top || p.top >= r.bottom || p.right <= r.left || p.left >= r.right`), true, `${id}: off its logo at 780 px`);
      assert.ok(await page.eval(`const r = document.querySelector('.ag-seat[data-ag-pick="${id}"] .ag-logo').getBoundingClientRect(), p = document.querySelector('.ag-tip').getBoundingClientRect();
        return Math.abs((p.left + p.right) / 2 - (r.left + r.right) / 2) <= 2`), `${id}: centred over its logo at 780 px: ${JSON.stringify(popup)}`);
    }
    await hover('.ag-stage');
    await page.size(1366, 768);
    assert.equal(await text('.ag-coordcard .ag-pill'), 'Report ready');
    assert.match(await text('.ag-seatcard[data-ag-pick="ic-jira"] small'), /^\d{2}:\d{2} · 2 lookups$/);
    // the report keeps its own language: Persian with Latin parts reads right to left inside the English screen
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.ag-coordcard .ag-plain')).direction`), 'rtl');
    assert.deepEqual(await lowContrast('.ag-answer .is-withheld'), [], 'hidden email text is readable');
    assert.equal((await text('.ag-preview')).trim(), 'View export');
    await page.eval("document.querySelector('.ag-preview').click()");
    assert.match(await text('.ag-drawer h3'), /^Report T-2$/);
    await page.eval("document.querySelector('.ag-drawer [data-ag-close]').click()");
    await page.eval("const c = document.querySelector('.ag-coordcard[data-ag-report]'); c.focus(); c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
    assert.equal(await page.eval("return document.querySelector('.ag-drawer').hidden"), false, 'Enter on the coordinator card opens the report');
    assert.match(await text('.ag-drawer h3'), /^Report T-2$/);
    // each Persian paragraph is right to left as a whole, also one that starts with an issue key, so it aligns right and its
    // parts keep their order; a Persian list is right to left with Persian numbers; evidence chips sit on the text's side;
    // English agent text (the issue summary) stays left to right (docs/persian-text.md)
    assert.deepEqual(await page.eval(`return [...document.querySelectorAll('.ag-drawer .ag-headline, .ag-drawer .ag-keyfacts li')].map(el => getComputedStyle(el).direction)`), ['rtl', 'rtl', 'rtl']);
    assert.deepEqual([await css('.ag-drawer .ag-keyfacts', 'direction'), await css('.ag-drawer .ag-keyfacts', 'listStyleType')], ['rtl', 'persian']);
    assert.deepEqual(await page.eval(`return [...document.querySelectorAll('.ag-drawer .ag-headline + .ag-cites, .ag-drawer .ag-keyfacts .ag-cites')].map(el => getComputedStyle(el).direction)`), ['rtl', 'rtl'], 'chips under Persian text sit on the right');
    assert.deepEqual(await page.eval(`return [...document.querySelectorAll('.ag-drawer .ag-headline .ag-code')].map(el => [el.textContent, getComputedStyle(el).direction, getComputedStyle(el).whiteSpace])`),
      [['fa-IR', 'ltr', 'nowrap'], ['DEV-12', 'ltr', 'nowrap']], 'a Latin code in Persian text is one left-to-right piece');
    assert.equal(await page.eval(`return [...document.querySelectorAll('.ag-drawer [lang="fa"]')].every(el => getComputedStyle(el).letterSpacing === 'normal' && getComputedStyle(el).fontStyle === 'normal')`), true, 'Persian: no letter spacing, no italics');
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.ag-answer p')).direction`), 'rtl', 'the side panel headline');
    assert.deepEqual(await page.eval(`const h = document.querySelector('.ag-title h3'); return [getComputedStyle(h).direction, getComputedStyle(h).textAlign]`), ['ltr', 'start']);
    await hover('.ag-seat[data-ag-pick="ic-evidence-review"]');
    assert.deepEqual(await persianOutside('#ai-agents-host'), [], 'round table, popup and report: no Persian outside the report text');
    await page.eval("document.querySelector('[data-ag-close]').click(); document.querySelector('[data-ag-view=\"desk\"]').click()");
    assert.ok(await has('.ag-deskview'));
    assert.deepEqual(await persianOutside('#ai-agents-host'), [], 'team desk: no Persian outside the report text');
    await page.eval("document.querySelector('[data-ag-view=\"map\"]').click()");

    // A stopped run: the coordinator and every seat that worked say so.
    await page.eval(`
      const kase = 'T-3-20261204T100000Z-cccccccc';
      serve({ case: kase, brief: { key: 'T-3', summary: 'Stopped', enabled_sources: ['jira'], budget_per_agent: 150 },
        run: { case: kase, key: 'T-3', state: 'stopped', round: 1 }, report: null, can_mail: true, events: [
          { type: 'query', t: '2026-12-04T10:00:00Z', id: 'JR-001', agent: 'ic-jira', round: 1, source: 'jira', op: 'issue', why: 'the issue', status: 'ok', records: 1 } ] });
      PIPlannerAIAgents.mount(document.getElementById('ai-agents-host'));
    `);
    await page.waitFor('document.querySelector(".ag-coordcard.is-stopped")');
    assert.equal(await text('.ag-coordcard .ag-pill'), 'Stopped');
    assert.equal(await text('.ag-seatcard[data-ag-pick="ic-jira"] .ag-pill'), 'Stopped');

    // An error from PI Planner, a key in the wrong shape, and a computer where the agents are not set up: English too.
    await page.eval(`window.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
      PIPlannerAIAgents.mount(document.getElementById('ai-agents-host'));`);
    await page.waitFor('document.querySelector(".ag-error")');
    assert.equal(await text('.ag-error'), 'Error 500 from PI Planner');
    await page.eval(`const f = document.querySelector('[data-ag-start-form]'); f.elements.key.value = 'not a key'; f.requestSubmit();`);
    assert.equal(await text('.ag-new-note'), 'Write the issue key like DEV-123.');
    assert.deepEqual(await persianOutside('#ai-agents-host'), []);
    await page.eval(`window.fetch = async () => ({ ok: true, json: async () => ({ configured: false, runs: [] }) });
      PIPlannerAIAgents.mount(document.getElementById('ai-agents-host'));`);
    await page.waitFor('document.querySelector(".ag-blank h3")');
    assert.equal(await text('.ag-blank h3'), 'The agents are not set up on this computer');
    assert.deepEqual(await persianOutside('#ai-agents-host'), []);

    assert.deepEqual(page.errors, []);
    console.log('The round table shows lamps, last results, messages and picks, and all of it can be seen.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
