// Hard constraints of stage suggestions, rules R01–R11 (app/web/stage-plan-rules.js).
// Run: node tests/stage-plan-rules.test.cjs
const assert=require('node:assert/strict');
const R=require('../app/web/stage-plan-rules.js');

const S=Array.from({length:8},(_,i)=>'2603-0'+(i+1));
const RANGES={dev:{first:'2603-01',last:'2603-06'},test:{first:'2603-02',last:'2603-07'}};
// A story with nothing optional: no analysis, no UX, 10 h Dev, 5 h Test and no stage yet.
const story=(key,extra={})=>({'Issue Key':key,Status:'Open','Analysis Level':'No Need','UI UX Requirement':null,'Dev Time':10,'Test Time':5,...extra});
const ctxOf=(stories,dependencies=[],extra={})=>R.context({stories,dependencies,stageList:S,ranges:RANGES,...extra});
const codes=indexes=>indexes.map(i=>S[i]);
const rules=reasons=>reasons.map(r=>r.rule);

// ---- Eligibility: R01–R05 ----
{ // R01: a Cancelled story gets no suggestion and does not exist for its dependents, even with a NULL time.
  const e=R.eligibility(ctxOf([story('A-1',{Status:'Cancelled','Dev Time':null}),story('A-2',{Predecessor:'A-1'}),story('A-3',{Status:' canceled '})]));
  assert.equal(e.get('A-1').status,'Cancelled');
  assert.deepEqual(rules(e.get('A-1').reasons),['R01']);
  assert.equal(e.get('A-2').status,'Eligible');
  assert.equal(e.get('A-3').status,'Cancelled','the one-l spelling, any case and outer spaces');
}
{ // R02: a time of zero is not NULL.
  const e=R.eligibility(ctxOf([story('B-1',{'Dev Time':0,'Test Time':0}),story('B-2',{'Analysis Level':'Use Case','Analysis Time':0,'UI UX Requirement':'Need','UI UX Time':'0'})]));
  assert.equal(e.get('B-1').status,'Eligible');
  assert.equal(e.get('B-2').status,'Eligible');
}
{ // R03 + R05: a NULL required time with no dependent stories is a yellow No Valid Stage.
  const e=R.eligibility(ctxOf([story('C-1',{'Dev Time':null}),story('C-2',{'Test Time':'  '}),story('C-3',{'Dev Time':'abc'})]));
  for(const k of ['C-1','C-2','C-3']){
    assert.equal(e.get(k).status,'No Valid Stage',k);
    assert.equal(e.get(k).severity,'yellow',k);
    assert.deepEqual(rules(e.get(k).reasons),['R03'],k);
  }
  assert.deepEqual(e.get('C-1').reasons[0].activities,['dev']);
  assert.deepEqual(e.get('C-2').reasons[0].activities,['test']);
}
{ // R03 + R05: with dependents it is red; dependents stay Eligible (blockedBy is not cascaded in eligibility).
  const e=R.eligibility(ctxOf([story('D-1',{'Test Time':null}),story('D-2',{Predecessor:'D-1'}),story('D-3',{Predecessor:'D-2'}),story('D-4')]));
  assert.equal(e.get('D-1').severity,'red');
  assert.equal(e.get('D-2').status,'Eligible');
  assert.equal(e.get('D-3').status,'Eligible');
  assert.equal(e.get('D-4').status,'Eligible');
}
{ // R03: the Successor field marks E-1 red; dependents remain Eligible unless missing their own required time.
  const e=R.eligibility(ctxOf([story('E-1',{'Dev Time':null,Successor:'E-2'}),story('E-2'),story('E-4',{Predecessor:'E-3'})],[story('E-3',{'Dev Time':null})]));
  assert.equal(e.get('E-1').severity,'red');
  assert.equal(e.get('E-2').status,'Eligible');
  assert.equal(e.get('E-4').status,'Eligible');
}
{ // R05: a Cancelled dependent does not make the error red.
  const e=R.eligibility(ctxOf([story('F-1',{'Dev Time':null}),story('F-2',{Status:'Cancelled',Predecessor:'F-1'})]));
  assert.equal(e.get('F-1').severity,'yellow');
}
{ // R04: Analysis Level No Need removes the Analysis requirement; any other level keeps it.
  const e=R.eligibility(ctxOf([story('G-1',{'Analysis Level':'No Need','Analysis Time':null}),story('G-2',{'Analysis Level':'Use Case','Analysis Time':null}),
    story('G-3',{'Analysis Level':'Grooming','Analysis Time':8}),story('G-4',{'Analysis Level':null,'Analysis Time':null})]));
  assert.equal(e.get('G-1').status,'Eligible');
  assert.equal(e.get('G-2').status,'No Valid Stage');
  assert.deepEqual(e.get('G-2').reasons[0].activities,['analysis']);
  assert.equal(e.get('G-3').status,'Eligible');
  assert.equal(e.get('G-4').status,'No Valid Stage','an empty Analysis Level is not No Need');
}
{ // UX exception: UI/UX Time is not required by missingTimes().
  const e=R.eligibility(ctxOf([story('H-1',{'UI UX Requirement':null,'UI UX Time':null}),story('H-2',{'UI UX Requirement':'no need','UI UX Time':null}),
    story('H-3',{'UI UX Requirement':'Need','UI UX Time':null}),story('H-4',{'UI UX Requirement':'Need','UI UX Time':6})]));
  assert.equal(e.get('H-1').status,'Eligible');
  assert.equal(e.get('H-2').status,'Eligible');
  assert.equal(e.get('H-3').status,'Eligible');
  assert.equal(e.get('H-4').status,'Eligible');
}

