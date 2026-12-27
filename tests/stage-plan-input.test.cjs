// From the planner's workspace to the suggestion engine's input (app/web/stage-plan-input.js).
// Run: node tests/stage-plan-input.test.cjs
const assert=require('node:assert/strict');
const I=require('../app/web/stage-plan-input.js');
const E=require('../app/web/stage-plan-engine.js');

const S=Array.from({length:8},(_,i)=>'2603-0'+(i+1));
const ALL=['P01','P02','P03','P04','P05','P06'];
const story=(key,extra={})=>({'Issue Key':key,Status:'Open',Team:'Payments',Basket:'2603','Analysis Level':'No Need','UI UX Requirement':null,'Dev Time':10,'Test Time':5,...extra});
const GROUPS={Payments:'Development',Framework:'Development',QA1:'Test',QA2:'Test',QA10:'Test',BA:'Analysis'};
// What the page hands over: its data plus its own helpers for a story's basket, a Framework story's technology and a team's capacity.
const workspace=(extra={})=>({stories:[],dependencies:[],basket:'2603',stageList:S,team:'Payments',teamGroups:GROUPS,
  basketOf:s=>s.Basket,technologyOf:s=>s.Tech||'unclassified',capacity:()=>null,...extra});
const only=(ids,extra={})=>({criteria:Object.fromEntries(ALL.map(id=>[id,{enabled:ids.includes(id),weight:100}])),...extra});
const planOf=w=>{const r=E.plan(I.build(w));return new Map(r.stories.map(s=>[s.key,s]));};

// ---- Settings: CC 01–06 and CF 07 unless saved otherwise ----
{
  for(const saved of [undefined,null,{},'broken'])assert.deepEqual(I.build(workspace({settings:saved})).ranges,{dev:{first:'2603-01',last:'2603-06'},test:{first:'2603-02',last:'2603-07'}},'defaults for '+JSON.stringify(saved));
  const d=I.settings(undefined);
  assert.deepEqual([d.devFirstStage,d.devLastStage,d.testFirstStage,d.testLastStage],[1,6,2,7]);
  assert.deepEqual(d.criteria,Object.fromEntries(ALL.map(id=>[id,{enabled:true,weight:100}])));
  d.criteria.P01.weight=1;
  assert.equal(I.settings(undefined).criteria.P01.weight,100,'the defaults cannot be changed through a returned copy');
  // The page's defaults are the engine's (and app/stage_plan_settings.py's, checked in tests/test_stage_plan_settings.py).
  {const d=I.settings(undefined);
   assert.deepEqual(d.gapScores,{...E.DEFAULT_PROFILE.gapScores},'gap score defaults match the engine');
   assert.deepEqual(d.defaultRanges,{P02:{lo:0,hi:200},P04:{lo:0,hi:40},P05:{lo:0,hi:40}});
   assert.deepEqual(d.defaultRanges,JSON.parse(JSON.stringify(E.DEFAULT_PROFILE.valueRanges)),'default ranges match the engine');
   assert.equal(d.overloadFullAt,110);
   assert.equal(d.overloadFullAt/100,E.DEFAULT_PROFILE.overloadFullAt,'the overload point is a whole percent here, a fraction in the engine');
   d.defaultRanges.P02.hi=1;
   assert.equal(I.settings(undefined).defaultRanges.P02.hi,200,'nor the default ranges');}
  // Saved settings from before the fixed ranges still load; normalization and capacityScores are dropped.
  {const old=I.settings({normalization:'rank',capacityScores:{far:-3},criteria:{P02:{enabled:true,weight:40}}});
   assert.equal('normalization' in old,false);
   assert.equal('capacityScores' in old,false);
   assert.deepEqual(old.criteria.P02,{enabled:true,weight:40});
   assert.equal(I.check(old),null,'and they pass the check');
   assert.equal('normalization' in I.settings({normalization:'rank'}),false);}
  const saved={devFirstStage:2,devLastStage:4,testFirstStage:3,testLastStage:8,criteria:{P02:{enabled:false,weight:40}},normalization:'rank',gapScores:{same:1},capacityScores:{far:-3},
    overloadFullAt:150,defaultRanges:{P04:{lo:5,hi:60}}};
  const input=I.build(workspace({settings:saved}));
  assert.deepEqual(input.ranges,{dev:{first:'2603-02',last:'2603-04'},test:{first:'2603-03',last:'2603-08'}});
  assert.deepEqual(input.profile.criteria.P02,{enabled:false,weight:40});
  assert.deepEqual(input.profile.criteria.P01,{enabled:true,weight:100},'a criterion that was not saved keeps its default');
  assert.deepEqual(input.profile.gapScores,{same:1,one:1,more:0.5});
  assert.deepEqual(Object.keys(input.profile).sort(),['criteria','gapScores','overloadFullAt','valueRanges'],'the old keys do not reach the engine');
  assert.equal(input.profile.overloadFullAt,1.5,'150 % is 1.5 for the engine');
  assert.deepEqual(input.profile.valueRanges,{P02:{lo:0,hi:200},P04:{lo:5,hi:60},P05:{lo:0,hi:40}},'without the PI ranges the default ranges are used');
  // The PI's ranges, when the page gives them, are what the engine scores against.
  {const pi={P02:{lo:0,hi:80},P04:{lo:0,hi:20},P05:{lo:0,hi:10}};
   const p=I.build(workspace({valueRanges:pi})).profile;
   assert.deepEqual(p.valueRanges,pi);
   assert.equal(p.overloadFullAt,1.1);
   assert.deepEqual(I.build(workspace()).profile.valueRanges,{P02:{lo:0,hi:200},P04:{lo:0,hi:40},P05:{lo:0,hi:40}});
   // From stage-plan-ranges.js: only lo and hi are passed on; a criterion it has no usable range for keeps the default.
   const calculated=I.build(workspace({valueRanges:{P02:{lo:2,hi:90,source:'history',sample:40,baskets:['4050']},P04:{lo:5,hi:5},P05:null}})).profile.valueRanges;
   assert.deepEqual(calculated,{P02:{lo:2,hi:90},P04:{lo:0,hi:40},P05:{lo:0,hi:40}});
   assert.doesNotThrow(()=>E.plan(I.build(workspace({stories:[story('R-1')],valueRanges:pi}))));}
  // The saved ranges reach the Hard Constraints: Dev no earlier than 02, Test no earlier than 03.
  assert.deepEqual(planOf(workspace({stories:[story('A-1')],settings:saved})).get('A-1').stages,{'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-02','Test Stage':'2603-03'});
  // The saved switches and gap scores reach the scoring: with "same stage" scored highest, the pair shares 01.
  const by=planOf(workspace({stories:[story('P-1'),story('S-1',{Predecessor:'P-1'})],settings:only(['P01'],{gapScores:{same:1,one:0,more:0}})}));
  assert.deepEqual([by.get('P-1').stages['Dev Stage'],by.get('S-1').stages['Dev Stage']],['2603-01','2603-01']);
}

