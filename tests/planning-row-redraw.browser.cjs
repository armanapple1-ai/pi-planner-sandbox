// Row-level Planning redraws (people.js updatePlanningRows): for every common action the table must
// end up exactly as a full redraw would draw it; unchanged rows are kept (same elements), changed
// form state is never kept, and animated counters stay filled.
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const helpers=`
 const settle=()=>new Promise(r=>setTimeout(()=>requestAnimationFrame(()=>requestAnimationFrame(r)),1400));
 const table=()=>[...document.querySelectorAll('.story-panel table.story-hierarchy-table:not(.story-floating-clone)')].find(t=>!t.closest('.dependency-ghosts'));
 // Counters count up only once scrolled into view (also after page load), so compare their values
 // (aria-label) rather than their animation state, and require the ones on screen to be filled.
 const snap=()=>{const t=table(),c=t.cloneNode(true);c.querySelectorAll('mark.search-hit').forEach(m=>m.replaceWith(m.textContent));c.querySelectorAll('.count-up-slot').forEach(s=>s.replaceChildren());c.normalize();
  const onScreen=s=>{const r=s.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight&&r.width>0;};
  return {html:c.outerHTML.replace(/ data-preview-ready="true"/g,''),rows:t.tBodies[0].rows.length,
   counters:[...t.querySelectorAll('.count-up-slot')].filter(onScreen).every(s=>s.textContent.trim()===s.getAttribute('aria-label'))};};
 const rows=()=>[...table().querySelectorAll('tr.story-row[data-key] td[data-col="status"]')];
 const grp=async n=>{const d=document.querySelector('.group-toolbar details.tb-dropdown');d.open=true;await new Promise(r=>requestAnimationFrame(r));[...d.querySelectorAll('.tb-group-menu button')].find(b=>b.textContent.trim()===n).click();};
`;
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1420,900);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('document.querySelector(".story-panel tr.story-row[data-key]")&&typeof updatePlanningRows==="function"',25000);
  await page.eval('await new Promise(r=>setTimeout(r,1500))');
  // 1. Selecting a story keeps every row it doesn't change.
  const kept=await page.eval(helpers+`
   const first=table(),before=[...first.tBodies[0].rows];rows()[3].click();await settle();
   const after=[...table().tBodies[0].rows];return {kept:after.filter(r=>before.includes(r)).length,total:after.length,sameTable:first===table()};`);
  assert.ok(kept.sameTable,'the table element is kept');
  assert.ok(kept.kept>=kept.total-6&&kept.kept<kept.total,'only the rows whose state changed are replaced: '+JSON.stringify(kept));
  // 2. Every action ends in exactly the table a full redraw produces.
  const steps=[['select',"rows()[2].click()"],['expand dependencies',"table().querySelector('[data-dependency-toggle]')?.click()"],
   ['select after expand',"rows()[1].click()"],['collapse dependencies',"table().querySelector('[data-dependency-toggle][aria-expanded=\"true\"]')?.click()"],
   ['group Change',"await grp('Change')"],['collapse group',"table().querySelector('.group-collapse')?.click()"],
   ['expand group',"table().querySelector('.group-collapse[aria-expanded=\"false\"]')?.click()"],['group Stories',"await grp('Stories')"],
   ['search',"const s=document.querySelector('.planning-search input,#search');s.value='DEMO-10';s.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,400))"],
   ['clear search',"const s=document.querySelector('.planning-search input,#search');s.value='';s.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,400))"]];
  for(const [name,action] of steps){
   const r=await page.eval(helpers+`${action};await settle();const a=snap();window.PIPlannerFullRedraw=true;render();await settle();const b=snap();window.PIPlannerFullRedraw=false;
    let at=-1;if(a.html!==b.html)for(let i=0;i<Math.max(a.html.length,b.html.length);i++)if(a.html[i]!==b.html[i]){at=i;break;}
    return {same:a.html===b.html,counters:a.counters,rows:a.rows,near:at<0?'':a.html.slice(Math.max(0,at-80),at+40)+' ≠ '+b.html.slice(Math.max(0,at-80),at+40)};`);
   assert.ok(r.same,`${name}: row-level redraw differs from a full redraw near: ${r.near}`);
   assert.ok(r.counters,`${name}: counters stay filled`);
  }
  // 3. A row whose dropdown no longer shows its saved value is redrawn, not kept.
  const reset=await page.eval(helpers+`
   const select=table().querySelector('tr.story-row select.stage');const row=select.closest('tr'),saved=select.value;
   const other=[...select.options].find(o=>o.value&&o.value!==saved).value;select.value=other;render();await settle();
   const now=table().querySelector('tr.story-row[data-key="'+row.dataset.key+'"] select.stage');
   return {saved,shown:now.value,redrawn:!row.isConnected};`);
  assert.equal(reset.shown,reset.saved,'the dropdown shows the saved value again');assert.ok(reset.redrawn,'the changed row was redrawn');
  assert.deepEqual(page.errors||[],[]);
  console.log('PASS: row-level Planning redraw — unchanged rows kept, identical to a full redraw across selection, dependency expand/collapse, grouping, group collapse, search and clear; counters filled; changed form state redrawn; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exit(1);});
