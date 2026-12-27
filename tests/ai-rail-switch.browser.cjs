const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./cdp-edge.cjs');

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.eval(fs.readFileSync(path.join(__dirname, '../app/web/ai-rail.js'), 'utf8'));
    await page.eval(`
      const runs = ['A-1', 'B-2'].map(key => ({ key, case: key }));
      const reply = data => ({ ok: true, json: async () => data });
      const report = key => reply({run: {state: 'done'}, can_mail: true, report: {headline: {text: 'گزارش ' + key}, facts: [{text: 'تنظیم fa-IR تغییر کرد'}], decision: {text: key + ' را برای خروجی fa-IR دوباره برآورد کنید'}}});
      window.fetch = async url => {
        if (url.endsWith('/runs')) return reply({configured: true, runs});
        if (url.endsWith('A-1')) return new Promise((resolve, reject) => {
          window.finishOld = () => resolve(report('A-1'));
          window.failOld = () => reject(Error('Late error from A'));
        });
        return report('B-2');
      };
      PIPlannerAIRail.open('A-1');
    `);
    await page.waitFor('window.finishOld');
    await page.eval("PIPlannerAIRail.open('B-2')");
    const headline = "document.querySelector('.air-big')?.textContent";
    await page.waitFor(headline + " === 'گزارش B-2'");
    await page.eval('finishOld(); await new Promise(resolve => setTimeout(resolve, 0));');
    assert.equal(await page.eval('return ' + headline), 'گزارش B-2');
    await page.eval("window.failOld = null; PIPlannerAIRail.open('A-1')");
    await page.waitFor('window.failOld');
    await page.eval("PIPlannerAIRail.close(); PIPlannerAIRail.open('B-2')");
    await page.waitFor(headline + " === 'گزارش B-2'");
    await page.eval('failOld(); await new Promise(resolve => setTimeout(resolve, 0));');
    assert.equal(await page.eval('return ' + headline), 'گزارش B-2');

    // English, left to right; the report keeps its own language and reads right to left
    const persianOutside = sel => page.eval(`return [...document.querySelectorAll(${JSON.stringify(sel)})].flatMap(root => {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), out = [];
      for (let n; (n = w.nextNode());) if (/[\u0600-\u06FF]/.test(n.data) && !n.parentElement.closest('[dir="auto"], [lang="fa"]')) out.push(n.data.trim());
      return out; })`);
    assert.equal(await page.eval(`const p = document.querySelector('.air-panel'); return p.dir + ' ' + p.lang`), 'ltr en');
    assert.equal(await page.eval(`return document.querySelector('.air-titles b').textContent`), 'AI answer');
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.air-big')).direction`), 'rtl');
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.air-facts .air-text')).direction`), 'rtl');
    // a Persian decision that opens with the issue key is right to left as a whole, so its parts keep their order
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.air-decision .air-text').parentElement).direction`), 'rtl');
    assert.match(await page.eval(`return document.querySelector('.air-panel').textContent`), /Key point.*Key facts.*Decision needed.*Open the full conversation/s);
    assert.deepEqual(await persianOutside('.air-panel'), []);

    // no run yet, then Hermes not reachable; and a computer where the agents are not set up: English too
    await page.eval(`window.fetch = async (url, options) => {
        if (options?.method === 'POST') return { ok: false, status: 503, json: async () => ({ code: 'AI_AGENTS_HERMES', error: 'x' }) };
        return { ok: true, json: async () => ({ configured: true, runs: [] }) }; };
      PIPlannerAIRail.open('C-3');`);
    await page.waitFor("document.querySelector('[data-air-start]')");
    assert.equal(await page.eval(`return document.querySelector('.air-big').textContent`), 'No AI investigation for C-3 yet.');
    assert.deepEqual(await persianOutside('.air-panel'), []);
    await page.eval("document.querySelector('[data-air-start]').click()");
    await page.waitFor("document.querySelector('.air-problem')");
    assert.equal(await page.eval(`return document.querySelector('.air-problem b').textContent`), 'Hermes is not reachable.');
    assert.deepEqual(await persianOutside('.air-panel'), []);
    await page.eval(`window.fetch = async () => ({ ok: true, json: async () => ({ configured: false, runs: [] }) }); PIPlannerAIRail.open('C-3');`);
    await page.waitFor("!document.querySelector('.air-skel') && document.querySelector('.air-quiet b')");
    assert.deepEqual(await persianOutside('.air-panel'), []);
    assert.deepEqual(page.errors, []);
    console.log('Late Hermes reports and errors stay with their original issue; the panel is English and reports keep their language.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