// ---- Checking settings before they are sent: the same refusals as the server ----
{
  assert.equal(I.check(I.settings(undefined)),null);
  const bad=(change,word)=>{const s=I.settings(undefined);change(s);assert.match(String(I.check(s)),word);};
  bad(s=>{s.devFirstStage=5;s.devLastStage=4;},/CC/);
  bad(s=>{s.testFirstStage=6;s.testLastStage=5;},/CF/);
  bad(s=>{s.devFirstStage=4;s.testFirstStage=2;s.testLastStage=3;},/CF/);
  bad(s=>{s.devLastStage=9;},/stage/);
  bad(s=>{s.testFirstStage=0;},/stage/);
  bad(s=>{s.criteria.P02.weight=101;},/P02/);
  bad(s=>{s.criteria.P03.weight=2.5;},/P03/);
  bad(s=>{s.criteria.P04.weight=NaN;},/P04/);
  bad(s=>{s.criteria.P05.enabled='yes';},/P05/);
  bad(s=>{s.gapScores.one=11;},/score/);
  bad(s=>{s.gapScores.same=NaN;},/score/);
  // The same values the server refuses (tests/test_stage_plan_settings.py), with the same words.
  const said=change=>{const s=I.settings(undefined);change(s);return I.check(s);};
  for(const v of [100,301,150.5,true,NaN,Infinity,'110'])assert.equal(said(s=>{s.overloadFullAt=v;}),'Overload costs one full weight at must be a whole number from 101 to 300.',String(v));
  for(const id of ['P02','P04','P05'])for(const r of [{lo:10,hi:10},{lo:-1,hi:5},{lo:0,hi:10001},{lo:20,hi:5},{lo:'0',hi:5},{lo:false,hi:5},{lo:0,hi:NaN},'wide'])
   assert.equal(said(s=>{s.defaultRanges[id]=r;}),`The ${id} default range needs a low below its high, from 0 to 10000 hours.`,id+' '+JSON.stringify(r));
  assert.equal(said(s=>{s.overloadFullAt=101;s.defaultRanges.P02={lo:0.5,hi:10000};}),null,'the limits are allowed and hours need not be whole');
  assert.equal(said(s=>{s.overloadFullAt=300;}),null);
}

