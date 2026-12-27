const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('node:path');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
  const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
  const url=base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning';
  await page.goto(url);await page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting'));
  let cases=0;
  for(const classic of [false,true])for(const width of [1703,1200,987,850,700])for(const theme of ['modern','standard','dark'])for(const scale of [1,1.3]){
   await page.setViewportSize({width,height:764});
   await page.evaluate(({classic,theme,scale})=>{
    document.body.classList.toggle('planning-sidebar-layout',classic);document.documentElement.dataset.theme=theme;
    document.documentElement.style.setProperty('--site-font-scale',scale);renderSideTabs();window.dispatchEvent(new Event('resize'));
   },{classic,theme,scale});
   await page.waitForFunction(()=>{
    const t=document.querySelector('.story-panel table.stories'),sc=t.closest('.table-scroll');
    const headers=[...t.tHead.rows[0].cells].filter(h=>!h.classList.contains('col-hidden'));
    const minimum=headers.reduce((sum,h)=>sum+(t.__colMinimum?.get(h.dataset.extraCol||h.dataset.col)||0),0);
    return minimum>sc.clientWidth?t.getBoundingClientRect().width>=minimum-1:Math.abs(t.getBoundingClientRect().width-sc.clientWidth)<=1;
   });
   const state=await page.evaluate(()=>{
    const t=document.querySelector('.story-panel table.stories'),sc=t.closest('.table-scroll'),cell=t.querySelector('tr[data-key="DEMO-101"] td.story-summary');
    // A plain Story has no type tag outside the Jira appearance; the summary text is then the cell's own span.
    const badge=cell.querySelector(':scope>.issue-type-tag'),text=badge?badge.nextElementSibling:cell.querySelector(':scope>span[dir="auto"]'),r=text.getBoundingClientRect(),b=badge?badge.getBoundingClientRect():null;
    const headers=[...t.tHead.rows[0].cells].filter(h=>!h.classList.contains('col-hidden'));
    return{font:parseFloat(getComputedStyle(text).fontSize),textWidth:r.width,textHeight:r.height,badgeRight:!b||b.left>=r.right+3,hasBadge:!!badge,
     minima:headers.map(h=>({id:h.dataset.extraCol||h.dataset.col,w:h.getBoundingClientRect().width,min:t.__colMinimum.get(h.dataset.extraCol||h.dataset.col)})),
     tableWidth:t.getBoundingClientRect().width,panelWidth:sc.clientWidth,summaryPosition:getComputedStyle(cell).position,unpin:t.classList.contains('summary-unpinned')};
   });
   assert(state.textWidth>=Math.max(95,state.font*7.5),JSON.stringify({classic,width,theme,scale,state}));
   assert(state.textHeight<=state.font*6,JSON.stringify({classic,width,theme,scale,state}));assert(state.badgeRight);
   assert(state.minima.every(c=>c.w+1>=c.min),JSON.stringify(state));
   const minTotal=state.minima.reduce((s,c)=>s+c.min,0);
   if(minTotal>state.panelWidth)assert(state.tableWidth>=minTotal-1);else assert(Math.abs(state.tableWidth-state.panelWidth)<=1,JSON.stringify({classic,width,theme,scale,state}));
   assert.equal(state.summaryPosition,state.unpin?'relative':'sticky');cases++;
  }
  await page.evaluate(()=>{const key=window.PIPlannerTemporary?'sp-story-columns-temporary':'sp-story-columns',prefs=JSON.parse(localStorage.getItem(key)||'{}');prefs.widths={...prefs.widths,summary:60};localStorage.setItem(key,JSON.stringify(prefs))});
  await page.reload();await page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting'));
  await page.waitForFunction(()=>{const t=document.querySelector('table.stories'),h=t.querySelector('th[data-col="summary"]');return h.getBoundingClientRect().width>=t.__colMinimum.get('summary')-1});
  const restored=await page.evaluate(()=>{const t=document.querySelector('table.stories');return{w:t.querySelector('th[data-col="summary"]').getBoundingClientRect().width,min:t.__colMinimum.get('summary')}});assert(restored.w>=restored.min-1);
  await page.setViewportSize({width:987,height:764});
  await page.evaluate(()=>{document.documentElement.style.setProperty('--site-font-scale',1.3);PIPlannerHierarchyColumns.revealField('Assignee');PIPlannerHierarchyColumns.revealField('Priority');window.dispatchEvent(new Event('resize'))});
  await page.waitForTimeout(120);
  await page.evaluate(()=>{const t=document.querySelector('.story-panel table.stories'),sc=t.closest('.table-scroll');sc.scrollLeft=120;window.scrollTo(0,600)});
  await page.waitForTimeout(150);
  const alignment=await page.evaluate(()=>{
   const t=document.querySelector('.story-panel table.stories'),fl=[...document.querySelectorAll('.story-floating-header')].find(e=>!e.hidden),clone=fl?.querySelector('table');
   if(!clone)return null;
   return ['relationship','issue-key',...(!t.classList.contains('summary-unpinned')?['summary']:[])].map(id=>({id,delta:clone.querySelector(`th[data-col="${id}"]`).getBoundingClientRect().left-t.querySelector(`thead th[data-col="${id}"]`).getBoundingClientRect().left}));
  });
  assert(alignment,'Pinned header is shown');assert(alignment.every(c=>Math.abs(c.delta)<=2),JSON.stringify(alignment));
  await page.evaluate(()=>window.scrollTo(0,0));await page.waitForTimeout(100);
  await page.screenshot({path:path.resolve(__dirname,'../artifacts/readable-auto-summary-width.png')});
  assert.deepEqual(errors,[]);
  console.log(`PASS: ${cases} layout/viewport/theme/font cases; readable summary text beside badge, no letter stacking, respected minima and overflow fallback, adaptive pinning; old narrow preference clamped safely; scrolled pinned header alignment; no browser errors.`);
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
