// AI Agents (Beta) while a run is working: the refresh every few seconds must not fight the reader. Uses the sandbox's
// fictional DEMO-102 run, which gains an event every 1.5 seconds, so every refresh brings something new.
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1440,860);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!plannerStarting&&document.querySelector(\'#nav [data-view="AI Agents"]\')',25000);
  await page.eval(`sessionStorage.removeItem('pi-planner-sandbox-ai-agents-starts');localStorage.removeItem('pi-planner-ai-agents-view');
   document.querySelector('#nav [data-view="AI Agents"]').click();`);
  await page.waitFor('document.querySelector("#ai-agents-host .ag-mapview [data-ag-ev]")',25000);
  // A redraw changes the screen (.ag) in place; each batch of changes inside it counts as one redraw.
  await page.eval(`const H=document.querySelector('#ai-agents-host');window.__redraws=0;
   new MutationObserver(l=>{if(l.some(m=>m.target.closest?.('.ag')||m.target.parentElement?.closest('.ag')))window.__redraws++;})
    .observe(H,{childList:true,subtree:true,characterData:true,attributes:true});`);

  // 1. An open evidence record stays open, with its scroll position, while the run refreshes; it opens clear of the sidebar.
  const drawer=await page.eval(`
   const H=document.querySelector('#ai-agents-host');H.querySelector('[data-ag-ev]').click();await new Promise(r=>setTimeout(r,800));
   const d=H.querySelector('.ag-drawer');document.head.insertAdjacentHTML('beforeend','<style id="t-short">#ai-agents-host .ag-drawer{max-height:160px!important}</style>');
   d.scrollTop=40;const kept=d.scrollTop,before=window.__redraws;
   await new Promise(r=>setTimeout(r,6000));
   const rail=document.querySelector('aside.rail').getBoundingClientRect(),box=d.getBoundingClientRect();
   const out={open:!d.hidden&&d.isConnected&&H.querySelector('.ag-drawer')===d,kept,top:d.scrollTop,redraws:window.__redraws-before,
    clear:box.left>=rail.right-1||box.right<=rail.left+1};
   document.getElementById('t-short').remove();H.querySelector('[data-ag-close]').click();return out;`);
  assert.ok(drawer.redraws>0,'the run must still be refreshing during the check');
  assert.ok(drawer.kept>0,'the evidence record must be scrollable for this check');
  assert.ok(drawer.open,'an open evidence record must stay open while the run refreshes');
  assert.equal(drawer.top,drawer.kept,'the evidence record must keep its scroll position');
  assert.ok(drawer.clear,'the evidence record must not open under the sidebar');
  console.log('PASS: evidence record stays open and clear of the sidebar while the run refreshes');

  // 2. A refresh that arrives while the reader scrolls the side panel waits until the scrolling stops, then draws once
  //    and the side panel keeps its place.
  const scroll=await page.eval(`
   const H=document.querySelector('#ai-agents-host'),side=()=>H.querySelector('.ag-mapside');
   document.head.insertAdjacentHTML('beforeend','<style id="t-side">#ai-agents-host .ag-mapside{max-height:120px!important}</style>');
   await new Promise(r=>setTimeout(r,100));const first=H.querySelector(':scope > .ag'),before=window.__redraws;
   const end=Date.now()+5000;let at=0;
   while(Date.now()<end){const sd=side();sd.scrollTop=sd.scrollTop===30?31:30;at=sd.scrollTop;sd.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:1}));await new Promise(r=>setTimeout(r,150));}
   const during=window.__redraws-before,same=H.querySelector(':scope > .ag')===first;
   await new Promise(r=>setTimeout(r,4500));
   const out={during,same,at,after:side().scrollTop,redrawn:window.__redraws-before};
   document.getElementById('t-side').remove();return out;`);
  assert.ok(scroll.at>0,'the side panel must be scrollable for this check');
  assert.equal(scroll.during,0,'the screen must not be redrawn while the reader is scrolling');
  assert.ok(scroll.same,'the screen must stay the same while the reader is scrolling');
  assert.ok(scroll.redrawn>0,'the screen must catch up once the reader stops scrolling');
  assert.equal(scroll.after,scroll.at,'the side panel must keep its scroll position when the screen catches up');
  console.log('PASS: refresh waits for the reader to stop scrolling');

  // 3. Team desk: an open lookup list stays open and a scrolled column keeps its place across refreshes.
  const desk=await page.eval(`
   const H=document.querySelector('#ai-agents-host');H.querySelector('[data-ag-view="desk"]').click();await new Promise(r=>setTimeout(r,300));
   const looks=H.querySelector('.ag-deskview details.ag-looks');if(!looks)return {missing:true};
   looks.open=true;const col=looks.closest('.ag-cards'),colIndex=[...H.querySelectorAll('.ag-cards')].indexOf(col);
   document.head.insertAdjacentHTML('beforeend','<style id="t-col">#ai-agents-host .ag-cards{max-height:90px!important}</style>');
   await new Promise(r=>setTimeout(r,50));col.scrollTop=20;const kept=col.scrollTop,before=window.__redraws;
   const deadline=Date.now()+9000;while(window.__redraws===before&&Date.now()<deadline)await new Promise(r=>setTimeout(r,100));
   const now=H.querySelectorAll('.ag-cards')[colIndex];
   const out={redrawn:window.__redraws>before,open:!!now?.querySelector('details.ag-looks')?.open,kept,top:now?.scrollTop};
   document.getElementById('t-col').remove();H.querySelector('[data-ag-view="map"]').click();return out;`);
  assert.ok(!desk.missing,'the team desk must show a lookup list');
  assert.ok(desk.redrawn,'the desk must refresh during the check');
  assert.ok(desk.open,'an open lookup list must stay open across refreshes');
  assert.ok(desk.kept>0,'the desk column must be scrollable for this check');
  assert.equal(desk.top,desk.kept,'a scrolled desk column must keep its place across refreshes');
  console.log('PASS: team desk keeps open lookups and column scroll');

  // 3b. Playback (and live refreshes) update the round table in place: the table and side panel are the same
  //     elements step after step, so their animations keep running and nothing flickers; and the parts of the side
  //     panel below "At this point" (the answer and the agent list) stay where they are while the card's text changes.
  const steady=await page.eval(`
   const H=document.querySelector('#ai-agents-host'),play=()=>H.querySelector('[data-ag-play]');
   const svg=H.querySelector('.ag-stage svg'),side=H.querySelector('.ag-mapside'),glow=H.querySelector('.ag-stage .ag-coring');
   const below=()=>Math.round((H.querySelector('.ag-mapside .ag-answer')||H.querySelector('.ag-mapside .ag-agentlist')).getBoundingClientRect().top);
   play().click();const tops=new Set(),texts=new Set();
   for(let i=0;i<12;i++){await new Promise(r=>setTimeout(r,350));tops.add(below());texts.add(H.querySelector('.ag-mapside .ag-now')?.textContent);}
   const out={svg:H.querySelector('.ag-stage svg')===svg,side:H.querySelector('.ag-mapside')===side,glow:!glow||glow.isConnected,tops:[...tops],texts:texts.size};
   if(play().getAttribute('aria-label')==='Pause')play().click();return out;`);
  assert.ok(steady.texts>3,'playback must move through several steps during the check');
  assert.ok(steady.svg,'the round table must be updated in place, not rebuilt, at each step');
  assert.ok(steady.side,'the side panel must be updated in place, not rebuilt, at each step');
  assert.ok(steady.glow,'the coordinator ring (animated while working) must keep running across steps');
  assert.equal(steady.tops.length,1,'the answer and agent list must not move while "At this point" changes ('+steady.tops.join(', ')+')');
  console.log('PASS: playback updates the table in place and the side panel stays put');

  // 4. The AI answer in the sidebar: live progress refreshes in place, without replaying the cards' entrance
  //    or moving the panel's scroll.
  const rail=await page.eval(`
   sessionStorage.removeItem('pi-planner-sandbox-ai-agents-starts');window.PIPlannerAIRail.open('DEMO-102');
   const panel=()=>document.querySelector('.air-panel'),card=()=>panel()?.querySelector('.air-body .air-card');
   const deadline=Date.now()+10000;while(!card()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,100));
   const p=panel(),first=card(),body=p.querySelector('.air-body');
   body.style.minHeight='2000px';p.scrollTop=50;const kept=p.scrollTop;
   const end=Date.now()+9000;while(card()===first&&Date.now()<end)await new Promise(r=>setTimeout(r,100));
   const now=card();
   return {refreshed:now!==first,kept,top:p.scrollTop,animation:now&&getComputedStyle(now).animationName};`);
  assert.ok(rail.refreshed,'the AI answer must refresh while the run works');
  assert.equal(rail.animation,'none','a refreshed progress card must not replay its entrance');
  assert.equal(rail.top,rail.kept,'the AI answer must keep its scroll position on refresh');
  console.log('PASS: AI answer refreshes in place');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exit(1);});
