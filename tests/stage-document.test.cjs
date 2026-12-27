const assert=require('node:assert/strict');
const E=require('../app/web/stage-plan-engine.js'),I=require('../app/web/stage-plan-input.js');
const R=require('../app/web/stage-plan-rules.js');
const list=Array.from({length:7},(_,i)=>'2603-0'+(i+1));
const s=(k,extra={})=>({'Issue Key':k,Status:'Open','Analysis Level':'No Need','Dev Time':8,'Test Time':4,...extra});
const input=(stories,extra={})=>({stories,stageList:list,ranges:{dev:{first:list[0],last:list[5]},test:{first:list[1],last:list[6]}},...extra});
const run=(stories,extra={})=>E.plan(input(stories,extra));

const withUX=s('UX-1',{'Analysis Level':'Use Case','Analysis Time':4,'UI UX Requirement':'Required','UI UX Time':4});
const fixed=(extra)=>({...withUX,'Dev Stage':list[3],...extra});
const ordered=stages=>{
 assert.ok(stages['Analysis Stage']<=stages['UX Stage']);
 assert.ok(stages['UX Stage']<stages['Dev Stage']);
 assert.ok(stages['Dev Stage']<=stages['Test Stage']);
};
// Capacity favors Analysis 03 and UX 01 independently. Search must choose the best ordered pair instead.
const capacity={pool:(_story,id)=>id==='analysis'||id==='ux'?id:null,
 capacity:(_pool,id,stage)=>stage===(id==='analysis'?list[2]:list[0])?100:10};
for(const search of [{},{exhaustiveLimit:0},{exhaustiveLimit:0,exact:1}]){
 const plan=run([fixed({})],{...capacity,profile:{search}});
 const stages=plan.stories[0].stages;
 ordered(stages);
 assert.equal(stages['Analysis Stage'],list[0]);
 assert.equal(stages['UX Stage'],list[0]);
 assert.equal(plan.validation.rounds,1,'ordering is enforced during search');
}
const flexible=run([withUX],capacity);
for(const option of flexible.alternatives('UX-1').options.filter(option=>option.allowed))ordered(option.stages);
assert.equal(run([fixed({'Analysis Stage':list[2]})]).stories[0].stages['UX Stage'],list[2]);
assert.equal(run([fixed({'UX Stage':list[0]})],capacity).stories[0].stages['Analysis Stage'],list[0]);
for(const Status of ['Open','Ready to Implement','Ready to Test','Ready to Demo']){
 const story=fixed({Status,'Analysis Stage':list[2],'UX Stage':list[0]});
 const result=run([story]).stories[0];
 assert.equal(result.status,'No Valid Stage');
 assert.ok(result.reasons.some(reason=>reason.rule==='R07'&&reason.text.includes('UX Stage')));
}
const historical=fixed({Status:'Ready to Test','Dev Stage':'2602-06','Analysis Stage':'2602-03','UX Stage':'2602-04'});
assert.equal(run([historical]).stories[0].status,'Suggested');
assert.equal(run([{...historical,'UX Stage':'2602-02'}]).stories[0].status,'No Valid Stage');
const noDev=fixed({Status:'Ready to Test','Dev Stage':null,'Analysis Stage':list[2]});
const lateUX={pool:(_story,id)=>id==='ux'||id==='test'?id:null,
 capacity:(_pool,id,stage)=>stage===(id==='ux'?list[4]:list[2])?100:10};
for(const search of [{},{exhaustiveLimit:0}]){
 const {stages}=run([noDev],{...lateUX,profile:{search}}).stories[0];
 assert.ok(list[2]<=stages['UX Stage']&&stages['UX Stage']<=stages['Test Stage']);
}
const reversed={'Analysis Stage':list[2],'UX Stage':list[0],'Dev Stage':list[3],'Test Stage':list[3]};
assert.equal(R.validate(R.context(input([fixed({})])),new Map([['UX-1',reversed]])).violations[0].rule,'R07');
const testBeforeUX={...reversed,'UX Stage':list[3],'Dev Stage':null,'Test Stage':list[2]};
assert.ok(R.validate(R.context(input([noDev])),new Map([['UX-1',testBeforeUX]])).violations.some(v=>v.rule==='R08'));

for(const level of ['User Story','Grooming','Use Case'])for(const requirement of ['No Need','Required',null]){
 const story={...withUX,'Analysis Level':level,'UI UX Requirement':requirement,'Analysis Stage':list[1],'Dev Stage':list[1]};
 const result=run([story]).stories[0];
 const shareDev=level!=='Use Case'&&requirement==='No Need';
 assert.equal(result.status,shareDev?'Suggested':'No Valid Stage');
 if(shareDev)assert.equal(result.stages['Analysis Stage'],result.stages['Dev Stage']);
}
const linked=run([s('A',{'Dev Stage':list[1]}),s('B',{Predecessor:'A','Dev Stage':list[1]})]);
assert.equal(linked.suggested,2,'a predecessor and successor may still share Dev Stage');

