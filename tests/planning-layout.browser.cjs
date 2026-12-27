const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('node:path');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext(),page=await context.newPage(),errors=[];
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));
  const url=base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Settings&section=appearance';
  const ready=()=>page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting'));
  await page.setViewportSize({width:1703,height:764});await page.goto(url);await ready();
  const picker=page.getByLabel('People and Capacity layout');assert.equal(await picker.inputValue(),'top');
  await picker.selectOption('sidebar');
  assert.equal(await page.evaluate(()=>localStorage.getItem('sandbox:pi-planner-planning-layout')),'sidebar');
  assert.equal(await page.evaluate(()=>localStorage.getItem('pi-planner-planning-layout')),null);
  await page.reload();await ready();assert(await page.evaluate(()=>document.body.classList.contains('planning-sidebar-layout')));
  await page.locator('[data-settings-section="appearance"]').click();assert.equal(await picker.inputValue(),'sidebar');
  await page.mouse.move(0,300);await page.locator('#nav [data-view="Planning"]').click();await page.mouse.move(500,700);await page.waitForFunction(()=>!document.body.classList.contains('rail-peeked'));await page.locator('.story-panel').waitFor();
  const storyKeys=()=>page.locator('.story-panel tr.story-row[data-key]').evaluateAll(rows=>rows.map(row=>row.dataset.key));
  const keys=await storyKeys();assert(keys.length>0);
  for(const width of [1703,985,700])for(const theme of ['modern','standard','dark']){
   await page.setViewportSize({width,height:764});
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;window.scrollTo(0,0)},theme);
   const bounds=await page.evaluate(()=>{const side=document.querySelector('.planning-side-stack').getBoundingClientRect(),main=document.querySelector('.planning-main').getBoundingClientRect();return{side:{right:side.right,bottom:side.bottom},main:{x:main.x,y:main.y}}});
   if(width>850)assert(bounds.side.right<bounds.main.x,JSON.stringify({width,theme,bounds}));else assert(bounds.side.bottom<=bounds.main.y,JSON.stringify({width,theme,bounds}));
   assert.equal(await page.locator('#tb-side-tabs').count(),1);
   assert.equal(await page.locator('#tb-side-tabs').evaluate(node=>node.parentElement.id),'planning-side-content');
   await page.locator('#planning-side-toggle').click();assert(await page.locator('#planning-side-content').isHidden());
   assert.equal(await page.locator('#planning-side-toggle').getAttribute('aria-expanded'),'false');
   await page.locator('#planning-side-toggle').click();assert(await page.locator('#planning-side-content').isVisible());
   assert.deepEqual(await storyKeys(),keys);
  }
  await page.setViewportSize({width:1703,height:764});await page.evaluate(()=>document.documentElement.dataset.theme='modern');
  await page.locator('#tb-side-tabs [data-sidebar-view="people"]').click();assert(await page.locator('.people-sidebar').isVisible());
  await page.locator('#tb-side-tabs [data-sidebar-view="capacity"]').click();assert(await page.locator('.capacity-sidebar').isVisible());
  await page.locator('#tb-side-tabs [data-capacity-scope="sprint"]').click();
  assert.equal(await page.locator('#tb-side-tabs [data-capacity-scope="sprint"]').getAttribute('aria-pressed'),'true');
  await page.locator('#tb-side-tabs [data-capacity-scope="basket"]').click();
  await page.evaluate(()=>window.originalLayoutStory=document.querySelector('.story-panel tr.story-row[data-key]'));
  const other=await context.newPage();await other.goto(url);await other.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting'));
  await other.getByLabel('People and Capacity layout').selectOption('top');
  await page.waitForFunction(()=>!document.body.classList.contains('planning-sidebar-layout'));
  assert(await page.evaluate(()=>originalLayoutStory===document.querySelector('.story-panel tr.story-row[data-key]')),'Live layout switches keep story nodes');
  assert(await page.locator('#tb-side-tabs').evaluate(node=>!!node.closest('.tb-filter-menu')));
  for(const width of [1703,985,700]){await page.setViewportSize({width,height:764});assert.equal(await page.locator('.planning-layout').evaluate(node=>getComputedStyle(node).display),'flex');}
  await other.getByLabel('People and Capacity layout').selectOption('sidebar');
  await page.waitForFunction(()=>document.body.classList.contains('planning-sidebar-layout'));
  assert.equal(await page.locator('#tb-side-tabs').evaluate(node=>node.parentElement.id),'planning-side-content');
  await page.setViewportSize({width:1703,height:764});await page.evaluate(()=>window.scrollTo(0,500));
  assert.equal(Math.round((await page.locator('.planning-side-stack').boundingBox()).y),12,'Sidebar stays pinned on page scroll');
  await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:path.resolve(__dirname,'../artifacts/classic-sidebar-verified.png')});
  assert.deepEqual(errors,[]);
  console.log('PASS: default/save/reload and sandbox separation; 9 sidebar viewport/theme cases, collapse/expand, story order, People/Capacity/scope choices; cross-tab switches preserve rows and one control set; 3 top layouts and sticky sidebar.');
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