// ---- Which stories are planned ----
{ // Strictly one basket: only a story whose Basket is exactly this basket is planned, and nothing outside it counts.
  const stories=[story('A-1',{Predecessor:'OLD-1'}),story('OLD-1',{Basket:'2602','Dev Stage':'2602-08'}),story('NEXT-1',{Basket:'2604'}),
   story('PAD-1',{Basket:' 2603 '}),story('NONE-1',{Basket:'','Dev Stage':'2603-04'}),story('LONG-1',{Basket:'26031'})];
  const input=I.build(workspace({stories,dependencies:[story('DEP-1',{Team:'Other'}),story('DEP-2',{Team:'Other',Basket:'2604'})]}));
  assert.deepEqual(input.stories.map(s=>s['Issue Key']),['A-1','PAD-1'],'a Dev Stage of 2603 does not put a story without that Basket in the plan');
  assert.deepEqual(input.dependencies.map(s=>s['Issue Key']),['DEP-1'],'a linked story of the basket stays known; nothing of another basket does');
  assert.deepEqual(input.outside.map(s=>[s['Issue Key'],s.Basket]),[['OLD-1','2602'],['NEXT-1','2604'],['NONE-1',''],['LONG-1','26031'],['DEP-2','2604']]);
  assert.equal(input.basketOnly,true);
  assert.equal(I.build(workspace({basket:'',stories})).stories.length,0,'without a basket nothing is planned');
  // Every suggested stage is a stage of the basket, and only stories of the basket get one.
  const result=E.plan(I.build(workspace({stories})));
  assert.deepEqual(result.stories.map(s=>s.key),['A-1','PAD-1']);
  for(const s of result.stories)for(const v of Object.values(s.stages||{}))if(v)assert.match(v,/^2603-0\d$/,s.key);
}
{ // Links to stories outside the basket are ignored, but listed: they limit no stage, block nothing, add no dependent work, mark nothing red.
  const late=story('LATE-1',{Basket:'2604','Dev Stage':'2604-03',Status:'Open'});   // a predecessor later than every stage of 2603
  const early=story('EARLY-1',{Basket:'2602','Dev Stage':'2602-02','Dev Time':500});   // a successor earlier than every stage of 2603
  const stories=[story('A-1',{Predecessor:'LATE-1',Successor:'EARLY-1'}),story('B-1',{'Dev Time':null,Successor:'NEXT-1 GHOST-9'}),late,early,
   story('NEXT-1',{Basket:'2604',Predecessor:'B-1'}),story('C-1'),story('ONLY-1',{Basket:'4051',Successor:'C-1'}),story('GONE-1',{Basket:'2604',Status:'Cancelled',Predecessor:'C-1'})];
  const by=planOf(workspace({stories,settings:only(['P01','P02'])}));
  const a=by.get('A-1');
  assert.equal(a.status,'Suggested','a predecessor in a later basket does not make it No Valid Stage');
  assert.equal(a.stages['Dev Stage'],'2603-01');
  assert.equal(a.execution.blocked,false,'nor blocks its work');
  assert.equal(a.impact.hours,0,'a successor of another basket adds no dependent work');
  assert.deepEqual(a.notes,[]);
  assert.deepEqual(a.ignored,[{key:'LATE-1',relation:'predecessor',basket:'2604'},{key:'EARLY-1',relation:'successor',basket:'2602'}]);
  const b=by.get('B-1');
  assert.equal(b.status,'No Valid Stage');
  assert.equal(b.severity,'red','GHOST-9 is not loaded, so its basket is unknown: it still counts as waiting, to be safe');
  assert.deepEqual(b.ignored,[{key:'NEXT-1',relation:'successor',basket:'2604'}],'only the story known to be outside is ignored');
  assert.deepEqual(by.get('C-1').ignored,[{key:'ONLY-1',relation:'predecessor',basket:'4051'}],'a link written only on the other story is listed too; a Cancelled one is not');
  assert.equal('ignored' in by.get('A-1')&&!('ignored' in planOf(workspace({stories:[story('Z-1')]})).get('Z-1')),true,'no list when nothing is ignored');
  // The plan is the same as if the outside stories did not exist.
  const alone=E.plan(I.build(workspace({stories:stories.filter(s=>s.Basket==='2603').map(s=>({...s,Predecessor:undefined,Successor:s['Issue Key']==='B-1'?'GHOST-9':undefined})),settings:only(['P01','P02'])})));
  const strip=r=>r.stories.map(({ignored,...s})=>s);
  assert.deepEqual(strip(E.plan(I.build(workspace({stories,settings:only(['P01','P02'])})))),strip(alone));
}

