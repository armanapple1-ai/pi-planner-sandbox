// Expand/collapse must not blink, jump or re-fit: every painted frame of the sidebar slide and of the shared story
// hierarchy's disclosures is recorded and checked (sandbox data, no Jira writes). Needs a running server:
//   TEMPORARY_TEST_URL=http://127.0.0.1:30 node tests/collapse-flicker.browser.cjs
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
// FLICKER_SOFT=1 lists every failed check (once per kind) instead of stopping at the first.
const soft=process.env.FLICKER_SOFT==='1',failures=new Map();
function ok(condition,message){
  if(condition)return;
  if(!soft)assert.fail(message);
  const kind=message.replace(/\(frame.*$/,'');if(!failures.has(kind))failures.set(kind,message);
}

// Injected once: record(action) samples the page right after every painted frame until the motion has ended.
const RECORDER=`window.__flicker={
  record(action,probe,ms=650){return new Promise(resolve=>{
    const frames=[];let done=false;const channel=new MessageChannel();
    channel.port1.onmessage=()=>{if(!done)frames.push(probe());};
    const loop=()=>{if(done)return;channel.port2.postMessage(0);requestAnimationFrame(loop);};
    requestAnimationFrame(async()=>{
      const before=probe();
      await action();
      requestAnimationFrame(loop);
      setTimeout(()=>{done=true;resolve({before,frames,after:probe()});},ms);
    });
  });},
  table(){return [...document.querySelectorAll('table.story-hierarchy-table')].find(t=>!t.closest('.story-floating-header,.dependency-ghosts'));},
  columns(){return [...this.table().tHead.rows[0].cells].filter(c=>!c.classList.contains('col-hidden')).map(c=>Math.round(c.getBoundingClientRect().width));},
  toggle(key){return [...document.querySelectorAll('table.story-hierarchy-table tbody [data-dependency-toggle]')].find(b=>b.dataset.dependencyToggle==='table:["'+key+'"]'&&!b.closest('.story-floating-header,.dependency-ghosts'));},
  rect(el){if(!el||!el.getClientRects().length)return null;const r=el.getBoundingClientRect();return {left:r.left,top:r.top,width:r.width,height:r.height,bottom:r.bottom};},
  opacity(el){let o=1;for(let n=el;n&&n.nodeType===1;n=n.parentElement)o*=+getComputedStyle(n).opacity;return o;}
};`;

(async()=>{
  const browser=await launch();
  try{
    const page=await browser.newPage();await page.size(1440,900);
    await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
    await page.eval(`localStorage.removeItem('pi-planner:sidebar-state');localStorage.removeItem('pi-planner:sidebar-width');localStorage.removeItem('sp-story-columns');`);
    await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
    await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel tr.story-row")&&document.querySelector(".dependency-layer-dock")',25000);
    await page.eval('await document.fonts.ready;await new Promise(r=>setTimeout(r,400));'+RECORDER);
    assert.equal(await page.eval('return PIPlannerLayout.isSidebarOpen()'),true,'the sidebar starts open');

    // --- Sidebar: the dock stays put, the pinned header stays on its table, and the opening starts from rest.
    const SIDEBAR_PROBE=`()=>{const rail=document.querySelector('.rail'),dock=document.querySelector('.dependency-layer-dock'),header=document.querySelector('.story-floating-header'),scroller=__flicker.table().closest('.table-scroll');
      return {rail:rail.getBoundingClientRect().left,dock:__flicker.rect(dock),header:header&&!header.hidden?header.getBoundingClientRect().left:null,scroller:scroller.getBoundingClientRect().left,width:__flicker.table().getBoundingClientRect().width};}`;
    async function slide(open,label){
      const r=await page.eval(`return await __flicker.record(()=>PIPlannerLayout.setSidebar(${open}),${SIDEBAR_PROBE},700);`);
      for(const [i,f] of r.frames.entries()){
        ok(f.dock,`${label}: the layer dock is on screen in frame ${i}`);
        ok(Math.abs(f.dock.left-r.before.dock.left)<=1&&Math.abs(f.dock.top-r.before.dock.top)<=1,
          `${label}: the layer dock stays put (frame ${i}: ${Math.round(f.dock.left)},${Math.round(f.dock.top)} vs ${Math.round(r.before.dock.left)},${Math.round(r.before.dock.top)})`);
        if(f.header!==null)ok(Math.abs(f.header-f.scroller)<=1,`${label}: the pinned header moves with its table (frame ${i}: ${Math.round(f.header)} vs ${Math.round(f.scroller)})`);
      }
      const travel=Math.abs(r.after.rail-r.before.rail),moving=r.frames.find(f=>Math.abs(f.rail-r.before.rail)>.5);
      ok(moving,`${label}: the sidebar moves`);
      const first=moving?Math.abs(moving.rail-r.before.rail)/travel:0;
      ok(first<.3,`${label}: the first moving frame starts from rest (${Math.round(first*100)}% of the way)`);
      ok(moving&&Math.abs(moving.width-r.after.width)<=1,`${label}: the table has its final width before the slide begins`);
      console.log(`done: ${label} (${r.frames.length} frames, first step ${Math.round(first*100)}%)`);
    }
    await slide(false,'sidebar close');
    await slide(true,'sidebar open');
    await page.eval('window.scrollTo(0,700);await new Promise(r=>setTimeout(r,300));');
    assert.equal(await page.eval('return !document.querySelector(".story-floating-header").hidden'),true,'the pinned header is showing');
    await slide(false,'sidebar close, scrolled');
    await slide(true,'sidebar open, scrolled');
    await page.eval('window.scrollTo(0,0);await new Promise(r=>setTimeout(r,300));');

    // --- Hierarchy disclosures: columns never re-fit, and the chain outline moves with its rows.
    const TABLE_PROBE=`()=>{const t=__flicker.table(),cols=__flicker.columns();
      const outlines=[...document.querySelectorAll('.dependency-group-outline')].map(o=>({root:o.dataset.flowRoot,rect:__flicker.rect(o),opacity:__flicker.opacity(o)}));
      const lines=[...document.querySelectorAll('.dependency-flow-arrows g[data-flow-path]')].map(g=>({path:g.dataset.flowPath,opacity:__flicker.opacity(g)}));
      const rows=Object.fromEntries([...t.tBodies[0].rows].filter(r=>r.dataset.key).map(r=>[r.dataset.key,__flicker.rect(r)]));
      return {cols,outlines,lines,rows};}`;
    async function disclose(label,action,check){
      const r=await page.eval(`return await __flicker.record(async()=>{${action}},${TABLE_PROBE},650);`);
      for(const [i,f] of [r.before,...r.frames,r.after].entries())
        ok(String(f.cols)===String(r.before.cols),`${label}: column widths stay the same (frame ${i}: ${f.cols} vs ${r.before.cols})`);
      check?.(r);
      console.log(`done: ${label} (${r.frames.length} frames)`);
      return r;
    }
    const outlineOf=(f,root)=>f.outlines.find(o=>o.root===root);
    await disclose('open the first dependency chain',`__flicker.toggle('DEMO-102').click();await PIPlannerStoryHierarchy.pendingTransition;`,r=>{
      ok(outlineOf(r.after,'DEMO-102'),'the chain has its outline');
      for(const [i,f] of r.frames.entries()){
        const outline=outlineOf(f,'DEMO-102'),next=f.rows['DEMO-103'];
        if(outline&&next)ok(outline.rect.bottom<=next.top+2,`the outline grows with its rows and never covers the next story (frame ${i}: ${Math.round(outline.rect.bottom)} > ${Math.round(next.top)})`);
      }
    });
    await disclose('open a second chain',`__flicker.toggle('DEMO-104').click();await PIPlannerStoryHierarchy.pendingTransition;`);
    await disclose('close a chain',`__flicker.toggle('DEMO-104').click();await PIPlannerStoryHierarchy.pendingTransition;`);
    await disclose('close the last chain',`__flicker.toggle('DEMO-102').click();await PIPlannerStoryHierarchy.pendingTransition;`,r=>{
      const first=r.frames[0];
      const ghost=first.outlines.find(o=>o.root==='DEMO-102');
      ok(ghost&&ghost.opacity>.2,'the closing chain\'s outline fades out with its rows instead of vanishing');
      ok(first.lines.some(l=>l.path.startsWith('["DEMO-102"')&&l.opacity>.2),'the closing chain\'s connectors fade out with their rows');
      ok(r.after.outlines.length===0,'no outline is left behind');
      ok(r.after.lines.length===0,'no connector is left behind');
    });
    await disclose('expand one layer',`document.querySelector('[data-dependency-layer="expand"]').click();await new Promise(r=>setTimeout(r,20));await PIPlannerStoryHierarchy.pendingTransition;`);
    await disclose('collapse one layer',`document.querySelector('[data-dependency-layer="collapse"]').click();await new Promise(r=>setTimeout(r,20));await PIPlannerStoryHierarchy.pendingTransition;`);
    await page.eval(`document.querySelector('[data-group="Change"]').click();await new Promise(r=>setTimeout(r,500));`);
    const group=`[...document.querySelectorAll('.story-panel tbody .group-collapse')].find(b=>!b.closest('.story-floating-header,.dependency-ghosts'))`;
    await disclose('collapse a Change group',`${group}.click();await PIPlannerStoryHierarchy.pendingTransition;`);
    await disclose('expand a Change group',`${group}.click();await PIPlannerStoryHierarchy.pendingTransition;`);
    await disclose('collapse all groups',`document.querySelector('[data-hierarchy-groups="collapse"]').click();await new Promise(r=>setTimeout(r,20));await PIPlannerStoryHierarchy.pendingTransition;`);
    await disclose('expand all groups',`document.querySelector('[data-hierarchy-groups="expand"]').click();await new Promise(r=>setTimeout(r,20));await PIPlannerStoryHierarchy.pendingTransition;`);
    await page.eval(`document.querySelector('[data-group="Stories"]').click();await new Promise(r=>setTimeout(r,500));`);
    ok(!page.errors.length,'no page errors: '+page.errors.join(' | '));
    if(failures.size){console.log('\nFAILED CHECKS:\n- '+[...failures.values()].join('\n- '));process.exitCode=1;}
    else console.log('collapse-flicker: all checks passed');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
