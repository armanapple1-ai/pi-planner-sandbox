// Rapid hierarchy disclosure regression: shared motion must replace, not stack, its
// previous FLIP/ghost/pinning lifecycle.
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:8080';
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1420,900);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('document.querySelector(".story-panel tr.story-row[data-key]")&&typeof updatePlanningRows==="function"',25000);
  const result=await page.eval(`
   const sleep=n=>new Promise(r=>setTimeout(r,n));
   const table=()=>document.querySelector('.story-panel table.story-hierarchy-table:not(.story-floating-clone)');
   let maxGhost=0,maxOwned=0,maxRowOwned=0,frames=[];
   const sample=()=>{
    const t=table();if(!t)return;
    const owned=[...document.getAnimations()].filter(a=>a.id?.startsWith('hierarchy-'));
    maxOwned=Math.max(maxOwned,owned.length);
    for(const row of t.tBodies[0].rows){
     const n=row.getAnimations().filter(a=>a.id?.startsWith('hierarchy-')).length;
     maxRowOwned=Math.max(maxRowOwned,n);
    }
    maxGhost=Math.max(maxGhost,document.querySelectorAll('.dependency-ghosts').length);
    const root=t.querySelector('tr.story-row[data-key="DEMO-104"]');
    if(root)frames.push({top:root.getBoundingClientRect().top,scroll:window.scrollY,ghost:document.querySelectorAll('.dependency-ghosts').length,owned:owned.length});
    requestAnimationFrame(sample);
   };requestAnimationFrame(sample);
   const toggle=()=>table()?.querySelector('tr.story-row[data-key="DEMO-104"] [data-dependency-toggle]');
   const wait=async()=>{for(let i=0;i<30&&!toggle();i++)await sleep(50);};
   await wait();if(!toggle())return {missing:true};
   const root=()=>toggle();
   for(let i=0;i<5;i++){
    const b=root();if(!b)break;
    b.click();await sleep(55);
    const next=root();if(next)next.click();await sleep(35);
   }
   await sleep(900);
   const final=toggle();
   return {missing:false,expanded:final?.getAttribute('aria-expanded'),maxGhost,maxOwned,maxRowOwned,frames,rows:table()?.tBodies[0].rows.length};
  `);
  assert.ok(!result.missing,'DEMO-104 dependency toggle exists');
  assert.equal(result.expanded,'false','rapid open/close sequence ends collapsed');
  assert.ok(result.maxGhost<=1,'at most one ghost layer: '+result.maxGhost);
  assert.ok(result.maxOwned<80,'bounded scene animation count: '+result.maxOwned);
  assert.ok(result.maxRowOwned<=1,'at most one owned animation per real row: '+result.maxRowOwned);
  const tops=result.frames.map(x=>x.top).filter(Number.isFinite);
  assert.ok(tops.length>2,'captured animation frames');
  assert.ok(Math.max(...tops)-Math.min(...tops)<45,'anchor did not jump: '+JSON.stringify(result.frames));
  assert.deepEqual(page.errors||[],[]);
  console.log('PASS hierarchy motion overlap '+JSON.stringify({maxGhost:result.maxGhost,maxOwned:result.maxOwned,maxRowOwned:result.maxRowOwned,frames:result.frames.length,topRange:Math.max(...tops)-Math.min(...tops)}));
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exit(1);});
