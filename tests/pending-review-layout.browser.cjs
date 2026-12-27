// The Pending list at desktop, tablet and phone widths: the "saved" message leaves the header usable, every From and
// To value is fully visible, each Cancel button stays in view (the stage one is pinned when its table scrolls
// sideways) and a conflict reason has a line of its own. Sandbox data only; nothing reaches Jira.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
  let cases=0;
  for(const width of [1440,1024,768,390]){
   const page=await browser.newPage({viewport:{width,height:900}}),errors=[];page.on('pageerror',error=>errors.push(error.message));
   await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
   await page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting')&&document.querySelector('table.stories .sp-stage-trigger'));
   // A stage draft, saved the way the stage menu saves it. The sandbox already holds one field edit.
   await page.evaluate(async()=>{selectPlanningStory('DEMO-104');await saveDevelopmentStage(current(),'2603-05');});
   const toast=await page.evaluate(()=>{
    const box=document.querySelector('#notice').getBoundingClientRect(),header=document.querySelector('.tb-sync')?.getBoundingClientRect();
    return{classes:document.querySelector('#notice').className,coversHeader:!!header&&!(box.top>=header.bottom||box.bottom<=header.top||box.left>=header.right||box.right<=header.left)};
   });
   assert.match(toast.classes,/is-success notice-toast/,'the draft message is a success toast at '+width);
   assert.equal(toast.coversHeader,false,'the draft message does not cover Pending and Apply at '+width);
   await page.locator('.pending-review-trigger').click({timeout:5000});   // fails if anything lies on top of it
   const measure=()=>page.evaluate(()=>{
    const panel=document.querySelector('#pending-review');
    const inView=node=>{const scroll=node.closest('.table-scroll'),view=scroll.getBoundingClientRect(),box=node.getBoundingClientRect();return box.width>0&&box.left>=view.left-.5&&box.right<=view.left+scroll.clientLeft+scroll.clientWidth+.5;};
    return{
     open:panel.open,
     changes:[...panel.querySelectorAll('.pending-change-values')].map(block=>{
      const box=block.getBoundingClientRect(),cell=block.closest('td').getBoundingClientRect();
      return{label:block.getAttribute('aria-label')||block.textContent.trim(),inside:[...block.querySelectorAll('.pending-before,.pending-after')].every(part=>{const p=part.getBoundingClientRect();return p.height>0&&p.top>=box.top-.5&&p.bottom<=box.bottom+.5;})&&box.top>=cell.top-.5&&box.bottom<=cell.bottom+.5};
     }),
     stageCancel:[...panel.querySelectorAll('[data-discard-stage]')].map(inView),
     fieldCancel:[...panel.querySelectorAll('.pending-review-table:not(.pending-stage-table) .pending-change-row > td:last-child button')].map(inView),
     conflict:[...panel.querySelectorAll('.pending-conflict-row .pending-conflict')].map(note=>({text:note.textContent,inView:inView(note)})),
    };
   });
   let state=await measure();
   assert.equal(state.open,true);
   assert.equal(state.changes.length,2,'one Dev Stage change and one field edit are listed at '+width);
   for(const change of state.changes)assert.ok(change.inside,'From and To are fully visible at '+width+': '+change.label);
   assert.deepEqual(state.stageCancel,[true],'the stage draft can be cancelled without scrolling sideways at '+width);
   assert.deepEqual(state.fieldCancel,[true],'the field edit can be cancelled without scrolling sideways at '+width);
   assert.deepEqual(state.conflict,[]);
   // The server marks a draft it will not apply on the account's own row; shown here by setting that field.
   await page.evaluate(()=>{data.stories.find(story=>key(story)==='DEMO-104')['Draft Conflict']='The issue moved to another basket. Cancel your old draft before editing or applying.';render();});
   if(!await page.evaluate(()=>document.querySelector('#pending-review').open))await page.locator('.pending-review-trigger').click({timeout:5000});
   state=await measure();
   assert.deepEqual(state.conflict,[{text:'Conflict: The issue moved to another basket. Cancel your old draft before editing or applying.',inView:true}],'the conflict reason is readable at '+width);
   assert.deepEqual(state.stageCancel,[true],'a conflicting stage draft keeps its Cancel in view at '+width);
   const tag=await page.evaluate(()=>document.querySelector('table.stories:not(.story-floating-clone) tr[data-key="DEMO-104"] .draft-state')?.textContent);
   assert.equal(tag,'Conflict','the story row names the conflict in words at '+width);
   assert.deepEqual(errors,[],'no browser errors at '+width);
   await page.close();cases++;
  }
  console.log(`PASS: ${cases} widths; saved message clear of the header, From/To values fully visible, Cancel in view, conflict reason on its own line; no browser errors.`);
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
