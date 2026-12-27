const assert=require('node:assert/strict');
const vm=require('node:vm');
const {readFileSync}=require('node:fs');
const source=readFileSync('app/web/layout-controls.js','utf8');
function fixture({displayFullscreen=false,nativeFullscreen=false,refuseFullscreen=false,mobile=false,stored=null}={}){
  const classSet=new Set(),store={'pi-planner:sidebar-state':stored};
  const classList={contains:c=>classSet.has(c),toggle(c,on){on=on??!classSet.has(c);on?classSet.add(c):classSet.delete(c);},add:(...c)=>c.forEach(x=>classSet.add(x)),remove:(...c)=>c.forEach(x=>classSet.delete(x))};
  const body={classList,append(){}};
  const element=()=>({attrs:{},events:{},dataset:{},title:'',setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k];},removeAttribute(k){delete this.attrs[k];},addEventListener(k,v){this.events[k]=v;},querySelector(){return this.slot||(this.slot={textContent:'',innerHTML:'',dataset:{}});},focus(){this.focused=true;}});
  const collapse=element(),fullscreen=element(),side=element(),docEvents={},winEvents={};
  const document={body,fullscreenElement:nativeFullscreen?{}:null,
    querySelectorAll:()=>[],
    querySelector:s=>s==='#rail-toggle'?collapse:s==='#stories-fullscreen'?fullscreen:s==='.planning-layout'?{}:null,
    createElement:()=>({...element(),classList:{add(){},remove(){},contains:()=>false}}),
    getElementById:()=>side,addEventListener:(k,v)=>docEvents[k]=v,
    documentElement:{async requestFullscreen(){if(refuseFullscreen)throw Error('Denied');document.fullscreenElement={};}},
    async exitFullscreen(){document.fullscreenElement=null;}};
  const window={innerWidth:700,innerHeight:1000,matchMedia:q=>({matches:q.includes('max-width')?mobile:displayFullscreen,addEventListener(){}}),addEventListener:(k,v)=>winEvents[k]=v,dispatchEvent(){}};
  const context=vm.createContext({document,window,view:'Planning',URLSearchParams,location:{search:''},setTimeout,clearTimeout,Event:class{constructor(t){this.type=t;}},requestAnimationFrame:f=>f(),performance,localStorage:{getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=String(v);}},screen:{width:700,height:1000,availWidth:700,availHeight:1000}});
  vm.runInContext(source,context);
  return {window,document,collapse,fullscreen,docEvents,winEvents,store,has:c=>classSet.has(c),focused:()=>classSet.has('stories-focus')};
}
(async()=>{
  const normal=fixture();
  for(let i=0;i<4;i++)normal.window.PIPlannerLayout.sync();
  assert.equal(normal.focused(),false,'screen-sized mobile viewports must stay in their normal layout after renders');
  assert.equal(fixture({displayFullscreen:true}).focused(),true,'browser fullscreen uses the display mode signal');
  assert.equal(fixture({nativeFullscreen:true}).focused(),true,'native fullscreen remains supported');
  await normal.fullscreen.events.click();assert.equal(normal.focused(),true,'fullscreen button enters the focused layout');
  await normal.fullscreen.events.click();assert.equal(normal.focused(),false,'exiting restores the normal layout');
  const denied=fixture({refuseFullscreen:true});
  await denied.fullscreen.events.click();assert.equal(denied.focused(),true,'denied native fullscreen uses the in-page fallback');
  denied.docEvents.keydown({key:'Escape'});assert.equal(denied.focused(),false,'Escape exits the fallback');
  const browser=fixture({displayFullscreen:true});
  await browser.fullscreen.events.click();assert.equal(browser.focused(),false,'user can leave story focus while the browser stays fullscreen');
  browser.window.PIPlannerLayout.sync();assert.equal(browser.focused(),false,'later renders respect that choice');
  // Sidebar (Claude-style): open by default, hidden when collapsed, hover preview, remembered, Ctrl+B, drawer under 768px.
  const key=(k,extra={})=>({key:k,ctrlKey:true,target:{closest:()=>null},preventDefault(){},...extra});
  const desk=fixture(),layout=desk.window.PIPlannerLayout;
  assert(desk.has('sb-expanded')&&!desk.has('sb-collapsed'),'desktop starts open when nothing is saved');
  assert.equal(desk.collapse.getAttribute('aria-expanded'),'true');
  assert.equal(desk.collapse.getAttribute('aria-label'),'Hide sidebar');
  desk.collapse.events.click();
  assert(desk.has('sb-collapsed'),'toggle collapses');assert.equal(desk.store['pi-planner:sidebar-state'],'collapsed','choice is remembered');
  assert.equal(desk.collapse.getAttribute('aria-expanded'),'false');assert.equal(desk.collapse.getAttribute('aria-label'),'Show sidebar');
  layout.peekSidebar(true);assert(desk.has('sb-peek')&&layout.isSidebarPeeking(),'collapsed sidebar can be previewed');
  assert(desk.has('sb-collapsed'),'previewing does not pin');assert.equal(desk.collapse.getAttribute('aria-expanded'),'false');
  layout.peekSidebar(false);assert(!desk.has('sb-peek'),'preview hides again');
  layout.peekSidebar(true);desk.docEvents.keydown(key('b'));
  assert(desk.has('sb-expanded')&&!desk.has('sb-peek'),'Ctrl+B while previewing pins it open');assert.equal(desk.store['pi-planner:sidebar-state'],'expanded');
  layout.peekSidebar(true);assert(!desk.has('sb-peek'),'an open sidebar is never previewed');
  desk.docEvents.keydown(key('b'));assert(desk.has('sb-collapsed'),'Ctrl+B collapses');
  desk.docEvents.keydown(key('b',{target:{closest:()=>({})}}));assert(desk.has('sb-collapsed'),'Ctrl+B inside a text field is left alone');
  layout.peekSidebar(true);desk.docEvents.keydown({key:'Escape',target:{closest:()=>null},preventDefault(){}});assert(!desk.has('sb-peek'),'Escape hides the preview');
  assert(fixture({stored:'collapsed'}).has('sb-collapsed'),'a saved collapsed state is restored');
  assert(!desk.has('rail-autohide')&&!desk.has('rail-collapsed'),'old auto-hide classes are gone');
  const phone=fixture({mobile:true,stored:'expanded'});
  assert(phone.has('sb-mobile')&&!phone.has('sb-mobile-open'),'narrow screens start with the drawer closed');
  phone.window.PIPlannerLayout.peekSidebar(true);assert(!phone.has('sb-peek'),'narrow screens have no hover preview');
  phone.collapse.events.click();assert(phone.has('sb-mobile-open'),'toggle opens the drawer');
  assert.equal(phone.store['pi-planner:sidebar-state'],'expanded','drawer state does not overwrite the desktop choice');
  phone.docEvents.keydown({key:'Escape',preventDefault(){}});assert(!phone.has('sb-mobile-open'),'Escape closes the drawer');assert(phone.collapse.focused,'focus returns to the toggle');
  console.log('Passed: 9 fullscreen and mobile layout regression checks and 25 sidebar checks.');
})().catch(error=>{console.error(error);process.exitCode=1;});
