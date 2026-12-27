// Stage suggestion scoring, plan search and final validation, criteria P01–P06 (app/web/stage-plan-engine.js).
// Run: node tests/stage-plan-engine.test.cjs
const assert=require('node:assert/strict');
const R=require('../app/web/stage-plan-rules.js');
const E=require('../app/web/stage-plan-engine.js');

const S=Array.from({length:8},(_,i)=>'2603-0'+(i+1));
const RANGES={dev:{first:'2603-01',last:'2603-06'},test:{first:'2603-02',last:'2603-07'}};
const ALL=['P01','P02','P03','P04','P05','P06'];
// A story with nothing optional: no analysis, no UX, 10 h Dev, 5 h Test and no stage yet.
const story=(key,extra={})=>({'Issue Key':key,Status:'Open','Analysis Level':'No Need','UI UX Requirement':null,'Dev Time':10,'Test Time':5,...extra});
// A profile with only the named criteria switched on; weights: {P02:10} replaces the default 100.
const only=(ids,weights={},extra={})=>({criteria:Object.fromEntries(ALL.map(id=>[id,{enabled:ids.includes(id),weight:weights[id]??100}])),...extra});
const run=(stories,extra={})=>{const r=E.plan({stories,stageList:S,ranges:RANGES,...extra});return {r,by:new Map(r.stories.map(s=>[s.key,s]))};};
const stage=(by,key,field='Dev Stage')=>by.get(key).stages[field];
const row=(by,key,id,activity)=>by.get(key).score.rows.find(r=>r.id===id&&(activity===undefined||r.activity===activity));
const near=(actual,expected,message)=>assert.ok(Math.abs(actual-expected)<1e-9,`${message||'value'}: ${actual} is not ${expected}`);
// One capacity pool for the named activity, with the same hours in every stage.
const pooled=(activity,name,hours,base={})=>({pool:(s,a)=>a===activity?name:null,capacity:()=>hours,baseLoad:(p,a,st)=>base[st]||0});

// ---- P02: recursive dependency impact ----
{
  const deps=[story('B',{Predecessor:'A','Dev Time':8}),story('C',{Predecessor:'A','Dev Time':null}),story('D',{Predecessor:'B C','Dev Time':5}),story('E',{Predecessor:'D','Dev Time':3}),
    story('X',{Predecessor:'A',Status:'Cancelled','Dev Time':50}),story('Y',{Predecessor:'X','Dev Time':100}),story('Q',{Predecessor:'P','Dev Time':7})];
  const c=R.context({stories:[story('A',{Successor:'GHOST-1'}),story('P',{Predecessor:'Q'})],dependencies:deps,stageList:S,ranges:RANGES});
  const a=E.impact(c,'A');
  assert.equal(a.hours,16,'B 8 + D 5 + E 3; D is counted once; the Cancelled X and everything behind it do not exist');
  assert.deepEqual(a.levels,[{level:1,hours:8,stories:['B','C','GHOST-1']},{level:2,hours:5,stories:['D']},{level:3,hours:3,stories:['E']}]);
  assert.equal(a.count,5);
  assert.equal(a.incomplete,true,'a missing Dev Time is reported, not counted as zero');
  assert.deepEqual(a.missing,['C','GHOST-1']);
  const p=E.impact(c,'P');
  assert.equal(p.hours,7,'a cycle ends at the starting story, which is not counted');
  assert.equal(p.incomplete,false);
}