// ---- Finished stories: Closed keeps its stages; Ready to Test keeps all but Test (below) ----
{
  const e=R.eligibility(ctxOf([story('J-1',{Status:'Ready to Test','Dev Stage':'2603-02'}),story('J-2',{Status:' closed '}),story('J-3',{Status:'In Progress'})]));
  assert.deepEqual([e.get('J-1').status,e.get('J-1').testOnly],['Eligible',true],'Ready to Test is planned for Test only');
  assert.equal(e.get('J-2').status,'Finished','any case and outer spaces');
  assert.match(e.get('J-2').reasons[0].text,/closed/i);
  assert.equal(e.get('J-3').status,'Eligible');
  assert.equal(e.get('J-3').testOnly,false);
  // A missing time on a finished story blocks nothing: it has no stage left to plan.
  const m=R.eligibility(ctxOf([story('K-1',{Status:'Closed','Test Time':null,'Dev Stage':'2603-02'}),story('K-2',{Predecessor:'K-1'})],[story('K-0',{'Dev Time':null})]));
  assert.equal(m.get('K-1').status,'Finished');
  assert.equal(m.get('K-2').status,'Eligible');
  // Nor does a missing time behind a finished story: its dependents follow the finished story's own stage.
  const behind=R.eligibility(ctxOf([story('L-0',{'Dev Time':null,Successor:'L-1'}),story('L-1',{Status:'Closed','Dev Stage':'2603-02'}),story('L-2',{Predecessor:'L-1'})]));
  assert.equal(behind.get('L-2').status,'Eligible');
  assert.equal(behind.get('L-0').severity,'yellow','only finished stories depend on it, so nothing waits for it');
  // Its Dev Stage still limits its successors, and a Closed story is not planned.
  const p=R.prepare(ctxOf([story('M-0',{Status:'Closed','Dev Stage':'2603-04'}),story('M-2',{Predecessor:'M-0'})]));
  assert.deepEqual([...p.valid.keys()],['M-2']);
  assert.deepEqual(codes(p.valid.get('M-2').dev),['2603-04','2603-05','2603-06']);
  // The final check refuses a suggestion for a finished story.
  const c=ctxOf([story('N-1',{Status:'Closed'})]);
  assert.deepEqual(R.validate(c,new Map([['N-1',{'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-02','Test Stage':'2603-03'}]])).violations.map(v=>v.rule+' '+v.key),['finished N-1']);
}

