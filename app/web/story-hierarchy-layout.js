/* Shared dependency connectors, outlines and motion, extracted from Planning's planner-polish.js. */
((H)=>{
  H.layout=function(source,scroller,{motion={fades:new Map(),glides:new Map()},observe=true}={}){
    let flowLayer=null,flowGeometry='',frame=0,observer=null;
  // Soft rounded outline around each open story and its dependency rows. Pinned to the
  // visible part of the table so both side edges stay on screen while scrolling sideways.
  // Rows that are sliding open or closed are measured where they will rest, so the drawing never chases them.
  const slide=row=>{const t=getComputedStyle(row).transform;return t&&t!=='none'?new DOMMatrixReadOnly(t).m42:0;};
  // Computed transform matrices round fractional pixels. Don't replace the
  // SVG (and restart motion) for that rounding error during a row glide.
  const stableY=y=>Math.round(y*16)/16;
  function groupGeometry(origin){
    return [...source.querySelectorAll('tr.dependency-flow-start')].map(start=>{
      const end=dependencyChainEnd(start);
      const top=start.getBoundingClientRect().top-slide(start)-origin.top-scroller.clientTop,bottom=end.getBoundingClientRect().bottom-slide(end)-origin.top-scroller.clientTop;
      return {top:stableY(top),height:stableY(bottom-top),root:dependencyChainRoot(start)};
    });
  }
  function drawFlow(){
    const rows=[...source.querySelectorAll('tr[data-flow-path]')];
    if(!rows.length){flowLayer?.remove();flowLayer=null;flowGeometry='';return;}
    // Measure before writing. Decorations must never enlarge the scrollable area:
    // removing an overflowing SVG can clamp scrolling and schedule another redraw.
    // A collapsed chain may shrink the table while the previous viewport layer
    // still sits at the old scroll position. Bound it by the table, not itself.
    const maxLeft=Math.max(0,source.offsetLeft+source.scrollWidth-scroller.clientWidth);
    const maxTop=Math.max(0,source.offsetTop+Math.max(source.offsetHeight,source.scrollHeight)-scroller.clientHeight);
    if(scroller.scrollLeft>maxLeft)scroller.scrollLeft=maxLeft;
    if(scroller.scrollTop>maxTop)scroller.scrollTop=maxTop;
    const origin=scroller.getBoundingClientRect();
    const width=scroller.clientWidth,height=scroller.clientHeight,groups=groupGeometry(origin),paths=[];
    const keyColumn=source.tHead?.querySelector('[data-col="issue-key"]')||rows[0].cells[1];
    const gutterStart=keyColumn.getBoundingClientRect().left-origin.left-scroller.clientLeft+4;
    const point=row=>{
      const target=row.querySelector('.dependency-column-key > .sp-tree-icon, .story-issue-identity > .issue-link')||row.cells[1];
      const rect=target.getBoundingClientRect();
      return {x:Math.max(gutterStart+7,rect.left-origin.left-scroller.clientLeft-4),y:stableY(rect.top-slide(row)-origin.top-scroller.clientTop+rect.height/2)};
    };
    const roots=new Map([...source.querySelectorAll('tr.story-row, tr.context-row')].map(row=>[row.dataset.hierarchyKey||row.dataset.key||row.dataset.contextKey,row]));
    const branches=new Map(rows.filter(row=>row.classList.contains('predecessor')||row.classList.contains('successor')).map(row=>[(row.classList.contains('predecessor')?'p:':'s:')+row.dataset.flowPath,row]));
    const points=new Map(),pointFor=row=>{if(!points.has(row))points.set(row,point(row));return points.get(row);};
    for(const row of rows){
      if(!row.dataset.flowParent)continue; // other links (relates to, blocks, …) have no ordering arrow
      const trail=JSON.parse(row.dataset.flowParent),pre=row.classList.contains('predecessor');
      const parent=trail.length===1?roots.get(trail[0]):branches.get((pre?'p:':'s:')+row.dataset.flowParent);
      if(!parent)continue;
      const a=pointFor(pre?row:parent),b=pointFor(pre?parent:row),lane=Math.max(gutterStart,Math.min(a.x,b.x)-7);
      paths.push([`M${a.x},${a.y} H${lane} V${b.y} H${b.x}`,`M${b.x-4},${b.y-3} L${b.x},${b.y} L${b.x-4},${b.y+3}`,row.dataset.flowPath]);
    }
    const geometry=JSON.stringify([scroller.scrollLeft,scroller.scrollTop,width,height,groups,paths]);
    if(flowLayer?.isConnected&&geometry===flowGeometry)return;
    flowGeometry=geometry;
    if(!flowLayer){flowLayer=document.createElement('div');flowLayer.className='dependency-flow-layer';flowLayer.setAttribute('aria-hidden','true');scroller.append(flowLayer);}
    Object.assign(flowLayer.style,{left:scroller.scrollLeft+'px',top:scroller.scrollTop+'px',width:width+'px',height:height+'px'});
    const boxes=groups.map(group=>{
      const box=document.createElement('div');box.className='dependency-group-outline';box.dataset.flowRoot=group.root;
      Object.assign(box.style,{top:group.top+'px',height:group.height+'px',left:'2px',width:Math.max(0,width-4)+'px'});
      return box;
    });
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
    svg.classList.add('dependency-flow-arrows');svg.setAttribute('width',width);svg.setAttribute('height',height);
    for(const [line,tip,flowPath] of paths){
      // Each connector is tagged with its row, so opening or closing one chain can fade just its own lines.
      const link=document.createElementNS(ns,'g');link.dataset.flowPath=flowPath;
      const path=document.createElementNS(ns,'path');
      path.setAttribute('d',line);
      path.setAttribute('fill','none');path.setAttribute('stroke','#84909e');path.setAttribute('stroke-width','0.8');
      const arrow=document.createElementNS(ns,'path');
      arrow.setAttribute('d',tip);
      arrow.setAttribute('fill','none');arrow.setAttribute('stroke','#dc2626');arrow.setAttribute('stroke-width','1.3');
      link.append(path,arrow);svg.append(link);
    }
    flowLayer.replaceChildren(...boxes,svg);
    applyMotion();
  }
  // A chain being opened or closed fades its own outline and connectors, and the other chains glide with their
  // rows while the table makes room. Both are kept by chain, not by element, so a redraw
  // part-way through continues the motion instead of making the lines pop.
  const {fades,glides}=motion;
  function fade(keys,{duration,delay=0,out=false}){
    const start=document.timeline.currentTime+delay;
    for(const k of keys)fades.set(k,{start,duration,out});
    applyMotion();
  }
  // entries: [[key, dy, dh, clip]], the distance each outline or connector starts away from where it is drawn and, for
  // an outline, how much taller it starts, so it grows or shrinks with the rows it encloses.
  function glide(entries,{duration,easing}){
    // Use the animation clock shared by the rows. Wall time includes work
    // spent measuring the table before the browser even paints frame one.
    const start=document.timeline.currentTime;
    for(const [k,dy,dh=0,clip] of entries)glides.set(k,{start,duration,easing,dy,dh,clip});
    applyMotion();
  }
  function applyMotion(){
    if(!flowLayer)return;
    const now=document.timeline.currentTime;
    for(const [k,f] of fades)if(!f.out&&now-f.start>f.duration)fades.delete(k);
    for(const [k,g] of glides)if(now-g.start>g.duration)glides.delete(k);
    if(!fades.size&&!glides.size)return;
    const outlines=new Map([...flowLayer.querySelectorAll('.dependency-group-outline')].map(box=>[box.dataset.flowRoot,box]));
    flowLayer.querySelectorAll('.dependency-group-outline,.dependency-flow-arrows g').forEach(el=>{
      const k=el.dataset.flowRoot!==undefined?'root:'+el.dataset.flowRoot:'row:'+el.dataset.flowPath, running=el.getAnimations().map(x=>x.id);
      const f=fades.get(k), g=glides.get(k)||(el.dataset.flowPath&&glides.get('clip:'+JSON.parse(el.dataset.flowPath)[0]));
      if(f&&!running.includes('fade')){
        const x=el.animate(f.out?[{opacity:1},{opacity:0}]:[{opacity:0},{opacity:1}],{id:'fade',duration:f.duration,easing:'ease-out',fill:f.out?'forwards':'backwards'});
        x.currentTime=Math.min(f.duration,now-f.start);
      }
      if(g&&!running.includes('glide')){
        const from={transform:`translateY(${g.dy}px)`},to={transform:'none'};
        if(g.dh&&el.dataset.flowRoot!==undefined){const h=parseFloat(el.style.height)||0;from.height=Math.max(0,h+g.dh)+'px';to.height=h+'px';}
        if(g.clip){
          const box=outlines.get(g.clip.root);
          if(box){
            const top=parseFloat(box.style.top),bottom=top+parseFloat(box.style.height);
            const inset=(a,b)=>`inset(${a}px 0 ${parseFloat(flowLayer.style.height)-b}px 0) view-box`;
            from.clipPath=inset(top+g.clip.top,bottom+g.clip.bottom);
            to.clipPath=inset(top,bottom);
          }
        }
        const x=el.animate([from,to],{id:'glide',duration:g.duration,easing:g.easing});
        if(now>g.start)x.currentTime=Math.min(g.duration,now-g.start);
      }
    });
  }

    function schedule(){if(!frame)frame=requestAnimationFrame(()=>{frame=0;if(source.isConnected&&scroller.isConnected)drawFlow();});}
    if(observe){
      scroller.addEventListener('scroll',schedule,{passive:true});window.addEventListener('resize',schedule);
      if(typeof ResizeObserver==='function'){observer=new ResizeObserver(schedule);observer.observe(source);observer.observe(scroller);}
    }
    drawFlow();
    function stopMotion(){
      fades.clear();glides.clear();
      for(const animation of flowLayer?.getAnimations({subtree:true})||[])animation.cancel();
    }
    return {draw:drawFlow,fade,glide,stopMotion,destroy(){observer?.disconnect();cancelAnimationFrame(frame);scroller.removeEventListener('scroll',schedule);window.removeEventListener('resize',schedule);flowLayer?.remove();flowLayer=null;}};
  };
const DEPENDENCY_MOTION={glide:180,ease:'cubic-bezier(.25,.8,.25,1)',duration:140,delay:0,step:10,maxSteps:5,shift:5,closeDuration:120};
// Page parts move with the table, so one document-wide hierarchy scene owns their motion.
// Capture the visible positions before retiring it; never measure new geometry through old transforms.
let dependencyScene=null;
function beginDependencyScene(){
    if(dependencyScene){
        const old=dependencyScene;
        old.pin?.disconnect();clearTimeout(old.pinTimer);clearTimeout(old.ghostTimer);
        for(const animation of old.animations)animation.cancel();
        old.ghost?.remove();old.leaving?.remove();old.table?.classList.remove('dependency-ghosting');
        for(const layout of layouts.values())layout.stopMotion();
    }
    return dependencyScene={animations:new Set(),pin:null,pinTimer:0,ghost:null,leaving:null,ghostTimer:0,table:null};
}
function animateDependency(element,frames,options){
    if(!element)return;
    const scene=dependencyScene,animation=element.animate(frames,{...options,id:'hierarchy-'+(options.id||'motion')});
    scene?.animations.add(animation);
    animation.finished.then(()=>scene?.animations.delete(animation),()=>scene?.animations.delete(animation));
    return animation;
}
function dependencyMotion(){return !!document.body.animate&&!window.PIPlannerMotion?.light()&&!(typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: reduce)').matches);}
// A chain runs from its first row (a predecessor, or the story itself) to the row marked as its end.
function dependencyChainEnd(start){
    let end=start;
    while(!end.classList.contains('dependency-flow-end')&&end.nextElementSibling?.classList.contains('dependency-flow-group'))end=end.nextElementSibling;
    return end;
}
function dependencyChainRoot(start){return start.dataset.flowPath?JSON.parse(start.dataset.flowPath)[0]:start.dataset.hierarchyKey||start.dataset.key||start.dataset.contextKey||'';}
// The outline (only when the whole chain opens or closes) and the connectors that belong to these rows.
function dependencyChainDecor(row,rows){
    const root=!row.dataset.flowPath&&(row.dataset.hierarchyKey||row.dataset.key||row.dataset.contextKey);
    return [...(root?['root:'+root]:[]),...rows.map(r=>'row:'+r.dataset.flowPath)];
}
// How far each row sits from its story, so the nearest rows move first.
function dependencyRowSteps(row,rows){
    const positions=new Map([...row.closest('tbody').rows].map((row,i)=>[row,i])),at=positions.get(row);
    return rows.map(r=>({row:r,above:positions.get(r)<at,step:Math.max(0,Math.min(DEPENDENCY_MOTION.maxSteps,Math.abs(positions.get(r)-at))-1)}));
}
// Everything that can move when rows are added or removed: table rows by identity (render() rebuilds them),
// plus the page parts around the table that move when the page scrolls to keep the story still.
const DEPENDENCY_GLIDE_PARTS=['.page-heading','.planning-side-stack','.group-toolbar','.story-panel > .panel-heading','.story-time-total'];
function dependencyRowId(row){
    if(row.dataset.flowPath)return 'dep:'+(row.classList.contains('predecessor')?'p':row.classList.contains('related')?'r':'s')+row.dataset.flowPath;
    if(row.dataset.hierarchyKey)return 'story:'+row.dataset.hierarchyKey;
    if(row.dataset.key)return 'story:'+row.dataset.key;
    if(row.dataset.contextKey)return 'context:'+row.dataset.contextKey;
    const group=row.querySelector('.group-collapse');
    const identity=group&&[...group.attributes].find(a=>a.name.startsWith('data-'));
    return identity?'group:'+identity.name+':'+identity.value:null;
}
function dependencyLayout(table){
    const places=new Map();
    if(table?.tHead){const r=table.tHead.getBoundingClientRect();places.set('table-head',{el:table.tHead,top:r.top,height:r.height});}
    for(const row of table?.tBodies[0]?.rows||[]){const id=dependencyRowId(row);if(id&&!places.has(id)){const r=row.getBoundingClientRect();places.set(id,{el:row,top:r.top,height:r.height});}}
    for(const sel of DEPENDENCY_GLIDE_PARTS){const el=document.querySelector(sel);if(el){const r=el.getBoundingClientRect();places.set(sel,{el,top:r.top,height:r.height});}}
    return places;
}
// Include one screen of neighbours for an immediate reversal. Otherwise a
// row just below the viewport can jump through the preceding row on close.
// Keep the rest of a long table out of the compositor.
function dependencyGlide(before,table,after=dependencyLayout(table)){
    const {glide:duration,ease:easing}=DEPENDENCY_MOTION, moved=new Map();
    for(const [id,place] of after){
        const was=before.get(id);if(!was)continue;
        const dy=was.top-place.top;
        if(Math.abs(dy)<.5||Math.min(was.top,place.top)>2*innerHeight||Math.max(was.top,place.top)+place.height<-innerHeight)continue;
        animateDependency(place.el,[{transform:`translateY(${dy}px)`},{transform:'none'}],{id:'glide',duration,easing});
        moved.set(place.el,dy);
    }
    // Connectors follow their row. An outline's top edge follows the row above its chain (or its own first row, when
    // that was already there) and its bottom edge the row below, so an opening chain's outline grows with its rows
    // and a closing one shrinks with them, instead of jumping to its new size over the neighbouring stories.
    const decor=[], rows=[...table?.tBodies[0]?.rows||[]], existed=row=>before.has(dependencyRowId(row));
    for(const row of rows){const dy=moved.get(row);if(dy&&row.dataset.flowPath)decor.push(['row:'+row.dataset.flowPath,dy]);}
    for(const start of rows.filter(row=>row.classList.contains('dependency-flow-start'))){
        const end=dependencyChainEnd(start),prev=start.previousElementSibling,next=end.nextElementSibling;
        const top=existed(start)?moved.get(start)||0:prev?moved.get(prev)||0:0;
        const bottom=next?moved.get(next)||0:existed(end)?moved.get(end)||0:0;
        if(top||bottom){
            const root=dependencyChainRoot(start);
            decor.push(['root:'+root,top,bottom-top]);
            if(top>0||bottom<0)decor.push(['clip:'+root,0,0,{root,top,bottom}]);
        }
    }
    if(decor.length)H.layoutFor(table)?.glide(decor,{duration,easing});
}
function unfoldDependencyRows(row,rows){
    rows=rows.filter(r=>{const box=r.getBoundingClientRect();return box.bottom>=0&&box.top<=innerHeight;});
    if(!rows.length||!dependencyMotion())return;
    const {duration,delay,step,shift}=DEPENDENCY_MOTION, steps=dependencyRowSteps(row,rows);
    // Text and connectors must be visible on the first paint. A staggered opacity
    // reveal made expanding dependencies look like disappearing/reappearing rows.
    for(const s of steps)animateDependency(s.row,[{transform:`translateY(${s.above?shift:-shift}px)`},{transform:'none'}],{duration,delay:delay+s.step*step,easing:'cubic-bezier(.2,.8,.2,1)',fill:'backwards'});
    animateDependency(row.querySelector('.dependency-toggle svg,.group-collapse svg'),[{transform:'rotate(0deg)'},{transform:'rotate(90deg)'}],{duration:200,easing:'ease-out'});
}
// Closing: the table is rebuilt straight away (so there is one movement, not a fade, a pause and then a slide).
// Copies of the closing rows are left underneath the table where they were; the neighbouring stories glide
// over them back towards the story while the copies fade into it.
function captureDependencyRows(row,rows){
    if(!rows.length)return null;
    const at=row.getBoundingClientRect().top;
    const width=row.closest('table').getBoundingClientRect().width;
    const measured=rows.map(r=>({row:r,box:r.getBoundingClientRect(),widths:[...r.cells].map(cell=>cell.getBoundingClientRect().width+'px')}));
    return {rows:measured.map(({row:r,box,widths})=>{
        const copy=r.cloneNode(true);
        [...copy.cells].forEach((cell,i)=>{const w=widths[i];Object.assign(cell.style,{width:w,minWidth:w,maxWidth:w});});
        copy.style.height=box.height+'px';
        return {id:dependencyRowId(r),copy,offset:box.top-at,above:box.top<at,width};
    }),decor:captureDependencyDecor(row,at)};
}
// The chain outlines and connectors on screen (positions relative to the story row), so the ones that close
// can leave with their rows.
function captureDependencyDecor(row,at){
    const layer=row.closest('.table-scroll')?.querySelector(':scope > .dependency-flow-layer');
    if(!layer)return null;
    const box=layer.getBoundingClientRect();
    return {top:box.top-at,left:box.left,width:layer.clientWidth,height:layer.clientHeight,
        outlines:[...layer.querySelectorAll('.dependency-group-outline')].map(outline=>{const r=outline.getBoundingClientRect();return {root:outline.dataset.flowRoot,top:r.top-box.top,height:r.height,copy:outline.cloneNode(true)};}),
        lines:[...layer.querySelectorAll('.dependency-flow-arrows g[data-flow-path]')].map(g=>({path:g.dataset.flowPath,root:JSON.parse(g.dataset.flowPath)[0],copy:g.cloneNode(true)}))};
}
// Closing: the outline of a chain that closes and the connectors of the rows that go are drawn once more above the
// table, clipped to the part of the chain that is still uncovered, so they shrink with the rows gliding back over
// it and fade out with the ghost rows, instead of vanishing a frame before them.
function foldDependencyDecor(decor,after,row,scroller,at){
    const current=scroller.querySelector(':scope > .dependency-flow-layer');
    const kept=new Map([...current?.querySelectorAll('.dependency-group-outline')||[]].map(box=>[box.dataset.flowRoot,box]));
    const keptLines=new Set([...current?.querySelectorAll('.dependency-flow-arrows g[data-flow-path]')||[]].map(g=>g.dataset.flowPath));
    const lines=(decor?.lines||[]).filter(line=>!keptLines.has(line.path)), outlines=(decor?.outlines||[]).filter(o=>!kept.has(o.root));
    if(!lines.length&&!outlines.length)return null;
    const {closeDuration,glide:duration,ease:easing}=DEPENDENCY_MOTION, view=scroller.getBoundingClientRect(), origin=at+decor.top;
    const layer=document.createElement('div');
    Object.assign(layer.style,{position:'absolute',left:decor.left-view.left-scroller.clientLeft+scroller.scrollLeft+'px',top:origin-view.top-scroller.clientTop+scroller.scrollTop+'px',width:decor.width+'px',height:decor.height+'px'});
    const ns='http://www.w3.org/2000/svg';
    for(const root of new Set([...outlines.map(o=>o.root),...lines.map(line=>line.root)])){
        const was=decor.outlines.find(o=>o.root===root), outline=outlines.find(o=>o.root===root), group=document.createElement('div');
        group.className='dependency-flow-leaving-chain';
        // Where the chain ends up: its smaller outline, or just its story row.
        const stay=kept.get(root), story=after.get('story:'+root)||after.get('context:'+root);
        const end=stay?{top:parseFloat(stay.style.top),height:parseFloat(stay.style.height)}:story?{top:story.top-origin,height:story.height}:was;
        if(outline){Object.assign(outline.copy.style,{top:outline.top+'px',height:outline.height+'px'});group.append(outline.copy);}
        const own=lines.filter(line=>line.root===root);
        if(own.length){
            const svg=document.createElementNS(ns,'svg');svg.classList.add('dependency-flow-arrows');svg.setAttribute('width',decor.width);svg.setAttribute('height',decor.height);
            svg.append(...own.map(line=>line.copy));group.append(svg);
        }
        layer.append(group);
        if(was&&end){
            const clip=box=>`inset(${Math.max(0,box.top-4)}px 0 ${Math.max(0,decor.height-box.top-box.height-4)}px 0)`;
            group.animate([{clipPath:clip(was)},{clipPath:clip(end)}],{duration,easing,fill:'forwards'});
            if(outline)outline.copy.animate([{top:was.top+'px',height:was.height+'px'},{top:end.top+'px',height:end.height+'px'}],{duration,easing,fill:'forwards'});
        }
        group.animate([{opacity:1},{opacity:0}],{duration:closeDuration,easing:'cubic-bezier(.4,0,.6,1)',fill:'forwards'});
    }
    // The old SVG can be taller than the collapsed table. Keep its original
    // coordinate system inside a clipped viewport so it cannot add scroll range.
    const viewport=document.createElement('div');viewport.className='dependency-flow-leaving';
    viewport.setAttribute('aria-hidden','true');
    Object.assign(viewport.style,{left:'0',top:'0',width:scroller.scrollWidth+'px',height:scroller.scrollHeight+'px'});
    viewport.append(layer);scroller.append(viewport);
    return viewport;
}
function foldDependencyRows(captured,after,row){
    const scroller=row.closest('.table-scroll'), table=row.closest('table');
    const rows=captured?.rows.filter(item=>!after.has(item.id))||[];
    if(!rows.length||!scroller)return;
    const {closeDuration,shift,glide}=DEPENDENCY_MOTION, view=scroller.getBoundingClientRect(), at=row.getBoundingClientRect().top, left=table.getBoundingClientRect().left;
    table.classList.add('dependency-ghosting');
    const layer=document.createElement('div');layer.className='dependency-ghosts';layer.setAttribute('aria-hidden','true');layer.inert=true;
    Object.assign(layer.style,{width:scroller.scrollWidth+'px',height:scroller.scrollHeight+'px'});
    for(const g of rows){
        const ghost=document.createElement('table');ghost.className=table.className;
        ghost.style.cssText=table.style.cssText;
        ghost.append(document.createElement('tbody'));ghost.tBodies[0].append(g.copy);
        Object.assign(ghost.style,{width:g.width+'px',left:left-view.left-scroller.clientLeft+scroller.scrollLeft+'px',top:at+g.offset-view.top-scroller.clientTop+scroller.scrollTop+'px'});
        layer.append(ghost);
        animateDependency(ghost,[{opacity:1,transform:'none'},{opacity:0,transform:`translateY(${g.above?shift:-shift}px)`}],{duration:closeDuration,easing:'cubic-bezier(.4,0,.6,1)',fill:'forwards'});
    }
    const leaving=foldDependencyDecor(captured.decor,after,row,scroller,at);
    // Keep the real table first for keyboard navigation, column tools and
    // immediate repeat clicks. CSS stacks the inert copies underneath it.
    scroller.append(layer);
    const scene=dependencyScene;scene.ghost=layer;scene.leaving=leaving;scene.table=table;
    scene.ghostTimer=setTimeout(()=>{
        if(dependencyScene!==scene)return;
        layer.remove();leaving?.remove();scene.leaving=null;table.classList.remove('dependency-ghosting');scene.ghost=null;
    },Math.max(closeDuration,glide)+40);
    animateDependency(row.querySelector('.dependency-toggle svg,.group-collapse svg'),[{transform:'rotate(90deg)'},{transform:'rotate(0deg)'}],{duration:200,easing:'ease-out'});
}
// story-columns.js and column-filters.js adjust the new table from MutationObservers; let them finish before measuring.
async function dependencyTableSettled(){for(let i=0;i<4;i++)await Promise.resolve();}
// Near the end of the page, closing a chain makes the page shorter than the scroll position needs, and the browser
// would pull the story down. Blank space at the bottom keeps it in place; the space goes once it is scrolled out of view.
function dependencyRoom(scroller,px){
    const own=scroller&&scroller.scrollHeight>scroller.clientHeight&&['auto','scroll'].includes(getComputedStyle(scroller).overflowY);
    const host=own?scroller:document.body;
    let room=host.querySelector(':scope > .dependency-room');
    if(!room){
        room=document.createElement('div');room.className='dependency-room';room.setAttribute('aria-hidden','true');host.append(room);
        const target=own?scroller:window, drop=()=>{if(!room.isConnected||room.getBoundingClientRect().top>=(own?scroller.getBoundingClientRect().bottom:innerHeight)){room.remove();target.removeEventListener('scroll',drop);}};
        target.addEventListener('scroll',drop,{passive:true});
    }
    room.style.height=(room.offsetHeight+px)+'px';
}

  // Every shared table gets the same layout automatically, including tables rendered inside reports.
  // Observe table insertion/removal only; drawing connectors must not schedule another DOM scan.
  const layouts=new Map();
  H.layoutFor=function(table,scroller=table?.closest('.table-scroll'),options){
    if(!table||!scroller)return null;
    if(!layouts.has(table))layouts.set(table,H.layout(table,scroller,options));
    return layouts.get(table);
  };
  H.clearLayouts=function(host){
    for(const [table,layout] of layouts)if(!table.isConnected||!host||host.contains(table)){layout.destroy();layouts.delete(table);}
  };
  H.syncLayouts=function(){
    for(const [table,layout] of layouts)if(!table.isConnected){layout.destroy();layouts.delete(table);}
    document.querySelectorAll('table.story-hierarchy-table').forEach(table=>{
      const scroller=table.closest('.table-scroll');
      if(scroller&&!table.closest('.dependency-ghosts,.story-floating-header'))H.layoutFor(table,scroller);
    });
  };
  // One transition for every hierarchy adapter. Screens supply only their state change/redraw.
  const transitions=new Set();
  const disclosing=new WeakSet();
  H.isDisclosing=table=>disclosing.has(table);
  H.transition=async function(button,redraw){
    const doc=button.ownerDocument, row=button.closest('tr'), table=row?.closest('table');
    const identity=[...button.attributes].find(a=>/^data-.*toggle$/.test(a.name)||a.name==='data-collapse');
    if(!row||!table||!identity){return redraw();}
    const tables=()=>[...doc.querySelectorAll('table')].filter(el=>!el.closest('.dependency-ghosts,.story-floating-header'));
    const tableIndex=tables().indexOf(table);
    const scope=button.dataset.hierarchyScope||'', token=scope+':'+tableIndex+':'+identity.name+':'+identity.value;
    if(transitions.has(token))return;
    transitions.add(token);
    try{
      const opening=button.getAttribute('aria-expanded')!=='true',motion=dependencyMotion();
      const branch=button.matches('[data-dependency-toggle]');
      // Wrapped summaries can change a row's height. Keep the actual control
      // under the pointer, even when its centre moves relative to the row top.
      const anchor=btn=>(branch?btn:btn.closest('tr')).getBoundingClientRect().top;
      const top=anchor(button),oldScroll=table.closest('.table-scroll')?.scrollTop||0;
      const before=motion?dependencyLayout(table):null;
      // Capture only visible rows. Removed rows become inert, short-lived ghosts after redraw.
      const candidates=!opening&&motion?[...table.tBodies[0].rows].filter(r=>{
        if(r===row||branch&&!r.dataset.flowPath)return false;
        const box=r.getBoundingClientRect();
        return box.bottom>=0&&box.top<=innerHeight;
      }):[];
      const captured=candidates.length?captureDependencyRows(row,candidates):null;
      const scene=beginDependencyScene();
      disclosing.add(table);
      try{await redraw();}finally{disclosing.delete(table);}
      await dependencyTableSettled();
      if(dependencyScene!==scene)return;
      window.ensureTopScrollbars?.();
      const replacement=scope?null:tables()[tableIndex];
      const target=[...doc.querySelectorAll(`[${identity.name}]`)].find(el=>el.getAttribute(identity.name)===identity.value&&(el.dataset.hierarchyScope||'')===scope&&(!replacement||el.closest('table')===replacement)&&!el.closest('.dependency-ghosts,.story-floating-header'));
      if(!target)return;
      target.focus({preventScroll:true});
      const nextRow=target.closest('tr'),nextTable=nextRow?.closest('table'),scroller=nextTable?.closest('.table-scroll');
      if(!scroller)return;
      scene.table=nextTable;
      scroller.scrollTop=oldScroll;
      const holdPosition=()=>{
        if(dependencyScene!==scene||!nextRow.isConnected)return;
        let delta=anchor(target)-top;
        if(scroller.scrollHeight>scroller.clientHeight&&['auto','scroll'].includes(getComputedStyle(scroller).overflowY)){
          scroller.scrollBy({top:delta,behavior:'instant'});delta=anchor(target)-top;
        }
        if(Math.abs(delta)>.5)window.scrollBy({top:delta,behavior:'instant'});
      };
      holdPosition();
      const short=anchor(target)-top;
      if(short>.5){dependencyRoom(scroller,short);holdPosition();}
      if(typeof ResizeObserver==='function'){
        const pin=scene.pin=new ResizeObserver(holdPosition);pin.observe(nextTable);pin.observe(nextTable.closest('.story-panel')||nextTable);
        scene.pinTimer=setTimeout(()=>pin.disconnect(),DEPENDENCY_MOTION.glide+500);
      }
      H.syncLayouts();
      H.layoutFor(nextTable,scroller)?.draw(); // the connectors take the new rows in this same frame
      if(!motion)return;
      const after=dependencyLayout(nextTable);
      if(before)dependencyGlide(before,nextTable,after);
      if(opening){
        const added=[...nextTable.tBodies[0].rows].filter(r=>!before.has(dependencyRowId(r)));
        unfoldDependencyRows(nextRow,added);
      }else{
        foldDependencyRows(captured,after,nextRow);
      }
    }finally{transitions.delete(token);}
  };
  // Layer controls redraw once and share the row/connector motion used by individual disclosures.
  const layerTransitions=new Set();
  H.transitionLayer=async function(table,opening,redraw){
    const scope=table.closest('.hierarchy-table')?.dataset.hierarchyScope;
    if(layerTransitions.has(scope))return;
    layerTransitions.add(scope);
    try{
      const motion=dependencyMotion(),scroller=table.closest('.table-scroll');
      const oldScroll={left:scroller.scrollLeft,top:scroller.scrollTop};
      let anchor=null,distance=Infinity;
      for(const row of table.tBodies[0].rows){
        if(row.dataset.flowPath)continue;
        const next=Math.abs(row.getBoundingClientRect().top);
        if(next<distance){anchor=row;distance=next;}
      }
      const anchorId=anchor&&dependencyRowId(anchor),top=anchor?.getBoundingClientRect().top;
      const before=motion?dependencyLayout(table):null;
      const closing=!opening&&motion?[...table.tBodies[0].rows].filter(row=>{
        const box=row.getBoundingClientRect();return box.bottom>=0&&box.top<=innerHeight;
      }):[];
      const captured=anchor&&closing.length?captureDependencyRows(anchor,closing):null;
      const scene=beginDependencyScene();
      let nextTable;
      disclosing.add(table);
      try{nextTable=redraw();}finally{disclosing.delete(table);}
      await dependencyTableSettled();
      if(dependencyScene!==scene||!nextTable?.isConnected)return;
      scene.table=nextTable;
      window.ensureTopScrollbars?.();
      const nextScroller=nextTable.closest('.table-scroll');
      nextScroller.scrollTo(oldScroll.left,oldScroll.top);
      const nextAnchor=[...nextTable.tBodies[0].rows].find(row=>dependencyRowId(row)===anchorId);
      if(nextAnchor){
        const delta=nextAnchor.getBoundingClientRect().top-top;
        if(Math.abs(delta)>.5){
          if(nextScroller.scrollHeight>nextScroller.clientHeight&&['auto','scroll'].includes(getComputedStyle(nextScroller).overflowY)){
            nextScroller.scrollBy({top:delta,behavior:'instant'});
          }else window.scrollBy({top:delta,behavior:'instant'});
        }
      }
      H.syncLayouts();
      H.layoutFor(nextTable,nextScroller)?.draw(); // the connectors take the new rows in this same frame
      if(!motion||!nextAnchor)return;
      const after=dependencyLayout(nextTable);
      dependencyGlide(before,nextTable,after);
      if(opening)unfoldDependencyRows(nextAnchor,[...nextTable.tBodies[0].rows].filter(row=>!before.has(dependencyRowId(row))));
      else foldDependencyRows(captured,after,nextAnchor);
    }finally{layerTransitions.delete(scope);}
  };
  // Bulk controls operate the same group disclosures as a click, preserving screen-owned state.
  const transition=H.transition;
  H.transition=(button,redraw)=>{const promise=transition(button,redraw);H.pendingTransition=promise;return promise;};
  const transitionLayer=H.transitionLayer;
  H.transitionLayer=(table,opening,redraw)=>{const promise=transitionLayer(table,opening,redraw);H.pendingTransition=promise;return promise;};
  const bulkScopes=new Set();
  const groupBindings=new WeakMap();
  H.bindGroups=(host,options)=>{if(host)groupBindings.set(host,options);};
  document.addEventListener('click',async event=>{
    const button=event.target.closest('[data-hierarchy-groups]');if(!button)return;
    const shell=button.closest('.hierarchy-table'),scope=shell?.dataset.hierarchyScope;
    if(!shell||bulkScopes.has(scope))return;
    event.preventDefault();bulkScopes.add(scope);
    const open=button.dataset.hierarchyGroups==='expand';
    try{
      let owner=shell;
      while(owner&&!groupBindings.has(owner))owner=owner.parentElement;
      const binding=owner&&groupBindings.get(owner);
      if(binding){
        const ids=[...shell.querySelectorAll('.group-collapse')]
          .filter(toggle=>toggle.hasAttribute(binding.attribute)&&(toggle.getAttribute('aria-expanded')==='true')!==open)
          .map(toggle=>toggle.getAttribute(binding.attribute));
        if(ids.length)await H.transitionLayer(shell.querySelector('.story-hierarchy-surface > table.story-hierarchy-table'),open,()=>{
          binding.change(ids,open);binding.redraw();
          return [...document.querySelectorAll('.hierarchy-table')].find(el=>el.dataset.hierarchyScope===scope)?.querySelector('.story-hierarchy-surface > table.story-hierarchy-table');
        });
      }else{
      const ids=[...shell.querySelectorAll('.group-collapse')].map(toggle=>{
        const attr=[...toggle.attributes].find(a=>/^data-/.test(a.name));return attr&&{name:attr.name,value:attr.value};
      }).filter(Boolean);
      for(const id of ids){
        const nextShell=[...document.querySelectorAll('.hierarchy-table')].find(el=>el.dataset.hierarchyScope===scope);
        const toggle=[...(nextShell?.querySelectorAll('.group-collapse')||[])].find(el=>el.getAttribute(id.name)===id.value);
        if(toggle&&(toggle.getAttribute('aria-expanded')==='true')!==open){H.pendingTransition=null;toggle.click();if(H.pendingTransition)await H.pendingTransition;}
      }
      }
      [...document.querySelectorAll('.hierarchy-table')].find(el=>el.dataset.hierarchyScope===scope)?.querySelector(`[data-hierarchy-groups="${open?'expand':'collapse'}"]`)?.focus({preventScroll:true});
    }finally{bulkScopes.delete(scope);}
  });
  if(typeof MutationObserver==='function'){
    let pending=0;
    const hasTable=node=>node.nodeType===1&&(node.matches('table.story-hierarchy-table')||node.querySelector('table.story-hierarchy-table'));
    new MutationObserver(records=>{
      if(!pending&&records.some(record=>[...record.addedNodes,...record.removedNodes].some(hasTable)))
        pending=requestAnimationFrame(()=>{pending=0;H.syncLayouts();});
    }).observe(document.documentElement,{childList:true,subtree:true});
    H.syncLayouts();
    window.addEventListener('pagehide',()=>H.clearLayouts());
  }
  document.addEventListener('keydown',event=>{
    if(event.defaultPrevented)return;
    const button=event.target.closest('table.story-hierarchy-table .dependency-toggle');
    if(!button)return;
    const open=button.getAttribute('aria-expanded')==='true';
    if(event.key==='ArrowRight'&&!open||event.key==='ArrowLeft'&&open){
      event.preventDefault();
      const identity=[...button.attributes].find(attr=>/^data-.*toggle$/.test(attr.name));
      button.click();
      if(identity)queueMicrotask(()=>[...document.querySelectorAll(`[${identity.name}]`)].find(next=>next.getAttribute(identity.name)===identity.value)?.focus({preventScroll:true}));
    }else if(['ArrowUp','ArrowDown','Home','End'].includes(event.key)){
      const buttons=[...button.closest('table').querySelectorAll('.dependency-toggle')],index=buttons.indexOf(button);
      const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:Math.max(0,Math.min(buttons.length-1,index+(event.key==='ArrowUp'?-1:1)));
      event.preventDefault();buttons[next]?.focus();
    }
  });
  /* Keyboard row navigation for every hierarchy table (24 November 2026). J / K, or ↓ / ↑ on an issue key, move to
     the same column of the next or previous visible row (Persian keyboard layouts too: the key position counts).
     P previews the focused row's issue in the side panel (issue-preview.js). With nothing in a table focused, J or K
     starts at the first or last row of the page's main table. Typing in a field, menus and dialogs are untouched,
     and no row renderer or column changes. */
  const ROW_STOPS=':is(button,input,select,textarea):enabled:not([tabindex="-1"]),a[href]:not([tabindex="-1"]),[tabindex]:not([tabindex="-1"])';
  const typing=el=>!!el?.closest?.('input,textarea,select,[contenteditable=""],[contenteditable="true"]');
  const navRows=table=>[...(table?.tBodies[0]?.rows||[])].filter(row=>!row.hidden&&row.querySelector('a.issue-link')&&!row.closest('[aria-hidden="true"],[inert]')&&row.getClientRects().length);
  const columnOf=el=>{const cell=el?.closest?.('td');return cell?(cell.dataset.extraCol||cell.dataset.col||''):'';};
  function stopIn(row,column){
    const cell=column&&[...row.cells].find(c=>(c.dataset.extraCol||c.dataset.col)===column);
    return (cell&&[...cell.querySelectorAll(ROW_STOPS)].find(el=>el.getClientRects().length))||row.querySelector('a.issue-link');
  }
  function mainTable(){
    return [...document.querySelectorAll('table.story-hierarchy-table')].find(t=>t.getClientRects().length&&!t.closest('.story-floating-header,.dependency-ghosts,dialog')&&navRows(t).length)||null;
  }
  H.navigateRows=(from,step)=>{
    const row=from?.closest?.('table.story-hierarchy-table tbody tr'),table=row?.closest('table.story-hierarchy-table')||mainTable();
    const rows=navRows(table),at=row?rows.indexOf(row):-1;
    const next=row&&at>=0?rows[at+step]:rows[step>0?0:rows.length-1];
    if(!next)return null;
    const target=stopIn(next,columnOf(from));
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'nearest',inline:'nearest'});
    return target;
  };
  document.addEventListener('keydown',event=>{
    if(event.defaultPrevented||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey||typing(event.target))return;
    const onKey=!!event.target.closest?.('table.story-hierarchy-table a.issue-link');
    const step=event.code==='KeyJ'||(onKey&&event.key==='ArrowDown')?1:event.code==='KeyK'||(onKey&&event.key==='ArrowUp')?-1:0;
    const preview=event.code==='KeyP';
    if(!step&&!preview)return;
    if(document.querySelector('dialog[open]')||event.target.closest?.('[role="menu"],[role="dialog"],[role="listbox"],.tb-menu,.sp-stage-menu'))return;
    const row=event.target.closest?.('table.story-hierarchy-table tbody tr');
    if(preview){
      const link=row?.querySelector('a.issue-link'),key=(link?.dataset.issueKey||row?.dataset.hierarchyKey||link?.textContent||'').trim();
      if(!link||!key||!window.PIPlannerIssuePreview)return;
      event.preventDefault();window.PIPlannerIssuePreview.open(key,link);return;
    }
    // Outside a table, J and K start only from the page itself, not from another control.
    if(!row&&document.activeElement&&document.activeElement!==document.body&&!document.activeElement.matches('main,#content,.workspace'))return;
    if(H.navigateRows(event.target,step)||row)event.preventDefault();
  });
})(PIPlannerStoryHierarchy);