// ---- Fixed ranges: hours are scored against the PI's range, never against the other stories of the plan ----
{ // values outside the range clamp
  assert.equal(E.rangeScore(250,{lo:0,hi:200}),1);
  assert.equal(E.rangeScore(-5,{lo:0,hi:200}),0);
  near(E.rangeScore(54,{lo:0,hi:200}),0.27);
  near(E.rangeScore(30,{lo:20,hi:40}),0.5);
  assert.equal(E.rangeScore(10,{lo:20,hi:40}),0,'below lo scores zero');
}
{ // an unrelated story does not change P02/P04 scores
  const deps=[story('A-S',{Predecessor:'A','Dev Time':30}),story('BIG-S',{Predecessor:'BIG','Dev Time':400})];
  const ab=[story('A',{'Test Time':12}),story('B',{'Test Time':3})],big=story('BIG',{'Test Time':400});
  const without=run(ab,{dependencies:deps}).by,withBig=run([...ab,big],{dependencies:deps}).by;
  for(const id of ['P02','P04'])assert.equal(row(withBig,'A',id).normalized,row(without,'A',id).normalized,id+' of A does not depend on BIG');
  near(row(without,'A','P02').normalized,30/200,'30 h in the default 0-200 h range');
  near(row(without,'A','P04').normalized,12/40,'12 h in the default 0-40 h range');
  assert.equal(row(withBig,'BIG','P04').normalized,1,'400 h clamps to the top of the range');
  const narrow=run(ab,{dependencies:deps,profile:{valueRanges:{P02:{lo:0,hi:60,source:'admin',sample:3}}}}).by;
  near(row(narrow,'A','P02').normalized,0.5,'the profile range is used; extra fields are ignored');
}
// ---- P03: rank-order centroid ----
{
  const roc=list=>E.rocScores(new Map(list.map((v,i)=>['k'+i,v])));
  assert.deepEqual(roc([7]).get('k0'),{score:1,position:1,of:1});
  const tens=roc([10,20,40]),ones=roc([1,2,3]);
  [1,5/11,2/11].forEach((x,i)=>near(tens.get('k'+i).score,x,'rank '+[10,20,40][i]));
  near(tens.get('k1').score,0.4545454545,'');assert.ok(Math.abs(tens.get('k2').score-0.1818)<1e-4);
  assert.deepEqual([...ones.values()],[...tens.values()],'only the order counts, not the distance between ranks');
  const tied=roc([10,10,20]);
  for(const k of ['k0','k1'])assert.deepEqual(tied.get(k),{score:1,position:1,of:2},'equal ranks share a position');
  near(tied.get('k2').score,1/3);
  assert.deepEqual(roc([5,null]).get('k1'),{score:0,position:null,of:1},'no rank scores zero');
}
// ---- P06: smooth load penalty -u^2 plus squared overload above 100 % ----
{
  near(E.overloadScore(1,1.1),-1);
  near(E.overloadScore(0.4,1.1),-0.16);
  near(E.overloadScore(1.05,1.1),-(1.05**2)-0.25);
  near(E.overloadScore(1.1,1.1),-(1.1**2)-1,'one full overload weight plus -u^2 at the overload point');
  near(E.overloadScore(1.2,1.1),-(1.2**2)-4);
  near(E.overloadScore(1.5,1.1),-(1.5**2)-25,'no lower limit: piling on more always costs more');
  near(E.overloadScore(1.25,1.5),-(1.25**2)-0.25);
  near(E.overloadScore(1.5,1.5),-(1.5**2)-1);
  // Capacity 0: the load counts against 1 hour, so the penalty is finite and grows with the load.
  const {r,by}=run([story('Z-1')],{profile:only(['P06']),...pooled('dev','T',0)});
  const close=(actual,expected,message)=>assert.ok(Math.abs(actual/expected-1)<1e-9,`${message}: ${actual} is not ${expected}`);   // 1.1 - 1 is not exactly 0.1
  close(r.total,100*(-(10**2)-(((10-1)/0.1)**2)),'10 h on no capacity');
  assert.ok(Number.isFinite(r.total));
  assert.equal(row(by,'Z-1','P06','dev').status,'T has no Dev capacity in '+stage(by,'Z-1'));
  close(run([story('Z-1',{'Dev Time':20})],{profile:only(['P06']),...pooled('dev','T',0)}).r.total,100*(-(20**2)-(((20-1)/0.1)**2)),'more load on no capacity costs more');
}
// ---- Profile: ranges and the overload point are checked; old keys are ignored ----
{
  assert.deepEqual(E.DEFAULT_PROFILE.valueRanges,{P02:{lo:0,hi:200},P04:{lo:0,hi:40},P05:{lo:0,hi:40}});
  assert.equal(E.DEFAULT_PROFILE.overloadFullAt,1.1);
  assert.throws(()=>E.profile({valueRanges:{P02:{lo:5,hi:5}}}),/range/i);
  assert.throws(()=>E.profile({valueRanges:{P04:{lo:-1,hi:5}}}),/range/i);
  assert.throws(()=>E.profile({valueRanges:{P05:{lo:0,hi:NaN}}}),/range/i);
  assert.throws(()=>E.profile({overloadFullAt:1}),/overload/i);
  assert.throws(()=>E.profile({overloadFullAt:Infinity}),/overload/i);
  assert.doesNotThrow(()=>E.profile({normalization:'rank'}));
  assert.doesNotThrow(()=>E.profile({capacityScores:{far:-3},criteria:{P02:{normalization:'guess'}}}));
  const p=E.profile({valueRanges:{P02:{hi:120,source:'history'}},overloadFullAt:2});
  assert.deepEqual([p.valueRanges.P02,p.valueRanges.P04,p.overloadFullAt],[{lo:0,hi:120},{lo:0,hi:40},2]);
  assert.equal('normalization' in p||'capacityScores' in p,false);
}
// ---- P06: counted once per pool and stage; story rows split it by hours ----
{ // A CC range with a single Dev stage forces both stories into 01: 6 h + 18 h on 16 h is 150 %, the overload point here.
  const ranges={dev:{first:'2603-01',last:'2603-01'},test:{first:'2603-02',last:'2603-07'}};
  const two=[story('S6',{'Dev Time':6}),story('S18',{'Dev Time':18})];
  const go=profile=>{const r=E.plan({stories:two,stageList:S,ranges,profile,...pooled('dev','T',16)});return {r,by:new Map(r.stories.map(s=>[s.key,s]))};};
  const on=go({overloadFullAt:1.5}),off=go(only(ALL.filter(id=>id!=='P06'),{},{overloadFullAt:1.5}));
  for(const k of ['S6','S18'])assert.equal(stage(on.by,k),'2603-01');
  near(on.r.total-off.r.total,-325,'one smooth load + overload penalty for the one pool and stage');
  const a=row(on.by,'S6','P06','dev'),b=row(on.by,'S18','P06','dev');
  near(a.points,-81.25,'6 h of the 24 h');near(b.points,-243.75,'18 h of the 24 h');near(a.points+b.points,-325);
  assert.deepEqual([a.utilization,a.fullAt,a.normalized],[1.5,1.5,-3.25]);
  near(a.share,0.25);near(b.share,0.75);
  assert.equal(on.r.capacity.find(x=>x.stage==='2603-01').score,-3.25);
  for(const s of on.r.stories)near(s.score.rows.reduce((t,x)=>t+x.points,0),s.score.total,s.key+' rows add up to its score');
  near(on.r.stories.reduce((t,s)=>t+s.score.total,0),on.r.total,'the plan total is the sum of its stories');
}
// ---- Reasons rows carry the new fields ----
{
  const {by}=run([story('N-1',{'Change BacklogRank':4}),story('N-2',{'Change BacklogRank':9})],{dependencies:[story('N-S',{Predecessor:'N-1','Dev Time':20})],...pooled('dev','T',40)});
  const p02=row(by,'N-1','P02'),p03=row(by,'N-2','P03'),p04=row(by,'N-1','P04'),p06=row(by,'N-1','P06','dev');
  assert.deepEqual([p02.raw,p02.range,p02.normalized],[20,{lo:0,hi:200},0.1]);
  assert.deepEqual(p04.range,{lo:0,hi:40});
  assert.deepEqual([p03.raw,p03.position,p03.of],[9,2,2]);
  near(p03.normalized,1/3);
  assert.deepEqual([stage(by,'N-1'),stage(by,'N-2')],['2603-01','2603-01'],'20 h of 40 h fits');
  assert.deepEqual([p06.utilization,p06.fullAt,p06.share,p06.normalized,p06.points],[0.5,1.1,0.5,-0.25,-12.5]);
  assert.equal(p06.status,'50% of T Dev capacity used in 2603-01');
}

// ---- Baseline ----
{ // Default profile, one story: No Need pulls Dev to 01 and its Test Time pulls Test to the first Test stage.
  const {r,by}=run([story('A-1')]);
  assert.equal(by.get('A-1').status,'Suggested');
  assert.deepEqual(by.get('A-1').stages,{'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-01','Test Stage':'2603-02'});
  near(r.total,187.5,'P05 100 x 10/40 h x 5 + P04 100 x 5/40 h x 5 stages before 06');
  assert.equal(r.validation.passed,true);
  assert.ok(r.validation.checks>0);
  assert.deepEqual(by.get('A-1').validation,{passed:true});
  assert.deepEqual([r.search.method,r.search.provenBest],['exhaustive',true]);
}
{ // With every criterion off nothing is preferred, so the earliest valid stages are taken.
  const {r,by}=run([story('A-1',{'Analysis Level':'Use Case','Analysis Time':4,'UI UX Requirement':'Need','UI UX Time':2})],{profile:only([])});
  assert.deepEqual(by.get('A-1').stages,{'Analysis Stage':'2603-01','UX Stage':'2603-01','Dev Stage':'2603-02','Test Stage':'2603-02'});
  assert.equal(r.total,0);
}

