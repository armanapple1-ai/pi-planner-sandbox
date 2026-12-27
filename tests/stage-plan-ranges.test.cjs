// Stage suggestions: fixed per-PI ranges for P02, P04 and P05 from the basket's own stories only (app/web/stage-plan-ranges.js).
// Run: node tests/stage-plan-ranges.test.cjs
const assert=require('node:assert/strict');
const R=require('../app/web/stage-plan-rules.js');
const E=require('../app/web/stage-plan-engine.js');
const G=require('../app/web/stage-plan-ranges.js');

const S=Array.from({length:8},(_,i)=>'2604-0'+(i+1));
const RANGES={dev:{first:'2604-01',last:'2604-06'},test:{first:'2604-02',last:'2604-07'}};
const DEFAULTS={P02:{lo:0,hi:40},P04:{lo:0,hi:16},P05:{lo:0,hi:8}};
const near=(actual,expected,message)=>assert.ok(Math.abs(actual-expected)<1e-9,`${message||'value'}: ${actual} is not ${expected}`);
// A story with no analysis, no UX, 10 h Dev and no Test Time, in the given basket.
const story=(key,basket,extra={})=>({'Issue Key':key,Basket:basket,Status:'Open','Analysis Level':'No Need','UI UX Requirement':null,'Dev Time':10,'Test Time':null,...extra});
const calc=(stories,extra={})=>G.calculate({stories,dependencies:[],basket:'2604',basketOf:s=>s.Basket,stageList:S,ranges:RANGES,defaults:DEFAULTS,...extra});
// n stories in a basket whose Test Time is test(i).
const tests=(basket,n,test,prefix=basket)=>Array.from({length:n},(_,i)=>story(`${prefix}-${i}`,basket,{'Test Time':test(i)}));

// ---- percentile, type 7 ----
{
  assert.deepEqual(G.CRITERIA,['P02','P04','P05']);
  near(G.percentile([1,2,3,4,5],0.05),1.2);
  near(G.percentile([1,2,3,4,5],0.95),4.8);
  near(G.percentile([5,1,4,2,3],0.95),4.8,'unsorted input');
  assert.equal(G.percentile([7],0.05),7);
  assert.equal(G.percentile([7],0.95),7);
}

// ---- only the current basket: no other basket's stories, before or after it ----
{
  const own=tests('2604',40,i=>i*2);
  const base=[...tests('4050',40,i=>i+1),...tests('4051',40,i=>i+1),...tests('2602',40,i=>i+2),...tests('2603',40,i=>i+3),...own,...tests('4055',40,i=>i)];
  const r=calc(base);
  assert.equal(r.P04.source,'basket');
  assert.deepEqual(r.P04.baskets,['2604']);
  assert.equal(r.P04.sample,40);
  const values=own.map(s=>s['Test Time']);
  near(r.P04.lo,G.percentile(values,0.05));
  near(r.P04.hi,G.percentile(values,0.95));
  const huge=base.map(s=>s.Basket!=='2604'?{...s,'Test Time':10000}:s);
  assert.deepEqual(calc(huge),r,'other baskets change nothing');
  assert.deepEqual(calc(own),r,'the same as if they were not loaded');
  // Plenty of history but too little of its own: the defaults, never the previous PIs.
  const old=calc([...tests('4051',40,i=>i),...tests('2602',40,i=>i),...tests('2603',40,i=>i),...tests('2604',29,i=>i)]);
  assert.equal(old.P04.source,'default');
  // Cancelled stories are not counted, and the basket's dependencies count like stories.
  const cancelled=calc(base,{dependencies:[story('C-1','2604',{Status:'Cancelled','Test Time':10000})]});
  assert.equal(cancelled.P04.sample,40);
  assert.equal(cancelled.P04.hi,r.P04.hi);
  const asDeps=G.calculate({stories:[],dependencies:base,basket:'2604',basketOf:s=>s.Basket,stageList:S,ranges:RANGES,defaults:DEFAULTS});
  assert.deepEqual(asDeps.P04,r.P04);
  // Same input, same output.
  assert.deepEqual(calc(base),r);
}

