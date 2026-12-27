/* Shared pinned headers: one lifecycle per hierarchy table, including reports and Bugs. */
(() => {
  const instances=new Map(), sources=new WeakMap();
  let frame=0, scan=0;
  const selector='table.stories, table.story-hierarchy-table';
  // Write a style only when it changes (an identical write still costs a layout).
  const set=(el,name,value)=>{if(el.style.getPropertyValue(name)!==value)el.style.setProperty(name,value);};
  let barsPending=false;
  function update(){
    frame=0;
    if(barsPending){barsPending=false;window.ensureTopScrollbars?.();}
    for(const [source,item] of instances){
      if(!source.isConnected)continue;
      const {scroller,floating,strip}=item,head=source.tHead;
      if(!head)continue;
      const bounds=head.getBoundingClientRect(),tableBounds=source.getBoundingClientRect(),viewport=scroller.getBoundingClientRect();
      const stripBounds=strip?.getBoundingClientRect();
      const top=stripBounds&&stripBounds.top<=1&&getComputedStyle(strip).position==='sticky'
        ? Math.max(0,stripBounds.bottom) : 0;
      const visible=!document.body.classList.contains('stories-focus')&&bounds.top<top&&tableBounds.bottom>top+bounds.height;
      const widths=visible?[...head.rows[0].cells].map(cell=>cell.getBoundingClientRect().width+'px'):[];
      if(floating.hidden!==!visible)floating.hidden=!visible;
      if(!visible)continue;
      // While the sidebar slides, the header rides with the workspace (layout-controls.js): place it where the
      // table rests, without the workspace's current slide offset.
      const slid=window.PIPlannerLayout?.slideOffset?.()||0;
      set(floating,'top',top+'px');set(floating,'left',(viewport.left-slid)+'px');set(floating,'width',scroller.clientWidth+'px');
      if(item.pinnedBar&&typeof refreshTopScrollbar==='function')refreshTopScrollbar(item.pinnedBar);
      const clone=floating.querySelector('table');
      const cloneClass=source.className+' story-floating-clone';
      if(clone.className!==cloneClass)clone.className=cloneClass;
      set(clone,'width',tableBounds.width+'px');set(clone,'min-width',tableBounds.width+'px');
      set(clone,'--pinned-scroll-left',scroller.scrollLeft+'px');
      set(clone,'transform',`translateX(${-scroller.scrollLeft}px)`);
      widths.forEach((width,i)=>{const cell=clone.tHead.rows[0].cells[i];if(cell&&cell.style.width!==width){cell.style.width=width;cell.style.minWidth=width;cell.style.maxWidth=width;}});
    }
  }
  function schedule(){if(!frame)frame=requestAnimationFrame(update);}
  function sync(){
    for(const [source,item] of instances)if(!source.isConnected){item.observer?.disconnect();item.floating.remove();instances.delete(source);}
    barsPending=true; // placed in update(), before this frame is painted, together with its other measurements
    document.querySelectorAll(selector).forEach(source=>{
      if(source.closest('.dependency-ghosts,.story-floating-header')||!source.tHead)return;
      const scroller=source.closest('.table-scroll');if(!scroller)return;
      let item=instances.get(source);
      if(!item){
        const floating=document.createElement('div');floating.className='story-floating-header';floating.hidden=true;
        const pinnedBar=typeof topScrollbar==='function'?topScrollbar(scroller):null;
        if(pinnedBar)floating.append(pinnedBar);
        const clone=document.createElement('table');clone.className=source.className+' story-floating-clone';sources.set(clone,source);floating.append(clone);document.body.append(floating);
        const strip=source.closest('.planning-layout')?.querySelector(':scope > .planning-side-stack');
        const observer=typeof ResizeObserver==='function'?new ResizeObserver(schedule):null;observer?.observe(source);observer?.observe(scroller);if(strip)observer?.observe(strip);
        item={scroller,floating,pinnedBar,strip,observer,signature:''};instances.set(source,item);
      }
      item.floating.querySelector('table').className=source.className+' story-floating-clone';
      const signature=source.tHead.innerHTML;
      if(item.signature!==signature){
        const header=source.tHead.cloneNode(true);
        header.querySelectorAll('th[draggable]').forEach(cell=>{
          cell.removeAttribute('draggable');
          cell.classList.remove('col-draggable');
          cell.removeAttribute('title');
        });
        item.floating.querySelector('table').replaceChildren(header);
        item.signature=signature;
      }
      PIPlannerStoryHierarchy.layoutFor(source,scroller);
    });
    PIPlannerStoryHierarchy.releaseModels();
    schedule();
  }
  window.addEventListener('scroll',schedule,true);window.addEventListener('resize',()=>{sync();});
  document.addEventListener('fullscreenchange',schedule);
  window.addEventListener('pagehide',()=>{for(const item of instances.values()){item.observer?.disconnect();item.floating.remove();}instances.clear();});
  window.PIPlannerPolish={sync,refresh:schedule,sourceTable:table=>sources.get(table)||table};
  const start=()=>{
    sync();
    new MutationObserver(records=>{
      if(records.some(r=>!r.target.closest?.('.story-floating-header,.dependency-ghosts')&&
        ([...r.addedNodes,...r.removedNodes].some(n=>n.nodeType===1&&(n.matches?.(selector)||n.querySelector?.(selector)))||r.target.closest?.('thead')))){
        if(!scan)scan=requestAnimationFrame(()=>{scan=0;sync();});
      }
    }).observe(document.body,{childList:true,subtree:true});
  };
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();
})();
