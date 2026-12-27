// Planning › Suggestion mode (admin only): sliders beside Planning, the plan keeps entered stages (Rule 3), the
// capacity chart and the stage-card strip show suggested hours, and nothing is saved until "Save for everyone".
// Run with a server: TEMPORARY_TEST_URL=http://127.0.0.1:<port> node tests/planning-suggestion-mode.browser.cjs
const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const sleep=ms=>`await new Promise(r=>setTimeout(r,${ms}));`;
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1500,950);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel tr.story-row")',25000);
  await page.eval(`document.querySelector('[data-intro-skip]')?.click();try{localStorage.removeItem('sp-planning-suggestion-mode');localStorage.removeItem('sp-suggestion-fetch');}catch{}
   window.__writes=[];window.__saves=()=>window.__writes.filter(p=>!['/api/jira/refresh-all-teams','/api/jira/resources'].includes(p));window.__api=api;api=async function(p,...args){if(args.length)window.__writes.push(p);return __api(p,...args);};
   view='Planning';render();window.__chartBefore=document.querySelector('.panel.capacity').outerHTML;`);

  // Admin: the button shows, the sidebar opens with the current sliders, and entered stages are kept.
  assert.equal(await page.eval('return PIPlannerAccess.can("manage_access")'),true,'the sandbox person is an admin');
  assert.ok(await page.eval('return !!document.querySelector("#suggestion-mode-toggle")'),'admin sees Suggestion mode');
  assert.ok(await page.eval('return !document.querySelector("#suggestion-sidebar")'),'off by default');
  // The basket read is held open so the test can look at the page before the data is all here.
  await page.eval(`window.__gate=new Promise(r=>{window.__open=r;});window.__gatedApi=api;window.__teamsRead=[];
   api=async(p,...a)=>{if(p==='/api/jira/refresh-all-teams')await window.__gate;if(p==='/api/jira/resources')__teamsRead.push(a[0]?.team);return __gatedApi(p,...a);};
   document.querySelector('#suggestion-mode-toggle').click();${sleep(200)}`);
  assert.ok(await page.eval('return document.querySelectorAll("#suggestion-sidebar [data-stage-plan-weight]").length===PIPlannerStagePlan.CRITERIA.length'));
  assert.equal(await page.eval('return document.body.classList.contains("suggestion-mode")'),true);
  // Nothing is calculated while the basket is being read: no plan, no hints, and the grid says why instead of rows.
  assert.deepEqual(await page.eval(`return {status:PIPlannerSuggestionGrid.fetchState().status,ready:PIPlannerSuggestionGrid.ready(),plan:stagePlanNow(),
   waiting:!!document.querySelector('.suggestion-team-grid tr.sg-waiting'),rows:document.querySelectorAll('.suggestion-team-grid tbody tr[data-team]').length,
   hints:document.querySelectorAll('.story-panel .suggested-stage-hint,.story-panel .stage-plan-flag').length}`),
   {status:'running',ready:false,plan:null,waiting:true,rows:0,hints:0},'no suggestions until the whole basket is read');
  await page.eval('window.__open();');
  // Turning the mode on gathers the whole basket (the PI) from Jira: every story in one search, then the capacity of
  // every team with a story in the basket (Framework once), not only the teams related to the selected one.
  await page.waitFor('PIPlannerSuggestionGrid.fetchState().status==="done"',15000);
  const basketTeams=await page.eval('return PIPlannerSuggestionGrid.basketTeams()');
  assert.ok(['Framework','Gateway','Analysts','QA','Payments'].every(t=>basketTeams.includes(t)),'the basket\'s teams include Payments, which shares no story with Framework');
  assert.deepEqual(await page.eval("return window.__writes.filter(p=>p.startsWith('/api/jira/'))"),
   ['/api/jira/refresh-all-teams',...basketTeams.map(()=>'/api/jira/resources')],'one basket read, then the capacity of every team in the basket');
  assert.deepEqual(await page.eval('return __teamsRead'),basketTeams,'each basket team\'s capacity once');
  assert.equal(await page.eval('return data.stories.some(s=>s["Issue Key"]==="PAY-401"&&hasTeam(s,"QA"))'),true,'QA stories of another production team arrive');
  assert.match(await page.eval('return document.querySelector(".suggestion-team-grid .suggestion-fetch").textContent'),/^Fetched from Jira \d\d:\d\d · \d+ teams( · capacity of .+ couldn’t be read)?$/);
  // Now the plan is calculated, once, for every team of the basket: it holds stories the selected team doesn't share.
  assert.deepEqual(await page.eval(`const plan=await stagePlanReady();return {ready:PIPlannerSuggestionGrid.ready(),pay:plan.byKey.has('PAY-150'),waiting:!!document.querySelector('.suggestion-team-grid tr.sg-waiting')}`),
   {ready:true,pay:true,waiting:false},'a whole-basket plan once everything is read');
  await page.eval('api=window.__gatedApi;');

  await page.waitFor('document.querySelector("#suggestion-fit-recommendation")?.textContent!=="Comparing weights…"',20000);
  assert.ok(await page.eval(`const { rows, average }=PIPlannerStagePlan.preferenceResults(stagePlanNow().result);
    return document.querySelector('#suggestion-fit-average').textContent.endsWith(average===null?'—':average+'%')
      && !document.querySelector('[data-suggestion-fit="P01"] details')
      && rows.every(({id,met,unmet,percent})=>{
        const row=document.querySelector('[data-suggestion-fit="'+id+'"]');
        const rating=percent>average?'above':percent<average?'below':'same';
        return percent===null ? row.textContent==='No eligible cases'
          : row.querySelector('.suggestion-fit-counts').textContent===met+' met · '+unmet+' unmet'
            && row.querySelector('strong').classList.contains('fit-'+rating);
      });`), 'the sidebar shows the final plan rates and group-average colors');
  assert.ok(await page.eval(`const metrics=PIPlannerStagePlan.attainment(stagePlanNow().result);
    return PIPlannerStagePlan.CRITERIA.every(({id})=>{
      const badge=document.querySelector('[data-stage-plan-attainment="'+id+'"]');
      return badge?.textContent===(metrics[id].pct==null?'—':metrics[id].pct+'% of target');
    });`), 'all priority badges match the final plan');
  assert.deepEqual(await page.eval('return __saves()'),[], 'automatic weight comparisons are local');
  await page.eval('document.querySelector("#suggestion-mode-reset").click();');

  // Related-team grid (suggestion-team-grid.js): the selected team's boxes become one row per team sharing a story,
  // stages 01–08 and Total, each team counted with all its basket stories and its own time and stage fields.
  assert.deepEqual(await page.eval('return PIPlannerSuggestionGrid.teams().map(t=>t.label)'),['Java','.NET','team-Gateway','team-Analysts','team-QA'],
   'selected team first, then Development, Analysis and Test teams');
  assert.deepEqual(await page.eval(`const g=document.querySelector('.suggestion-team-grid');
   return {grid:!!g,boxes:!!document.querySelector('.capacity-sidebar .capacity-mini-bars'),rows:g?.querySelectorAll('tbody tr').length,
    cells:[...(g?.querySelectorAll('tbody tr')||[])].map(tr=>tr.querySelectorAll('td').length)}`),
   {grid:true,boxes:false,rows:5,cells:[9,9,9,9,9]},'the grid replaces the boxes: 8 stages and Total per team');
  for(const width of [1369,960,800,1500]){
   await page.size(width,781);
   assert.ok(await page.eval(`const panel=document.querySelector('.suggestion-team-grid .sg-scroll');
    const bounds=panel.getBoundingClientRect();
    const cells=[...panel.querySelectorAll('tbody td')];
    return bounds.width>0 && panel.scrollWidth<=panel.clientWidth && cells.length===45 && cells.every(td=>{
      const rect=td.getBoundingClientRect();
      return rect.width>0 && rect.left>=bounds.left-1 && rect.right<=bounds.right+1 && td.scrollWidth<=td.clientWidth
        && (bounds.width>590 || getComputedStyle(td,'::before').content===JSON.stringify(td.dataset.stage));
    });`), 'all team stages and totals fit the panel at '+width+'px');
  }
  await page.size(1500,950);
  const ownLoad=(t,stage,time)=>page.eval(`const plan=await stagePlanReady();await PIPlannerStagePlanAsync.idle();
   const records=data.stories.filter(s=>hasTeam(s,${JSON.stringify(t)})&&storyBasket(s)===basket&&!isCancelledStory(s));
   const want=PIPlannerStagePlanInput.stageLoad(plan.byKey,records,stages(),${JSON.stringify(stage)},s=>estimateHours(s,${JSON.stringify(time)})).planned;
   const row=PIPlannerSuggestionGrid.rows().find(r=>r.team===${JSON.stringify(t)});
   return {want,got:row.cells.map(c=>c.planned),total:row.total.planned,sum:want.reduce((a,b)=>a+b,0)};`);
  const qa=await ownLoad('QA','Test Stage','Test Time');
  assert.deepEqual(qa.got,qa.want,'a test team counts Test Time by Test Stage');
  assert.ok(qa.total>0&&qa.total===qa.sum,'its Total is the sum of its stages');
  const analysts=await ownLoad('Analysts','Analysis Stage','Analysis Time');
  assert.deepEqual(analysts.got,analysts.want,'an analysis team counts Analysis Time by Analysis Stage');
  const gateway=await ownLoad('Gateway','Dev Stage','Dev Time');
  assert.deepEqual(gateway.got,gateway.want,'a related development team counts Dev Time by Dev Stage');
  assert.ok(gateway.total>0);
  assert.equal(await page.eval('return PIPlannerSuggestionGrid.rows().every(r=>r.cells.length===8&&r.cells.every(c=>c.delta===null)&&r.total.delta===null)'),true,
   'no deltas while the priorities are the saved ones');
  // Unknown capacity: "—", an empty bar, no NaN, and a Total with no capacity.
  await page.eval(`window.__capacityEntry=capacityEntry;capacityEntry=(stage,t,tech)=>t==='Analysts'?{hours:null,status:'unknown'}:__capacityEntry(stage,t,tech);render();`);
  assert.deepEqual(await page.eval(`const tr=document.querySelector('.suggestion-team-grid tr[data-team="Analysts"]');
   return {total:PIPlannerSuggestionGrid.rows().find(r=>r.team==='Analysts').total.capacity,dash:[...tr.querySelectorAll('td')].every(td=>td.textContent.includes('—')),
    empty:[...tr.querySelectorAll('.capacity-mini-track>span')].every(s=>parseFloat(s.style.width)===0),bad:/NaN|Infinity/.test(document.querySelector('.suggestion-team-grid').textContent)}`),
   {total:null,dash:true,empty:true,bad:false});
  await page.eval('capacityEntry=window.__capacityEntry;render();');

  // Off and on again within 30 minutes reads nothing; Refresh from Jira always reads, one run at a time.
  const fetches=()=>page.eval("return window.__writes.filter(p=>p.startsWith('/api/jira/')).length");
  const before=await fetches();
  await page.eval(`document.querySelector('#suggestion-mode-toggle').click();${sleep(150)}document.querySelector('#suggestion-mode-toggle').click();${sleep(300)}`);
  assert.deepEqual([await fetches()-before,await page.eval('return PIPlannerSuggestionGrid.fetchState().status')],[0,'skipped'],'fetched in the last 30 minutes');
  await page.eval(`window.__runs=window.__writes.length;document.querySelector('#suggestion-fetch-refresh').click();document.querySelector('#suggestion-fetch-refresh').click();`);
  await page.waitFor('PIPlannerSuggestionGrid.fetchState().status==="done"',15000);
  assert.equal(await page.eval("return window.__writes.slice(window.__runs).filter(p=>p==='/api/jira/refresh-all-teams').length"),1,'a second click while it runs starts nothing');
  // A failed read keeps the grid and its data, says why, and Refresh tries again.
  await page.eval(`window.__realApi=api;api=async(p,...a)=>{if(p==='/api/jira/refresh-all-teams')throw Error('Jira is not reachable');return __realApi(p,...a);};
   window.__labels=JSON.stringify(PIPlannerSuggestionGrid.rows().map(r=>[r.label,r.total.planned]));document.querySelector('#suggestion-fetch-refresh').click();`);
  await page.waitFor('PIPlannerSuggestionGrid.fetchState().status==="failed"',8000);
  assert.deepEqual(await page.eval(`return {text:document.querySelector('.suggestion-team-grid .suggestion-fetch').textContent,
   same:JSON.stringify(PIPlannerSuggestionGrid.rows().map(r=>[r.label,r.total.planned]))===window.__labels}`),{text:'Jira is not reachable',same:true});
  await page.eval(`api=window.__realApi;document.querySelector('#suggestion-fetch-refresh').click();`);
  await page.waitFor('PIPlannerSuggestionGrid.fetchState().status==="done"',15000);
  // The basket changes while a run is reading: the old run says nothing on the new basket, which gets its own run.
  const slow=`window.__fastApi=api;api=async(p,...a)=>{if(p==='/api/jira/refresh-all-teams')await new Promise(r=>setTimeout(r,300));return __fastApi(p,...a);};`;
  await page.eval(`${slow}document.querySelector('#suggestion-fetch-refresh').click();chooseBasket('2604');`);
  await page.waitFor('PIPlannerSuggestionGrid.fetchState().basket==="2604"&&PIPlannerSuggestionGrid.fetchState().status==="done"',15000);
  assert.equal(await page.eval('return /2603/.test(document.querySelector(".suggestion-team-grid .suggestion-fetch").textContent+(document.querySelector("#notice")?.textContent||""))'),false);
  await page.eval(`api=window.__fastApi;chooseBasket('2603');`);
  await page.waitFor('PIPlannerSuggestionGrid.fetchState().basket==="2603"&&PIPlannerSuggestionGrid.fetchState().status!=="running"&&!!document.querySelector(".suggestion-team-grid")',15000);
  // Turning the mode off mid-run: the run ends quietly and no grid is left behind.
  await page.eval(`${slow}document.querySelector('#suggestion-fetch-refresh').click();document.querySelector('#suggestion-mode-toggle').click();${sleep(900)}`);
  assert.equal(await page.eval('return !document.querySelector(".suggestion-team-grid")&&!document.querySelector("#suggestion-sidebar")&&PIPlannerSuggestionGrid.fetchState().status!=="running"'),true);
  await page.eval(`api=window.__fastApi;document.querySelector('#suggestion-mode-toggle').click();${sleep(300)}`);
  await page.waitFor('PIPlannerSuggestionGrid.fetchState().status!=="running"',15000);
  // Total counts only the stages whose capacity is known (review fix).
  await page.eval(`window.__capacityEntry=capacityEntry;capacityEntry=(stage,t,tech)=>t==='QA'&&stage==='2603-03'?{hours:null,status:'unknown'}:__capacityEntry(stage,t,tech);render();`);
  assert.deepEqual(await page.eval(`const r=PIPlannerSuggestionGrid.rows().find(r=>r.team==='QA'),known=r.cells.filter(c=>c.capacity!=null);
   return {unknownHours:r.cells.find(c=>c.stage==='2603-03').planned>0,planned:r.total.planned===known.reduce((n,c)=>n+c.planned,0),capacity:r.total.capacity===known.reduce((n,c)=>n+c.capacity,0)}`),
   {unknownHours:true,planned:true,capacity:true},'Total leaves out the stage with unknown capacity');
  await page.eval('capacityEntry=window.__capacityEntry;render();');
  // Another team selected with the mode on: Framework is split into Java and .NET wherever it appears. The whole basket
  // was read and planned already, so nothing is read from Jira and the same plan is shown, not calculated again.
  await page.eval(`window.__planBefore=await stagePlanReady();window.__bodies=[];window.__bodyApi=api;api=async(p,...a)=>{if(p.startsWith('/api/jira/'))__bodies.push([p,a[0]?.team||'']);return __bodyApi(p,...a);};team='QA';render();${sleep(300)}`);
  assert.deepEqual(await page.eval('return PIPlannerSuggestionGrid.teams().map(t=>t.label)'),['team-QA','team-Framework Java','team-Framework .NET','team-Payments','team-Analysts']);
  assert.deepEqual(await page.eval('return __bodies'),[],'no Jira read for another team of the same basket');
  assert.equal(await page.eval('return stagePlanNow()===window.__planBefore'),true,'the basket\'s plan is reused for another team');
  assert.equal(await page.eval(`const plan=await stagePlanReady(),rec=data.stories.filter(s=>hasTeam(s,'Framework')&&storyBasket(s)===basket&&!isCancelledStory(s)&&storyTechnology(s)==='java');
   const want=PIPlannerStagePlanInput.stageLoad(plan.byKey,rec,stages(),'Dev Stage',s=>estimateHours(s,'Dev Time')).planned;
   const row=PIPlannerSuggestionGrid.rows().find(r=>r.team==='Framework'&&r.tech==='java');
   return JSON.stringify(row.cells.map(c=>c.planned))===JSON.stringify(want)&&row.cells[0].capacity===Number(capacityEntry('2603-01','Framework','java').hours)`),true,
   'a related Framework row counts Java stories against Java capacity');
  assert.match(await page.eval('return document.querySelector(".suggestion-team-grid .suggestion-fetch").textContent'),/^Fetched from Jira \d\d:\d\d/,'the basket\'s status shows for every team');
  await page.eval(`team='Framework';render();${sleep(300)}`);
  assert.deepEqual(await page.eval('return [__bodies.length,stagePlanNow()===window.__planBefore]'),[0,true],'back on Framework: nothing to read or calculate');
  await page.eval('api=window.__bodyApi;');
  // The mode no longer assumes blank stages: entered stages are kept (Rule 3) and come back unchanged.
  assert.equal(await page.eval('return stagePlanCache.assumeBlank'),false,'hints keep entered stages in the mode');
  assert.ok(await page.eval(`await stagePlanReady();const records=new Map(data.stories.map(s=>[key(s),s]));
   return stagePlanNow().result.stories.filter(r=>r.status==='Suggested').every(r=>r.kept.every(f=>(r.stages[f]||'')===(records.get(r.key)[f]||'')))
    &&stagePlanNow().result.stories.some(r=>r.status==='Suggested'&&r.kept.includes('Dev Stage'));`),'kept stages are the entered ones');
  assert.match(await page.eval('return document.querySelector(".panel.capacity").textContent'),/Suggested Development Capacity[\s\S]*Planned now \(h\)/);
  assert.equal(await page.eval('return !!document.querySelector("#suggestion-sidebar .slider-impact, #suggestion-sidebar .suggestion-sidebar-head p, .capacity-sidebar .capacity-scope")'),false);

  assert.equal(await page.eval('return document.querySelector("#suggestion-note").hidden'),true);
  assert.equal(await page.eval('return !!document.querySelector("#suggestion-sidebar td small, #suggestion-sidebar .stage-plan-caption:not(#suggestion-note)")'),false);

  // Moving the sliders recalculates after a short delay without rebuilding the sidebar.
  const mix=weight=>page.eval(`window.__aside=document.querySelector('#suggestion-sidebar');for(const s of __aside.querySelectorAll('[data-stage-plan-weight]')){s.value=(${weight})(s.dataset.stagePlanWeight);s.dispatchEvent(new Event('input',{bubbles:true}));}${sleep(400)}await PIPlannerStagePlanAsync.idle();
   return {same:window.__aside===document.querySelector('#suggestion-sidebar'),planned:[...document.querySelectorAll('.capacity-table tr')][2].textContent};`);
  // Every Dev story of this sandbox basket that can be planned has its Dev Stage entered, and an entered stage is never
  // changed (Rule 3): the sliders cannot move those hours. With the "Assume no stages are entered" what-if they can.
  const keptA=await mix("id=>id==='P06'?0:100"),keptB=await mix("id=>id==='P06'?100:0");
  assert.equal(keptA.planned,keptB.planned,'entered stages stay where they are, whatever the sliders say');
  await page.eval(`localStorage.setItem('sp-stage-plan-what-if-blank','on');`);
  const ignoring=await mix("id=>id==='P06'?0:100"),capacityOnly=await mix("id=>id==='P06'?100:0");
  // Unsaved priorities: each cell shows how far it moved against the plan with the saved ones.
  assert.deepEqual(await page.eval(`const moved=PIPlannerSuggestionGrid.rows().flatMap(r=>r.cells).filter(c=>c.delta!==null&&c.delta!==0);
   const marks=[...document.querySelectorAll('.suggestion-team-grid .suggestion-delta')].map(e=>e.textContent);
   return {moved:moved.length>0,marks:marks.length>0&&marks.every(t=>/^[+−]\\d+h$/.test(t))};`),{moved:true,marks:true},'deltas against the saved priorities');
  await page.eval(`localStorage.removeItem('sp-stage-plan-what-if-blank');`);
  // The sidebar's "Assume no stages are entered" checkbox is the same browser switch as Settings › Stage suggestions.
  assert.equal(await page.eval('return document.querySelector("#suggestion-sidebar #suggestion-assume-blank").checked'),false,'off by default');
  await page.eval(`document.querySelector('#suggestion-assume-blank').click();${sleep(300)}`);
  assert.equal(await page.eval('return localStorage.getItem("sp-stage-plan-what-if-blank")'),'on','the checkbox turns the what-if on');
  assert.equal(await page.eval('stagePlanNow();return stagePlanCache.assumeBlank'),true,'hints recalculate with blank stages');
  assert.equal(await page.eval('return window.__aside===document.querySelector("#suggestion-sidebar")'),true,'the checkbox does not rebuild the sidebar');
  await page.eval(`document.querySelector('#suggestion-assume-blank').click();${sleep(300)}`);
  assert.equal(await page.eval('return localStorage.getItem("sp-stage-plan-what-if-blank")'),'off');
  assert.equal(await page.eval('stagePlanNow();return stagePlanCache.assumeBlank'),false,'entered stages are kept again');
  assert.deepEqual(await page.eval('return __saves()'),[],'the what-if saves nothing');
  assert.equal(keptA.same&&keptB.same&&ignoring.same&&capacityOnly.same,true,'the sidebar node survives the redraws');
  assert.notEqual(ignoring.planned,capacityOnly.planned,'in the what-if the suggested hours follow the sliders');
  assert.deepEqual(await page.eval('return stagePlanDraft.criteria.P02'),{enabled:false,weight:0});
  assert.equal(await page.eval('return PIPlannerSuggestionMode.unsaved()'),true);
  assert.equal(await page.eval('return document.querySelector("#suggestion-note").hidden'),false);
  assert.deepEqual(await page.eval('return __saves()'),[],'no write route while experimenting: only the Jira reads of the fetch');
  // The plan is calculated in a worker (stage-plan-async.js): alternatives are asked for on demand, and a newer request
  // on a channel replaces an unfinished one.
  // With the what-if on, Dev Stages are planned, so there are alternatives to compare with the page's own engine.
  assert.deepEqual(await page.eval(`localStorage.setItem('sp-stage-plan-what-if-blank','on');stagePlanCache=null;
   const p=await stagePlanReady(),direct=stagePlan(PIPlannerSuggestionMode.settings(),true);
   const keys=direct.stories.filter(s=>s.status==='Suggested'&&!stagePlanDevKept(s)).map(s=>s.key),alt=p.result.alternatives(keys[0]);
   let alternatives=keys.length>0;for(const k of keys)alternatives&&=JSON.stringify(await p.result.alternatives(k))===JSON.stringify(direct.alternatives(k));
   const a=stagePlanRequest(undefined,false,undefined,{channel:'test'}),b=stagePlanRequest(undefined,false,undefined,{channel:'test'});
   const out={worker:PIPlannerStagePlanAsync.usesWorker(),promise:alt instanceof Promise,same:JSON.stringify(p.result)===JSON.stringify(direct),alternatives,
    superseded:await a.then(()=>false,e=>!!e.superseded),newest:(await b).stories.length===p.result.stories.length};
   localStorage.removeItem('sp-stage-plan-what-if-blank');stagePlanCache=null;render();await stagePlanReady();return out;`),
   {worker:true,promise:true,same:true,alternatives:true,superseded:true,newest:true},'worker plan identical to the page engine, alternatives on demand, stale request replaced');
  await page.eval(`await stagePlanWhy((await stagePlanReady()).result.stories.find(s=>s.status==='Suggested').key);`);
  assert.match(await page.eval('return document.querySelector(".stage-plan-dialog").textContent'),/Based on unsaved priorities from Suggestion mode/);
  await page.eval('document.querySelector(".stage-plan-dialog").close();');
  require("node:fs").mkdirSync(path.join(__dirname, "../artifacts"), { recursive: true });
  await page.screenshot(path.join(__dirname,'../artifacts/planning-suggestion-mode.png'));

  // Unsaved values are the same draft Settings shows; Reset returns to the saved values.
  await page.eval(`openSettings('suggestions');${sleep(200)}`);
  assert.equal(await page.eval('return document.querySelector("#stage-plan-weight-P02").value'),'0','Settings shows the unsaved sliders');
  assert.ok(await page.eval('return !document.querySelector("#suggestion-sidebar")'),'leaving Planning removes the sidebar');
  await page.eval(`view='Planning';render();${sleep(200)}document.querySelector('#suggestion-mode-reset').click();${sleep(300)}`);
  assert.equal(await page.eval('return stagePlanDraft'),null);
  assert.equal(await page.eval('return document.querySelector("#suggestion-weight-P02").value'),'100');

  // Save for everyone uses the shared settings route only.
  await page.eval(`const s=document.querySelector('#suggestion-weight-P03');s.value='40';s.dispatchEvent(new Event('input',{bubbles:true}));${sleep(300)}
   document.querySelector('#suggestion-mode-save').click();${sleep(600)}`);
  assert.deepEqual(await page.eval('return __saves()'),['/api/stage-plan-settings']);
  assert.equal(await page.eval('return data.stagePlanSettings.settings.criteria.P03.weight'),40);
  assert.equal(await page.eval('return stagePlanDraft'),null);

  // Review fix: the lightbulb can't silently switch hints off while the mode forces them on.
  await page.eval(`try{localStorage.removeItem('sp-stage-suggestions');}catch{}document.querySelector('#stage-plan-toggle')?.click();${sleep(200)}`);
  assert.equal(await page.eval('return localStorage.getItem("sp-stage-suggestions")'),null,'lightbulb click in the mode stores nothing');
  assert.equal(await page.eval('return document.querySelector("#stage-plan-toggle").disabled'),true,'lightbulb is disabled in the mode');
  // Review fix: settings saved elsewhere (a workspace refresh) rebuild the sidebar when there is no draft.
  await page.eval(`const next=structuredClone(data.stagePlanSettings);next.settings.criteria.P02={enabled:true,weight:10};data={...data,stagePlanSettings:next};render();${sleep(200)}`);
  assert.equal(await page.eval('return document.querySelector("#suggestion-weight-P02").value'),'10','sliders show newly loaded saved settings');

  // Off: Planning is as before. Not the admin (PIPlannerAccess.suggestions false): no button and no sidebar, even with
  // Manage access and the switch remembered on.
  await page.eval(`document.querySelector('#suggestion-mode-toggle').click();${sleep(200)}`);
  assert.equal(await page.eval('return document.querySelector(".panel.capacity").outerHTML===window.__chartBefore'),true,'mode off restores the chart');
  assert.equal(await page.eval('return !document.querySelector(".suggestion-team-grid")&&!!document.querySelector(".capacity-sidebar .capacity-mini-bars")'),true,'mode off brings the boxes back');
  await page.eval(`localStorage.setItem('sp-planning-suggestion-mode','on');window.__suggestions=Object.getOwnPropertyDescriptor(PIPlannerAccess,'suggestions');Object.defineProperty(PIPlannerAccess,'suggestions',{get:()=>false,configurable:true});render();${sleep(200)}`);
  assert.ok(await page.eval('return PIPlannerAccess.can("manage_access")&&!document.querySelector("#suggestion-mode-toggle")&&!document.querySelector("#suggestion-sidebar")&&!PIPlannerSuggestionMode.on()'),'hidden for everyone but the admin, even with Manage access');
  assert.equal(await page.eval('return document.querySelector(".panel.capacity").outerHTML===window.__chartBefore'),true,'non-admins see the usual chart');
  assert.equal(await page.eval('const n=window.__writes.length;await PIPlannerSuggestionGrid.ensureFresh({force:true});return window.__writes.length-n'),0,'no Jira fetch for anyone but the admin');
  await page.eval(`Object.defineProperty(PIPlannerAccess,'suggestions',window.__suggestions);localStorage.removeItem('sp-planning-suggestion-mode');`);
  assert.deepEqual(page.errors,[]);
  console.log('PASS: admin-only toggle, basket-wide capacity and priority sliders, entered stages kept, suggested chart and strip with Planned now, live sliders without rebuilding the sidebar, shared draft with Settings, reset, save through the settings route only, off and non-admin unchanged; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
