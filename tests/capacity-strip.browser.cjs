// Responsive pinning and hover regression. Uses disposable sandbox browser state only.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 let checks=0;
 try{
  const page=await browser.newPage({viewport:{width:1703,height:764}}),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  for(const team of ['Framework','Payments']){
   await page.goto(base+'/planner.html?team='+team+'&basket=2603&sandbox=1&view=Planning');
   await page.waitForFunction(()=>!plannerStarting&&document.querySelector('.capacity-mini-bars'));
   await page.evaluate(()=>document.fonts.ready);
   for(const [width,height] of [[1703,764],[1366,600],[1280,720],[985,600],[700,600]]){
    await page.setViewportSize({width,height});
    await page.evaluate(()=>{scrollTo(0,0);document.body.classList.remove('sample-dashboard');});
    // Test the normal planner layout class as well as the sandbox's initial layout.
    await page.waitForTimeout(100);
    for(const scroll of [450,750]){
     await page.evaluate(y=>scrollTo(0,y),scroll);await page.waitForTimeout(100);
     const pinned=await page.locator('.planning-side-stack').evaluate(el=>{
      const r=el.getBoundingClientRect(),side=el.querySelector('.planning-side');
      const header=document.querySelector('.story-floating-header:not([hidden])');
      return {position:getComputedStyle(el).position,top:r.top,bottom:r.bottom,height:r.height,
       max:innerHeight*.45,innerScroll:side.scrollHeight>side.clientHeight+1,
       headerTop:header?.getBoundingClientRect().top};
     });
     assert.equal(pinned.position,'sticky',team+' '+width+'x'+height);
     assert.ok(Math.abs(pinned.top)<1,'capacity stays pinned after scrolling: '+JSON.stringify(pinned));
     assert.ok(pinned.height<=pinned.max+1,'capacity leaves room for the table');
     if(pinned.headerTop!==undefined)assert.ok(pinned.headerTop>=pinned.bottom-1,'pinned table header clears capacity');
     checks++;
    }
   }
   await page.setViewportSize({width:1703,height:764});await page.evaluate(()=>scrollTo(0,0));
   for(const theme of ['standard','modern','dark']){
    await page.evaluate(value=>{document.documentElement.dataset.theme=value;window.dispatchEvent(new Event('resize'));},theme);
    const card=page.locator('.capacity-mini-bars > :is(.framework-sprint,.capacity-mini-row,.basket-total)').nth(1);
    await page.mouse.move(0,0);await page.waitForTimeout(160);
    const before=await card.boundingBox(),normal=await card.evaluate(el=>getComputedStyle(el).boxShadow);
    await card.hover();await page.waitForTimeout(160);
    const hover=await card.evaluate(el=>({shadow:getComputedStyle(el).boxShadow,background:getComputedStyle(el).backgroundColor}));
    assert.notEqual(hover.shadow,normal,'visible hover feedback in '+team+' '+theme);
    assert.deepEqual(await card.boundingBox(),before,'hover must not move/resize cards');
    assert.notEqual(hover.background,'rgba(0, 0, 0, 0)');checks++;
   }
  }
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
  await page.waitForFunction(()=>!plannerStarting&&document.querySelector('.framework-sprint'));
  await page.evaluate(()=>{document.documentElement.dataset.theme='standard';scrollTo(0,450);});
  await page.locator('.framework-sprint').nth(1).hover();await page.waitForTimeout(160);
  await page.screenshot({path:path.resolve('artifacts/capacity-hover-pinned.png')});
  assert.deepEqual(errors,[]);
  console.log('PASS: '+checks+' capacity pinning/header/hover checks across two teams, five window sizes and three themes; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