// ---- Ready to Test: Analysis and Dev keep their stages; only the Test Stage (and optional UX) is planned ----
{ // Required times are still checked on Ready to Test; a missing Test Time stays yellow because nobody waits for testing.
  const e=R.eligibility(ctxOf([story('RT-1',{Status:'Ready to Test','Dev Time':null,'Analysis Level':'Use Case','Analysis Time':null}),
    story('RT-2',{Status:'ready to test','Test Time':null,Successor:'RT-3'}),story('RT-3',{Predecessor:'RT-2'})]));
  assert.deepEqual([e.get('RT-1').status,e.get('RT-1').reasons[0].activities],['No Valid Stage',['analysis','dev']]);
  assert.deepEqual([e.get('RT-2').status,e.get('RT-2').severity],['No Valid Stage','red'],'missing Test Time with a successor is flagged red by R05');
  assert.deepEqual(e.get('RT-2').reasons.map(r=>[r.rule,r.activities,r.text]),[['R03',['test'],'Test Time is missing.']]);
  assert.equal(e.get('RT-3').status,'Eligible','its Dev is done, so its dependents are not blocked');
}
{ // Test from the latest of the Test range start, its Dev Stage and its current Test Stage, to the CF stage.
  const rt=(key,extra)=>story(key,{Status:'Ready to Test',...extra});
  const stories=[rt('RS-1',{'Dev Stage':'2603-04','Test Stage':'2603-05'}),story('RS-2',{Predecessor:'RS-1'}),rt('RS-3',{'Dev Stage':null}),
    rt('RS-4',{'Dev Stage':'2602-08'}),rt('RS-5',{'Dev Stage':'2603-07'}),rt('RS-6',{'Dev Stage':'2604-01'}),rt('RS-7',{'Dev Stage':'2603-02','Test Stage':'2603-08'}),
    rt('RS-8',{'Dev Stage':'2603-02','Analysis Level':'Use Case','Analysis Time':4,'Analysis Stage':'2603-01',Predecessor:'RS-1'})];
  const c=ctxOf(stories),p=R.prepare(c);
  assert.deepEqual(p.valid.get('RS-1'),{dev:[3],testOnly:true,fixed:true},'Dev stays where it is');
  assert.deepEqual(R.options(c,stories[0],3),{analysis:null,ux:null,test:null},'its entered Test Stage is kept (Rule 3)');
  assert.deepEqual(R.options(c,stories[1],3),{analysis:null,ux:null,test:[3,4,5,6]});
  assert.deepEqual(codes(p.valid.get('RS-2').dev),['2603-04','2603-05','2603-06'],'its Dev Stage still bounds its successors');
  assert.deepEqual(codes(R.options(c,stories[2],null).test),['2603-02','2603-03','2603-04','2603-05','2603-06','2603-07'],'no Dev Stage: the Test range alone');
  assert.equal(p.valid.get('RS-4').dev[0],-1);
  assert.equal(R.options(c,stories[3],-1).test.length,6,'Dev finished in an earlier basket');
  assert.deepEqual(codes(R.options(c,stories[4],6).test),['2603-07'],'Dev outside the Dev range is not a reason to refuse Test');
  assert.deepEqual(rules(p.conflicts.get('RS-6')),['R08','R10']);
  assert.deepEqual(rules(p.conflicts.get('RS-7')),['R06','R10']);
  assert.deepEqual(p.valid.get('RS-8'),{dev:[1],testOnly:true,fixed:true},'a later predecessor or Analysis does not move a finished Dev');
  assert.ok(p.order.includes('RS-1')&&p.order.includes('RS-8'));
  assert.equal(p.notes.has('RS-3'),false);
  // The final check: only Test may change, inside the Test range, not before Dev or its current Test Stage.
  const broken=(c,o)=>R.validate(c,new Map(Object.entries(o))).violations.map(v=>v.rule+' '+v.key);
  const keep={'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-04'};
  assert.deepEqual(broken(c,{'RS-1':{...keep,'Test Stage':'2603-05'}}),[]);
  assert.deepEqual(broken(c,{'RS-8':{'Analysis Stage':'2603-01','UX Stage':null,'Dev Stage':'2603-02','Test Stage':'2603-02'}}),[],'Analysis and Dev as they are, even with a later predecessor');
  assert.deepEqual(broken(c,{'RS-1':{...keep,'Dev Stage':'2603-05','Test Stage':'2603-05'}}),['R06 RS-1']);
  assert.deepEqual(broken(c,{'RS-1':{...keep,'Test Stage':'2603-04'}}),['R06 RS-1']);
  assert.deepEqual(broken(c,{'RS-1':{...keep,'Test Stage':'2603-06'}}),['R06 RS-1'],'a later Test Stage is a change too');
  assert.deepEqual(broken(c,{'RS-1':{...keep,'Test Stage':'2603-08'}}),['R06 RS-1','R10 RS-1']);
  assert.deepEqual(broken(c,{'RS-5':{...keep,'Dev Stage':'2603-07','Test Stage':'2603-06'}}),['R08 RS-5']);
  const missing=ctxOf([story('RX-1',{Status:'Ready to Test','Test Time':null})]);
  assert.deepEqual(broken(missing,{'RX-1':{'Analysis Stage':null,'UX Stage':null,'Dev Stage':null,'Test Stage':'2603-03'}}),['R03 RX-1']);
}

