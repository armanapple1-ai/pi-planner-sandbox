const assert=require('node:assert/strict');
const E=require('../app/web/stage-plan-engine.js');

const S=Array.from({length:8},(_,i)=>'2603-0'+(i+1));
const RANGES={dev:{first:'2603-01',last:'2603-06'},test:{first:'2603-02',last:'2603-07'}};
const ALL=['P01','P02','P03','P04','P05','P06'];
// A story with nothing optional: no analysis, no UX, 10 h Dev, 5 h Test and no stage yet.
const story=(key,extra={})=>({'Issue Key':key,Status:'Open','Analysis Level':'No Need','UI UX Requirement':null,'Dev Time':10,'Test Time':5,...extra});
const run=(stories,extra={})=>{const r=E.plan({stories,stageList:S,ranges:RANGES,...extra});return {r,by:new Map(r.stories.map(s=>[s.key,s]))};};
// One capacity pool for the named activity, with the same hours in every stage.
const pooled=(activity,name,hours,base={})=>({pool:(s,a)=>a===activity?name:null,capacity:()=>hours,baseLoad:(p,a,st)=>base[st]||0});

// ---- Per-criterion target attainment (Suggestion mode sidebar) ----
{
  const stories=[
    story('AT-1',{'Change BacklogRank':1,'Test Time':10,'Analysis Level':'Use Case','Analysis Time':6}),
    story('AT-2',{Predecessor:'AT-1','Change BacklogRank':2,'Test Time':4,'Analysis Level':'No Need'})
  ];
  const {r}=run(stories,{...pooled('dev','T',10)});
  const m=E.attainment(r,{dev:5});
  assert.equal(m.P01.pct,100,'AT-2 is 1 stage after AT-1');
  assert.match(m.P01.detail,/1 of 1 predecessor gaps at 1 stage/);
  assert.ok(m.P02.pct>0&&m.P02.pct<=100,'AT-1 has dependent work');
  assert.ok(m.P03.pct>0&&m.P03.pct<=100,'both stories have Change Backlog Rank');
  assert.ok(m.P04.pct>0&&m.P04.pct<=100,'both stories have Test Time');
  assert.ok(m.P05.pct>0&&m.P05.pct<=100,'Dev Time rewards earlier development');
  assert.equal(m.P06.pct,100,'all hours fit within stage capacity');
  assert.deepEqual(Object.keys(m), ALL);
  const same=E.attainment({profile:r.profile,stories:[{status:'Suggested',score:{rows:[{id:'P01',applicable:true,raw:[{gap:0}]}]}}]});
  assert.equal(same.P01.pct,0);
  // Overloaded capacity drops P06 below 100% and reports excess hours.
  const over=run([story('OV-1',{'Dev Time':15})],{...pooled('dev','T',10)}).r;
  const om=E.attainment(over,{dev:5});
  assert.equal(om.P06.pct,67,'10 of 15h within capacity -> 67%');
  assert.match(om.P06.detail,/5h excess/);
  assert.equal(om.P01.pct,null,'no predecessors -> null');
  assert.equal(om.P02.pct,null,'no dependent stories -> null');
  assert.equal(om.P03.pct,null,'no rank -> null');
  assert.ok(om.P05.pct>0,'development hours count even without analysis');
}

// ---- Per-field missing estimate distribution (Outcomes sidebar) ----
{
  const incomplete=[
    story('MS-1',{'Analysis Level':'Use Case','Analysis Time':null,'UI UX Requirement':'Low','UI UX Time':null}),
    story('MS-2',{'Dev Time':null,'Test Time':null}),
    story('MS-3',{'Dev Time':null})
  ];
  const {r}=run(incomplete,{...pooled('dev','T',20)});
  const bd=E.missingBreakdown(r);
  assert.equal(bd.stories,3,'three stories miss required estimates');
  assert.equal(bd.totalFields,4,'4 missing required estimate fields across 3 stories (MS-1 analysis, MS-2 dev+test, MS-3 dev)');
  const byId=Object.fromEntries(bd.fields.map(f=>[f.id,f]));
  assert.equal(byId.analysis.count,1);
  assert.deepEqual(byId.analysis.keys,['MS-1']);
  assert.equal(byId.ux.count,0);
  assert.equal(byId.dev.count,2);
  assert.deepEqual(byId.dev.keys,['MS-2','MS-3']);
  assert.equal(byId.test.count,1);
  assert.deepEqual(byId.test.keys,['MS-2']);
}