// Optional work needs no estimate, but a Jira-entered stage still anchors the plan.
const enteredOptional=s('FIX-1',{'Analysis Stage':'2602-07','UX Stage':list[2],'UI UX Requirement':'No Need'});
for(const search of [{},{exhaustiveLimit:0}]){
 const plan=run([enteredOptional],{profile:{search}});
 assert.deepEqual(plan.stories[0].kept,['Analysis Stage','UX Stage']);
 assert.deepEqual(plan.stories[0].stages,{'Analysis Stage':'2602-07','UX Stage':list[2],'Dev Stage':list[3],'Test Stage':list[3]});
 const alternatives=plan.alternatives('FIX-1').options;
 assert.equal(alternatives.find(option=>option.stage===list[2]).allowed,false);
 for(const {stages} of alternatives.filter(option=>option.allowed)){
  assert.equal(stages['Analysis Stage'],'2602-07');
  assert.equal(stages['UX Stage'],list[2]);
 }
}
const lateOptional={...enteredOptional,Status:'Ready to Test','Dev Stage':list[2]};
assert.equal(run([lateOptional]).stories[0].status,'No Valid Stage','fixed UX conflicts with fixed Dev');
const allFixed={...lateOptional,'Dev Stage':list[3],'Test Stage':list[3]};
const allFixedResult=run([allFixed]).stories[0];
assert.equal(allFixedResult.status,'Suggested');
for(const field of allFixedResult.kept){
 const proposed={...allFixedResult.stages,[field]:null};
 const {violations}=R.validate(R.context(input([allFixed])),new Map([['FIX-1',proposed]]));
 assert.ok(violations.some(v=>v.rule==='R06'&&v.activity===R.ACTIVITIES.find(a=>a.stage===field).id));
}
const draft={...enteredOptional,'Analysis Stage':list[5],'UX Stage':list[5],
 'Jira Values':{'Analysis Stage':null,'UX Stage':list[2]}};
const plannedDraft=E.plan(I.build({stories:[draft],basket:'2603',basketOf:()=> '2603',stageList:list,capacity:()=>null})).stories[0];
assert.equal(plannedDraft.stages['Analysis Stage'],null,'the optional stage is blank in Jira');
assert.equal(plannedDraft.stages['UX Stage'],list[2],'keep Jira’s stage under the private draft');
assert.equal(draft['UX Stage'],list[5]);

for(const f of ['Dev Time','Test Time','Analysis Time']){
 const stories=[s('A',{'Analysis Level':'Use Case','Analysis Time':1,[f]:null}),s('B',{Predecessor:'A'})];
 const [a,b]=run(stories).stories;
 assert.equal(a.status,'No Valid Stage');assert.equal(b.status,'Suggested');
}
assert.equal(run([s('A',{'Dev Time':0,'Test Time':0})]).suggested,1);
for(const Status of ['In Progress','Reopen','Ready to Test','Ready to Demo']){
 const story=s('A',{Status,'UI UX Requirement':'Required','Analysis Level':'Use Case','Analysis Time':2,'Dev Stage':list[3]});
 const a=run([story]).stories[0];assert.equal(a.status,'Suggested');assert.ok(a.stages['UX Stage']<list[3] && a.stages['UX Stage']);
 if(Status==='Reopen'||Status==='In Progress')assert.ok(a.stages['Analysis Stage']);
 else assert.equal(a.stages['Analysis Stage'],null);
}
assert.equal(run([s('A',{Status:'Ready to Test','Dev Time':null})]).suggested,0);
for(const stories of [[s('A',{Predecessor:'A'}),s('B')],[s('A',{Predecessor:'B'}),s('B',{Predecessor:'A'}),s('C')]]){
 const plan=run(stories);assert.equal(plan.suggested,0);assert.ok(plan.stories.every(x=>x.reasons.some(r=>r.cycle)));
}
assert.ok(I.check({...I.settings(null),testFirstStage:1}));
assert.throws(()=>run([s('A')],{ranges:{dev:{first:list[0],last:list[5]},test:{first:list[0],last:list[6]}}}),/02/);
const stories=[s('A',{'Dev Time':1,'Test Time':1}),s('B',{'Dev Time':20,'Test Time':10})];
const p=run(stories);assert.ok(p.stories[1].priority.dev>p.stories[0].priority.dev);
assert.equal(p.stories[1].priority.test,0);
for(let n=0;n<12;n++){
 const sample=[s('A',{'Dev Time':n+1}),s('B',{'Dev Time':14-n}),s('C',{Predecessor:'A'})];
 const common={pool:(s,id)=>id==='dev'?'dev':null,capacity:()=>16};
 const baseline=run(sample,common);
 const exact=run(sample,{...common,profile:{search:{exact:1,exhaustiveLimit:0}}});
 assert.equal(exact.search.provenBest,true);assert.ok(Math.abs(exact.total-baseline.total)<1e-8);
}
const onlyCapacity={criteria:Object.fromEntries(['P01','P02','P03','P04','P05','P06','P07'].map(id=>[id,{enabled:id==='P06'}]))};
const balance=run([s('A'),s('B')],{profile:onlyCapacity,pool:(s,id)=>id==='dev'?'dev':null,capacity:()=>40});
assert.notEqual(balance.stories[0].stages['Dev Stage'],balance.stories[1].stages['Dev Stage']);
console.log('Stage rule, scoring, balance and exact-search regressions passed.');
