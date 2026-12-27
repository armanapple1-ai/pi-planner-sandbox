const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
// Check actual text/control geometry, rather than just the styles that implement it.
const geometry=`
 const failures=[],cells=[...document.querySelectorAll('.story-panel tbody :is(td[data-col="dev-stage"],td[data-extra-col$=" Stage"])')];
 const box=e=>e.getBoundingClientRect(),within=(a,b)=>a.left>=b.left-1&&a.right<=b.right+1;
 let editors=0,locks=0,hints=0;
 for(const cell of cells){
  const row=cell.closest('tr'),key=row.dataset.key||row.dataset.hierarchyKey||row.textContent.slice(0,30);
  const wrap=cell.querySelector('.stage-with-lock'),lock=cell.querySelector('.planning-lock');
  const control=cell.querySelector('.sp-stage-trigger,.stage-readonly,.shared-stage');
  if(control){
   const w=box(wrap||control),c=box(control);
   if(!within(w,box(cell))||!within(c,box(cell)))failures.push(key+': control exceeds cell');
   if(lock){
    locks++;const l=box(lock);
    if(!within(l,box(cell)))failures.push(key+': lock exceeds cell');
    if(Math.abs((c.top+c.height/2)-(l.top+l.height/2))>2)failures.push(key+': lock wraps/misaligns');
    if(c.right>l.left+1)failures.push(key+': control overlaps lock');
   }
   const label=control.matches('.sp-stage-trigger')?control.firstElementChild:control;
   const range=document.createRange();range.selectNodeContents(label);
   const lines=new Set([...range.getClientRects()].filter(r=>r.width>0).map(r=>Math.round(r.top)));
   if(lines.size>1)failures.push(key+': stage token wraps');
   if(label.textContent.trim()&&!within(range.getBoundingClientRect(),c))failures.push(key+': label exceeds control');
   if(control.matches('.sp-stage-trigger')){
    editors++;const arrow=box(control.querySelector('.sp-stage-chevron'));
    if(box(label).right>arrow.left+1||!within(arrow,c))failures.push(key+': arrow overlaps label');
   }
  }
  const hint=cell.querySelector('.suggested-stage-hint,.stage-plan-flag');
  if(hint){
   hints++;if(!within(box(hint),box(cell)))failures.push(key+': suggestion exceeds cell');
   if(control&&box(hint).top<box(wrap||control).bottom-1)failures.push(key+': suggestion overlaps controls');
   const code=hint.querySelector('.stage-code');
   if(hint.matches('.suggested-stage-hint')&&(!code||!within(box(code),box(cell))))failures.push(key+': suggested stage code is clipped');
   if(code){const r=document.createRange();r.selectNodeContents(code);if(new Set([...r.getClientRects()].filter(x=>x.width>0).map(x=>Math.round(x.top))).size>1)failures.push(key+': suggested stage code wraps');}
  }
 }
 return {failures,editors,locks,hints,temporary:window.PIPlannerTemporary===true};`;
const identityGeometry=`
 const failures=[];
 const table=document.querySelector('.story-panel table.content-fit-columns');
 const controls=table.tHead.rows[0].cells[0], key=table.tHead.rows[0].cells[1];
 for(const cell of table.querySelectorAll('tbody td:is([data-col="relationship"],[data-col="issue-key"])')){
  const bounds=cell.getBoundingClientRect();
  for(const item of cell.querySelectorAll('.dependency-toggle,.hierarchy-level,.story-indicators,.issue-link,.sp-tree-icon,.draft-state,.reopen-count,.selected-tag')){
   const rect=item.getBoundingClientRect();
   if(rect.left<bounds.left-1||rect.right>bounds.right+1)failures.push(item.className+': exceeds its column');
   if(item.matches('.issue-link')){
    const text=document.createRange();text.selectNodeContents(item);
    if(new Set([...text.getClientRects()].map(rect=>Math.round(rect.top))).size>1)failures.push(item.textContent+': issue key wraps');
   }
  }
  const icon=cell.querySelector('.dependency-column-key > .sp-tree-icon');
  const link=cell.querySelector('.dependency-column-key > .issue-link');
  if(icon&&link){
   const iconBox=icon.getBoundingClientRect(), linkBox=link.getBoundingClientRect();
   if(Math.abs(iconBox.top+iconBox.height/2-linkBox.top-linkBox.height/2)>1||iconBox.right>linkBox.left)failures.push(link.textContent+': dependency icon and key are misaligned');
  }
 }
 return {failures,controls:controls.offsetWidth,key:key.offsetWidth};`;
const connectorGeometry=`
 const table=document.querySelector('.story-panel table.content-fit-columns');
 const svg=table.closest('.table-scroll').querySelector('.dependency-flow-arrows');
 const keyEdge=table.tHead.querySelector('[data-col="issue-key"]').getBoundingClientRect().left;
 const left=svg.getBoundingClientRect().left;
 const paths=[...svg.querySelectorAll('path')];
 return paths.length>0&&paths.every(path=>path.getBBox().x+left>=keyEdge+2);`;
const rowTextSizes=`
 const table=document.querySelector('.story-panel table.content-fit-columns');
 const cells=':is(td[data-col],td[data-extra-col])';
 const sizes=new Set();
 for(const el of table.tBodies[0].querySelectorAll(cells+', '+cells+' *')){
  if(!el.getClientRects().length||![...el.childNodes].some(node=>node.nodeType===Node.TEXT_NODE&&node.textContent.trim()))continue;
  sizes.add(getComputedStyle(el).fontSize);
 }
 const scale=parseFloat(getComputedStyle(table).getPropertyValue('--site-font-scale'))||1;
 return {sizes:[...sizes],expected:Number((12*scale).toFixed(2))+'px'};`;