// ---- P01: one stage between a predecessor and its dependent story ----
{
  const pair=[story('P-1'),story('S-1',{Predecessor:'P-1'})];
  let {r,by}=run(pair,{profile:only(['P01'])});
  assert.deepEqual([stage(by,'P-1'),stage(by,'S-1')],['2603-01','2603-02']);
  near(r.total,100);
  ({r,by}=run(pair,{profile:only(['P01'],{},{gapScores:{same:1,one:0,more:0}})}));
  assert.deepEqual([stage(by,'P-1'),stage(by,'S-1')],['2603-01','2603-01'],'the gap scores are settings');
  ({by}=run([story('A'),story('B',{Predecessor:'A'}),story('C',{Predecessor:'B'})],{profile:only(['P01'])}));
  assert.deepEqual(['A','B','C'].map(k=>stage(by,k)),['2603-01','2603-02','2603-03']);
  // Fixed predecessors at 02 and 04: at 04 the gaps score (0.5+0)/2, at 05 (0.5+1)/2, at 06 (0.5+0.5)/2.
  ({r,by}=run([story('S-2',{Predecessor:'F-1 F-2'})],{dependencies:[story('F-1',{'Dev Stage':'2603-02'}),story('F-2',{'Dev Stage':'2603-04'})],profile:only(['P01'])}));
  assert.equal(stage(by,'S-2'),'2603-05');
  near(row(by,'S-2','P01').normalized,0.75);
  near(r.total,75);
  assert.equal(row(run([story('L-1')],{profile:only(['P01'])}).by,'L-1','P01').applicable,false,'no predecessor, no gap to score');
  // A predecessor finished in the basket before this one counts as one stage before 01.
  ({by}=run([story('S-3',{Predecessor:'F-3'})],{dependencies:[story('F-3',{'Dev Stage':'2602-08'})],profile:only(['P01'],{},{gapScores:{same:0,one:0,more:1}})}));
  assert.equal(stage(by,'S-3'),'2603-02','01 is one stage after it, 02 is two');
}

// ---- P02 against P06: the story with more dependent work gets the early stage ----
{ // Dev capacity 10 h a stage, so the two 10 h stories cannot share one (200 % is the highest penalty).
  const input={dependencies:[story('W-1',{Predecessor:'X-1','Dev Time':40,'Dev Stage':'2603-06'})],profile:only(['P02','P06']),...pooled('dev','T',10)};
  const {r,by}=run([story('Y-1'),story('X-1')],input);
  assert.deepEqual([stage(by,'X-1'),stage(by,'Y-1')],['2603-01','2603-02']);
  near(r.total,-100,'X: P02 100 x 40/200 h x 5 stages + P06 -100 on X + P06 -100 on Y');
  const p02=row(by,'X-1','P02'),p06=row(by,'X-1','P06','dev');
  assert.deepEqual([p02.raw,p02.normalized,p02.stagesAhead,p02.points,p02.effect],[40,0.2,5,100,'Positive']);
  assert.deepEqual([p06.utilization,p06.share,p06.normalized,p06.points,p06.effect],[1,1,-1,-100,'Negative'],'full stage scores -u^2 = -1');
  assert.equal(by.get('X-1').impact.hours,40);
  assert.equal(row(by,'Y-1','P02').points,0);
}

// ---- P03: Parent Backlog Rank, a lower positive number being the higher priority ----
{
  const {by}=run([story('Y-1',{'Change BacklogRank':5}),story('X-1',{'Change BacklogRank':1})],{profile:only(['P03','P06']),...pooled('dev','T',10)});
  assert.deepEqual([stage(by,'X-1'),stage(by,'Y-1')],['2603-01','2603-02']);
  const ranked=[story('R-1',{'Change BacklogRank':1}),story('R-2',{'Change BacklogRank':'2'}),story('R-3',{'Change BacklogRank':10}),story('R-4'),story('R-5',{'Change BacklogRank':0})];
  const by3=run(ranked,{profile:only(['P03'])}).by;
  near(row(by3,'R-1','P03').normalized,1);near(row(by3,'R-2','P03').normalized,5/11);near(row(by3,'R-3','P03').normalized,2/11);
  assert.deepEqual([row(by3,'R-2','P03').position,row(by3,'R-2','P03').of],[2,3],'ranks 1, 2 and 10: positions 1 to 3, whatever the distance');
  for(const k of ['R-4','R-5'])assert.deepEqual([row(by3,k,'P03').applicable,row(by3,k,'P03').points,row(by3,k,'P03').position],[false,0,null],k+' has no usable rank');
}

// ---- P04: more Test Time scores on Dev priority; smooth P06 spreads Test load across stages ----
{ // Test capacity 30 h a stage: T-1 (30 h) takes Test 03 while T-2 (10 h) and T-0 (5 h) share 02.
  const {r,by}=run([story('T-2',{'Test Time':10}),story('T-1',{'Test Time':30}),story('T-0',{'Test Time':0})],{profile:only(['P04','P06']),...pooled('test','QA',30)});
  assert.deepEqual([stage(by,'T-1','Test Stage'),stage(by,'T-2','Test Stage')],['2603-03','2603-02']);
  near(r.total,100*(0.75*5+0.25*5+E.overloadScore(1/3,1.1)+E.overloadScore(1,1.1)),'P04 on Dev 01 plus Test P06 on 02 (10/30) and 03 (30/30)');
  assert.equal(row(by,'T-0','P04').applicable,false,'P04 needs a Test Time above zero');
  assert.equal(row(by,'T-1','P04').activity,'dev');
  assert.equal(stage(by,'T-1'),'2603-01','all stories start Dev in 01 with no Dev cap');
  assert.equal(by.get('T-1').score.rows.filter(x=>x.id==='P04').length,1);
}

// ---- P05: Dev Time scores on Dev priority; Analysis capacity balances Analysis Stages ----
{ // Analysis capacity 20 h a stage: smooth P06 spreads A-2 (5 h) and A-1 (20 h) across 01 and 02.
  const an={'Analysis Level':'Use Case'};
  const {r,by}=run([story('A-2',{...an,'Analysis Time':5}),story('A-1',{...an,'Analysis Time':20})],{profile:only(['P05','P06']),...pooled('analysis','AN',20)});
  assert.deepEqual([stage(by,'A-2','Analysis Stage'),stage(by,'A-2')],['2603-01','2603-02']);
  assert.deepEqual([stage(by,'A-1','Analysis Stage'),stage(by,'A-1')],['2603-02','2603-03'],'Dev follows the later Analysis');
  near(r.total,100*(0.25*4+0.25*3-0.0625-1),'P05 Dev Time plus Analysis P06 on 01 (5/20) and 02 (20/20)');
  assert.equal(row(run([story('N-1')],{profile:only(['P05'])}).by,'N-1','P05').applicable,true,'P05 tracks Dev Time on stories that need Dev');
}

