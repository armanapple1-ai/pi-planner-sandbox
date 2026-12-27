const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const records=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/team-workload.json'),'utf8'));
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1500,1000);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel")',25000);
  await page.eval(`
   const teams=['Payments','BPMS Process-Test','A-BPMS Process'];
   data.teams=[...new Set([...data.teams,...teams])];data.teamGroups={...data.teamGroups,Payments:'Development','BPMS Process-Test':'Test','A-BPMS Process':'Analysis'};
   data.stories=${JSON.stringify(records)}.map(s=>({Summary:s['Issue Key'],Team:'Payments',Teams:teams,Basket:'2603','Issue Type':'Story',Status:'Open',...s}));data.dependencies=[];
   data.capacities=teams.flatMap(t=>stages().map(sprint=>({team:t,basket:'2603',sprint,hours:10,status:'known'})));
   data.resources={'2603':{config:{enabled:false,devWorkDays:8,stageDays:Array(8).fill(1),resourceKeys:Object.fromEntries(teams.map(t=>[t,t]))},teams:Object.fromEntries(teams.map(t=>[t,{resourceKey:t,tsrCapacity:80,warnings:[],importedAt:'2026-11-07',people:[{id:'p1',name:'Alex',basketHours:40},{id:'p2',name:'Sam',basketHours:40}]}]))}};
   group='Stories';planningTeams=[];change=null;query='';frameworkSkillFilter='all';storyIndicatorFilter='all';sidebarView='capacity';capacityScope='basket';
   document.querySelector('#team').innerHTML=data.teams.map(t=>'<option>'+esc(t)+'</option>').join('');
  `);
  const cases=[
   ['Payments','Dev Time','Dev Stage',154,0,[110,40,0],[114,40]],
   ['BPMS Process-Test','Test Time','Test Stage',19,1,[5,12,0],[19,12]],
   ['A-BPMS Process','Analysis Time','Analysis Stage',21,1,[0,0,10],[14,7]]
  ];
  for(const [team,time,stage,total,missing,perStage,people] of cases){
   await page.eval(`const select=document.querySelector('header #team');select.value=${JSON.stringify(team)};select.dispatchEvent(new Event('change',{bubbles:true}));`);
   await page.waitFor(`team===${JSON.stringify(team)}&&document.querySelector('.planning-side .capacity-mini-track')`,25000);
   assert.deepEqual(await page.eval('return [planned(0),planned(1),planned(2)]'),perStage);
   assert.deepEqual(await page.eval('return {hours:basketTotals().workHours,missing:workloadMissing(teamStories())}'),{hours:total,missing});
   assert.match(await page.eval('return document.querySelector(".basket-total-track").getAttribute("aria-label")'),new RegExp(total+' hours of '+time));
   assert.match(await page.eval('return document.querySelector(".planning-side .capacity-mini-note").textContent'),new RegExp('Using '+time+' by '+stage));
   assert.equal(await page.eval(`return [...document.querySelectorAll('.capacity-table tbody tr')].some(r=>r.cells[0].textContent==='Planned ${time} (h)')`),true);
   assert.equal(await page.eval('return document.querySelectorAll(".story-panel thead th[data-col]").length'),8,'same shared hierarchy columns');
   await page.eval('document.querySelector("[data-capacity-scope=sprint]").click()');
   assert.equal(await page.eval('return basketTotals().workHours'),total,'Sprint mode scales capacity, never the workload estimate');
   assert.deepEqual(await page.eval('return [planned(0),planned(1),planned(2)]'),perStage);
   await page.eval('document.querySelector("[data-sidebar-view=people]").click()');
   assert.equal(await page.eval('return document.querySelector(".people-sidebar h2").textContent'),'People · '+time);
   assert.deepEqual(await page.eval('return peopleWorkload().map(p=>workloadHours(p.rows))'),people);
   if(time==='Analysis Time'){
    await page.eval('document.querySelector("[data-sidebar-view=capacity]").click();document.querySelector("[data-capacity-scope=basket]").click();PIPlannerHierarchyColumns.revealField("Analysis Time")');
    assert.equal(await page.eval('return !!document.querySelector(".story-panel th[data-extra-col=\\"Analysis Time\\"]")'),true);
    await page.screenshot(path.join(__dirname,'../artifacts/analysis-team-workload.png'));
   }else await page.eval('document.querySelector("[data-sidebar-view=capacity]").click();document.querySelector("[data-capacity-scope=basket]").click()');
  }
  assert.deepEqual(page.errors,[]);
  console.log('PASS: real rendered Development/Test/Analysis capacity, basket and People totals use matching time/stage fields; missing/zero/unplanned/cancelled work, tester allocation, Basket/Sprint modes, labels, unchanged hierarchy schema and optional Analysis Time; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
