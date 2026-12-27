const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const sourceBase=process.env.REFERENCE_TEST_URL;
const packageBase=process.env.TEMPORARY_TEST_URL;
assert.ok(sourceBase&&packageBase,'Supply isolated reference and package servers.');
const clean=text=>String(text).replace(/\s+/g,' ').trim();
(async()=>{
  const browser=await launch();
  try{
    const source=await browser.newPage(),pack=await browser.newPage();
    const pages=[source,pack];
    for(const [page,base] of [[source,sourceBase],[pack,packageBase]]){
      await page.size(1400,1000);
      await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
      await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector("#tb-side-tabs [data-capacity-scope=sprint]")&&document.querySelector(".planning-side .capacity-sidebar")&&document.querySelector(".story-panel")',25000);
    }
    assert.deepEqual(await pack.eval('return [...document.querySelectorAll("#nav [data-view]")].map(e=>e.dataset.view)'),['Planning','CTO Approval','Settings']);
    assert.equal(await pack.eval('return [...document.querySelectorAll("#nav a")].some(a=>new URL(a.href).pathname==="/excel")'),true);
    const side=page=>page.eval('return document.querySelector(".planning-side").innerText');
    assert.equal(clean(await side(pack)),clean(await side(source)),'Basket capacity sidebar matches pi planner 3');
    for(const page of pages)await page.eval('window.parityStoryPanel=document.querySelector(".story-panel");document.querySelector("[data-capacity-scope=sprint]").click()');
    assert.equal(clean(await side(pack)),clean(await side(source)),'Sprint capacity mode matches pi planner 3');
    for(const page of pages)assert.equal(await page.eval('return parityStoryPanel===document.querySelector(".story-panel")'),true,'capacity mode preserves the planning table');
    for(const page of pages)await page.eval('document.querySelector("[data-sidebar-view=people]").click()');
    assert.equal(clean(await side(pack)),clean(await side(source)),'People panel matches pi planner 3');
    for(const page of pages)await page.eval('document.querySelector("[data-sidebar-view=capacity]").click();document.querySelector("[data-capacity-scope=basket]").click()');
    await pack.screenshot(path.join(__dirname,'../artifacts/temporary-planning-parity.png'));
    for(const page of pages)await page.eval('document.querySelector("[data-view=Settings]").click()');
    const ids=await source.eval('return [...document.querySelectorAll("[data-settings-section]")].map(e=>e.dataset.settingsSection)');
    assert.deepEqual(await pack.eval('return [...document.querySelectorAll("[data-settings-section]")].map(e=>e.dataset.settingsSection)'),ids,'Settings navigation matches the reference');
    for(const id of ids){
      for(const page of pages){
        await page.eval(`document.querySelector('[data-settings-section="${id}"]').click()`);
        await page.waitFor(`document.querySelector('[data-settings-section="${id}"]').classList.contains('active')`);
      }
      const signature=page=>page.eval(`return {headings:[...document.querySelectorAll('#settings-pane h2,#settings-pane h3')].map(e=>e.textContent.trim()),fields:[...document.querySelectorAll('#settings-pane input,#settings-pane select,#settings-pane textarea')].map(e=>({id:e.id,type:e.type,label:e.getAttribute('aria-label'),value:e.type==='password'?'':e.value,checked:e.type==='checkbox'?e.checked:undefined}))}`);
      assert.deepEqual(await signature(pack),await signature(source),'Settings controls/defaults match: '+id);
      if(id==='resources')await pack.screenshot(path.join(__dirname,'../artifacts/temporary-resource-settings-parity.png'));
    }
    for(const view of ['Sprint','Capacity calculator']){
      await pack.goto(packageBase+'/planner.html?team=Framework&basket=2603&sandbox=1&view='+encodeURIComponent(view),25000);
      await pack.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".planning-layout")',25000);
      assert.equal(await pack.eval('return view'),'Planning','Hidden view link returns to Planning');
      assert.equal(await pack.eval('return !!document.querySelector("#sprint-host,#capacity-calc-host")'),false);
    }
    assert.deepEqual(source.errors,[]);assert.deepEqual(pack.errors,[]);
    console.log('PASS: hidden main tabs, Basket/Sprint capacity and People parity, stable table, '+ids.length+' Settings sections, hidden-link fallback; no browser errors.');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