// ---- Blank-stage planning assumption ----
{
  // The blank-stage scenario must be the same calculation as genuinely blank input, without editing source rows.
  const active=story('A-1',{'Analysis Level':'Full','UI UX Requirement':'Required','Analysis Time':2,'UI UX Time':3,
    'Analysis Stage':'2603-06','UX Stage':'2603-06','Dev Stage':'2603-07','Test Stage':'2603-08',
    Predecessor:'EXT-1','Pending Stage':true,'Jira Dev Stage':'2603-05'});
  const finished=story('DONE-1',{Status:'Closed','Dev Stage':'2603-06','Test Stage':'2603-07'});
  const outside=story('OLD-1',{Basket:'2604','Dev Stage':'2604-01'});
  const dependency=story('EXT-1',{Status:'Ready to Test','Dev Stage':'2603-07','Test Stage':'2603-08'});
  const w=workspace({stories:[active,finished,outside],dependencies:[dependency],settings:only([])});
  const before=JSON.stringify(w),fields=['Analysis Stage','UX Stage','Dev Stage','Test Stage'];
  for(const s of [...w.stories,...w.dependencies])Object.freeze(s);
  assert.equal(planOf(w).get('A-1').status,'No Valid Stage','real stages outside CC/CF constrain the normal plan');
  const input=I.build({...w,ignoreExistingStages:true,assumeOpen:true});
  for(const s of [...input.stories,...input.dependencies])for(const field of fields)assert.equal(s[field],null,field+' is assumed blank');
  assert.equal(input.stories[0]['Pending Stage'],true,'only the four stage bounds are replaced');
  for(const s of [...input.stories,...input.dependencies])assert.equal(s.Status,'Open','every story is assumed Open when assumeOpen is set');
  const blank=s=>({...s,Status:'Open',...Object.fromEntries(fields.map(field=>[field,null]))});
  const actual=E.plan(input),expected=E.plan(I.build({...w,stories:w.stories.map(blank),dependencies:w.dependencies.map(blank)}));
  assert.deepEqual(actual,expected,'including capacity, dependencies and the final rule check');
  const result=actual.stories.find(s=>s.key==='A-1');
  assert.equal(result.status,'Suggested');
  assert.deepEqual(result.stages,{'Analysis Stage':'2603-01','UX Stage':'2603-01','Dev Stage':'2603-02','Test Stage':'2603-02'});
  assert.equal(actual.stories.find(s=>s.key==='DONE-1').status,'Suggested','a Closed story is planned as Open');
  assert.equal(actual.validation.passed,true);
  assert.equal(JSON.stringify(w),before,'saved/Jira values and private draft overlays are untouched');
  assert.deepEqual(I.take(result,active).save.map(c=>[c.field,c.from]),[
    ['Dev Stage','2603-07'],['Analysis Stage','2603-06'],['Test Stage','2603-08'],['UX Stage','2603-06']
  ],'accepting uses the actual values as the draft baseline');
  assert.equal(I.build({...w,ignoreExistingStages:false}).stories[0],active,'turning the assumption off uses the real rows');
  // With assumeOpen, every non-Cancelled status is read as Open so no status gate (Rule 9) keeps a stage.
  const rt=Object.freeze(story('RT-1',{Status:'Ready to Test','Analysis Level':'Use Case','Analysis Time':2,'Analysis Stage':'2603-02','Dev Stage':'2603-05','Test Stage':'2603-06'}));
  const kept=I.build({...workspace({stories:[rt],settings:only([])}),ignoreExistingStages:true,assumeOpen:true}).stories[0];
  assert.deepEqual([kept.Status,kept['Analysis Stage'],kept['Dev Stage'],kept['Test Stage']],['Open',null,null,null]);
  assert.equal(rt.Status,'Ready to Test','the source row keeps its real status');
  const r=E.plan(I.build({...workspace({stories:[rt],settings:only([])}),ignoreExistingStages:true,assumeOpen:true})).stories[0];
  assert.deepEqual([r.status,r.testOnly,r.stages['Analysis Stage'],r.stages['Dev Stage'],r.stages['Test Stage']],['Suggested',undefined,'2603-01','2603-02','2603-02'],'planned in full, like an Open story');
  const gatedStatuses=['Ready to Demo','Ready to Implement','In Progress','Reopen','Closed'];
  const many=gatedStatuses.map((Status,n)=>Object.freeze(story('G-'+n,{Status,'Analysis Level':'Use Case','Analysis Time':2,'Analysis Stage':'2603-03','Dev Stage':'2603-05','Test Stage':'2603-06'})));
  const cancelled=Object.freeze(story('CX-1',{Status:'Cancelled','Dev Stage':'2603-05'}));
  const wide=I.build({...workspace({stories:[...many,cancelled],settings:only([])}),ignoreExistingStages:true,assumeOpen:true});
  for(const s of wide.stories.slice(0,-1))assert.deepEqual([s.Status,...fields.map(f=>s[f])],['Open',null,null,null,null],s['Issue Key']);
  assert.deepEqual([wide.stories.at(-1).Status,wide.stories.at(-1)['Dev Stage']],['Cancelled',null],'a Cancelled story stays Cancelled');
  const wideResult=new Map(E.plan(wide).stories.map(s=>[s.key,s.status]));
  for(const s of many)assert.equal(wideResult.get(s['Issue Key']),'Suggested',s.Status+' is suggested like Open');
  assert.equal(wideResult.get('CX-1'),'Cancelled');
  // A linked story outside the basket is Open too, so it no longer counts as done for its successor (R11).
  const pred=Object.freeze(story('PX-1',{Team:'Other',Status:'Closed','Dev Stage':'2603-02'}));
  const deps=I.build({...workspace({stories:[story('S-2',{Predecessor:'PX-1'})],dependencies:[pred],settings:only([])}),ignoreExistingStages:true,assumeOpen:true}).dependencies;
  assert.deepEqual([deps[0].Status,deps[0]['Dev Stage']],['Open',null]);
  // Without the what-if (the default), every entered stage is kept and only empty ones are suggested (Rule 3).
  const held=E.plan(I.build(workspace({stories:[story('K-1',{'Dev Stage':'2603-03'})],settings:only([])}))).stories[0];
  assert.deepEqual([held.status,held.stages['Dev Stage'],held.stages['Test Stage']],['Suggested','2603-03','2603-03']);
  assert.equal(I.hint(held,{'Dev Stage':'2603-03'},'Dev Stage'),null,'nothing to suggest on a kept stage');
  assert.deepEqual(I.take(held,{'Dev Stage':'2603-03','Test Stage':''}),{save:[{field:'Test Stage',from:'',to:'2603-03'}],skipped:[]},'only the empty stage is saved');
}

