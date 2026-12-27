// Test the actual current planner, with isolated browser sandbox state and no Jira writes.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const results=[];
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1440,1000);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!plannerStarting&&document.querySelector("table.stories .sp-stage-trigger")',25000);
  await page.eval('await document.fonts.ready;await new Promise(r=>setTimeout(r,300));');
  async function check(name,action,{table=false,steady=false,nav=true,settled=false}={}){
   const r=await page.eval(`
    const table=()=>[...document.querySelectorAll('.story-panel table.stories')].find(t=>!t.closest('.dependency-ghosts,.story-floating-header'));
    const tableBefore=table(),navBefore=document.querySelector('#nav [data-view="Planning"]');
    const sideBefore=document.querySelector('.planning-side');
    const wait=async(test)=>{const deadline=Date.now()+5000;while(!test()){if(Date.now()>deadline)throw Error('Sandbox edit did not settle');await new Promise(r=>setTimeout(r,10));}};
    const geometry=()=>{const r=table()?.getBoundingClientRect();return r?[r.x+scrollX,r.y+scrollY,r.width]:null;};
    const before=geometry(),frames=[];
    {${action}}
    for(let i=0;i<20;i++){await new Promise(requestAnimationFrame);frames.push(geometry());}
    return {before,after:geometry(),table:tableBefore===table(),nav:navBefore===document.querySelector('#nav [data-view="Planning"]'),side:sideBefore===document.querySelector('.planning-side'),frames:[...new Set(frames.map(JSON.stringify))].map(JSON.parse),classes:document.body.className,notice:document.querySelector('#notice').className};
   `);
   results.push({name,...r});fs.writeFileSync(path.resolve('artifacts/screen-flicker-results.json'),JSON.stringify(results,null,2));
   if(nav)assert.ok(r.nav,name+': navigation buttons must stay mounted');
   if(table)assert.ok(r.table,name+': table must stay mounted');
   if(steady)assert.deepEqual(r.after,r.before,name+': table must not jump');
   if(settled)assert.equal(r.frames.length,1,name+': layout must settle before painting');
   console.log('PASS: '+name);
  }
  await check('one-tap stage selection',`document.querySelector('tr[data-key="DEMO-102"] .stage-readonly').click();if(!document.querySelector('.sp-stage-menu'))throw Error('One tap did not open the stage menu');window.PIPlannerUI.closeMenu();`,{table:true,steady:true});
  await check('save stage without table redraw',`await saveDevelopmentStage(current(),'2603-05');`,{table:true,steady:true});
  await check('restore stage',`await saveDevelopmentStage(current(),'2603-02');`,{table:true,steady:true});
  await check('save field without table redraw',`document.querySelector('[aria-label="Edit Dev Time for DEMO-102"]').click();const input=document.querySelector('.cell-editor-input');input.value='41';input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await wait(()=>Number(data.stories.find(s=>key(s)==='DEMO-102')['Dev Time'])===41);`,{table:true,steady:true});
  await check('undo field',`document.querySelector('[aria-label="Edit Dev Time for DEMO-102"]').click();document.querySelector('.cell-editor [data-act="revert"]').click();await wait(()=>Number(data.stories.find(s=>key(s)==='DEMO-102')['Dev Time'])===40);`,{table:true,steady:true});
  await check('repeat render',`for(let i=0;i<4;i++)render();`,{table:true,steady:true});
  await check('people view',`document.querySelector('[data-sidebar-view="people"]').click();`,{table:true});
  await check('capacity view',`document.querySelector('[data-sidebar-view="capacity"]').click();`,{table:true});
  await check('sprint capacity view',`document.querySelector('[data-capacity-scope="sprint"]').click();`,{table:true});
  await check('basket capacity view',`document.querySelector('[data-capacity-scope="basket"]').click();`,{table:true});
  await check('expand dependencies',`document.querySelector('[data-dependency-layer="expand"]').click();`,{table:true});
  await check('collapse dependencies',`document.querySelector('[data-dependency-layer="collapse"]').click();`,{table:true});
  for(const value of ['DEMO-103','no-such-story',''])await check('search '+(value||'clear'),`const input=document.querySelector('#search');input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,250));`,{table:true});
  for(const value of ['java','dotnet','all'])await check('skill '+value,`document.querySelector('[data-story-skill="${value}"]').click();`,{table:true});
  for(const value of ['Change','Business Service','Sprint','Stories'])await check('group '+value,`document.querySelector('[data-group="${value}"]').click();`,{table:true});
  await check('sort issue keys',`document.querySelector('th[data-col="issue-key"] .col-filter-btn').click();document.querySelector('.col-filter-menu [data-sort="-1"]').click();`,{table:true});
  await check('clear sort',`columnSort=null;render();`,{table:true});
  for(const width of [700,985,1703]){
   await page.size(width,1000);await page.eval('await new Promise(r=>setTimeout(r,200));');
   await check('save at '+width+'px',`await saveDevelopmentStage(current(),'2603-04');if(document.body.classList.contains('stories-focus'))throw Error('Normal viewport became fullscreen');`,{table:true,steady:true});
   await check('restore at '+width+'px',`await saveDevelopmentStage(current(),'2603-01');`,{table:true,steady:true});
  }
  for(const scale of [.85,1.15,1.3]){
   await page.eval(`document.documentElement.style.setProperty('--site-font-scale','${scale}');window.dispatchEvent(new Event('resize'));await new Promise(r=>setTimeout(r,200));`);
   await check('selection at font scale '+scale,`document.querySelector('tr[data-key="DEMO-103"]').click();`,{table:true,steady:true});
  }
  await check('settings navigation',`document.querySelector('#nav [data-view="Settings"]').click();`,{nav:false});
  await check('appearance section',`document.querySelector('[data-settings-section="appearance"]').click();`);
  await check('return to planning',`document.querySelector('#nav [data-view="Planning"]').click();`,{nav:false,settled:true});
  assert.deepEqual(page.errors||[],[],'no browser errors');
  await page.screenshot(path.resolve('artifacts/screen-flicker-fixed.png'));
  console.log('PASS: '+results.length+' current-preview interaction and frame checks; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