// ---- P06: capacity balancing (smooth -u^2 spreads stories across stages) ----
{
  const three=[story('C-1'),story('C-2'),story('C-3')];
  let {r,by}=run(three,{profile:only(['P06']),...pooled('dev','T',20)});
  assert.deepEqual(three.map(s=>stage(by,s['Issue Key'])),['2603-01','2603-02','2603-03']);
  near(r.total,-75,'three stages at 50 %: 3 x 100 x -0.25');
  assert.deepEqual(r.capacity.find(b=>b.stage==='2603-02'),{pool:'T',activity:'dev',stage:'2603-02',load:10,capacity:20,utilization:0.5,score:-0.25});
  // 15 h already assigned in 01 by work outside the plan: all three stories avoid 01.
  ({by}=run(three,{profile:only(['P06']),...pooled('dev','T',20,{'2603-01':15})}));
  assert.deepEqual(three.map(s=>stage(by,s['Issue Key'])),['2603-02','2603-03','2603-04']);
  // A story of the plan that gets no suggestion still fills its current stage.
  ({by}=run([story('N-1',{'Test Time':null,'Dev Time':15,'Dev Stage':'2603-01'}),story('C-1'),story('C-2')],{profile:only(['P06']),...pooled('dev','T',20)}));
  assert.equal(by.get('N-1').status,'No Valid Stage');
  assert.deepEqual([stage(by,'C-1'),stage(by,'C-2')],['2603-02','2603-03']);
  // Unsuggested hours raise the utilization but carry no share: the one suggested story there carries the whole penalty.
  ({r,by}=run([story('C-1')],{profile:only(['P06']),pool:()=>'T',capacity:()=>20,baseLoad:()=>15}));
  near(r.total,100*(E.overloadScore(1.25,1.1)+E.overloadScore(1,1.1)),'25/20 on Dev (-781.25) plus 20/20 on Test (-100)');
  near(row(by,'C-1','P06','dev').share,1);
  // No capacity defined for the activity: the criterion does not apply.
  ({by}=run(three,{profile:only(['P06']),pool:()=>'T',capacity:()=>null}));
  assert.deepEqual(three.map(s=>stage(by,s['Issue Key'])),['2603-01','2603-01','2603-01']);
  assert.equal(row(by,'C-1','P06').applicable,false);
}

// ---- Finished stories keep their stages, and their hours stay in their stage ----
{ // 10 h stories on 20 h stages; the Closed story already holds 15 h of 01, so the open ones go elsewhere.
  const {r,by}=run([story('D-1',{Status:'Closed','Dev Time':15,'Dev Stage':'2603-01'}),story('O-1'),story('O-2',{Predecessor:'D-1'})],{profile:only(['P06']),...pooled('dev','T',20)});
  assert.deepEqual([by.get('D-1').status,by.get('D-1').stages],['Finished',null]);
  assert.equal(r.suggested,2);
  assert.notEqual(stage(by,'O-1'),'2603-01');
  assert.notEqual(stage(by,'O-2'),'2603-01');
  assert.equal(r.capacity.find(b=>b.stage==='2603-01')?.load??15,15,'nothing new is put next to the finished work in 01');
}

// ---- Ready to Test: only the Test Stage is suggested; the other stages and their hours stay ----
{ // QA has 30 h a stage. The Ready to Test story's 30 h of testing and the open story's 10 h cannot share one.
  const rt=story('RT-1',{Status:'Ready to Test','Analysis Level':'Use Case','Analysis Time':4,'Analysis Stage':'2603-01','Dev Stage':'2603-03','Dev Time':15,'Test Time':30});
  const caps={pool:(s,a)=>a==='test'?'QA':a==='dev'?'T':null,capacity:(p,a)=>a==='test'?30:20};
  const {r,by}=run([rt,story('O-1',{'Test Time':10}),story('O-2',{Predecessor:'RT-1'})],{profile:only(['P04','P06']),...caps});
  const x=by.get('RT-1');
  assert.deepEqual([x.status,x.testOnly],['Suggested',true]);
  assert.deepEqual(x.stages,{'Analysis Stage':'2603-01','UX Stage':null,'Dev Stage':'2603-03','Test Stage':'2603-03'},'Test as early as its Dev allows');
  assert.notEqual(stage(by,'O-1','Test Stage'),'2603-03','the open story’s test goes elsewhere');
  assert.ok(stage(by,'O-2')>='2603-03','its Dev Stage still bounds its successor');
  assert.deepEqual([...new Set(x.score.rows.map(y=>y.id))].sort(),['P06'],'only Test capacity counts for Ready to Test');
  assert.deepEqual(x.score.rows.filter(y=>y.id==='P06').map(y=>y.activity),['test']);
  // Its 15 h of Dev stay in 03, so another 10 h story there would be 125 % of the 20 h.
  assert.deepEqual([stage(by,'O-1'),stage(by,'O-2')].filter(d=>d==='2603-03'),[],'its Dev hours stay in its Dev Stage');
  assert.equal(r.alternatives('RT-1'),null,'there are no Dev stages to compare');
  assert.equal(r.validation.passed,true);
  // Test Time missing: no valid stage, flagged yellow, while its successor is still planned.
  const m=run([story('RT-2',{Status:'Ready to Test','Test Time':null,'Dev Stage':'2603-02'}),story('O-3',{Predecessor:'RT-2'})]).by;
  assert.deepEqual([m.get('RT-2').status,m.get('RT-2').severity],['No Valid Stage','red']);
  assert.equal(m.get('O-3').status,'Suggested');
  // Dev after the plan: no Test stage of this plan can follow it.
  const late=run([story('RT-3',{Status:'Ready to Test','Dev Stage':'2604-01'})]).by.get('RT-3');
  assert.deepEqual([late.status,late.testOnly,late.reasons.map(y=>y.rule)],['No Valid Stage',true,['R08','R10']]);
}

