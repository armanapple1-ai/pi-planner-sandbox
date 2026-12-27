// Column resize grip on the shared story hierarchy: visible grip, exact pointer tracking (real
// table and pinned header copy), guide/badge lifecycle, persistence, Escape, keyboard, reset,
// clamping within the panel, and column moving still working.
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const helpers=`
 const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
 const real=()=>document.querySelector('.story-panel table.story-hierarchy-table:not(.story-floating-clone)');
 const W=id=>Math.round(real().querySelector('thead th[data-col="'+id+'"]').getBoundingClientRect().width);
 const saved=()=>JSON.parse(localStorage.getItem(window.PIPlannerTemporary?'sp-story-columns-temporary':'sp-story-columns')||'{}').widths||{};
 const grip=(table,id)=>table.querySelector('thead th[data-col="'+id+'"] .col-resizer');
 const pointer=(target,type,x,y)=>target.dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:y,button:0,buttons:type==='pointerup'?0:1,pointerId:1,pointerType:'mouse'}));
 const centre=h=>{const g=h.getBoundingClientRect();return [g.left+g.width/2,g.top+g.height/2];};
`;
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1600,900);
  const url=base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning';
  const load=async()=>{await page.goto(url,25000);await page.waitFor('document.querySelector(".story-panel table.story-hierarchy-table thead .col-resizer .col-grip")',25000);};
  await load();
  await page.eval('localStorage.removeItem(window.PIPlannerTemporary?"sp-story-columns-temporary":"sp-story-columns")');
  await load();
  const shape=await page.eval(helpers+`const h=grip(real(),'summary');return {role:h.getAttribute('role'),tab:h.tabIndex,label:h.getAttribute('aria-label'),grips:real().querySelectorAll('thead .col-resizer').length,cells:real().querySelectorAll('thead th:not([data-col=relationship])').length};`);
  assert.equal(shape.role,'separator');assert.equal(shape.tab,0);assert.match(shape.label,/Summary/);assert.equal(shape.grips,shape.cells,'every column except the relationship column has a grip');
  // Drag on the real header: the edge follows the pointer exactly.
  const drag=await page.eval(helpers+`
   real().scrollIntoView({block:'start'});window.scrollBy(0,-40);await frame();
   const h=grip(real(),'summary');const [x,y]=centre(h);const start=W('summary');
   pointer(h,'pointerover',x,y);pointer(h,'pointerdown',x,y);const blocked=!h.parentElement.draggable||h.parentElement.dataset.col==='summary';
   const track=[];for(const dx of [-30,-60,-90]){pointer(document,'pointermove',x+dx,y);await frame();track.push(W('summary')-start-dx);}
   const during={guide:!!document.querySelector('.col-resize-guide'),badge:document.querySelector('.col-resize-badge')?.textContent||''};
   pointer(document,'pointerup',x-90,y);await frame();
   return {start,track,during,after:W('summary'),saved:saved().summary,clean:!document.querySelector('.col-resize-guide,.col-resize-badge')&&!document.documentElement.classList.contains('col-resizing'),blocked};`);
  assert.deepEqual(drag.track,[0,0,0],'column edge tracks the pointer');
  assert.ok(drag.during.guide);assert.match(drag.during.badge,/^Summary \d+px \| .+ \d+px/);
  assert.equal(drag.after,drag.start-90);assert.equal(drag.saved,drag.after);assert.ok(drag.clean);assert.ok(drag.blocked);
  await load();
  assert.equal(await page.eval(helpers+'return W("summary")'),drag.after,'saved width survives reload exactly');
  // Drag on the pinned header copy: it stays aligned every frame; Escape cancels.
  const pinned=await page.eval(helpers+`
   real().scrollIntoView({block:'start'});window.scrollBy(0,260);await frame();await new Promise(r=>setTimeout(r,300));
   const fl=document.querySelector('.story-floating-header');if(fl.hidden)return {skipped:true};
   const h=grip(fl,'summary');const [x,y]=centre(h);const before=W('summary');
   pointer(h,'pointerdown',x,y);pointer(document,'pointermove',x+60,y);await frame();await frame();
   const offset=Math.round(fl.querySelector('th[data-col=summary]').getBoundingClientRect().right-real().querySelector('thead th[data-col=summary]').getBoundingClientRect().right);
   const grown=W('summary');const guideTop=Math.round(document.querySelector('.col-resize-guide').getBoundingClientRect().top),gripTop=Math.round(h.getBoundingClientRect().top);
   document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await frame();
   const cancelled=W('summary');pointer(document,'pointerup',x+60,y);await frame();
   return {before,grown,offset,guideTop,gripTop,cancelled};`);
  if(!pinned.skipped){
   assert.equal(pinned.grown,pinned.before+60);assert.equal(pinned.offset,0,'pinned header copy stays aligned');
   assert.equal(pinned.guideTop,pinned.gripTop,'guide starts at the grabbed header');assert.equal(pinned.cancelled,pinned.before,'Escape restores the width');
  }
  // Keyboard, reset, clamping and column moves.
  const rest=await page.eval(helpers+`
   real().scrollIntoView({block:'start'});window.scrollBy(0,-40);await frame();
   let h=grip(real(),'summary');h.focus();const k0=W('summary');
   h.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));await frame();
   document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',shiftKey:true,bubbles:true,cancelable:true}));await frame();
   const keyboard={delta:W('summary')-k0,focus:document.activeElement.classList.contains('col-resizer'),now:+document.activeElement.getAttribute('aria-valuenow')};
   grip(real(),'summary').dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true}));await frame();
   const reset=saved().summary===undefined;
   h=grip(real(),'summary');const [x,y]=centre(h);pointer(h,'pointerdown',x,y);pointer(document,'pointermove',x+2000,y);await frame();
   const maxBadge=document.querySelector('.col-resize-badge').textContent;pointer(document,'pointerup',x+2000,y);await frame();
   const sc=real().closest('.table-scroll');const fits=Math.abs(real().getBoundingClientRect().width-sc.clientWidth)<=1;const max=W('summary');
   grip(real(),'summary').dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true}));await frame();
   const bs=real().querySelector('thead th[data-col="business-service"]');
   const ds=new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()});bs.dispatchEvent(ds);const moves=!ds.defaultPrevented&&bs.classList.contains('col-dragging');bs.dispatchEvent(new DragEvent('dragend',{bubbles:true}));
   const gs=new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()});grip(real(),'business-service').dispatchEvent(gs);
   return {keyboard,reset,maxBadge,fits,max,moves,gripBlocks:gs.defaultPrevented};`);
  assert.equal(rest.keyboard.delta,-32);assert.ok(rest.keyboard.focus);assert.ok(rest.keyboard.now>0,"aria-valuenow is reported");
  assert.ok(rest.reset,'double-click restores the automatic width');
  assert.match(rest.maxBadge,/max|no more room/);assert.ok(rest.fits,'saved widths stay within the panel');assert.ok(rest.max<=900);
  assert.ok(rest.moves,'dragging a header still moves its column');assert.ok(rest.gripBlocks,'a grip never starts a column move');
  // The last column: no grip on the table edge; its left boundary widens and narrows it, pushing
  // past neighbours already at their minimum, while the table keeps its width and nothing jumps.
  await page.eval('localStorage.removeItem(window.PIPlannerTemporary?"sp-story-columns-temporary":"sp-story-columns")');await load();
  const last=await page.eval(helpers+`
   real().scrollIntoView({block:'start'});window.scrollBy(0,-40);await frame();
   const cells=[...real().tHead.rows[0].cells].filter(c=>!c.classList.contains('col-hidden'));const lastTh=cells.at(-1),prev=cells.at(-2);
   const lastId=lastTh.dataset.col||lastTh.dataset.extraCol,prevId=prev.dataset.col||prev.dataset.extraCol;
   const hidden=getComputedStyle(lastTh.querySelector('.col-resizer')).display==='none';
   const tableW=Math.round(real().getBoundingClientRect().width);
   const drag=async dx=>{const h=grip(real(),prevId);const [x,y]=centre(h);const e0=prev.getBoundingClientRect().right,w0=W(lastId);
    pointer(h,'pointerdown',x,y);pointer(document,'pointermove',x+dx,y);await frame();await frame();
    const r={moved:Math.round(real().querySelector('thead th[data-col="'+prevId+'"]').getBoundingClientRect().right-e0),grew:W(lastId)-w0,during:W(lastId)};
    pointer(document,'pointerup',x+dx,y);await frame();await frame();r.after=W(lastId);return r;};
   const wider=await drag(-100),narrower=await drag(50);
   return {lastId,hidden,wider,narrower,tableSame:Math.abs(Math.round(real().getBoundingClientRect().width)-tableW)<=1,saved:saved()[lastId]};`);
  assert.ok(last.hidden,'the table edge has no grip');
  assert.ok(Math.abs(last.wider.moved+100)<=1&&Math.abs(last.wider.grew-100)<=1,'the last column widens from its left boundary: '+JSON.stringify(last.wider));
  assert.ok(Math.abs(last.narrower.moved-50)<=1&&Math.abs(last.narrower.grew+50)<=1,'and narrows: '+JSON.stringify(last.narrower));
  assert.ok(Math.abs(last.wider.after-last.wider.during)<=1&&Math.abs(last.narrower.after-last.narrower.during)<=1,'no jump on release');
  assert.ok(last.tableSame,'the table keeps its width');assert.equal(last.saved,last.narrower.after);
  await page.eval('localStorage.removeItem(window.PIPlannerTemporary?"sp-story-columns-temporary":"sp-story-columns")');
  console.log('PASS: column resize grip — visible separators, exact pointer tracking'+(pinned.skipped?'':', aligned pinned header, Escape cancel')+', guide/badge cleanup, reload persistence, keyboard nudge, double-click reset, clamping within the panel, last column resizable from its left boundary (push-through, no jump) and unaffected column moves.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exit(1);});