// ---- Rule 3 fixes only what Jira holds: a private draft's stage is not fixed ----
{ // The row shows the draft; Jira's values sit beside it (private_drafts.py overlay).
  const noStages={'Analysis Stage':'','UX Stage':'','Test Stage':''};
  const staged=Object.freeze(story('D-1',{'Dev Stage':'2603-05','Test Stage':'','Local Dev Stage':true,'Jira Dev Stage':'2603-03','Jira Stage Values':noStages}));
  const fresh=Object.freeze(story('D-2',{'Dev Stage':'2603-06','Local Dev Stage':true,'Jira Dev Stage':'','Jira Stage Values':noStages}));
  const field=Object.freeze(story('D-3',{'Analysis Level':'Use Case','Analysis Time':2,'Analysis Stage':'2603-02','Test Stage':'2603-07','Jira Values':{'Test Stage':'2603-04','Analysis Stage':'','Dev Time':12}}));
  const both=Object.freeze(story('D-4',{'Dev Stage':'2603-04','Test Stage':'2603-06','Local Dev Stage':true,'Jira Dev Stage':'2603-02','Jira Stage Values':{...noStages,'Test Stage':'2603-03'},'Jira Values':{'Test Stage':'2603-05'}}));
  const input=I.build(workspace({stories:[staged,fresh,field,both],settings:only([])}));
  const by=new Map(input.stories.map(s=>[s['Issue Key'],s]));
  assert.deepEqual(['Dev Stage','Test Stage'].map(f=>by.get('D-1')[f]),['2603-03',''],'a stage draft: Jira’s Dev Stage');
  assert.equal(by.get('D-2')['Dev Stage'],'','a draft over an empty Jira stage');
  assert.deepEqual(['Analysis Stage','Test Stage','Dev Time'].map(f=>by.get('D-3')[f]),['','2603-04',10],'field edits: Jira’s stages; other drafted fields stay');
  assert.deepEqual(['Dev Stage','Test Stage'].map(f=>by.get('D-4')[f]),['2603-02','2603-05'],'both kinds, read back in the order a cancel restores them');
  assert.equal(staged['Dev Stage'],'2603-05','the workspace row keeps showing the draft');
  const r=new Map(E.plan(input).stories.map(s=>[s.key,s]));
  assert.deepEqual([r.get('D-1').stages['Dev Stage'],r.get('D-1').kept],['2603-03',['Dev Stage']],'Jira’s Dev Stage is fixed, not the draft');
  assert.deepEqual(I.hint(r.get('D-1'),staged,'Dev Stage'),{kind:'suggested',stage:'2603-03'},'Planning suggests Jira’s value under the draft');
  assert.deepEqual([r.get('D-2').kept,r.get('D-2').stages['Dev Stage']],[[],'2603-01'],'a draft over an empty Jira stage is planned like an empty stage');
  assert.deepEqual([r.get('D-3').stages['Test Stage'],r.get('D-3').kept],['2603-04',['Test Stage']]);
  assert.equal(r.get('D-3').stages['Analysis Stage'],'2603-01');
  // A dependency's drafted Dev Stage does not bound its successor; its Jira Dev Stage does.
  const dep=Object.freeze(story('P-1',{Team:'Other','Dev Stage':'2603-05','Local Dev Stage':true,'Jira Dev Stage':'2603-02','Jira Stage Values':{}}));
  const s=E.plan(I.build(workspace({stories:[story('S-1',{Predecessor:'P-1'})],dependencies:[dep],settings:only([])}))).stories[0];
  assert.equal(s.stages['Dev Stage'],'2603-02');
  // The what-if keeps Ready to Test's Dev Stage unless assumeOpen is true.
  const rt=Object.freeze(story('RT-9',{Status:'Ready to Test','Dev Stage':'2603-05','Local Dev Stage':true,'Jira Dev Stage':'2603-04','Jira Stage Values':noStages}));
  assert.equal(I.build({...workspace({stories:[rt],settings:only([])}),ignoreExistingStages:true,assumeOpen:true}).stories[0]['Dev Stage'],null);
}