// ---- Rule 3: stages entered in Jira are kept; only the empty ones are suggested ----
{ // 10 h of Dev a stage. K-1 keeps its Dev in 03, K-2 follows its own kept Analysis, K-3 has every stage entered.
  const stories=[story('K-1',{'Dev Stage':'2603-03'}),story('K-2',{'Analysis Level':'Use Case','Analysis Time':4,'Analysis Stage':'2603-02'}),
    story('K-3',{'Dev Stage':'2603-02','Test Stage':'2603-04'}),story('K-4'),story('K-5',{'Analysis Level':'Use Case','Analysis Time':4,'Analysis Stage':'2602-07'})];
  const {r,by}=run(stories,pooled('dev','T',10));
  assert.deepEqual(by.get('K-1').stages,{'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-03','Test Stage':'2603-03'},'Dev kept, Test planned after it');
  assert.deepEqual(by.get('K-1').kept,['Dev Stage']);
  assert.equal(stage(by,'K-2','Analysis Stage'),'2603-02');
  assert.equal(stage(by,'K-2'),'2603-04','after its kept Analysis, and not in 03, which K-1 keeps full');
  assert.deepEqual(by.get('K-3').stages,{'Analysis Stage':null,'UX Stage':null,'Dev Stage':'2603-02','Test Stage':'2603-04'},'every stage entered: nothing changes');
  assert.deepEqual(by.get('K-3').kept,['Dev Stage','Test Stage']);
  assert.equal(by.get('K-3').status,'Suggested');
  assert.equal(stage(by,'K-5','Analysis Stage'),'2602-07','a kept stage outside this plan comes back as it is');
  assert.equal(r.alternatives('K-1'),null,'a kept Dev Stage has no other stage to compare');
  assert.ok(r.alternatives('K-2'));
  for(const key of ['K-1','K-3']){
    for(const id of ['P01','P02','P03'])assert.deepEqual([row(by,key,id).applicable,row(by,key,id).points],[false,0],key+' '+id+': its Dev is not chosen');
    assert.match(row(by,key,'P02').status,/entered in Jira/);
  }
  for(const s of r.stories)near(s.score.rows.reduce((t,x)=>t+x.points,0),s.score.total,s.key+' rows add up to its score');
  assert.equal(r.validation.passed,true);
  assert.deepEqual(R.validate(R.context({stories,stageList:S,ranges:RANGES}),new Map(r.stories.map(s=>[s.key,s.stages]))).violations,[]);
}

// ---- Rule 9: Ready to Demo checks missingTimes; Ready to Implement gets no Analysis Stage ----
{
  const {r,by}=run([story('RD-1',{Status:'Ready to Demo','Dev Stage':'2603-02','Dev Time':null}),story('RI-1',{Status:'Ready to Implement','Analysis Level':'Use Case','Analysis Time':null}),
    story('RI-2',{Status:'Dev Resolve','Analysis Level':'Use Case','Analysis Time':3,'Analysis Stage':'2603-02'})]);
  assert.deepEqual([by.get('RD-1').status,by.get('RD-1').stages],['No Valid Stage',null]);
  assert.equal(by.get('RI-1').status,'No Valid Stage');
  assert.equal(by.get('RI-2').status,'Suggested');
  assert.deepEqual([stage(by,'RI-2','Analysis Stage'),stage(by,'RI-2')],['2603-02','2603-03']);
  assert.equal(r.validation.passed,true);
}

// ---- In Progress and Reopen are not gated by stage-plan-rules.js ----
{
  const {r,by}=run([story('IP-1',{Status:'In Progress','Analysis Level':'Use Case','Analysis Time':4,'UI UX Requirement':'Need','UI UX Time':2}),
    story('RE-1',{Status:'Reopen','Dev Stage':'2603-01','Test Stage':'2603-02'}),story('RE-2',{Status:'Reopen'}),story('O-1')],{profile:only(['P06']),...pooled('dev','T',10)});
  assert.deepEqual(by.get('IP-1').stages,{'Analysis Stage':'2603-01','UX Stage':'2603-01','Dev Stage':'2603-02','Test Stage':'2603-02'});
  assert.equal(by.get('RE-1').status,'Suggested');
  assert.equal(by.get('RE-2').status,'Suggested');
  assert.notEqual(stage(by,'O-1'),'2603-01','the Reopen story keeps its 10 h in 01');
  assert.equal(r.suggested,4);
  assert.equal(r.validation.passed,true);
}

// ---- Note 5: User Story or Grooming with no UI/UX need may finish Analysis in its Dev stage ----
{
  const {by}=run([story('NS-1',{'Analysis Level':'Grooming','Analysis Time':4,'UI UX Requirement':'No Need'}),story('NS-2',{'Analysis Level':'Use Case','Analysis Time':4,'UI UX Requirement':'No Need'})]);
  assert.deepEqual(by.get('NS-1').stages,{'Analysis Stage':'2603-01','UX Stage':null,'Dev Stage':'2603-01','Test Stage':'2603-02'});
  assert.deepEqual([stage(by,'NS-2','Analysis Stage'),stage(by,'NS-2')],['2603-01','2603-02']);
}

// ---- P06 balances two 10 h stories when P01-P05 are off ----
{ // Both stories can start at 02 at the earliest and smooth P06 separates them into 02 and 03.
  const {r,by}=run([story('UC-1',{'Analysis Level':'Use Case','Analysis Time':0}),story('NN-1',{Predecessor:'F-0'})],{dependencies:[story('F-0',{'Dev Stage':'2603-02'})],profile:only(['P06']),...pooled('dev','T',10)});
  assert.deepEqual([stage(by,'UC-1'),stage(by,'NN-1')],['2603-02','2603-03']);
  near(r.total,-200,'two full 10 h stages: -100 each');
}

// ---- Weights and switches change the plan; the Hard Constraints do not move ----
{ // X has 40 h of dependent work and rank 5; Y has none and rank 1.
  const stories=[story('X-1',{'Change BacklogRank':5}),story('Y-1',{'Change BacklogRank':1})];
  const base={dependencies:[story('W-1',{Predecessor:'X-1','Dev Time':40,'Dev Stage':'2603-06'})],...pooled('dev','T',10)};
  const first=profile=>{const {r,by}=run(stories,{...base,profile});assert.equal(r.validation.passed,true);return stage(by,'X-1')==='2603-01'?'X-1':'Y-1';};
  assert.equal(first(only(['P02','P03','P06'],{P02:100,P03:10})),'X-1');
  assert.equal(first(only(['P02','P03','P06'],{P02:10,P03:100})),'Y-1');
  assert.equal(first(only(['P03','P06'],{P02:100,P03:10})),'Y-1','a criterion that is switched off has no effect');
  const {by}=run(stories,{...base,profile:only(['P03','P06'])});
  assert.deepEqual([row(by,'X-1','P02').enabled,row(by,'X-1','P02').points,row(by,'X-1','P02').normalized],[false,0,0.2],'a switched-off criterion still shows what it measured');
  assert.throws(()=>run(stories,{profile:only(['P02'],{P02:-1})}),/weight/i);
  assert.doesNotThrow(()=>run(stories,{profile:{normalization:'guess'}}),'the old normalization setting is ignored');
}

