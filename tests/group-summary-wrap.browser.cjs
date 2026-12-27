const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('node:path');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
  const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
  await page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting'));
  await page.evaluate(()=>{group='Change';render()});
  let cases=0;
  for(const classic of [false,true])for(const width of [1703,987,850,700])for(const theme of ['modern','standard','dark'])for(const scale of [1,1.3]){
   await page.setViewportSize({width,height:764});
   await page.evaluate(({classic,theme,scale})=>{
    document.body.classList.toggle('planning-sidebar-layout',classic);
    document.documentElement.dataset.theme=theme;
    document.documentElement.style.setProperty('--site-font-scale',scale);
    renderSideTabs();window.dispatchEvent(new Event('resize'));
   },{classic,theme,scale});
   await page.waitForTimeout(60);
   const metrics=await page.locator('.group-row').first().evaluate(row=>{
    const title=row.querySelector('.group-title-text'),meta=row.querySelector('.group-meta');
    const box=title.getBoundingClientRect(),m=meta.getBoundingClientRect();
    return{width:box.width,height:box.height,font:parseFloat(getComputedStyle(title).fontSize),rowHeight:row.getBoundingClientRect().height,
     overlap:box.x<m.right&&box.right>m.x&&box.y<m.bottom&&box.bottom>m.y};
   });
   assert(metrics.width>=70,JSON.stringify({classic,width,theme,scale,metrics}));
   assert(metrics.height<metrics.font*4,JSON.stringify({classic,width,theme,scale,metrics}));
   assert(!metrics.overlap);assert(metrics.rowHeight<145,JSON.stringify({classic,width,theme,scale,metrics}));cases++;
  }
  const rows=()=>page.evaluate(()=>[...document.querySelectorAll('.story-panel tr.story-row')].filter(row=>!row.closest('.dependency-ghosts,.story-floating-header')).map(row=>row.dataset.key));
  const keys=await rows();await page.locator('.group-collapse').first().click();assert((await rows()).length<keys.length);
  await page.locator('.group-collapse').first().click();assert.deepEqual(await rows(),keys);
  await page.setViewportSize({width:987,height:1000});
  await page.evaluate(()=>{document.body.classList.remove('planning-sidebar-layout');document.documentElement.dataset.theme='modern';document.documentElement.style.setProperty('--site-font-scale',1.3);renderSideTabs();window.dispatchEvent(new Event('resize'));window.scrollTo(0,0)});
  await page.waitForTimeout(350);
  await page.evaluate(()=>window.scrollTo(0,0));
  await page.waitForTimeout(100);
  await page.screenshot({path:path.resolve(__dirname,'../artifacts/group-summary-wrap-fixed.png')});
  assert.deepEqual(errors,[]);
  console.log(`PASS: ${cases} layout/viewport/theme/font cases; readable Change summary, no vertical letter stack or metadata overlap, bounded heading height; collapse/expand retains rows; no browser errors.`);
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
