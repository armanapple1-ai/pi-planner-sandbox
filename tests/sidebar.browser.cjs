// Navigation sidebar (Claude desktop style): open by default and remembered; hidden when collapsed with the toggle
// fixed at the top-left; hover preview over the page from the toggle or the left edge; click/Ctrl+B pins; tooltip;
// keyboard focus; themes (incl. Jira); fullscreen stories; drawer on narrow screens.
const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('node:path');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:900}}),page=await context.newPage(),errors=[];
  page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
  const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30',url=base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning';
  const ready=()=>page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting'));
  const settle=()=>page.evaluate(async()=>{await new Promise(requestAnimationFrame);
   while(document.body.classList.contains('sb-sliding'))await new Promise(requestAnimationFrame); // the workspace slide (layout-controls.js)
   const els=['.rail','.rail-tools','.workspace','.workspace > header'].map(s=>document.querySelector(s)).filter(Boolean);
   await Promise.allSettled(els.flatMap(el=>el.getAnimations()).map(a=>a.finished));});
  const geo=()=>page.evaluate(()=>{const r=document.querySelector('.rail').getBoundingClientRect(),t=document.querySelector('#rail-toggle').getBoundingClientRect();
   return {railX:Math.round(r.left),rail:Math.round(r.width),ws:Math.round(document.querySelector('.workspace').getBoundingClientRect().left),
    toggle:[Math.round(t.left),Math.round(t.top)],expanded:document.querySelector('#rail-toggle').getAttribute('aria-expanded'),peek:document.body.classList.contains('sb-peek')};});
  const peekState=on=>page.waitForFunction(on=>document.body.classList.contains('sb-peek')===on,on);
  const away=async()=>{await page.mouse.move(900,600);await peekState(false);await settle();};
  await page.goto(url);await ready();
  await page.evaluate(()=>{localStorage.removeItem('pi-planner:sidebar-state');localStorage.removeItem('pi-planner:sidebar-width');});await page.reload();await ready();await settle();
  let g=await geo();
  assert.equal(g.expanded,'true','opens by default when nothing is saved');assert.equal(g.railX,0);assert.equal(g.rail,240);assert(g.ws>=240,'open sidebar pushes the workspace');
  const toggleAt=g.toggle;
  const brand=await page.locator('.rail .brand').boundingBox(),toggleBox=await page.locator('#rail-toggle').boundingBox();
  assert(brand.x>=toggleBox.x+toggleBox.width,'brand sits to the right of the fixed toggle');
  // Tooltip: below the toggle, Claude wording plus the shortcut chip.
  await page.locator('#rail-toggle').hover();await page.locator('.sb-tip.is-on').waitFor();
  assert.equal(await page.locator('.sb-tip').evaluate(t=>t.firstChild.textContent),'Hide sidebar');
  assert.equal(await page.locator('.sb-tip kbd').textContent(),'Ctrl+B');
  const tipBox=await page.locator('.sb-tip').boundingBox();assert(tipBox.y>=toggleBox.y+toggleBox.height,'tooltip sits below the button');
  assert.equal(await page.locator('#rail-toggle').getAttribute('title'),null,'native title is suppressed while our tooltip shows');
  // Click hides it fully; the toggle does not move; the pointer still on the toggle does not reopen it.
  await page.locator('#rail-toggle').click();await settle();
  g=await geo();assert.equal(g.expanded,'false');assert(g.railX+g.rail<=0,'collapsed sidebar is fully off screen');assert(g.ws<=8,'workspace takes the full width');
  assert.deepEqual(g.toggle,toggleAt,'toggle stays in the same spot');assert.equal(g.peek,false,'no preview straight after hiding it');
  const header=await page.locator('.workspace > header').evaluate(h=>parseFloat(getComputedStyle(h).paddingLeft)+h.getBoundingClientRect().left);
  assert(header>=toggleBox.x+toggleBox.width,'header content clears the floating toggle');
  // Hovering the toggle previews it over the page; leaving hides it again.
  await page.mouse.move(900,600);await page.locator('#rail-toggle').hover();await peekState(true);await settle();
  g=await geo();assert.equal(g.railX,0,'preview slides the sidebar in');assert(g.ws<=8,'preview floats over the page instead of pushing it');assert.equal(g.expanded,'false');
  await page.locator('.sb-tip.is-on').waitFor();assert.equal(await page.locator('.sb-tip').evaluate(t=>t.firstChild.textContent),'Show sidebar');
  await page.locator('#nav [data-view="Settings"]').hover();await page.waitForTimeout(450);assert((await geo()).peek,'moving into the sidebar keeps the preview');
  await away();assert((await geo()).railX<0,'leaving hides the preview');
  // The left window edge previews it too.
  await page.mouse.move(2,450);await peekState(true);await away();
  // Choosing an item in the preview navigates and puts the sidebar away.
  await page.locator('#rail-toggle').hover();await peekState(true);await settle();
  await page.locator('#nav [data-view="Settings"]').click();await page.locator('.settings-layout').waitFor();await peekState(false);
  await page.locator('#rail-toggle').hover();await peekState(true);await settle();
  await page.locator('#nav [data-view="Planning"]').click();await page.locator('.story-panel').waitFor();await peekState(false);
  // Clicking the toggle in the preview pins the sidebar without a jump.
  await page.mouse.move(900,600);await page.locator('#rail-toggle').hover();await peekState(true);await settle();
  await page.locator('#rail-toggle').click();await settle();
  g=await geo();assert.equal(g.expanded,'true','click in the preview pins it');assert.equal(g.peek,false);assert.equal(g.railX,0);assert(g.ws>=240);
  await page.reload();await ready();await settle();assert.equal((await geo()).expanded,'true','open state survives reload');
  // Ctrl+B, and not while typing.
  await page.mouse.move(900,600);await page.keyboard.press('Control+b');await settle();assert.equal((await geo()).expanded,'false','Ctrl+B hides it');
  await page.reload();await ready();await settle();assert.equal((await geo()).expanded,'false','hidden state survives reload');
  await page.locator('#search').focus();await page.keyboard.press('Control+b');await settle();assert.equal((await geo()).expanded,'false','Ctrl+B in the search box is ignored');
  await page.locator('#search').blur();
  // Escape closes the preview; Tab focus into the hidden sidebar shows it.
  await page.locator('#rail-toggle').hover();await peekState(true);await page.keyboard.press('Escape');await peekState(false);
  await page.mouse.move(900,600);await page.locator('#rail-toggle').focus();await page.keyboard.press('Tab');await page.keyboard.press('Tab');
  assert(await page.evaluate(()=>document.querySelector('.rail').contains(document.activeElement)),'focus moved into the sidebar');
  await peekState(true);await page.keyboard.press('Escape');await peekState(false);
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'rail-toggle','Escape returns focus to the toggle');
  // Edge handle: click shows, click hides.
  await page.locator('#rail-toggle').blur();await page.mouse.move(900,600);await settle();
  await page.mouse.click(2,450);await settle();assert.equal((await geo()).expanded,'true','edge handle shows it');
  await page.mouse.click(240,450);await settle();assert.equal((await geo()).expanded,'false','edge handle hides it');await away();
  // Every theme, both states, plus the preview.
  for(const theme of ['modern','standard','dark','jira'])for(const state of [true,false]){
   await page.evaluate(({theme,state})=>{const d=document.documentElement;d.dataset.theme=theme==='jira'?'modern':theme;if(theme==='jira')d.dataset.appearance='jira';else delete d.dataset.appearance;PIPlannerLayout.setSidebar(state)},{theme,state});await settle();
   const s=await geo();
   if(state){assert.equal(s.railX,0,theme+' open');assert(s.ws>=240,theme+' workspace follows');}
   else{assert(s.railX+s.rail<=0,theme+' hidden');assert(s.ws<=8,theme+' full width');
    const visible=await page.locator('#rail-toggle').evaluate(b=>{const r=b.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return b.contains(hit)});
    assert(visible,theme+' toggle is on top');
    await page.evaluate(()=>PIPlannerLayout.peekSidebar(true));await settle();assert.equal((await geo()).railX,0,theme+' preview');
    if(theme==='jira')await page.screenshot({path:path.resolve(__dirname,'../artifacts/sidebar-claude-peek-jira.png')});
    await page.evaluate(()=>PIPlannerLayout.peekSidebar(false));await settle();}
  }
  await page.evaluate(()=>{document.documentElement.dataset.theme='modern';delete document.documentElement.dataset.appearance;PIPlannerLayout.setSidebar(false)});await settle();
  // Fullscreen stories: no navigation, no invisible sidebar box, no preview.
  await page.locator('#stories-fullscreen').click();await page.waitForFunction(()=>document.body.classList.contains('stories-focus'));await settle();
  assert.equal((await geo()).rail,0,'fullscreen stories hides navigation');assert(await page.locator('#stories-fullscreen').isVisible(),'exit button stays reachable');
  await page.evaluate(()=>PIPlannerLayout.peekSidebar(true));assert.equal((await geo()).peek,false,'no preview in fullscreen stories');
  await page.locator('#stories-fullscreen').click();await page.waitForFunction(()=>!document.body.classList.contains('stories-focus'));await settle();
  // The exit button sat where the toggle is, so the pointer is now on the toggle: that previews, as it should.
  await page.mouse.move(900,600);await page.waitForFunction(()=>!document.body.classList.contains('sb-peek'));await settle();
  assert((await geo()).railX<0,'hidden again after fullscreen stories');
  await page.screenshot({path:path.resolve(__dirname,'../artifacts/sidebar-claude-hidden.png')});
  // Narrow screens: the drawer as before, no hover preview.
  await page.setViewportSize({width:700,height:800});await settle();
  assert.equal(await page.evaluate(()=>document.querySelector('.workspace').getBoundingClientRect().left),0,'narrow screens give the workspace full width');
  assert(await page.locator('#rail-toggle').isVisible(),'drawer toggle floats over the header');
  await page.locator('#rail-toggle').hover();await page.waitForTimeout(250);assert.equal((await geo()).peek,false,'no hover preview on narrow screens');
  await page.locator('#rail-toggle').click();await page.waitForFunction(()=>document.body.classList.contains('sb-mobile-open'));await settle();
  assert.equal(await page.evaluate(()=>document.querySelector('.rail').getBoundingClientRect().left),0,'drawer slides in');
  await page.mouse.click(600,600);await page.waitForFunction(()=>!document.body.classList.contains('sb-mobile-open'));
  await page.locator('#rail-toggle').click();await page.waitForFunction(()=>document.body.classList.contains('sb-mobile-open'));
  await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.body.classList.contains('sb-mobile-open'));
  await page.locator('#rail-toggle').click();await page.locator('#nav [data-view="Settings"]').click();await page.locator('.settings-layout').waitFor();
  await page.waitForFunction(()=>!document.body.classList.contains('sb-mobile-open'));
  assert.deepEqual(errors,[]);
  console.log('PASS: open by default, hidden when collapsed with a fixed toggle, hover preview (toggle, edge, leave, navigate, pin), tooltip, Ctrl+B, Escape/Tab focus, edge handle, remembered state, 4 themes, fullscreen stories, narrow-screen drawer; no browser errors.');
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