// ---- The plan is chosen as a whole, not story by story ----
{ // A alone prefers 02: 32 h are already in 01, so A there makes 42 h of 40 h (105 %), while 02 has room.
  // Only B's gap makes 01 right for A: B must be at 02 at the latest and wants one stage after A.
  const stories=[story('A-1'),story('B-1',{Predecessor:'A-1',Successor:'W-1'})];
  const input={dependencies:[story('W-1',{'Dev Stage':'2603-02'})],...pooled('dev','T',40,{'2603-01':32})};
  for(const search of [undefined,{exhaustiveLimit:0}]){
    const {r,by}=run(stories,{...input,profile:only(['P01','P06'],{},search?{search}:{})});
    assert.deepEqual([stage(by,'A-1'),stage(by,'B-1')],['2603-02','2603-02'],r.search.method);
    near(r.total,100*(-(0.5**2)),r.search.method+': both in 02 avoids the 105 % overload penalty on 01');
    assert.deepEqual([r.search.method,r.search.provenBest],search?['local search',false]:['exhaustive',true]);
  }
}

// ---- Transparency ----
{
  const stories=[story('A-1',{'Analysis Level':'Use Case','Analysis Time':6,'Change BacklogRank':2}),story('B-1',{Predecessor:'A-1','Change BacklogRank':7}),story('C-1',{Predecessor:'B-1',Status:'In Progress'})];
  const {r,by}=run(stories,{pool:(s,a)=>a==='ux'?null:a,capacity:()=>40});
  let sum=0;
  for(const s of r.stories){
    assert.equal(s.status,'Suggested');
    near(s.score.rows.reduce((t,x)=>t+x.points,0),s.score.total,s.key+' rows add up to its score');
    for(const x of s.score.rows)assert.ok(['Positive','Negative','Neutral'].includes(x.effect)&&typeof x.status==='string'&&x.status,'every row says what it measured and its effect');
    sum+=s.score.total;
  }
  near(sum,r.total,'the plan total is the sum of its stories');
  assert.deepEqual(ALL.filter(id=>!by.get('B-1').score.rows.some(x=>x.id===id)),[],'every criterion is listed');
  assert.deepEqual(by.get('C-1').execution,{blocked:true,unresolved:[{key:'B-1',status:'Open'}]},'blocked work is reported next to a valid suggestion');
  assert.equal(by.get('A-1').impact.hours,20);
  assert.deepEqual(Object.keys(by.get('A-1').priority).sort(),['analysis','dev','test']);
}

// ---- Stories that get no suggestion ----
{
  const {r,by}=run([story('G-1',{Status:'Cancelled'}),story('G-2',{'Dev Time':null}),story('G-3',{Predecessor:'G-2'}),story('G-4',{'Dev Stage':'2603-07'})]);
  assert.deepEqual(r.stories.map(s=>[s.key,s.status,s.severity??null]),[['G-1','Cancelled',null],['G-2','No Valid Stage','red'],['G-3','Suggested',null],['G-4','No Valid Stage',null]]);
  assert.deepEqual(by.get('G-4').reasons.map(x=>x.rule),['R06','R09']);
  assert.equal(r.suggested,1);
  assert.equal(r.validation.passed,true);
}

// ---- Step 10 and 11: a combination that fails the final validation is never presented ----
{
  const stories=[story('A-1'),story('B-1')];
  const rejectA01=(c,a)=>{const v=R.validate(c,a);if(a.get('A-1')?.['Dev Stage']==='2603-01')v.violations.push({rule:'R09',key:'A-1',activity:'dev',stage:'2603-01',text:'rejected by the test'});return {...v,passed:!v.violations.length};};
  const r=E.plan({stories,stageList:S,ranges:RANGES},{validate:rejectA01}),by=new Map(r.stories.map(s=>[s.key,s]));
  assert.equal(stage(by,'A-1'),'2603-02','the next best combination is examined');
  assert.equal(stage(by,'B-1'),'2603-01');
  assert.deepEqual([r.validation.passed,r.validation.rounds],[true,2]);
  assert.deepEqual(r.validation.rejected.map(v=>[v.key,v.stage]),[['A-1','2603-01']]);
  // A validator that accepts no stage for A-1: A-1 ends without a suggestion and with the reason, B-1 keeps its own.
  const never=(c,a)=>{const v=R.validate(c,a);if(a.has('A-1'))v.violations.push({rule:'R09',key:'A-1',activity:'dev',stage:a.get('A-1')['Dev Stage'],text:'rejected by the test'});return {...v,passed:!v.violations.length};};
  const x=E.plan({stories,stageList:S,ranges:RANGES},{validate:never}),xb=new Map(x.stories.map(s=>[s.key,s]));
  assert.deepEqual([xb.get('A-1').status,xb.get('A-1').stages],['No Valid Stage',null]);
  assert.ok(xb.get('A-1').reasons.some(q=>/rejected by the test/.test(q.text)));
  assert.equal(xb.get('B-1').status,'Suggested');
  assert.equal(x.validation.passed,true);
  // A violation that names no stage rejects the whole story at once.
  const whole=(c,a)=>{const v=R.validate(c,a);if(a.has('A-1'))v.violations.push({rule:'R03',key:'A-1',activity:null,stage:null,text:'rejected whole'});return {...v,passed:!v.violations.length};};
  const y=E.plan({stories,stageList:S,ranges:RANGES},{validate:whole});
  assert.deepEqual([y.stories[0].status,y.validation.rounds],['No Valid Stage',2]);
  // A validator that fails without naming a suggested stage cannot be satisfied; that is an error, not an endless search.
  assert.throws(()=>E.plan({stories,stageList:S,ranges:RANGES},{validate:()=>({passed:false,violations:[{rule:'R09',key:'GHOST-1',activity:'dev',stage:'2603-01',text:'x'}],checks:1})}),/final validation/i);
}