// ---- Rule 9: status gates. Closed: nothing; Ready to Test and later: Test only; Ready to Implement and later: no Analysis ----
{
  const e=R.eligibility(ctxOf([story('W9-1',{Status:'Ready to Demo','Dev Stage':'2603-02','Dev Time':null}),
    story('W9-2',{Status:'Ready to Implement','Analysis Level':'Use Case','Analysis Time':null}),story('W9-3',{Status:' dev resolve ','Analysis Level':'Use Case','Analysis Time':null}),
    story('W9-4',{Status:'Ready to Design','Analysis Level':'Use Case','Analysis Time':null}),story('W9-0',{Status:'In Progress','Analysis Level':'Use Case','Analysis Time':null})]));
  assert.deepEqual([e.get('W9-1').status,e.get('W9-1').reasons[0].activities],['No Valid Stage',['dev']],'missing Dev Time is flagged even at Ready to Demo');
  assert.equal(e.get('W9-2').status,'No Valid Stage','missing Analysis Time is flagged by missingTimes()');
  assert.equal(e.get('W9-3').status,'No Valid Stage','Dev Resolve still checks missingTimes()');
  assert.equal(e.get('W9-4').status,'No Valid Stage','before Ready to Implement, Analysis is still suggested');
  assert.equal(e.get('W9-0').status,'No Valid Stage','In Progress still checks missingTimes()');
  assert.deepEqual(['Open','Ready to Implement','Ready to Test','Ready to Demo','Closed'].map(Status=>R.isFinished(story('x',{Status}))),[false,false,true,true,true]);
  assert.deepEqual(['analysis','ux','dev','test'].map(id=>R.kept(story('x',{Status:'Ready to Implement'}),id)),[true,false,false,false]);
  assert.deepEqual(['analysis','ux','dev','test'].map(id=>R.kept(story('x',{Status:'Ready to Demo'}),id)),[true,false,true,false]);
  // Ready to Implement: Analysis keeps its stage, Dev and Test are planned, and Dev still follows a kept Analysis Stage.
  const rti=story('W9-5',{Status:'Ready to Implement','Analysis Level':'Use Case','Analysis Time':4});
  const rtiAt=story('W9-6',{Status:'Ready to Implement','Analysis Level':'Use Case','Analysis Time':4,'Analysis Stage':'2603-03'});
  const c=ctxOf([rti,rtiAt]),p=R.prepare(c);
  assert.deepEqual(codes(p.valid.get('W9-5').dev),['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06'],'no Analysis to wait for');
  assert.deepEqual(R.options(c,rti,0),{analysis:null,ux:null,test:[1,2,3,4,5,6]});
  assert.deepEqual(codes(p.valid.get('W9-6').dev),['2603-04','2603-05','2603-06'],'its Analysis Stage still comes first');
  const st=(dev,test,extra={})=>({'Analysis Stage':null,'UX Stage':null,'Dev Stage':dev,'Test Stage':test,...extra});
  const broken=o=>R.validate(c,new Map(Object.entries(o))).violations.map(v=>v.rule+' '+v.key);
  assert.deepEqual(broken({'W9-5':st('2603-01','2603-02'),'W9-6':st('2603-04','2603-04',{'Analysis Stage':'2603-03'})}),[]);
  assert.deepEqual(broken({'W9-5':st('2603-02','2603-02',{'Analysis Stage':'2603-01'})}),['plan W9-5'],'no Analysis Stage is suggested at Ready to Implement');
  assert.deepEqual(broken({'W9-6':st('2603-03','2603-04',{'Analysis Stage':'2603-03'})}),['R07 W9-6']);
}

// ---- In Progress and Reopen are not gated by stage-plan-rules.js (outside WORKFLOW) ----
{
  const ip=story('IP-1',{Status:'In Progress'}),re=story('RE-1',{Status:'Reopen','Dev Stage':'2603-03','Test Stage':'2603-04'}),re2=story('RE-2',{Status:'Reopened'});
  const after=story('RE-3',{Predecessor:'RE-1'}),c=ctxOf([ip,re,re2,after]),e=R.eligibility(c),p=R.prepare(c);
  assert.deepEqual(['analysis','ux','dev','test'].map(id=>R.gated(ip,id)),[false,false,false,false]);
  assert.equal(R.isReopened(re),true);
  assert.equal(R.isReopened(re2),true);
  assert.equal(e.get('IP-1').status,'Eligible');
  assert.equal(e.get('RE-1').status,'Eligible');
  assert.equal(e.get('RE-3').status,'Eligible');
  assert.deepEqual(codes(p.valid.get('RE-3').dev),['2603-03','2603-04','2603-05','2603-06'],'its Dev Stage still bounds its successors');
  assert.equal(R.execution(c,'RE-3').blocked,true,'Reopen work is not finished');
}