// ---- Capacity pools: who does each activity ----
{
  const input=I.build(workspace());
  const pool=(extra,activity)=>input.pool(story('X-1',extra),activity);
  assert.equal(pool({},'dev'),'Payments','Dev belongs to the owning team');
  assert.equal(pool({Team:'Framework',Tech:'java'},'dev'),'Framework (java)','Framework has one pool per technology');
  assert.equal(pool({Team:'Framework',Tech:'dotnet'},'dev'),'Framework (dotnet)');
  assert.equal(pool({Team:'Framework'},'dev'),null,'a Framework story without a single technology has no pool');
  assert.equal(pool({Team:'QA1'},'dev'),null,'a test team does not develop');
  assert.equal(pool({Team:'Legacy'},'dev'),'Legacy','a team without a group is a development team');
  assert.equal(pool({Teams:['Payments','QA2','QA10','BA']},'test'),'QA2','the first related Test team, by name with numbers in order');
  assert.equal(pool({Teams:['Payments','QA2','BA']},'analysis'),'BA');
  assert.equal(pool({},'test'),null,'no related Test team, no Test capacity');
  assert.equal(pool({},'analysis'),null);
  assert.equal(pool({Team:'QA1'},'test'),'QA1','without related teams the owning team counts');
  assert.equal(pool({Teams:['Payments','QA1','BA']},'ux'),null,'UX has no capacity');
}

// ---- Capacity: asked from the page per team, technology and stage ----
{
  const asked=[];
  const input=I.build(workspace({capacity:(team,technology,stage)=>{asked.push([team,technology,stage]);return team==='Payments'?120:null;}}));
  const payments=input.pool(story('P-1'),'dev'),java=input.pool(story('F-1',{Team:'Framework',Tech:'java'}),'dev'),qa=input.pool(story('Q-1',{Teams:['Payments','QA1']}),'test');
  assert.equal(input.capacity(payments,'dev','2603-03'),120);
  assert.equal(input.capacity(java,'dev','2603-02'),null,'unknown capacity stays unknown');
  assert.equal(input.capacity(qa,'test','2603-04'),null);
  assert.deepEqual(asked,[['Payments',undefined,'2603-03'],['Framework','java','2603-02'],['QA1',undefined,'2603-04']]);
  // End to end: two 10 h stories on a team with 10 h a stage are spread over two stages.
  const by=planOf(workspace({stories:[story('C-1'),story('C-2')],settings:only(['P06']),capacity:team=>team==='Payments'?10:null}));
  assert.deepEqual([by.get('C-1').stages['Dev Stage'],by.get('C-2').stages['Dev Stage']],['2603-01','2603-02']);
  // Another team's stories do not use this team's capacity.
  const two=planOf(workspace({stories:[story('C-1'),story('D-1',{Team:'Mobile'})],settings:only(['P06']),capacity:()=>10}));
  assert.deepEqual([two.get('C-1').stages['Dev Stage'],two.get('D-1').stages['Dev Stage']],['2603-01','2603-01']);
}