// ---- P02 uses the engine's impact, inside the basket ----
{
  // 30 stories, each with one successor of 10 h Dev Time in the basket: every value is 10, then 0 for the successors.
  const flat=[];
  for(let i=0;i<30;i++){flat.push(story(`H-${i}`,'2604',{Successor:`N-${i}`}));flat.push(story(`N-${i}`,'2604',{Predecessor:`H-${i}`,'Dev Time':10}));}
  const f=calc(flat);
  assert.equal(f.P02.source,'basket');
  near(f.P02.hi,10);
  // Successors in another basket add nothing: every value is 0, so lo === hi falls back to the defaults.
  const away=[];
  for(let i=0;i<30;i++){away.push(story(`H-${i}`,'2604',{Successor:`N-${i}`}));away.push(story(`N-${i}`,'4055',{Predecessor:`H-${i}`,'Dev Time':10+i}));}
  const a=calc(away);
  assert.equal(a.P02.source,'default');
  assert.equal(a.P02.lo,DEFAULTS.P02.lo);
  assert.equal(a.P02.hi,DEFAULTS.P02.hi);
  // Varied successor hours, some through a second level; the second level in another basket is not walked.
  const varied=[];
  for(let i=0;i<30;i++){
   varied.push(story(`H-${i}`,'2604',{Successor:`N-${i}`}));
   varied.push(story(`N-${i}`,'2604',{Predecessor:`H-${i}`,Successor:i%3?'':`M-${i}`,'Dev Time':i+1}));
   if(i%3===0)varied.push(story(`M-${i}`,'4055',{Predecessor:`N-${i}`,'Dev Time':2*i}));
  }
  const v=calc(varied);
  const mine=varied.filter(s=>s.Basket==='2604');
  const ctx=R.context({stories:mine,dependencies:[],basketOnly:true,stageList:S,ranges:RANGES});
  const values=mine.map(s=>E.impact(ctx,s['Issue Key']).hours);
  assert.deepEqual(values.slice(0,4),[1,0,2,0],'H-0 counts N-0 only, not M-0 of 4055');
  assert.equal(v.P02.source,'basket');
  assert.equal(v.P02.sample,60);
  assert.deepEqual(v.P02.baskets,['2604']);
  near(v.P02.lo,G.percentile(values,0.05));
  near(v.P02.hi,G.percentile(values,0.95));
}

// ---- P05 uses confirmed Dev Time whether or not a story needs analysis ----
{
  const need=Array.from({length:30},(_,i)=>story(`A-${i}`,'2604',{'Analysis Level':'User Story','Analysis Time':i,'Dev Time':i+10}));
  const none=Array.from({length:10},(_,i)=>story(`Z-${i}`,'2604',{'Analysis Level':'No Need','Analysis Time':500,'Dev Time':900,'Jira Values':{'Dev Time':12}}));
  const r=calc([...need,...none]);
  assert.equal(r.P05.source,'basket');
  assert.equal(r.P05.sample,40,'No Need stories still have Dev Time');
  near(r.P05.hi,G.percentile([...need.map(s=>s['Dev Time']),...Array(10).fill(12)],0.95));
}

// ---- missing time is skipped, not read as 0 ----
{
  const r=calc([...tests('2604',30,i=>i+10),...tests('2604',10,()=>null,'M'),story('Blank','2604',{'Test Time':''})]);
  assert.equal(r.P04.sample,30);
  near(r.P04.lo,G.percentile(Array.from({length:30},(_,i)=>i+10),0.05));
}

