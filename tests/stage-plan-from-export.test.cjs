// tools/stage-plan-export/plan_from_export.cjs: the exported Jira file becomes the engine's input.
// Run: node tests/stage-plan-from-export.test.cjs
const assert=require('node:assert/strict');
const F=require('../tools/stage-plan-export/plan_from_export.cjs');

const CATALOG=[{'Related Teams':'team-CoreUI',Type:'Dev'},{'Related Teams':'TEAM-Framework',Type:'Dev'},{'Related Teams':'team-A-Core',Type:'Analysis'},
 {'Related Teams':'team-CoreTest',Type:'Functional Test'}];
const SCHEDULE=[8,10,10,10,9,9,null,null].map(workingDays=>({workingDays}));
const story=(key,extra={})=>({key,inBasket:true,issueType:'Story',status:'Open',relatedTeams:['team-CoreUI','team-A-Core','team-CoreTest'],
 basket:'2603 (CMDB-1001)',labels:[],devTime:10,testTime:4,analysisTime:null,uxTime:null,uxRequirement:null,analysisLevel:'No Need',parent:null,links:[],...extra});
const link=(key,relation)=>({key,relation,typeId:'1',type:'Dependency',direction:'outward',words:'depends on'});
const exported={format:'pi-planner-stage-plan-input/1',basketLabel:'2603 (CMDB-1001)',includesStages:false,
 stories:[story('S-1',{links:[link('S-2','predecessor'),link('X-9','predecessor'),link('R-7','relates')],parent:'CH-1'}),
  story('S-2',{links:[link('S-1','successor')],analysisLevel:'Use Case',analysisTime:6}),
  story('S-3',{relatedTeams:['TEAM-Framework'],labels:['java'],status:'Ready to Test'}),
  story('S-4',{relatedTeams:['team-Unknown Team']}),
  story('X-9',{inBasket:false,basket:'2602 (CMDB-1)',links:[link('S-1','successor')],devTime:30})],
 parents:[{key:'CH-1',issueType:'Change',backlogRank:3}],
 teams:[{key:'T-1',relatedTeams:['team-CoreUI'],tsrCapacity:560},{key:'T-2',relatedTeams:['team-Framework'],tsrCapacity:700}],warnings:[]};

const w=F.fromExport(exported,{catalog:CATALOG,schedule:SCHEDULE});
const rec=k=>[...w.stories,...w.dependencies].find(s=>s['Issue Key']===k);
// Records the planner reads
assert.equal(w.basket,'2603');
assert.deepEqual(w.stageList,['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06','2603-07','2603-08']);
assert.deepEqual(w.stories.map(s=>s['Issue Key']),['S-1','S-2','S-3','S-4']);
assert.deepEqual(w.dependencies.map(s=>s['Issue Key']),['X-9'],'linked stories outside the basket are read, not planned');
assert.deepEqual([rec('S-1').Team,rec('S-1').Teams],['CoreUI',['CoreUI','A-Core','CoreTest']],'the development team owns it; analysis and test teams are related');
assert.equal(rec('S-1').Predecessor,'S-2 X-9');
assert.equal(rec('S-2').Successor,'S-1');
assert.equal(rec('S-1')['Change BacklogRank'],3);
assert.equal(rec('S-2')['Change BacklogRank'],null);
assert.deepEqual([rec('S-1')['Dev Time'],rec('S-1')['Analysis Time'],rec('S-2')['Analysis Level']],[10,null,'Use Case']);
assert.equal(rec('S-3').Labels.join(),'java');
assert.equal(w.teamGroups.CoreTest,'Test');assert.equal(w.teamGroups['A-Core'],'Analysis');assert.equal(w.teamGroups.CoreUI,'Development');
assert.deepEqual(w.notes.unknownTeams,['Unknown Team'],'a team the catalog does not know is reported');
assert.equal(rec('S-4').Team,'Unknown Team','and is treated as a development team');
// Capacity: TSRCapacity × stage working days / 56, Framework split 5/7 Java, 2/7 .NET; no days, no capacity.
assert.equal(w.capacity('CoreUI',undefined,'2603-02'),100);
assert.equal(w.capacity('CoreUI',undefined,'2603-01'),80);
assert.equal(w.capacity('Framework','java','2603-02'),700*5/7*10/56);
assert.equal(w.capacity('Framework','dotnet','2603-02'),700*2/7*10/56);
assert.equal(w.capacity('CoreUI',undefined,'2603-07'),null);
assert.equal(w.capacity('CoreTest',undefined,'2603-02'),null,'a team without a Team issue has no capacity');
const withTestTeam=F.fromExport({...exported,teams:[...exported.teams,{relatedTeams:['team-CoreTest'],tsrCapacity:570}]},{catalog:CATALOG,schedule:SCHEDULE});
assert.equal(withTestTeam.capacity('CoreTest',undefined,'2603-01'),0);
assert.equal(withTestTeam.capacity('CoreTest',undefined,'2603-07'),90);

// End to end: the engine plans it, the order holds, the Ready to Test story gets only a Test Stage.
const r=F.run(exported,{catalog:CATALOG,schedule:SCHEDULE});
const by=new Map(r.result.stories.map(s=>[s.key,s]));
assert.equal(r.recheck,0,'an independent re-check finds no broken rule');
assert.deepEqual([by.get('S-3').status,by.get('S-3').testOnly,by.get('S-3').stages['Dev Stage'],by.get('S-3').stages['Test Stage']],['Suggested',true,null,'2603-02']);
assert.ok(by.get('S-2').stages['Dev Stage']<=by.get('S-1').stages['Dev Stage'],'the predecessor is not after its successor');
assert.equal(by.get('S-2').impact.hours,10,'S-1 waits for S-2');
assert.deepEqual(by.get('S-1').ignored,[{key:'X-9',relation:'predecessor',basket:'2602'}],'a predecessor in another basket is not considered, only listed');
assert.equal(by.has('X-9'),false,'and gets no suggestion');
assert.deepEqual(by.get('S-1').execution.unresolved.map(u=>u.key),['S-2'],'only its predecessor in the basket blocks it');
assert.ok(by.get('S-1').score.rows.find(x=>x.id==='P06').applicable,'CoreUI has capacity');
// The per-story table
const rows=F.table(r);
assert.deepEqual(Object.keys(rows[0]).slice(0,4),['Key','Status','Team','Result']);
assert.equal(rows.find(x=>x.Key==='S-1').Predecessors,'S-2 X-9');
assert.ok(!JSON.stringify(rows).includes('Summary'));
console.log('stage-plan-from-export tests passed');