// ---- R11.1 and R11.2: blocked execution is a separate answer from "no valid stage" ----
{
  const deps=[story('P-1',{Status:'Ready to Test'}),story('P-2',{Status:'closed'}),story('P-3',{Status:'Cancelled'}),story('P-4',{Status:'In Progress'}),story('P-5',{Status:'Ready to Implement'})];
  const c=ctxOf([story('X-1',{Predecessor:'P-1 P-2 P-3'}),story('X-2',{Predecessor:'P-1, P-4; P-5'}),story('X-3',{Predecessor:'NOPE-9'}),story('X-4')],deps);
  assert.deepEqual(R.execution(c,'X-1'),{blocked:false,unresolved:[]});
  assert.deepEqual(R.execution(c,'X-2'),{blocked:true,unresolved:[{key:'P-4',status:'In Progress'},{key:'P-5',status:'Ready to Implement'}]});
  assert.deepEqual(R.execution(c,'X-3'),{blocked:true,unresolved:[{key:'NOPE-9',status:null}]},'a predecessor nobody can read is not known to be resolved');
  assert.deepEqual(R.execution(c,'X-4'),{blocked:false,unresolved:[]});
  assert.equal(R.eligibility(c).get('X-2').status,'Eligible','an unresolved predecessor does not remove the stage suggestion');
}

