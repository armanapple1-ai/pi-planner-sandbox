const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
// Delay real browser-only sandbox responses; no Jira/server data is changed.
const harness=config=>String.raw`(()=>{
 const config=${JSON.stringify(config)},planner=location.pathname.endsWith('/planner.html'),hold=planner?config.holdPlanner:config.holdChoose;
 const pending={},state=window.entryTest={calls:[],waiting:{},gates:{baskets:!hold,preview:!hold,import:!hold,data:!hold,status:!planner||!hold,access:!planner||!hold},resourceFail:config.resourceFail,partial:config.partial||config.partialOnce,authFail:config.authFail,failData:config.failData||0,targets:[]};
 state.release=key=>{state.gates[key]=true;for(const resolve of pending[key]||[])resolve();delete pending[key];};
 const wait=async key=>{if(state.gates[key])return;state.waiting[key]=true;await new Promise(resolve=>(pending[key]||=[]).push(resolve));state.waiting[key]=false;};
 const wrap=fn=>async function(input,options){
  const url=new URL(typeof input==='string'?input:input.url,location.href),method=options?.method||'GET',route=url.pathname;
  if(route.startsWith('/api/'))state.calls.push({route,method});
  const key=route==='/api/jira/baskets'?'baskets':route==='/api/jira/preview'?'preview':route==='/api/jira/import'?'import':route==='/api/data'?'data':route==='/api/jira/status'?'status':route==='/api/access'?'access':null;
  if(key)await wait(key);
  if(route==='/api/data'&&state.failData-->0)return new Response(JSON.stringify({error:'Test workspace load failed'}),{status:503,headers:{'Content-Type':'application/json'}});
  const response=await fn.apply(this,arguments);
  if(route==='/api/jira/status'&&config.savedOnly){const data=await response.json();data.access={...data.access,permissions:['view']};return new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});}
  if(route==='/api/jira/import'&&(state.resourceFail||state.partial||state.authFail)){
   const data=await response.json();if(state.resourceFail){data.resources={success:false,error:'Test resources incomplete'};data.partial=true;}
   if(state.partial){data.dependencies={success:false,warnings:['Test dependency refresh incomplete']};data.partial=true;data.warnings=[];if(config.partialOnce)state.partial=false;}
   if(state.authFail)data.connected=false;
   return new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});
  }
  return response;
 };
 let current=wrap(window.fetch);Object.defineProperty(window,'fetch',{configurable:true,get:()=>current,set:fn=>{current=wrap(fn)}});
})();`;
(async()=>{
 const browser=await launch();
 try{
  async function chooser(config={}){
   const page=await browser.newPage();await page.size(1400,950);await page.addInitScript(harness(config));
   await page.goto(base+'/choose-team.html?sandbox=1',25000);return page;
  }
  async function ready(page){await page.waitFor('!document.querySelector("#start-planning").disabled&&document.querySelector("#planning-team").options.length>1',25000);}
  async function submit(page){await page.eval('window.PIPlannerNavigation.go=target=>entryTest.targets.push(target);document.querySelector("#planning-team").value="Framework";document.querySelector("#team-combo").value="team-Framework";document.querySelector("#team-form").requestSubmit()');}
  async function noNavigation(page){assert.equal(await page.eval('return entryTest.targets.length'),0);}
  const page=await chooser({holdChoose:true,holdPlanner:true});
  await page.waitFor('entryTest.waiting.baskets',25000);
  assert.equal(await page.eval('return document.querySelector("#start-planning").disabled'),true,'cannot start before basket/team initialization completes');
  await page.eval('entryTest.release("baskets")');await ready(page);await submit(page);
  await page.waitFor('entryTest.waiting.preview',25000);await noNavigation(page);
  assert.equal(await page.eval('return document.querySelector("#start-planning").disabled'),true);
  await page.eval('entryTest.release("preview")');await page.waitFor('entryTest.waiting.import',25000);await noNavigation(page);
  await page.eval('entryTest.release("import")');await page.waitFor('entryTest.waiting.data',25000);await noNavigation(page);
  await page.screenshot(path.join(__dirname,'../artifacts/workspace-selection-loading.png'));
  await page.eval('entryTest.release("data")');await page.waitFor('entryTest.targets.length===1',25000);
  assert.equal(await page.eval('return document.querySelector("#workspace-step").dataset.state'),'done');
  assert.equal(await page.eval('return document.querySelector("#team-status").textContent'),'Your team is ready.');
  const target=await page.eval('return entryTest.targets[0]');
  await page.goto(base+'/'+target+'&sandbox=1',25000);
  await page.waitFor('entryTest.waiting.status',25000);
  assert.equal(await page.eval('return document.documentElement.classList.contains("planner-starting")'),true);
  assert.equal(await page.eval('return !!document.querySelector(".story-panel")'),false);
  await page.eval('entryTest.release("status")');await page.waitFor('entryTest.waiting.data',25000);
  assert.equal(await page.eval('return !!document.querySelector(".story-panel")'),false);
  await page.eval('entryTest.release("data")');await page.waitFor('entryTest.waiting.access',25000);
  assert.equal(await page.eval('return document.documentElement.classList.contains("planner-starting")'),true);
  await page.eval('entryTest.release("access")');
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel .sp-stage-trigger")',25000);
  assert.equal(await page.eval('return document.querySelector("#planner-startup").hidden'),true);
  assert.equal(await page.eval('return entryTest.calls.filter(c=>c.route==="/api/jira/baskets").length'),0,'handoff avoids a second Jira basket fetch after entering');
  assert.equal(await page.eval('return document.querySelectorAll(".story-panel tr.story-row[data-key]").length'),14);
  assert.deepEqual(await page.eval('return [...document.querySelectorAll(".count-up-slot")].filter(n=>!n.textContent.trim()||Number(n.textContent.replaceAll(",",""))!==Number(n.getAttribute("aria-label").replaceAll(",",""))).map(n=>({shown:n.textContent,expected:n.getAttribute("aria-label")}))'),[],'entry shows final values instead of counting up from zero');
  await page.screenshot(path.join(__dirname,'../artifacts/workspace-startup-ready.png'));
  for(const config of [{resourceFail:true},{partial:true},{authFail:true},{failData:1}]){
   const failure=await chooser(config);await ready(failure);await submit(failure);
   await failure.waitFor('!document.querySelector("#team-alert").hidden',25000);await noNavigation(failure);
   assert.equal(await failure.eval('return document.querySelector("#start-planning").disabled'),false,'failed load can be retried');
   assert.equal(await failure.eval('return document.querySelectorAll("#load-steps [data-state=loading]").length'),0,'failed steps never remain marked as loading');
   if(config.partial){assert.match(await failure.eval('return document.querySelector("#team-alert").textContent'),/Test dependency refresh incomplete/);assert.equal(await failure.eval('return entryTest.calls.filter(c=>c.route==="/api/jira/import").length'),2,'persistent incomplete reads stop after one retry');}
   if(config.authFail){assert.equal(await failure.eval('return entryTest.calls.filter(c=>c.route==="/api/jira/import").length'),1,'expired auth is never retried');}
   if(config.authFail)assert.equal(await failure.eval('return document.querySelector("#setup-link").textContent'),'Sign in again');
   if(config.resourceFail){
    await failure.eval('entryTest.resourceFail=false;document.querySelector("#retry-load").click()');
    await failure.waitFor('entryTest.targets.length===1',25000);
    assert.equal(await failure.eval('return entryTest.calls.filter(c=>c.route==="/api/jira/preview").length'),3,'manual retry follows the two bounded incomplete attempts');
   }
   assert.deepEqual(failure.errors,[]);
  }
  const transient=await chooser({partialOnce:true});await ready(transient);await submit(transient);
  await transient.waitFor('entryTest.targets.length===1',25000);
  assert.equal(await transient.eval('return entryTest.calls.filter(c=>c.route==="/api/jira/import").length'),2,'transient partial read retries once automatically');
  assert.equal(await transient.eval('return document.querySelector("#team-alert").hidden'),true,'recovery does not show a false error');
  assert.deepEqual(transient.errors,[]);
  const saved=await chooser({savedOnly:true});await ready(saved);await submit(saved);await saved.waitFor('entryTest.targets.length===1',25000);
  assert.equal(await saved.eval('return entryTest.calls.filter(c=>c.route==="/api/jira/preview"||c.route==="/api/jira/import").length'),0,'saved-only access never gains refresh permission');
  assert.equal(await saved.eval('return document.querySelector("#team-status").textContent'),'Your saved workspace is ready.');
  const retry=await browser.newPage();await retry.size(1400,950);await retry.addInitScript(harness({failData:1}));
  await retry.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  try{await retry.waitFor('document.querySelector("#planner-startup")?.dataset.state==="error"',25000);}
  catch(error){console.error(await retry.eval('return {calls:entryTest.calls,waiting:entryTest.waiting,gates:entryTest.gates,remainingFailures:entryTest.failData,state:document.querySelector("#planner-startup")?.dataset.state,text:document.querySelector("#planner-startup-status")?.textContent,starting:document.documentElement.className}'));throw error;}
  assert.equal(await retry.eval('return document.documentElement.classList.contains("planner-starting")'),true);
  assert.equal(await retry.eval('return !!document.querySelector(".story-panel")'),false);
  await browser.newPage(); // A background tab must also finish startup without waiting for focus.
  await retry.eval('document.querySelector("#planner-startup-retry").click()');
  await retry.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel")',25000);
  assert.equal(await retry.eval('return await window.PIPlannerReady'),true);
  assert.deepEqual(page.errors,[]);assert.deepEqual(saved.errors,[]);assert.deepEqual(retry.errors,[]);
  console.log('PASS: saved teams wait for preview/import/resources/workspace; no early navigation; partial/resource/auth/load failures block with retry; saved-only access honored; planner waits for status/data/access/render and final counter values, metadata avoids duplicate Jira basket fetch; startup retry/background tabs; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