(async()=>{
 const browser=await launch();let checks=0;
 try{
  const page=await browser.newPage();
  async function check(label){
   await page.eval('window.dispatchEvent(new Event("resize"));await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
   const result=await page.eval(geometry);
   assert.deepEqual(result.failures,[],label);
   assert.deepEqual((await page.eval(identityGeometry)).failures,[],label+': left-column geometry');
   const text=await page.eval(rowTextSizes);
   assert.deepEqual(text.sizes,[text.expected],label+': all story row text follows the same size');
   assert.ok(result.editors>0,label+': stage editors retained');
   assert.equal(result.locks,0,label+': manual planning has no lock control');
   // Suggested stages show in both editions; the sample basket always has some.
   assert.ok(result.hints>0,label+': suggested stages shown');
   checks++;
  }
  for(const team of ['Payments','Framework']){
   await page.size(1703,900);
   await page.goto(base+'/planner.html?team='+team+'&basket=2603&sandbox=1&view=Planning',25000);
   await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel .sp-stage-trigger")',25000);
   for(const width of [1703,1363,985])for(const scale of [.85,1,1.3]){
    await page.size(width,900);
    await page.eval(`document.documentElement.style.setProperty('--site-font-scale','${scale}')`);
    await check(team+' '+width+'px '+scale+' font');
   }
   await page.size(1363,900);
   await page.eval('document.documentElement.dataset.theme="dark"');
   await check(team+' dark theme at large font');
   await page.eval('document.documentElement.dataset.theme="modern";document.documentElement.style.setProperty("--site-font-scale","1")');
   await page.eval('document.querySelector(".story-panel tr.story-row[data-key] [data-dependency-toggle]").click()');
   await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel .dependency-column-row")');
   await check(team+' expanded dependencies');
   await page.eval('await PIPlannerStoryHierarchy.pendingTransition');
   assert.equal(await page.eval(connectorGeometry),true,team+': connector paths stay clear of dependency level badges');
   for(const field of ['Analysis Stage','UX Stage','Test Stage','Assignee'])await page.eval(`PIPlannerHierarchyColumns.revealField(${JSON.stringify(field)})`);
   await page.size(985,900);await check(team+' extra columns at 985px');
   // The existing picker still opens, supports keyboard dismissal, and returns focus.
   await page.eval('document.querySelector(".story-panel .sp-stage-trigger").click()');
   await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".sp-stage-menu [role=menuitemradio]")');
   await page.eval('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}));document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
   assert.equal(await page.eval('return !!document.querySelector(".sp-stage-menu")'),false);
   assert.equal(await page.eval('return document.activeElement.matches(".story-panel .sp-stage-trigger")'),true);
  }
  // A clean default Payments view reproduces the reported page for visual review.
  await page.eval('localStorage.removeItem(window.PIPlannerTemporary?"sp-story-columns-temporary":"sp-story-columns")');
  await page.size(1703,900);
  await page.goto(base+'/planner.html?team=Payments&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel .sp-stage-trigger")',25000);
  await check('default Payments view after reload');
  const compact=await page.eval(identityGeometry);
  const rail=await page.eval(`
   const table=document.querySelector('.story-panel table.content-fit-columns');
   const selected=table.querySelector('.story-issue-identity .selected-tag');
   const chip=selected.parentElement.querySelector('.is-row-index').getBoundingClientRect();
   const tag=selected.getBoundingClientRect();
   const hash=table.querySelector('th[data-col="issue-key"] .story-heading-icon svg').getBoundingClientRect();
   return {offset:Math.abs(hash.x+hash.width/2-chip.x-chip.width/2),
     inline:tag.left>=chip.right&&Math.abs(tag.y+tag.height/2-chip.y-chip.height/2)<1,extra:tag.width+5};`);
  assert.ok(rail.offset<1&&rail.inline,'The # heading aligns with the number and Selected stays beside it');
  assert.ok(compact.controls+compact.key<=124+rail.extra,'Only allow extra room for the inline selection label');
  await page.screenshot(path.join(__dirname,'../artifacts/planning-stage-cells.png'));
  await page.eval(`
   const sample=teamStories()[0];
   data={...data,stories:[...data.stories,{...sample,'Issue Key':'PAYMENTPLATFORM-1234567890',Predecessor:'',Successor:''}]};
   render();
  `);
  const withLongKey=await page.eval(identityGeometry);
  assert.ok(withLongKey.key<=compact.key+16,'A longer issue key keeps the # column compact: '+withLongKey.key+' vs '+compact.key);
  assert.equal(await page.eval('return document.querySelector(\'.story-panel tr.story-row[data-key="PAYMENTPLATFORM-1234567890"] a.issue-link\')?.dataset.issueKey'),'PAYMENTPLATFORM-1234567890','Long issue key is preserved on data-issue-key');
  assert.deepEqual(withLongKey.failures,[],'A longer issue key stays on one line inside the column');
  assert.deepEqual(page.errors,[]);
  console.log('PASS: '+checks+' stage layout checks across Payments/Framework, viewport widths, font sizes, dark/Modern, dependencies and extra columns; picker keyboard/focus and reload; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