// ---- Random plans: every result passes an independent re-check, and local search is measured against the proven best ----
{
  let seed=20261116;
  const random=()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};
  const pick=list=>list[Math.floor(random()*list.length)];
  const list=['7001-01','7001-02','7001-03','7001-04','7001-05'],ranges={dev:{first:'7001-01',last:'7001-03'},test:{first:'7001-02',last:'7001-04'}};
  let compared=0,equal=0,worstGap=0;
  for(let n=0;n<150;n++){
    const stories=[];
    for(let i=0;i<4;i++)stories.push(story('S-'+i,{'Dev Time':pick([0,5,10,20]),'Test Time':pick([0,5,15]),'Analysis Level':pick(['No Need','No Need','Use Case']),'Analysis Time':pick([0,4,12]),
      'Change BacklogRank':pick([null,1,2,3]),'Dev Stage':pick([null,null,null,'7001-02']),Predecessor:i&&random()<0.5?'S-'+Math.floor(random()*i):'',Status:pick(['Open','Open','Open','Cancelled'])}));
    const hoursOf=pick([10,20,30]);
    const input={stories,stageList:list,ranges,pool:(s,a)=>a==='ux'?null:a,capacity:()=>hoursOf};
    const exact=E.plan({...input,profile:{search:{exhaustiveLimit:300000}}}),local=E.plan({...input,profile:{search:{exhaustiveLimit:0}}});
    for(const r of [exact,local]){
      const c=R.context(input),a=new Map(r.stories.filter(s=>s.status==='Suggested').map(s=>[s.key,s.stages]));
      assert.deepEqual(R.validate(c,a).violations,[],'plan '+n+' breaks a Hard Constraint');
      assert.deepEqual(r.validation.rejected,[],'plan '+n+': the search itself proposed a combination the final check had to reject');
    }
    if(exact.search.method!=='exhaustive')continue;
    compared++;
    assert.ok(local.total<=exact.total+1e-9,'plan '+n+': local search cannot beat the proven best');
    if(exact.total-local.total<1e-9)equal++;else worstGap=Math.max(worstGap,(exact.total-local.total)/Math.max(1,Math.abs(exact.total)));
  }
  assert.ok(compared>=100,'enough plans were small enough to prove: '+compared);
  console.log(`local search matched the proven best in ${equal} of ${compared} random plans (largest shortfall ${(worstGap*100).toFixed(1)} %)`);
  assert.ok(equal/compared>=0.9,'local search must find the proven best in at least 9 of 10 small plans');
}

// ---- A full basket finishes and keeps every rule ----
{
  const stories=Array.from({length:400},(_,i)=>story('BIG-'+i,{'Dev Time':5+i%4*5,'Test Time':i%3*4,'Change BacklogRank':1+i%25,Predecessor:i%5===0||i<3?'':'BIG-'+(i-3),
    'Analysis Level':i%4?'No Need':'Use Case','Analysis Time':i%4?null:6}));
  const input={stories,stageList:S,ranges:RANGES,pool:(s,a)=>a==='ux'?null:a,capacity:()=>900};
  const started=Date.now(),r=E.plan(input);
  assert.equal(r.suggested,400);
  assert.equal(r.search.method,'local search');
  assert.deepEqual(R.validate(R.context(input),new Map(r.stories.map(s=>[s.key,s.stages]))).violations,[]);
  console.log(`400 stories planned in ${Date.now()-started} ms, ${r.search.passes} improvement passes`);
}

// ---- alternatives(): what-if scores for the reasons dialog, other stories fixed ----
{ // A fixed predecessor in 02 and 8 h of Dev capacity a stage against a 10 h story.
  const {r,by}=run([story('S-1',{Predecessor:'F-1'}),story('O-1')],{dependencies:[story('F-1',{'Dev Stage':'2603-02'})],...pooled('dev','T',8)});
  assert.equal(Object.keys(r).includes('alternatives'),false,'not part of the plan data');
  const a=r.alternatives('S-1'),at=s=>a.options.find(o=>o.stage===s);
  assert.deepEqual(a.options.map(o=>o.stage),['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06'],'the Dev range only');
  assert.deepEqual([at('2603-01').allowed,at('2603-01').reason,at('2603-01').key],[false,'before','F-1']);
  const chosen=a.options.filter(o=>o.chosen);
  assert.equal(chosen.length,1);
  assert.equal(chosen[0].stage,stage(by,'S-1'));
  assert.deepEqual(chosen[0].stages,by.get('S-1').stages,'the chosen option keeps the plan’s stages');
  near(chosen[0].score.total,by.get('S-1').score.total,'the chosen option scores what the plan reports');
  near(chosen[0].planTotal,r.total,'and the same plan total');
  for(const o of a.options.filter(o=>o.allowed&&!o.chosen))assert.ok(o.planTotal<=r.total+1e-9,`${o.stage} does not beat the exhaustive plan`);
  assert.equal(at('2603-02').score.rows.find(x=>x.id==='P01').status,'same stage as F-1');
  const cap=at('2603-04').capacity;
  assert.deepEqual([cap[3].load,cap[3].capacity,cap[2].load],[10,8,stage(by,'O-1')==='2603-03'?10:0],'its Dev hours move with the option');
  assert.deepEqual(a.preds,[{key:'F-1',dev:'2603-02',planned:false}]);
  assert.equal(r.alternatives('NOPE'),null);
}

// ---- Capacity: any load up to 100 % fits equally well by default; only overload lowers the score ----
{
  const six=Array.from({length:6},(_,i)=>story('F-'+i));
  const devStages=r=>r.stories.map(s=>s.stages['Dev Stage']).sort();
  // 60 h on a 100 h stage fits: nobody is pushed later just to keep the stage under half full.
  assert.deepEqual(devStages(run(six,pooled('dev','T',100)).r),Array(6).fill('2603-01'),'room left in 01 keeps every story there');
  // 20 h stages, default profile: smooth -u^2 keeps stages balanced without pushing above 100 %.
  assert.deepEqual(devStages(run(six,pooled('dev','T',20)).r),['2603-01','2603-01','2603-02','2603-02','2603-03','2603-04']);
}
// ---- Default profile: ten-hour stories on a 20-hour team fill each stage to exactly 100 % ----
{
  const fill=(stories,label)=>{
    const {r}=run(stories,pooled('dev','T',20)),dev=r.capacity.filter(b=>b.activity==='dev'&&b.load>0);
    assert.equal(r.suggested,stories.length,label);
    for(const b of dev)assert.deepEqual([b.stage,b.load,b.utilization],[b.stage,20,1],label+': '+b.stage+' holds exactly 2 stories');
    assert.ok(r.capacity.every(b=>b.utilization<=1),label+': no stage over 100 %');
    const per=new Map();for(const s of r.stories)per.set(s.stages['Dev Stage'],(per.get(s.stages['Dev Stage'])||0)+1);
    assert.ok([...per.values()].every(n=>n===2),label+': 2 stories per stage, '+JSON.stringify([...per]));
    return r;
  };
  const twelve=fill(Array.from({length:12},(_,i)=>story('K-'+(i+1),{'Change BacklogRank':i+1})),'12 ranked stories');
  assert.equal(twelve.capacity.filter(b=>b.activity==='dev'&&b.load>0).length,6,'all six Dev stages are used');
  fill(Array.from({length:6},(_,i)=>story('E-'+(i+1),{'Change BacklogRank':1})),'6 stories of the same rank');
}

