// Planning › "No valid stage" reasons dialog: the key of a story with a missing time is a button. Clicking it closes the
// dialog, opens the story's dependency rows down to that story and highlights its row for 20 seconds, also across a
// redraw. Nothing is saved.
// Run with a server: TEMPORARY_TEST_URL=http://127.0.0.1:<port> node tests/stage-plan-reveal.browser.cjs
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const sleep=ms=>`await new Promise(r=>setTimeout(r,${ms}));`;
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1500,950);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel tr.story-row")',25000);
  await page.eval(`document.querySelector('[data-intro-skip]')?.click();try{localStorage.removeItem('sp-stage-suggestions');localStorage.removeItem('sp-planning-suggestion-mode');}catch{}
   window.__writes=[];window.__api=api;api=async function(p,...args){if(args.length)window.__writes.push(p);return __api(p,...args);};
   view='Planning';render();`);
  assert.equal(await page.eval('return stagePlanOn()'),false,'stage suggestions are off by default');
  await page.eval("document.querySelector('#stage-plan-toggle').click();");
  assert.equal(await page.eval('return stagePlanOn()'),true,'stage suggestions turn on via the lightbulb toggle');

  // A story on screen that waits, through another story, for a story whose Dev Time is now missing.
  const found=await page.eval(`
   const roots=[...document.querySelectorAll('table.stories:not(.story-floating-clone) tbody tr.story-row[data-key]')].map(r=>r.dataset.key);
   const records=k=>[...(data.stories||[]),...(data.dependencies||[])].filter(s=>key(s)===k);
   for(const root of roots){
    const preds=planningHierarchy().graph.links?planningHierarchy().graph.links(root).filter(r=>r.kind==='predecessor').map(r=>r.key):[];
    for(const p of preds)for(const rel of planningHierarchy().graph.links(p).filter(r=>r.kind==='predecessor')){
     const target=rel.key,list=records(target);
     if(!list.length||target===root)continue;
     const saved=list.map(s=>s['Dev Time']);
     list.forEach(s=>{s['Dev Time']=null;});
     stagePlanCache=null;
     const r=(await stagePlanReady())?.byKey.get(root);   // the plan is calculated in a worker
     if(r?.reasons?.some(x=>x.stories?.includes(target))){render();return {root,target};}
     list.forEach((s,i)=>{s['Dev Time']=saved[i];});
    }
   }
   stagePlanCache=null;render();return null;`);
  assert.ok(found,'the sandbox has a story two predecessor links from a story on screen');
  const {root,target}=found;
  const sel=JSON.stringify;

  // The reasons dialog shows the key as a button.
  await page.eval(`document.querySelector('tr.story-row[data-key=${sel(root)}] [data-stage-plan-why]').click();`);
  await page.waitFor('document.querySelector(".stage-plan-dialog[open]")');
  assert.equal(await page.eval(`return [...document.querySelectorAll('.stage-plan-dialog [data-stage-plan-reveal]')].some(b=>b.dataset.stagePlanReveal===${sel(target)}&&b.textContent===${sel(target)}&&b.dataset.stagePlanRevealKind==='predecessor')`),true,
   'the missing-estimate key is a button');

  // Click: the dialog closes, the hierarchy opens down to the story and its row is highlighted and focused.
  await page.eval(`[...document.querySelectorAll('.stage-plan-dialog [data-stage-plan-reveal]')].find(b=>b.dataset.stagePlanReveal===${sel(target)}).click();${sleep(400)}`);
  const shown=await page.eval(`
   const rows=[...document.querySelectorAll('table.stories:not(.story-floating-clone) tbody tr.stage-plan-reveal-row')];
   const row=rows[0],trail=row?JSON.parse(row.dataset.flowPath):null;
   return {dialog:!!document.querySelector('.stage-plan-dialog'),count:rows.length,key:row?.dataset.hierarchyKey,first:trail?.[0],last:trail?.at(-1),depth:trail?.length,
    focused:!!row?.contains(document.activeElement),
    visible:!!row&&row.getBoundingClientRect().top>=0&&row.getBoundingClientRect().bottom<=innerHeight,
    bg:row?getComputedStyle(row.cells[1]).backgroundColor:''}`);
  assert.equal(shown.dialog,false,'the dialog closed');
  assert.deepEqual([shown.count,shown.key,shown.first,shown.last],[1,target,root,target],'one row: the story, under the dialog story');
  assert.ok(shown.depth>=3,'reached through a nested predecessor');
  assert.equal(shown.focused,true,'focus moves to the row');
  assert.equal(shown.visible,true,'the row is scrolled into view');
  assert.notEqual(shown.bg,'rgba(0, 0, 0, 0)','the row is highlighted');

  // A redraw keeps the highlight; after 20 seconds it is gone.
  await page.eval(`render();${sleep(100)}`);
  assert.equal(await page.eval(`return document.querySelectorAll('tr.stage-plan-reveal-row').length`),1,'kept after a redraw');
  await page.eval(sleep(20200));
  assert.equal(await page.eval(`return document.querySelectorAll('.stage-plan-reveal-row').length`),0,'gone after 20 seconds');
  assert.deepEqual(await page.eval('return window.__writes'),[],'nothing is saved');
  assert.deepEqual(page.errors,[]);
  console.log('PASS: missing-estimate key is a button; it closes the dialog, opens the nested hierarchy, highlights and focuses the row, keeps it across a redraw and clears it after 20 s; nothing saved; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
