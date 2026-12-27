const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1703,900);
  for(const team of ['Framework','Payments']){
   await page.goto(base+'/planner.html?team='+team+'&basket=2603&sandbox=1&view=Planning',25000);
   await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel select.stage")&&document.querySelector(".capacity-mini-track")',25000);
   async function move(stage){
    await page.eval(`
     window.capacityBefore={side:document.querySelector('.planning-side'),tracks:[...document.querySelectorAll('.planning-side .capacity-mini-track,.planning-side .basket-total-track')],fills:[...document.querySelectorAll('.planning-side .capacity-mini-track>span,.planning-side .basket-total-track>span')],removed:0,frames:0,missingFrames:0,text:document.querySelector('.planning-side').textContent};
     const nodes=[capacityBefore.side,...capacityBefore.tracks,...capacityBefore.fills];
     window.capacityObserver=new MutationObserver(records=>{for(const r of records)for(const removed of r.removedNodes)if(nodes.some(n=>removed===n||removed.contains(n)))capacityBefore.removed++});
     capacityObserver.observe(document.querySelector('#content'),{childList:true,subtree:true});
     const sample=()=>{capacityBefore.frames++;if(nodes.some(n=>!n.isConnected))capacityBefore.missingFrames++;if(stageSaving)requestAnimationFrame(sample)};
     const select=document.querySelector('.story-panel select.stage');select.value=${JSON.stringify(stage)};select.dispatchEvent(new Event('change',{bubbles:true}));requestAnimationFrame(sample);`);
    await page.waitFor(`!stageSaving&&document.querySelector('.story-panel select.stage')?.value===${JSON.stringify(stage)}`,25000);
    const status=await page.eval(`await new Promise(r=>requestAnimationFrame(r));capacityObserver.disconnect();return {removed:capacityBefore.removed,frames:capacityBefore.frames,missingFrames:capacityBefore.missingFrames,sameSide:capacityBefore.side===document.querySelector('.planning-side'),sameBars:capacityBefore.tracks.every(n=>n.isConnected)&&capacityBefore.fills.every(n=>n.isConnected),before:capacityBefore.text,after:document.querySelector('.planning-side').textContent,expected:sidebarView==='people'?peopleSidebar():capacitySidebarView()}`);
    assert.equal(status.removed,0,team+': capacity bars must never be detached during a stage save');
    assert.equal(status.missingFrames,0,team+': bars remain visible at every sampled frame');
    assert.ok(status.frames>0,team+': sampled the rendered save');
    assert.ok(status.sameSide&&status.sameBars,team+': retain panel, tracks and fills');
    assert.notEqual(status.before,status.after,team+': workload values update');
    // Compare budgets/values and fill widths with fresh calculation output. Calendar
    // formatting can legitimately change the visible sprint label in the live DOM.
    const signature=String.raw`root=>[...root.querySelectorAll('.capacity-mini-track,.basket-total-track')].map(track=>({label:track.getAttribute('aria-label'),width:track.querySelector('span').style.width}))`;
    assert.deepEqual(await page.eval(`const template=document.createElement('template');template.innerHTML=${JSON.stringify(status.expected)};return (${signature})(template.content)`),
     await page.eval(`return (${signature})(document.querySelector('.planning-side-view'))`),team+': current capacity math is rendered');
   }
   await move('2603-03');await move('2603-01');
   await page.eval('document.querySelector("[data-capacity-scope=sprint]").click()');
   await move('2603-04');await move('2603-01');
   await page.eval('document.querySelector("[data-sidebar-view=people]").click()');
   await page.eval('document.querySelector(".person-card").open=false');
   await move('2603-02');await move('2603-01');
   assert.equal(await page.eval('return document.querySelector(".person-card").open'),false,'save preserves collapsed person details');
   await page.eval('document.querySelector("[data-sidebar-view=capacity]").click();document.querySelector("[data-capacity-scope=basket]").click()');
   const failure=await page.eval(`
    const previousApi=api,side=document.querySelector('.planning-side'),bars=[...side.querySelectorAll('.capacity-mini-track>span')];
    const values=()=>JSON.stringify([...side.querySelectorAll('.capacity-mini-track,.basket-total-track')].map(n=>[n.getAttribute('aria-label'),n.querySelector('span').style.width]));const before=values();
    api=async(path,...args)=>{if(path==='/api/stage')throw Error('Test stage save failed');return previousApi(path,...args)};
    try{const select=document.querySelector('.story-panel select.stage');select.value='2603-04';select.dispatchEvent(new Event('change',{bubbles:true}));while(stageSaving)await new Promise(r=>setTimeout(r,10));
     return {same:side===document.querySelector('.planning-side')&&bars.every(n=>n.isConnected),unchanged:values()===before,stage:document.querySelector('.story-panel select.stage').value,message:document.querySelector('#notice').innerText};
    }finally{api=previousApi}`);
   assert.equal(failure.same,true,'failed save retains capacity bars');assert.equal(failure.unchanged,true);assert.equal(failure.stage,'2603-01');assert.match(failure.message,/Test stage save failed/);
   // A different context must receive its own panel, never the old team's values/state.
   await page.eval('window.oldCapacitySide=document.querySelector(".planning-side");document.querySelector("[data-view=Settings]").click();document.querySelector("[data-view=Planning]").click()');
   assert.equal(await page.eval('return oldCapacitySide===document.querySelector(".planning-side")'),false);
  }
  await page.eval('window.oldCapacitySide=document.querySelector(".planning-side");document.querySelector("header #team").value="Framework";document.querySelector("header #team").dispatchEvent(new Event("change",{bubbles:true}))');
  assert.equal(await page.eval('return oldCapacitySide===document.querySelector(".planning-side")'),false,'team change gets a new panel');
  assert.equal(await page.eval('return !!document.querySelector(".framework-bars")'),true);
  await page.eval('window.oldCapacitySide=document.querySelector(".planning-side");workspaceEpoch++;render()');
  assert.equal(await page.eval('return oldCapacitySide===document.querySelector(".planning-side")'),false,'account epoch change cannot reuse another workspace panel');
  await page.eval('document.querySelector("#notice .notice-close")?.click()');
  await page.screenshot(path.join(__dirname,'../artifacts/planning-capacity-update.png'));
  assert.deepEqual(page.errors,[]);
  console.log('PASS: 12 stage saves update Basket/Sprint/People workloads without detaching panels/bars/fills or missing frames; failed saves and collapsed people preserved; navigation/team/account scope reset; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
