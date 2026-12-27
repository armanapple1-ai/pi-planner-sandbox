const {chromium}=require('playwright'),assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1703,height:764},hasTouch:true}),errors=[];
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));
  const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
  await page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting'));
  await page.evaluate(()=>{
   window.tapEditCalls=[];window.failTapEdit=false;const original=api;
   api=async(path,body,...rest)=>{
    if(path==='/api/field-edit'){tapEditCalls.push({...body});if(failTapEdit){failTapEdit=false;throw Error('Test save interrupted');}}
    return original(path,body,...rest);
   };
  });
  const row=page.locator('tr.story-row[data-key="DEMO-101"]');
  const dev=row.locator('td[data-col="dev-time"]'),editor=page.locator('.cell-editor'),input=page.locator('.cell-editor-input');
  await page.waitForFunction(()=>document.querySelector('tr[data-key="DEMO-101"] td[data-col="dev-time"]').classList.contains('editable-cell'));
  assert.equal(await page.locator('.cell-edit').count(),0);
  const original=Number(await page.evaluate(()=>data.stories.find(s=>s['Issue Key']==='DEMO-101')['Dev Time']));
  await dev.tap();await editor.waitFor();assert(await input.evaluate(node=>node===document.activeElement));assert.equal(await editor.count(),1);
  await input.fill(String(original+1));await input.press('Enter');
  await page.waitForFunction(value=>Number(data.stories.find(s=>s['Issue Key']==='DEMO-101')['Dev Time'])===value,original+1);
  await page.waitForFunction(value=>document.querySelector('tr[data-key="DEMO-101"] td[data-col="dev-time"]').textContent.trim()===String(value),original+1);
  assert.equal(await page.evaluate(()=>tapEditCalls.length),1,'One save per activation');
  await dev.click();assert(await editor.locator('[data-act="revert"]').isVisible());await editor.locator('[data-act="revert"]').click();
  await page.waitForFunction(value=>Number(data.stories.find(s=>s['Issue Key']==='DEMO-101')['Dev Time'])===value,original);
  await page.waitForFunction(()=>!document.querySelector('.cell-editor'));
  await page.waitForFunction(value=>document.querySelector('tr[data-key="DEMO-101"] td[data-col="dev-time"]').textContent.trim()===String(value),original);
  await dev.focus();await dev.press('Enter');await editor.waitFor();await input.press('Escape');assert(await dev.evaluate(node=>node===document.activeElement));
  await dev.press('Space');await editor.waitFor();await input.press('Escape');assert(await dev.evaluate(node=>node===document.activeElement));
  const calls=await page.evaluate(()=>tapEditCalls.length);assert.equal(calls,2,'Cancel never saves');
  const summary=row.locator('td[data-col="summary"]');
  await summary.click();await summary.tap();assert.equal(await editor.count(),0,'Summary is read-only in the table');
  assert.equal(await summary.evaluate(node=>node.classList.contains('editable-cell')),false);assert.equal(await summary.getAttribute('tabindex'),null);assert.equal(await summary.getAttribute('title'),'');
  await summary.focus();await summary.press('Enter');assert.equal(await editor.count(),0,'Enter does not open a Summary editor');
  // An unapplied Summary draft from before stays visible as an edit, without becoming editable.
  await page.evaluate(async()=>{await api('/api/field-edit',{key:'DEMO-101',field:'Summary',value:'Older Summary draft'});await refresh({renderNow:false});render()});
  await page.waitForFunction(()=>document.querySelector('tr[data-key="DEMO-101"] td[data-col="summary"]').classList.contains('is-edited'));
  assert.match(await summary.getAttribute('title'),/Edited, not yet in Jira/);await summary.click();assert.equal(await editor.count(),0);
  await page.evaluate(async()=>{await api('/api/field-edit',{key:'DEMO-101',field:'Summary',value:null});await refresh({renderNow:false});render()});
  await page.waitForFunction(()=>!document.querySelector('tr[data-key="DEMO-101"] td[data-col="summary"]').classList.contains('is-edited'));
  await row.locator('td[data-col="business-service"]').click();assert(await page.locator('#field-editor-options option').count()>0);await input.press('Escape');
  for(const field of ['Priority','Labels','Assignee']){
   await page.evaluate(field=>PIPlannerHierarchyColumns.revealField(field),field);
   const cell=row.locator(`td[data-extra-col="${field}"]`);await cell.click();assert.match(await editor.getAttribute('aria-label'),new RegExp(field));await input.press('Escape');
  }
  await page.evaluate(()=>PIPlannerHierarchyColumns.revealField('Analysis Stage'));
  const analysis=row.locator('td[data-extra-col="Analysis Stage"]');
  assert.equal(await analysis.evaluate(node=>node.classList.contains('editable-cell')),true,'PI Planner 4 edits each stage separately');
  await analysis.click();assert(await page.locator('#field-editor-options option').count()>0);await input.press('Escape');
  await page.evaluate(()=>{window.tapOriginalAccess={permissions:['view','edit','refresh','export','screen:settings','screen:cto_approval'],applied:true};PIPlannerAccess.load({...tapOriginalAccess,permissions:tapOriginalAccess.permissions.filter(p=>p!=='edit')});render()});
  await dev.click();assert.equal(await editor.count(),0,'Read-only permission blocks cell editing');assert.equal(await dev.getAttribute('tabindex'),null);
  await page.evaluate(()=>{PIPlannerAccess.load(tapOriginalAccess);render()});
  for(let i=0;i<3;i++){await page.evaluate(()=>render());await dev.click();assert.equal(await editor.count(),1);await input.press('Escape');}
  await dev.click();await input.fill(String(original+2));await page.evaluate(()=>window.failTapEdit=true);await input.press('Enter');assert.match(await editor.locator('.cell-editor-error').innerText(),/Test save interrupted/);assert(await input.isEditable());await input.press('Escape');
  await dev.click();await row.locator('td[data-col="status"]').click();await editor.waitFor({state:'detached'});assert.equal(await editor.count(),0,'Outside row click closes editor');
  await page.setViewportSize({width:987,height:764});await dev.tap();await editor.waitFor();const bounds=await editor.boundingBox();assert(bounds.y>=8&&bounds.y+bounds.height<=756,'Cell editor stays in viewport');await input.press('Escape');
  await dev.click();await page.evaluate(()=>clearPrivateWorkspace());await page.waitForFunction(()=>!document.querySelector('.cell-editor'));
  assert.deepEqual(errors,[]);
  console.log('PASS: single tap/click, one save, undo, Enter/Space/Escape/cancel focus, read-only Summary (draft mark kept), number/choice/user/labels/stage editors, locked/read-only guards, repeated redraws, failed save recovery, outside dismissal, bounded popover and account-clear cleanup; no browser errors or Jira publication.');
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