// ---- What Planning shows under a story's stage ----
{
  const suggested={status:'Suggested',stages:{'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-03','Test Stage':'2603-04'}};
  assert.deepEqual(I.hint(suggested,{'Dev Stage':'2603-01','Test Stage':'2603-04'},'Dev Stage'),{kind:'suggested',stage:'2603-03'});
  assert.equal(I.hint(suggested,{'Dev Stage':'2603-03'},'Dev Stage'),null,'nothing to say when the story is already in the suggested stage');
  assert.equal(I.hint(suggested,{'Dev Stage':'2603-01','Test Stage':'2603-04'},'Test Stage'),null);
  assert.deepEqual(I.hint(suggested,{},'Test Stage'),{kind:'suggested',stage:'2603-04'},'a stage that is not set yet');
  assert.deepEqual(I.hint(suggested,{'Test Stage':''},'Test Stage'),{kind:'suggested',stage:'2603-04'});
  assert.equal(I.hint(suggested,{'Analysis Stage':'2603-01'},'Analysis Stage'),null,'no stage is suggested for an activity the story does not need');
  assert.deepEqual(I.hint({status:'No Valid Stage',severity:'red',stages:null},{},'Dev Stage'),{kind:'none',severity:'red'});
  assert.deepEqual(I.hint({status:'No Valid Stage',severity:'yellow',stages:null},{'Dev Stage':'2603-02'},'Dev Stage'),{kind:'none',severity:'yellow'});
  assert.deepEqual(I.hint({status:'No Valid Stage',severity:null,stages:null},{},'Dev Stage'),{kind:'none',severity:null});
  assert.equal(I.hint({status:'No Valid Stage',severity:'red',stages:null},{},'Test Stage'),null,'the flag is shown once, on Dev Stage');
  assert.equal(I.hint({status:'Cancelled',stages:null},{},'Dev Stage'),null);
  assert.equal(I.hint({status:'Finished',stages:null},{'Dev Stage':'2603-01'},'Dev Stage'),null,'a Closed story shows nothing');
  assert.equal(I.hint({status:'Kept',stages:null},{'Dev Stage':'2603-01'},'Dev Stage'),null,'nor does a Reopen story');
  assert.equal(I.take({status:'Kept',stages:null},{}),null);
  assert.deepEqual(I.stageLoad(new Map([['R',{status:'Kept',stages:null}],['Q',{status:'Kept',stages:null}]]),[story('R',{'Dev Stage':'2603-02'}),story('Q',{Status:'Reopen'})],S.slice(0,4),'Dev Stage',s=>s['Dev Time']),
    {planned:[0,10,0,0],unplaced:0},'a Reopen story counts at its own stage, and one without a stage is not waiting for one');
  // Ready to Test: only Test is planned, so its "No valid stage" is shown on Test Stage.
  const rtNone={status:'No Valid Stage',severity:'yellow',testOnly:true,stages:null};
  assert.deepEqual(I.hint(rtNone,{},'Test Stage'),{kind:'none',severity:'yellow'});
  assert.equal(I.hint(rtNone,{},'Dev Stage'),null);
  const rt={status:'Suggested',testOnly:true,stages:{'Analysis Stage':'2603-01','UX Stage':null,'Dev Stage':'2603-03','Test Stage':'2603-05'}};
  const rtRecord={'Analysis Stage':'2603-01','Dev Stage':'2603-03','Test Stage':'2603-04'};
  assert.deepEqual(I.hint(rt,rtRecord,'Test Stage'),{kind:'suggested',stage:'2603-05'});
  assert.equal(I.hint(rt,rtRecord,'Dev Stage'),null);
  assert.deepEqual(I.take(rt,rtRecord),{save:[{field:'Test Stage',from:'2603-04',to:'2603-05'}],skipped:[]},'only the Test Stage is saved');
  assert.equal(I.hint(undefined,{},'Dev Stage'),null,'a story that is not part of the plan');
}

