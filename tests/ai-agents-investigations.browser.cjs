const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./cdp-edge.cjs');

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.eval(fs.readFileSync(path.join(__dirname, '../app/web/ai-agents.js'), 'utf8'));
    await page.eval(`
      document.body.innerHTML = '<main></main>';
      Object.defineProperty(window, 'localStorage', {value: {getItem: () => 'desk'}});
      const polls = new Map();
      window.setInterval = (callback, ms) => { polls.set(ms, callback); return ms; };
      window.clearInterval = id => polls.delete(id);
      window.tickList = () => polls.get(5000)();
      window.tickDetail = () => polls.get(4000)();
      const first = {case:'first', key:'A-1', summary:'Old report', state:'done'};
      const second = {case:'second', key:'B-2', summary:'Another investigation', state:'running'};
      const current = {case:'current', key:'A-1', summary:'New report', state:'done'};
      window.gateway = {state:'starting'};
      window.deferFirst = false;
      const reply = data => ({ok:true, json:async () => data});
      window.fetch = async (url, options) => {
        if (url.endsWith('/runs')) return reply({configured:true, runs:[first,second]});
        if (options?.method === 'POST') return reply({state:'starting',run_id:'accepted'});
        if (url.includes('/start?')) {
          window.queriedRun = new URLSearchParams(url.split('?')[1]).get('run_id');
          return reply(window.gateway);
        }
        if (url.includes('/evidence?')) return reply({status:'ok',summary:'Evidence detail'});
        const row = [first,second,current].find(r => url.endsWith('=' + r.case));
        const detail = reply({case:row.case, run:row, brief:row, can_mail:true,
          report:row.state === 'done' ? {headline:{text:row.summary}} : null,
          events:[{type:'query',agent:'ic-jira',id:'JR-001',t:'2026-12-01T10:00:00Z',round:1,status:'ok'}]});
        if (window.deferFirst && row === first) return new Promise(resolve => { window.completeFirst = () => resolve(detail); });
        return detail;
      };
      window.selectCase = name => document.querySelector('[data-ag-run="' + name + '"]').click();
      window.submitKey = key => {
        const form = document.querySelector('[data-ag-start-form]');
        form.elements.key.value = key; form.requestSubmit();
      };
      PIPlannerAIAgents.mount(document.querySelector('main'));
    `);
    const heading = "document.querySelector('.ag-title h3')?.textContent";
    await page.waitFor(heading + " === 'Old report'");
    await page.eval("submitKey('A-1')");
    await page.waitFor("queriedRun === 'accepted' && document.querySelector('.ag-new-note')");
    await page.eval("window.gateway = {state:'failed',message:'Investigation failed'}; await tickList()");
    assert.equal(await page.eval("return document.querySelector('.ag-new-note').textContent"), 'Investigation failed');
    await page.eval("window.gateway = {state:'done',case:'current'}; submitKey('A-1')");
    await page.waitFor(heading + " === 'New report'");

    await page.eval("window.deferFirst = true; selectCase('first')");
    await page.waitFor('window.completeFirst');
    await page.eval("selectCase('second')");
    await page.waitFor(heading + " === 'Another investigation'");
    await page.eval("completeFirst(); await Promise.resolve()");
    assert.equal(await page.eval('return ' + heading), 'Another investigation');
    await page.eval("document.querySelector('[data-ag-ev]').click()");
    await page.waitFor("document.querySelector('.ag-drawer').textContent.includes('Evidence detail')");
    await page.eval('await tickDetail()');
    assert.equal(await page.eval("return document.querySelector('.ag-drawer').hidden"), false);
    await page.eval("selectCase('first'); PIPlannerAIAgents.unmount(); completeFirst()");
    assert.deepEqual(page.errors, []);
    console.log('Verified run tracking, issue switching and evidence during live refresh.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