// ---- fallback: the current basket, then the defaults ----
{
  const d=calc(tests('2604',29,i=>i*2));
  assert.equal(d.P04.source,'default');
  assert.equal(d.P04.lo,DEFAULTS.P04.lo);
  assert.equal(d.P04.hi,DEFAULTS.P04.hi);
  assert.equal(d.P04.sample,0);
  assert.deepEqual(d.P04.baskets,[]);
  // hi <= lo falls back to the defaults.
  const flat=calc(tests('2604',30,()=>4));
  assert.equal(flat.P04.source,'default');
  // Nothing at all.
  const empty=calc([]);
  for(const c of G.CRITERIA)assert.deepEqual(empty[c],{lo:DEFAULTS[c].lo,hi:DEFAULTS[c].hi,source:'default',sample:0,baskets:[]});
}

// ---- Jira-confirmed values, not the viewer's drafts ----
{
  const draft=story('D','2604',{'Test Time':999,'Jira Values':{'Test Time':12}});
  const j=G.jiraRecord(draft);
  assert.equal(j['Test Time'],12);
  assert.equal(draft['Test Time'],999,'the record itself is not changed');
  const plain=story('P','2604',{'Test Time':5});
  assert.equal(G.jiraRecord(plain),plain,'nothing to take over: the same object');
  const same=story('Q','2604',{'Test Time':5,'Jira Values':{'Test Time':5,'Dev Stage':'2604-02'}});
  assert.equal(G.jiraRecord(same),same,'nothing differs: the same object');
  const cleared=G.jiraRecord(story('N','2604',{'Test Time':7,'Jira Values':{'Test Time':null,'Dev Time':3,'Analysis Time':2}}));
  assert.equal(cleared['Test Time'],null,'Jira has no Test Time');
  assert.equal(cleared['Dev Time'],3);
  assert.equal(cleared['Analysis Time'],2);
  const r=calc([...tests('2604',29,i=>i),draft]);
  assert.equal(r.P04.sample,30);
  near(r.P04.hi,G.percentile([...Array.from({length:29},(_,i)=>i),12],0.95),'the draft 999 is not used');
  // P02 walks Jira's Dev Time of the successors.
  const chain=[];
  for(let i=0;i<30;i++){chain.push(story(`H-${i}`,'2604',{Successor:`N-${i}`}));chain.push(story(`N-${i}`,'2604',{Predecessor:`H-${i}`,'Dev Time':500,'Jira Values':{'Dev Time':i}}));}
  const c=calc(chain);
  assert.equal(c.P02.source,'basket');
  near(c.P02.hi,G.percentile([...Array.from({length:30},(_,i)=>i),...Array(30).fill(0)],0.95));
}

// ---- non-numeric baskets are ignored ----
{
  const odd=[...tests('',40,i=>i,'E'),...tests('abc',40,i=>i,'X'),...Array.from({length:40},(_,i)=>({...story(`U-${i}`,undefined,{'Test Time':i})}))];
  for(const basket of ['2604','','abc',undefined]){
   const r=calc(odd,{basket});
   for(const c of G.CRITERIA)assert.equal(r[c].source,'default',`basket ${basket}: ${c}`);
  }
}

// ---- resolve: a frozen entry wins whole ----
{
  const calculated=calc([...tests('2603',30,i=>i)]);
  const frozen={P02:{lo:0,hi:50,source:'admin',sample:0,baskets:[]},P04:{lo:1,hi:9,source:'history',sample:40,baskets:['2603']},
   P05:{lo:0,hi:8,source:'default',sample:0,baskets:[]},frozenAt:'2026-11-29T10:00:00Z',frozenBy:'admin'};
  assert.deepEqual(G.resolve(calculated,frozen),{P02:frozen.P02,P04:frozen.P04,P05:frozen.P05});
  assert.equal(G.resolve(calculated,frozen).P02.source,'admin');
  assert.equal(G.resolve(calculated,null),calculated);
  assert.equal(G.resolve(calculated,undefined),calculated);
}

console.log('stage-plan-ranges: all tests passed');