// ---- "Use these stages": what is saved as a draft, in which order ----
{
  const r={status:'Suggested',stages:{'Analysis Stage':'2603-01','UX Stage':'2603-02','Dev Stage':'2603-03','Test Stage':'2603-04'}};
  assert.deepEqual(I.take(r,{'Analysis Stage':'','UX Stage':'','Dev Stage':'2603-02','Test Stage':'2603-03'}),{
    save:[{field:'Dev Stage',from:'2603-02',to:'2603-03'},{field:'Analysis Stage',from:'',to:'2603-01'},{field:'Test Stage',from:'2603-03',to:'2603-04'},{field:'UX Stage',from:'',to:'2603-02'}],
    skipped:[]},'Dev first, then Analysis, Test and UX');
  assert.deepEqual(I.take(r,{'Analysis Stage':'2603-01','UX Stage':'2603-02','Dev Stage':'2603-03','Test Stage':'2603-02'}),{save:[{field:'Test Stage',from:'2603-02',to:'2603-04'}],skipped:[]},'only what differs');
  assert.deepEqual(I.take(r,{'Analysis Stage':'2603-01','UX Stage':'2603-02','Dev Stage':'2603-03','Test Stage':'2603-04'}),{save:[],skipped:[]});
  const noAnalysis={status:'Suggested',stages:{'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-02','Test Stage':'2603-02'}};
  assert.deepEqual(I.take(noAnalysis,{'Analysis Stage':'2603-01','Dev Stage':'2603-01','Test Stage':'2603-02'}).save,[{field:'Dev Stage',from:'2603-01',to:'2603-02'}],'an activity that is not needed is left as it is');
  assert.equal(I.take({status:'No Valid Stage',stages:null},{}),null);
  assert.equal(I.take({status:'Finished',stages:null},{}),null);
  assert.equal(I.take(undefined,{}),null);
}
// ---- stageLoad: hours by suggested stage (Planning suggestion mode) ----
{
  const S4=S.slice(0,4),rec=(k,extra)=>story(k,extra);
  const records=[rec('A'),rec('B',{'Dev Time':4}),rec('C',{'Dev Stage':'2603-03',Status:'Closed'}),rec('D',{Status:'Cancelled'}),rec('E'),rec('F')];
  const byKey=new Map([['A',{status:'Suggested',stages:{'Dev Stage':'2603-02'}}],['B',{status:'Suggested',stages:{'Dev Stage':'2603-02'}}],
    ['C',{status:'Finished',stages:null}],['D',{status:'Cancelled',stages:null}],['E',{status:'No Valid Stage',stages:null}]]);
  const r=I.stageLoad(byKey,records,S4,'Dev Stage',s=>s['Dev Time']);
  assert.deepEqual(r,{planned:[0,14,10,0],unplaced:2},'suggested, finished at its own stage, cancelled skipped, E and F unplaced');
  // As if the suggestions were taken: a story the plan cannot place keeps its current stage (taking moves nothing).
  const kept=I.stageLoad(new Map([['E',{status:'No Valid Stage',stages:null}]]),[rec('E',{'Dev Stage':'2603-04'}),rec('F',{'Dev Stage':'2603-04','Dev Time':3}),rec('G')],S4,'Dev Stage',s=>s['Dev Time']);
  assert.deepEqual(kept,{planned:[0,0,0,13],unplaced:1},'No Valid Stage and unplanned stories stay at their current stage; only G, with none, is unplaced');
  // A suggestion that leaves a stage empty keeps the story's current stage for that field, as take() does.
  assert.deepEqual(I.stageLoad(new Map([['A',{status:'Suggested',stages:{'Dev Stage':null,'Test Stage':'2603-03'}}]]),[rec('A',{'Dev Stage':'2603-01'})],S4,'Dev Stage',s=>s['Dev Time']),{planned:[10,0,0,0],unplaced:0},'test-only suggestion keeps its Dev Stage');
  assert.deepEqual(I.stageLoad(new Map([['A',{status:'Suggested',stages:{'Dev Stage':'2603-08'}}]]),[rec('A')],S4,'Dev Stage',()=>null).planned,[0,0,0,0],'outside the list or unknown hours add nothing');
  assert.deepEqual(I.stageLoad(new Map([['A',{status:'Suggested',stages:{'Dev Stage':'2603-01','Test Stage':null}}]]),[rec('A')],S4,'Test Stage',s=>s['Test Time']),{planned:[0,0,0,0],unplaced:0},'no test needed: no hours, not unplaced');
}
console.log('stage-plan-input tests passed');
