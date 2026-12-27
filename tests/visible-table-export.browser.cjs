// Real browser downloads parsed as XLSX; sandbox data and disposable browser state only.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const {spawnSync}=require('node:child_process');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const readXlsx=String.raw`
import json,sys,zipfile,xml.etree.ElementTree as E
ns={'s':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
with zipfile.ZipFile(sys.argv[1]) as z:
 root=E.fromstring(z.read('xl/worksheets/sheet1.xml'));rows=[]
 for row in root.findall('s:sheetData/s:row',ns):
  values=[]
  for c in row.findall('s:c',ns):
   assert c.find('s:f',ns) is None,'Exported text must not become a formula'
   col=0
   for char in ''.join(x for x in c.attrib['r'] if x.isalpha()):col=col*26+ord(char)-64
   while len(values)<col:values.append('')
   v=c.find('s:v',ns)
   values[col-1]=float(v.text) if v is not None else ''.join(c.itertext())
  rows.append(values)
 print(json.dumps(rows,ensure_ascii=True))
`;
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});let checks=0;
 try{
  const page=await browser.newPage({viewport:{width:1703,height:764},acceptDownloads:true}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning');
  await page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting')&&typeof visibleTableView==='function');
  async function exported(name){
   const view=await page.evaluate(()=>visibleTableView());
   const expected=[view.columns.map(c=>c.label),...view.rows.map(r=>r.kind==='group'?[r.cells[0],...Array(view.columns.length-1).fill('')]:r.cells)];
   const downloadPromise=page.waitForEvent('download');await page.locator('#excel-export').click();
   const file=path.resolve('artifacts/visible-export-'+name+'.xlsx');await (await downloadPromise).saveAs(file);
   const parsed=spawnSync('py',['-c',readXlsx,file],{encoding:'utf8'});assert.equal(parsed.status,0,parsed.stderr);
   assert.deepEqual(JSON.parse(parsed.stdout),expected,name+': downloaded workbook matches current table view');
   console.log('PASS export: '+name+' ('+view.rows.length+' rows, '+view.columns.length+' columns)');checks++;return view;
  }
  let view=await exported('default');
  const defaultRoots = view.rows.filter(row=>row.kind==='story').length;
  let chosen=await page.evaluate(()=>({key:selected,stage:current()['Dev Stage']}));
  assert.equal(view.rows.find(r=>r.key===chosen.key).cells[view.columns.findIndex(c=>c.id==='dev-stage')],chosen.stage,'selected stage exports its shown value');
  await page.locator('#search').fill('DEMO-10');await page.waitForTimeout(350);
  view=await exported('highlighted-search');assert.ok(view.rows.some(row=>row.kind==='story')&&view.rows.filter(row=>row.kind==='story').length<defaultRoots,'search narrows the displayed rows, including related-key matches');
  const keyCol=view.columns.findIndex(c=>c.id==='issue-key');assert.ok(view.rows.filter(r=>r.kind==='story').every(r=>r.cells[keyCol]===r.key),'highlighted keys are not split by spaces');
  for(const row of view.rows.filter(r=>r.kind==='story')){
   const expected=await page.evaluate(k=>data.stories.find(s=>s['Issue Key']===k).Summary,row.key);
   assert.equal(row.cells[view.columns.findIndex(c=>c.id==='summary')],expected,'highlighted summary text is exact');
  }
  await page.locator('#search').fill('');await page.waitForTimeout(300);
  await page.evaluate(()=>{columnFilters.set('Status',new Set(['Open']));columnSort={field:'Dev Time',dir:-1};render();});
  view=await exported('filtered-sorted');const hours=view.rows.filter(r=>r.kind==='story').map(r=>r.cells[view.columns.findIndex(c=>c.id==='dev-time')]).filter(n=>typeof n==='number');
  assert.deepEqual(hours,[...hours].sort((a,b)=>b-a));assert.ok(view.rows.filter(r=>r.kind==='story').every(r=>r.cells[view.columns.findIndex(c=>c.id==='status')]==='Open'));
  await page.locator('.column-chooser-btn').click();
  await page.locator('.column-panel input[data-group="base"][value="business-service"]').uncheck();
  await page.locator('.column-panel input[data-group="extra"][value="Assignee"]').check();
  await page.locator('.column-panel input[data-group="extra"][value="Test Time"]').check();
  await page.keyboard.press('Escape');
  view=await exported('chosen-columns');assert.ok(!view.columns.some(c=>c.id==='business-service'));assert.ok(view.columns.some(c=>c.id==='Assignee'));
  await page.evaluate(()=>{const t=document.querySelector('.story-panel table.stories');for(const row of t.rows){const cell=[...row.cells].find(c=>c.dataset.extraCol==='Assignee');if(cell)row.insertBefore(cell,row.cells[1]);}});
  view=await exported('reordered-columns');assert.equal(view.columns.filter(c=>!['dependency-level','dependency-relation','dependency-parent'].includes(c.id))[0].id,'Assignee');
  await page.evaluate(()=>{columnFilters.clear();columnSort=null;group='Change';render();});
  await exported('grouped');
  await page.locator('.story-panel .group-collapse').first().click();await page.waitForTimeout(500);await exported('collapsed-group');
  await page.evaluate(()=>{group='Stories';render();document.querySelector('[data-dependency-layer="expand"]').click();});
  await page.waitForTimeout(600);view=await exported('expanded-dependencies');assert.ok(view.rows.some(r=>r.kind==='dependency'));
  await page.locator('#search').fill('no-matching-story');await page.waitForTimeout(300);view=await exported('empty');assert.equal(view.rows.length,0);
  await page.locator('#search').fill('');await page.waitForTimeout(300);
  // Same text controls used in full-view/shared-team rows, without mutating any saved story.
  await page.evaluate(()=>{const row=document.querySelector('tr.story-row'),cell=row.querySelector('[data-col="dev-stage"]');cell.innerHTML='<button class="shared-stage">2603-06<span aria-hidden="true">▾</span></button>';});
  view=await exported('shared-stage-control');assert.equal(view.rows.find(r=>r.kind==='story').cells[view.columns.findIndex(c=>c.id==='dev-stage')],'2603-06');
  assert.deepEqual(errors,[]);console.log('PASS: '+checks+' downloaded XLSX scenarios; stage values and search-highlight text preserved; no browser errors.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
