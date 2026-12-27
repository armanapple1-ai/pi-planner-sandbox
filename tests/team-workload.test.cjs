const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const web=path.join(__dirname,'../app/web'),app=fs.readFileSync(path.join(web,'app.js'),'utf8');
const records=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/team-workload.json'),'utf8'));
const ctx=vm.createContext({});
vm.runInContext(`let team='Dev-X',basket='2603',technology='',selected='',data={stories:[],teamGroups:{'Dev-X':'Development','Test-X':'Test','Analysis-X':'Analysis'}};
const hasTeam=(s,t)=>s.Team===t||s.Teams?.includes(t),storyBasket=s=>s.Basket,isCancelledStory=s=>s.Status==='Cancelled';
const resourceSnapshot=()=>({people:[{id:'p1',name:'Alex'},{id:'p2',name:'Sam'}]}),autoCapacity=()=>true,personBudget=()=>10;
const capacityHours=()=>10,capacityEntry=()=>({hours:10,status:'known'}),capacityOverClass=(used,budget)=>used>budget?'is-over':'';
const hiddenSidebarStage=()=>false,sidebarStages=()=>stages();`,ctx);
vm.runInContext(fs.readFileSync(path.join(web,'planner-core.js'),'utf8'),ctx);
vm.runInContext(app.match(/^const stages=.*$/m)[0],ctx);
vm.runInContext(fs.readFileSync(path.join(web,'people.js'),'utf8')+fs.readFileSync(path.join(web,'basket-total.js'),'utf8'),ctx);
vm.runInContext(app.slice(app.indexOf('function capacityStories('),app.indexOf('\nfunction technologyControls(')),ctx);
vm.runInContext(app.slice(app.indexOf('function capacitySidebar('),app.indexOf('\nfunction capacity(full,')),ctx);
vm.runInContext(`data.stories=${JSON.stringify(records)}.map(s=>({Summary:s['Issue Key'],Team:'Dev-X',Teams:['Dev-X','Test-X','Analysis-X'],Basket:'2603',...s}));`,ctx);
const run=source=>JSON.parse(JSON.stringify(vm.runInContext(source,ctx)));
for(const [kind,time,stage,hours,missing,perStage,perPerson] of [
 ['Dev-X','Dev Time','Dev Stage',154,0,[110,40,0],[114,40]],
 ['Test-X','Test Time','Test Stage',19,1,[5,12,0],[19,12]],
 ['Analysis-X','Analysis Time','Analysis Stage',21,1,[0,0,10],[14,7]]
]){
 vm.runInContext(`team=${JSON.stringify(kind)}`,ctx);
 assert.equal(run('workloadFields().time'),time);assert.equal(run('workloadFields().stage'),stage);
 assert.equal(run('workloadHours(teamStories())'),hours);assert.equal(run('workloadMissing(teamStories())'),missing);
 assert.deepEqual(run('[planned(0),planned(1),planned(2)]'),perStage,'use matching activity stage rather than Dev Stage');
 assert.deepEqual(run('peopleWorkload().map(p=>workloadHours(p.rows))'),perPerson,'test subtasks deduplicate within each person, while each confirmed tester gets full Test Time');
 assert.equal(run('basketTotals().workHours'),hours);assert.equal(run('basketTotals().missing'),missing);
 assert.match(run('peopleSidebar()'),new RegExp('People · '+time));
 assert.match(run('basketTotalBar()'),new RegExp('hours of '+time+' against'));
 assert.ok(!run('peopleWorkload().some(p=>p.rows.some(s=>s.Status==="Cancelled"))'));
}
for(const [value,expected] of [['',null],['  ',null],[null,null],['bad',null],['Infinity',null],[-2,null],[0,0],['0',0],[' 2.5 ',2.5]]){
 ctx.value=value;assert.equal(vm.runInContext('estimateHours({"Test Time":value},"Test Time")',ctx),expected);
}
vm.runInContext('team="Test-X";data.stories[0]["Test Time"]="bad"',ctx);
assert.equal(run('workloadHours(teamStories())'),7,'invalid Test Time must not use the 100h Dev estimate');
assert.equal(run('workloadMissing(teamStories())'),2);
assert.equal(run('teamWorkloadFields("Functional Test").time'),'Test Time');
assert.equal(run('teamWorkloadFields(undefined).time'),'Dev Time','legacy unknown kinds retain Development defaults');
vm.runInContext(`const selectedPlanningTeams=()=>['Dev-X','Test-X','Analysis-X'];
const planningScopeStories=()=>data.stories.filter(s=>selectedPlanningTeams().some(t=>hasTeam(s,t)));
const window={},document={addEventListener(){}};`,ctx);
assert.deepEqual(run("selectedPlanningTeams().map(t=>[t,planned(0,t),planned(1,t),planned(2,t)])"),
 [['Dev-X',110,40,0],['Test-X',5,0,0],['Analysis-X',0,0,10]],'other teams use their own activity and estimate');
for(const name of ['Dev-X','Test-X','Analysis-X'])assert.match(run('planningPeopleSidebar()'),new RegExp(`team-${name}`));
vm.runInContext(fs.readFileSync(path.join(web,'suggestion-team-grid.js'),'utf8'),ctx);
assert.deepEqual(run('window.PIPlannerSuggestionGrid.teams().map(r=>r.team)'),['Dev-X','Test-X','Analysis-X']);
console.log('PASS: Development/Test/Analysis workload fields and stages, capacity/basket/People totals, missing/zero/invalid estimates, unplanned work, cancelled rows and per-person test-subtask deduplication.');
