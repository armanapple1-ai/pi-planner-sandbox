const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
(async()=>{
  const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
  assert.equal((await (await fetch(base+'/edition.js')).text()).trim(),'window.PIPlannerTemporary=true;');
  for(const url of ['/combiner','/polls.html','/capacity-calculator.html']){
    assert.equal((await fetch(base+url)).status,403,url+' stays unavailable');
  }
  const browser=await launch();
  try{
    const page=await browser.newPage();await page.size(1400,1000);
    await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Capacity%20calculator');
    await page.waitFor('document.querySelector(".planning-layout")',25000);
    assert.equal(await page.eval('return window.PIPlannerTemporary'),true);
    assert.deepEqual(await page.eval('return [...document.querySelectorAll("#nav [data-view]")].map(e=>e.dataset.view)'),['Planning','CTO Approval','Settings']);
    assert.equal(await page.eval('return [...document.querySelectorAll("#nav a")].some(a=>new URL(a.href).pathname==="/excel")'),true);
    assert.equal(await page.eval('return view'),'Planning');
    assert.equal(await page.eval('return !!document.querySelector("#capacity-calc-host,#sprint-host")'),false);
    assert.equal(await page.eval('return !!document.querySelector("#cc-from-use")'),false);
    await page.eval('document.querySelector("[data-capacity-scope=sprint]").click()');
    assert.equal(await page.eval('return document.querySelector("[data-capacity-scope=sprint]").getAttribute("aria-pressed")'),'true');
    await page.screenshot(path.join(__dirname,'../artifacts/temporary-capacity.png'));
    assert.deepEqual(page.errors,[]);
    console.log('temporary Planning passed: edition flag, hidden main tabs and direct-view fallback, retained capacity Sprint control, blocked standalone pages');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