// ---- Stage domains: R06–R11 ----
const prep=(stories,dependencies,extra)=>R.prepare(ctxOf(stories,dependencies,extra));
{ // R09 + R10: Dev 01 to CC end; Test from 02, never before Dev, to CF end.
  const s=story('K-1'),c=ctxOf([s]),p=R.prepare(c);
  assert.deepEqual(codes(p.valid.get('K-1').dev),['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06']);
  const first=R.options(c,s,0),last=R.options(c,s,5);
  assert.deepEqual(codes(first.test),['2603-02','2603-03','2603-04','2603-05','2603-06','2603-07']);
  assert.deepEqual(codes(last.test),['2603-06','2603-07']);
  assert.equal(first.analysis,null);
  assert.equal(first.ux,null);
}
{ // R07: Analysis and UX finish in a stage strictly before Dev, so Dev is never 01 for such a story.
  const a=story('L-1',{'Analysis Level':'User Story','Analysis Time':8}),u=story('L-2',{'UI UX Requirement':'Need','UI UX Time':4});
  const c=ctxOf([a,u]),p=R.prepare(c);
  assert.deepEqual(codes(p.valid.get('L-1').dev),['2603-02','2603-03','2603-04','2603-05','2603-06']);
  assert.deepEqual(codes(p.valid.get('L-2').dev),['2603-02','2603-03','2603-04','2603-05','2603-06']);
  assert.deepEqual(codes(R.options(c,a,2).analysis),['2603-01','2603-02']);
  assert.equal(R.options(c,a,2).ux,null);
  assert.deepEqual(codes(R.options(c,u,1).ux),['2603-01']);
}
{ // Note 5: Analysis Level User Story or Grooming with UI/UX Requirement No Need may finish Analysis in its Dev stage.
  const same=story('NS-1',{'Analysis Level':'User Story','Analysis Time':4,'UI UX Requirement':'No Need'});
  const groom=story('NS-2',{'Analysis Level':' grooming ','Analysis Time':4,'UI UX Requirement':'no need'});
  const uc=story('NS-3',{'Analysis Level':'Use Case','Analysis Time':4,'UI UX Requirement':'No Need'});
  const blankUx=story('NS-4',{'Analysis Level':'User Story','Analysis Time':4,'UI UX Requirement':null});
  const entered=story('NS-5',{'Analysis Level':'Grooming','Analysis Time':4,'UI UX Requirement':'No Need','Analysis Stage':'2603-03'});
  const c=ctxOf([same,groom,uc,blankUx,entered]),p=R.prepare(c);
  assert.deepEqual(codes(p.valid.get('NS-1').dev),['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06'],'Dev may be 01, with Analysis in 01 too');
  assert.deepEqual(codes(R.options(c,same,0).analysis),['2603-01']);
  assert.deepEqual(codes(R.options(c,same,2).analysis),['2603-01','2603-02','2603-03']);
  assert.equal(p.valid.get('NS-2').dev[0],0,'any case and outer spaces');
  assert.equal(p.valid.get('NS-3').dev[0],1,'Use Case: Analysis strictly before Dev');
  assert.equal(p.valid.get('NS-4').dev[0],1,'only UI/UX Requirement No Need allows it, as the document says');
  assert.deepEqual(codes(p.valid.get('NS-5').dev),['2603-03','2603-04','2603-05','2603-06'],'Dev in or after the entered Analysis Stage');
  const broken=o=>R.validate(c,new Map(Object.entries(o))).violations.map(v=>v.rule+' '+v.key);
  const st=(dev,test,extra={})=>({'Analysis Stage':null,'UX Stage':null,'Dev Stage':dev,'Test Stage':test,...extra});
  assert.deepEqual(broken({'NS-1':st('2603-02','2603-02',{'Analysis Stage':'2603-02'}),'NS-5':st('2603-03','2603-03',{'Analysis Stage':'2603-03'})}),[]);
  assert.deepEqual(broken({'NS-3':st('2603-02','2603-02',{'Analysis Stage':'2603-02'})}),['R07 NS-3']);
  assert.deepEqual(broken({'NS-1':st('2603-02','2603-02',{'Analysis Stage':'2603-03'})}),['R07 NS-1'],'Analysis after Dev is still refused');
}
{ // Rule 3 (R06): a stage entered in Jira is never changed. It is kept, and only the empty stages around it are planned.
  const d=story('M-1',{'Dev Stage':'2603-04'}),t=story('M-2',{'Test Stage':'2603-05'}),a=story('M-3',{'Analysis Level':'Use Case','Analysis Time':8,'Analysis Stage':'2603-03'});
  const old=story('M-4',{'Analysis Level':'Use Case','Analysis Time':8,'Analysis Stage':'2602-07'}),unneeded=story('M-5',{'Analysis Stage':'2603-05'});
  const c=ctxOf([d,t,a,old,unneeded]),p=R.prepare(c);
  assert.deepEqual(codes(p.valid.get('M-1').dev),['2603-04'],'the entered Dev Stage is the only one');
  assert.equal(p.valid.get('M-1').fixed,true);
  assert.deepEqual(R.options(c,d,3),{analysis:null,ux:null,test:[3,4,5,6]},'Test is still planned, not before the kept Dev');
  assert.deepEqual(codes(p.valid.get('M-2').dev),['2603-01','2603-02','2603-03','2603-04','2603-05'],'Dev cannot come after the entered Test Stage');
  assert.equal(p.valid.get('M-2').fixed,undefined);
  assert.deepEqual(R.options(c,t,0),{analysis:null,ux:null,test:null},'the entered Test Stage is kept, so no Test stage is planned');
  assert.deepEqual(codes(p.valid.get('M-3').dev),['2603-04','2603-05','2603-06'],'Dev must come after the entered Analysis Stage');
  assert.deepEqual(R.options(c,a,5),{analysis:null,ux:null,test:[5,6]});
  assert.equal(p.valid.get('M-4').dev.length,6,'an Analysis Stage in an earlier basket stays there and limits nothing');
 assert.deepEqual(codes(p.valid.get('M-5').dev),['2603-06'],'an entered Analysis Stage limits Dev even at No Need');
  assert.deepEqual(['analysis','ux','dev','test'].map(id=>R.kept(a,id)),[true,false,false,false]);
 assert.equal(R.kept(unneeded,'analysis'),true,'an entered stage is kept even at No Need');
  // The final check: an entered stage must come back exactly as it is, even moved later; a kept stage outside this plan is accepted.
  const plan=o=>new Map(Object.entries(o)),broken=o=>R.validate(c,plan(o)).violations.map(v=>v.rule+' '+v.key);
  const st=(dev,test,extra={})=>({'Analysis Stage':null,'UX Stage':null,'Dev Stage':dev,'Test Stage':test,...extra});
  assert.deepEqual(broken({'M-1':st('2603-04','2603-05'),'M-2':st('2603-02','2603-05'),'M-3':st('2603-04','2603-04',{'Analysis Stage':'2603-03'}),'M-4':st('2603-01','2603-02',{'Analysis Stage':'2602-07'})}),[]);
  assert.deepEqual(broken({'M-1':st('2603-05','2603-05')}),['R06 M-1'],'moving a Dev Stage later is a change too');
  assert.deepEqual(broken({'M-2':st('2603-02','2603-06')}),['R06 M-2']);
  assert.deepEqual(broken({'M-3':st('2603-05','2603-05',{'Analysis Stage':'2603-04'})}),['R06 M-3']);
  assert.deepEqual(broken({'M-4':st('2603-01','2603-02',{'Analysis Stage':'2603-01'})}),['R06 M-4']);
}
{ // A current stage beyond the permitted range leaves no valid stage, and the reasons name both rules.
  const p=prep([story('N-1',{'Dev Stage':'2603-07'}),story('N-2',{'Test Stage':'2603-08'}),story('N-3',{'Analysis Level':'Use Case','Analysis Time':8,'Analysis Stage':'2603-06'})]);
  assert.deepEqual(rules(p.conflicts.get('N-1')),['R06','R09']);
  assert.deepEqual(rules(p.conflicts.get('N-2')),['R06','R10']);
  assert.deepEqual(rules(p.conflicts.get('N-3')),['R07','R09']);
  assert.equal(p.valid.size,0);
}
{ // R09/R10 are read from the plan: another stage list and other ranges need no rule change, and CF limits Dev too.
  const list=['5001-01','5001-02','5001-03','5001-04'],s=story('O-1');
  const c=R.context({stories:[s],stageList:list,ranges:{dev:{first:'5001-01',last:'5001-02'},test:{first:'5001-02',last:'5001-03'}}});
  assert.deepEqual(R.prepare(c).valid.get('O-1').dev,[0,1]);
  assert.deepEqual(R.options(c,s,1).test,[1,2]);
  const narrowTest=R.prepare(ctxOf([s],[],{ranges:{dev:RANGES.dev,test:{first:'2603-02',last:'2603-04'}}}));
  assert.deepEqual(codes(narrowTest.valid.get('O-1').dev),['2603-01','2603-02','2603-03','2603-04'],'Test cannot be before Dev, so Dev cannot be after the last Test stage');
  assert.throws(()=>R.context({stories:[s],stageList:list,ranges:RANGES}),/range/i,'a range that names stages of another plan is a setup error');
  assert.throws(()=>R.context({stories:[s],stageList:list}),/range/i);
}
{ // R11: Dev is never before any predecessor's Dev Stage; the same stage is allowed; Cancelled predecessors are ignored.
  const deps=[story('Q-1',{'Dev Stage':'2603-03'}),story('Q-2',{'Dev Stage':'2603-05'}),story('Q-3',{'Dev Stage':'2603-06',Status:'Cancelled'}),story('Q-4',{'Dev Stage':'2602-08'}),story('Q-5')];
  const p=prep([story('Y-1',{Predecessor:'Q-1 Q-2 Q-3'}),story('Y-2',{Predecessor:'Q-4'}),story('Y-3',{Predecessor:'Q-5'})],deps);
  assert.deepEqual(codes(p.valid.get('Y-1').dev),['2603-05','2603-06'],'the latest remaining predecessor decides');
  assert.equal(p.valid.get('Y-2').dev.length,6,'a predecessor finished in an earlier basket limits nothing');
  assert.equal(p.valid.get('Y-3').dev.length,6);
  assert.deepEqual(rules(p.notes.get('Y-3')),['R11'],'a predecessor without a Dev Stage cannot be compared, and that is said');
  assert.equal(p.notes.has('Y-1'),false);
}
{ // R11 between two planned stories: the predecessor's own lower bound reaches the successor, and a fixed successor caps a planned predecessor.
  const p=prep([story('Z-1',{'Dev Stage':'2603-04'}),story('Z-2',{Predecessor:'Z-1'}),story('Z-3',{Successor:'W-1'})],[story('W-1',{'Dev Stage':'2603-03'})]);
  assert.deepEqual(codes(p.valid.get('Z-2').dev),['2603-04','2603-05','2603-06']);
  assert.deepEqual(codes(p.valid.get('Z-3').dev),['2603-01','2603-02','2603-03']);
  assert.ok(p.order.indexOf('Z-1')<p.order.indexOf('Z-2'),'predecessors are planned first');
}
{ // A dependency conflict blames the story that cannot follow its predecessor, and leaves the predecessor plannable.
  const p=prep([story('T-1',{'Dev Stage':'2603-05'}),story('T-2',{Predecessor:'T-1',Successor:'W-2'})],[story('W-2',{'Dev Stage':'2603-03'}),story('W-3',{'Dev Stage':'2604-01'})]);
  assert.deepEqual(rules(p.conflicts.get('T-2')),['R11','R11']);
  assert.deepEqual(p.conflicts.get('T-2').map(r=>r.story),['T-1','W-2']);
  assert.deepEqual(codes(p.valid.get('T-1').dev),['2603-05'],'its own entered Dev Stage');
  const later=prep([story('T-3',{Predecessor:'W-3'})],[story('W-3',{'Dev Stage':'2604-01'})]);
  assert.deepEqual(rules(later.conflicts.get('T-3')),['R11','R09'],'a predecessor planned after this basket leaves no stage');
}
{ // A dependency cycle is a data error: prepare() flags every eligible story so no order is chosen.
  const p=prep([story('U-1',{Predecessor:'U-2'}),story('U-2',{Predecessor:'U-1'}),story('U-3',{Predecessor:'U-2'})]);
  assert.deepEqual(rules(p.conflicts.get('U-1')),['R11']);
  assert.deepEqual(p.conflicts.get('U-1')[0].cycle,['U-1','U-2']);
  assert.ok(p.conflicts.has('U-2'));
  assert.ok(p.conflicts.has('U-3'));
}
{ // Stories that fail R01–R05 are not given a domain.
  const p=prep([story('I-1',{Status:'Cancelled'}),story('I-2',{'Dev Time':null}),story('I-3')]);
  assert.deepEqual([...p.valid.keys()],['I-3']);
  assert.equal(p.conflicts.size,0);
}

