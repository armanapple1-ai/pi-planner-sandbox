const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const SWITCH='sp-stage-plan-what-if-blank';
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1500,950);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel tr.story-row")',25000);
  assert.equal(await (await fetch(base+'/edition.js')).text(),'window.PIPlannerTemporary=false;');
  assert.ok(await page.eval('return !!document.querySelector("#nav [data-view=Sprint]")'),'full navigation includes Sprint');
  for(const file of ['/story/TEST-1','/polls.html','/community.html'])assert.equal((await fetch(base+file)).status,200,file+' available in full mode');
  await page.eval(`try{localStorage.removeItem('${SWITCH}');localStorage.setItem('sp-stage-suggestions','on');}catch{}
   window.__assumptionWrites=[];window.__assumptionApi=api;api=async function(p,...args){if(args.length)window.__assumptionWrites.push(p);return __assumptionApi(p,...args);};
   window.__beforeAssumption=JSON.stringify({stories:data.stories,dependencies:data.dependencies,settings:data.stagePlanSettings});
   document.querySelector('[data-intro-skip]')?.click();openSettings('suggestions');`);
  // Rule 3 of the PI Planner analysis document: entered stages are kept, so the what-if is off by default.
  assert.equal(await page.eval('return document.querySelector("#stage-plan-assume-blank").checked'),false,'off by default');
  assert.ok(await page.eval('return stagePlanInput().stories.some(s=>s["Dev Stage"])'),'the default plan uses the real stages');
  await page.eval('window.__realPlan=await stagePlanReady();document.querySelector("#stage-plan-assume-blank").click();');
  assert.equal(await page.eval('return stagePlanAssumeBlank()'),true);
  assert.ok(await page.eval('const now=await stagePlanReady();return !!now&&now!==window.__realPlan'),'changing the assumption invalidates Planning cache');
  // Every stage is assumed blank and every story Open (stage-plan-input.js build), so no status keeps a stage; only a
  // Cancelled story keeps its status. Basket stories and dependencies alike.
  assert.ok(await page.eval(`const input=stagePlanInput(),R=PIPlannerStageRules;
   return [...input.stories,...input.dependencies].every(s=>R.ACTIVITIES.every(a=>s[a.stage]===null)&&(R.isCancelled(s)||s.Status==='Open'));`),'stages are blank and every story is Open');
  assert.ok(await page.eval(`const own=new Map(data.stories.map(s=>[key(s),s]));
   return stagePlanInput().stories.some(s=>PIPlannerStageRules.isTestOnly(own.get(s['Issue Key'])))`),'the sandbox has a Ready to Test story, planned as Open');
  assert.equal(await page.eval('return stagePlanDraft'),null,'browser assumption is separate from shared settings');
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Settings',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&data?.stories?.length',25000);
  await page.eval(`openSettings('suggestions');window.__assumptionWrites=[];window.__assumptionApi=api;api=async function(p,...args){if(args.length)window.__assumptionWrites.push(p);return __assumptionApi(p,...args);};
   window.__beforeAssumption=JSON.stringify({stories:data.stories,dependencies:data.dependencies,settings:data.stagePlanSettings});`);
  assert.equal(await page.eval('return document.querySelector("#stage-plan-assume-blank").checked'),true,'choice survives reload');
  // Unsaved scoring edits survive changing the independent browser assumption.
  await page.eval(`const weight=document.querySelector('[data-stage-plan-weight="P02"]');weight.value='43';weight.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#stage-plan-assume-blank').click();`);
  assert.equal(await page.eval('return document.querySelector("[data-stage-plan-weight=P02]").value'),'43');
  assert.equal(await page.eval('return stagePlanAssumeBlank()'),false);
  await page.eval('document.querySelector("#stage-plan-run").click();');
  assert.match(await page.eval('await PIPlannerStagePlanAsync.idle();return document.querySelector("#stage-plan-result").textContent'),/Every planning rule holds/);
  assert.equal(await page.eval('return JSON.stringify({stories:data.stories,dependencies:data.dependencies,settings:data.stagePlanSettings})===window.__beforeAssumption'),true);
  assert.deepEqual(await page.eval('return window.__assumptionWrites'),[],'toggle and Calculate save no drafts/settings and call no write route');
  // The reasons dialog names the what-if only while it is on.
  const why=()=>page.eval(`stagePlanDraft=null;view='Planning';render();const p=await stagePlanReady();const r=p.result.stories.find(s=>s.status==="Suggested");await stagePlanWhy(r.key);
   const text=document.querySelector(".stage-plan-dialog").textContent;document.querySelector(".stage-plan-dialog").close();return text;`);
  assert.doesNotMatch(await why(),/What-if/);
  await page.eval(`localStorage.setItem('${SWITCH}','on');stagePlanCache=null;`);
  assert.match(await why(),/What-if: calculated as though no Analysis, UX, Dev or Test stages are entered/);
  await page.eval(`localStorage.removeItem('${SWITCH}');stagePlanCache=null;openSettings("suggestions");`);
  await page.screenshot(path.join(__dirname,'../artifacts/full-planning-assumption.png'));
  assert.deepEqual(page.errors,[]);
  console.log('PASS: full navigation/pages, entered stages kept by default, opt-in what-if with blank stages and every story Open, reversible remembered toggle, cache invalidation, unsaved settings preserved, calculation-only isolation and explanation; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