// ---- Gap: a finished predecessor needs no buffer stage ----
for(const status of ['Closed','Ready to Test']){
  const done=story('P-D',{Status:status,'Dev Stage':'2603-01','Test Stage':'2603-02'});
  const {by}=run([story('S-D',{Predecessor:'P-D'})],{dependencies:[done]});
  assert.equal(stage(by,'S-D'),'2603-01',status+' predecessor: the work it waited for is done');
  const gap=row(by,'S-D','P01');
  assert.deepEqual([gap.applicable,gap.points],[false,0]);
  assert.match(gap.status,/finished/i);
  // An open predecessor next to the finished one still asks for its stage of distance.
  const both=run([story('S-E',{Predecessor:'P-D P-O'})],{dependencies:[done,story('P-O',{'Dev Stage':'2603-01'})],profile:only(['P01'])}).by;
  assert.equal(stage(both,'S-E'),'2603-02');
  near(row(both,'S-E','P01').normalized,1,'only the open predecessor is averaged');
}

// ---- Weights are points per stage: equal weights move a story with equal force, whatever the range ----
for(const last of ['2603-06','2603-03']){
  const ranges={dev:{first:'2603-01',last},test:{first:'2603-02',last:'2603-07'}};
  const r=E.plan({stories:[story('W-1',{'Change BacklogRank':1})],stageList:S,ranges,profile:only(['P03'])});
  const a=r.alternatives('W-1'),at=s=>a.options.find(o=>o.stage===s).score.total;
  near(at('2603-01')-at('2603-02'),100,'Dev range to '+last+': one stage earlier is worth the weight');
}
{ // One stage of gap (P01) against one stage of a top rank (P03), both at weight 100: neither wins by default.
  const {by}=run([story('T-1',{Predecessor:'F-9','Change BacklogRank':1})],{dependencies:[story('F-9',{'Dev Stage':'2603-02'})],profile:only(['P01','P03'],{P03:101})});
  assert.equal(stage(by,'T-1'),'2603-02','a slightly heavier rank outweighs the gap');
  const g=run([story('T-1',{Predecessor:'F-9','Change BacklogRank':1})],{dependencies:[story('F-9',{'Dev Stage':'2603-02'})],profile:only(['P01','P03'],{P01:101})}).by;
  assert.equal(stage(g,'T-1'),'2603-03','a slightly heavier gap outweighs the rank');
}

// ---- Per-criterion target attainment (Suggestion mode sidebar) ----
{
  const stories=[
    story('AT-1',{'Change BacklogRank':1,'Test Time':10,'Analysis Level':'Use Case','Analysis Time':6}),
    story('AT-2',{Predecessor:'AT-1','Change BacklogRank':2,'Test Time':4,'Analysis Level':'No Need'})
  ];
  const {r}=run(stories,{...pooled('dev','T',10)});
  const m=E.attainment(r,{dev:5,test:5,analysis:4});
  assert.equal(m.P01.pct,100,'AT-2 is 1 stage after AT-1');
  assert.match(m.P01.detail,/1 of 1 predecessor gaps at 1 stage/);
  assert.ok(m.P02.pct>0&&m.P02.pct<=100,'AT-1 has dependent work');
  assert.ok(m.P03.pct>0&&m.P03.pct<=100,'both stories have Change Backlog Rank');
  assert.ok(m.P04.pct>0&&m.P04.pct<=100,'both stories have Test Time');
  assert.equal(m.P05.pct,70,'AT-1 and AT-2 Dev Time attainment averages 70%');
  assert.equal(m.P06.pct,100,'all planned hours fit within 10h capacity per stage');
  // When P01 and P06 are turned off, both stories share stage 02 and P01 drops to 0% (same stage).
  const same=run(stories,{...pooled('dev','T',20),profile:only(['P02','P03'])}).r;
  const sm=E.attainment(same,{dev:5,test:5,analysis:4});
  assert.equal(sm.P01.pct,0,'same-stage predecessor -> 0% gap attainment');
  assert.match(sm.P01.detail,/1 same stage/);
  // Overloaded capacity drops P06 below 100% and reports excess hours.
  const over=run([story('OV-1',{'Dev Time':15})],{...pooled('dev','T',10)}).r;
  const om=E.attainment(over,{dev:5,test:5,analysis:4});
  assert.equal(om.P06.pct,67,'10 of 15h within capacity -> 67%');
  assert.match(om.P06.detail,/5h excess/);
  assert.equal(om.P01.pct,null,'no predecessors -> null');
  assert.equal(om.P02.pct,null,'no dependent stories -> null');
  assert.equal(om.P03.pct,null,'no rank -> null');
}

// ---- Missing-data breakdown (Outcomes card) ----
{
  const stories=[
    story('MD-DEV',{'Dev Time':null}),
    story('MD-BOTH',{'Analysis Level':'Use Case','Analysis Time':null,'Test Time':null}),
    story('MD-UX',{'UI UX Requirement':'Need','UI UX Time':null}),
    story('MD-WAIT',{Predecessor:'MD-DEV'}),
    story('MD-OK')
  ];
  const {r}=run(stories);
  const bd=E.missingBreakdown(r);
  assert.equal(bd.stories,2,'two stories are missing required estimates (UX Time is optional)');
  assert.equal(bd.waiting,0,'dependents are not cascaded into waiting state');
  assert.equal(bd.totalFields,3,'one Dev, one Analysis, one Test missing');
  assert.deepEqual(
    bd.fields.map(f=>({id:f.id,count:f.count,pct:f.pct,keys:f.keys})),
    [
      {id:'analysis',count:1,pct:33,keys:['MD-BOTH']},
      {id:'ux',count:0,pct:0,keys:[]},
      {id:'dev',count:1,pct:33,keys:['MD-DEV']},
      {id:'test',count:1,pct:33,keys:['MD-BOTH']}
    ]
  );
  const clean=run([story('MD-CLEAN')]).r;
  assert.deepEqual(E.missingBreakdown(clean),{
    stories:0,waiting:0,totalFields:0,
    fields:[
      {id:'analysis',label:'Analysis Time',count:0,pct:0,keys:[]},
      {id:'ux',label:'UI/UX Time',count:0,pct:0,keys:[]},
      {id:'dev',label:'Dev Time',count:0,pct:0,keys:[]},
      {id:'test',label:'Test Time',count:0,pct:0,keys:[]}
    ]
  });
}

// ---- The two files also run as plain page scripts, without a module system ----
{
  const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),page=vm.createContext({});
  for(const file of ['stage-plan-rules.js','stage-plan-engine.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../app/web',file),'utf8'),page);
  const input=JSON.stringify({stories:[story('A-1')],stageList:S,ranges:RANGES});
  assert.equal(vm.runInContext(`PIPlannerStagePlan.plan(${input}).stories[0].stages['Dev Stage']`,page),'2603-01');
  assert.equal(vm.runInContext(`PIPlannerStageRules.eligibility(PIPlannerStageRules.context(${input})).get('A-1').status`,page),'Eligible');
}
console.log('stage-plan-engine tests passed');
