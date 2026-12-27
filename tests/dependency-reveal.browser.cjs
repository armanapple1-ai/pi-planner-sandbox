const assert=require('node:assert/strict');
const {chromium}=require('playwright');
(async()=>{const browser=await chromium.launch({channel:'msedge',headless:true});try{
 const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto((process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30')+'/planner.html?sandbox=1');await page.waitForFunction(()=>!plannerStarting&&document.querySelector('[data-dependency-toggle]'));await page.waitForTimeout(500);
 let cases=0;
 for(const width of [700,987,1703])for(const theme of ['modern','standard','dark'])for(const reduced of [false,true]){
  await page.setViewportSize({width,height:1000});await page.emulateMedia({reducedMotion:reduced?'reduce':'no-preference'});
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;expandedDependencies.clear();renderPlanningHierarchy()},theme);await page.waitForTimeout(180);
  const result=await page.evaluate(async()=>{
   const table=document.querySelector('.story-panel table.stories'),root=table.querySelector('tr.story-row'),button=root.querySelector('[data-dependency-toggle]');button.scrollIntoView({block:'center'});
   const other=table.querySelector('tr[data-key="DEMO-105"]'),side=document.querySelector('.planning-side');
   button.click();const frames=[];
   for(let i=0;i<20;i++){await new Promise(requestAnimationFrame);const deps=[...table.querySelectorAll('tr.dependency-column-row')];frames.push({n:deps.length,visible:deps.every(r=>getComputedStyle(r).opacity==='1'),width:table.offsetWidth});}
   await PIPlannerStoryHierarchy.pendingTransition;
   const open=table.querySelector('[data-dependency-toggle][aria-expanded="true"]');open.click();await PIPlannerStoryHierarchy.pendingTransition;
   await new Promise(r=>setTimeout(r,250));
   return {frames,sameTable:table===document.querySelector('.story-panel table.stories'),sameOther:other===table.querySelector('tr[data-key="DEMO-105"]'),sameSide:side===document.querySelector('.planning-side'),closed:!table.querySelector('tr.dependency-column-row'),ghosts:document.querySelectorAll('.dependency-ghosts').length};
  });
  assert(result.frames.every(f=>f.n>0&&f.visible),'Dependency text visible in every opening frame');assert.equal(new Set(result.frames.map(f=>f.width)).size,1);assert(result.sameTable&&result.sameOther&&result.sameSide);assert(result.closed);assert.equal(result.ghosts,0);cases++;
 }
 assert.deepEqual(errors,[]);console.log(`PASS: ${cases} viewport/theme/motion combinations: no transparent opening frames, stable width and retained table/unaffected rows/capacity, close and ghost cleanup, no browser errors.`);
}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1});