// ---- Final validation: every rule checked again on a finished plan ----
const plan=o=>new Map(Object.entries(o));
const st=(dev,test,extra={})=>({'Analysis Stage':null,'UX Stage':null,'Dev Stage':dev,'Test Stage':test,...extra});
const broken=(c,o)=>R.validate(c,plan(o)).violations.map(v=>v.rule+' '+v.key);
{
  const an={'Analysis Level':'Use Case','Analysis Time':8},ux={'UI UX Requirement':'Need','UI UX Time':4};
  const c=ctxOf([story('V-1'),story('V-2',{'Dev Stage':'2603-04'}),story('V-3',an),story('V-4',ux),story('V-5',{Status:'Cancelled'}),story('V-6',{'Dev Time':null}),
    story('V-7',{Predecessor:'V-6'}),story('V-8',{Predecessor:'V-1'}),story('V-9',{Predecessor:'F-1',Successor:'F-2'})],
    [story('F-1',{'Dev Stage':'2603-03'}),story('F-2',{'Dev Stage':'2603-05'})]);
  const ok=R.validate(c,plan({'V-1':st('2603-02','2603-03'),'V-3':st('2603-03','2603-03',{'Analysis Stage':'2603-02'}),'V-8':st('2603-02','2603-02'),'V-9':st('2603-04','2603-07')}));
  assert.deepEqual(ok.violations,[]);
  assert.equal(ok.passed,true);
  assert.ok(ok.checks>0,'a pass must come from checks that ran');
  assert.deepEqual(broken(c,{'V-1':st('2603-04','2603-03')}),['R08 V-1']);
  assert.deepEqual(broken(c,{'V-1':st('2603-07','2603-07')}),['R09 V-1']);
  assert.deepEqual(broken(c,{'V-1':st('2603-01','2603-01')}),['R10 V-1']);
  assert.deepEqual(broken(c,{'V-1':st('2603-06','2603-08')}),['R10 V-1']);
  assert.deepEqual(broken(c,{'V-1':st('2604-01','2603-07')}),['R09 V-1','R08 V-1'],'a stage of another basket is outside the Dev range and after Test');
  assert.deepEqual(broken(c,{'V-2':st('2603-03','2603-05')}),['R06 V-2']);
  assert.deepEqual(broken(c,{'V-3':st('2603-03','2603-04',{'Analysis Stage':'2603-03'})}),['R07 V-3'],'Analysis in the Dev stage is not permitted');
  assert.deepEqual(broken(c,{'V-4':st('2603-03','2603-04',{'UX Stage':'2603-04'})}),['R07 V-4']);
  assert.deepEqual(broken(c,{'V-3':st('2603-03','2603-04')}),['plan V-3'],'a required activity without a stage is not a finished suggestion');
  assert.deepEqual(broken(c,{'V-1':st('2603-03','2603-04',{'Analysis Stage':'2603-01'})}),['R04 V-1']);
  assert.deepEqual(broken(c,{'V-5':st('2603-03','2603-04')}),['R01 V-5']);
  assert.deepEqual(broken(c,{'V-6':st('2603-03','2603-04')}),['R03 V-6']);
  assert.deepEqual(broken(c,{'V-7':st('2603-03','2603-04')}),[]);
  assert.deepEqual(broken(c,{'V-1':st('2603-04','2603-04'),'V-8':st('2603-03','2603-03')}),['R11 V-8'],'compared with the predecessor’s suggested stage');
  assert.deepEqual(broken(c,{'V-9':st('2603-02','2603-03')}),['R11 V-9'],'compared with a fixed predecessor’s current stage');
  assert.deepEqual(broken(c,{'V-9':st('2603-06','2603-06')}),['R11 V-9'],'a fixed successor may not end up before its predecessor');
  assert.deepEqual(broken(c,{'V-1':st('2603-04','2603-04'),'V-8':st('2603-04','2603-04')}),[],'the same Dev Stage as the predecessor is allowed');
  assert.deepEqual(broken(c,{'GHOST-1':st('2603-03','2603-04')}),['plan GHOST-1']);
  const v=R.validate(c,plan({'V-1':st('2603-04','2603-03')})).violations[0];
  assert.deepEqual([v.activity,v.stage],['test','2603-03'],'a violation names the activity and stage to reject');
}
console.log('stage-plan-rules tests passed');
