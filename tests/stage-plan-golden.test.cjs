// Stage suggestions must not change when the engine is only made faster (app/web/stage-plan-engine.js).
// Generated baskets, from 6 to 160 stories, with and without entered stages, dependencies, capacity pools, base loads,
// status gates and several profiles. Each plan, with its scores, capacity rows, rejections and the "Why these stages?"
// alternatives of some stories, must match the recorded fingerprint in tests/fixtures/stage-plan-golden.json.
// Run: node tests/stage-plan-golden.test.cjs
// When the scoring or search is changed on purpose, record new fingerprints: node tests/stage-plan-golden.test.cjs --record
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const E=require(process.env.STAGE_PLAN_ENGINE?path.resolve(process.env.STAGE_PLAN_ENGINE):'../app/web/stage-plan-engine.js');

const FIXTURE=path.join(__dirname,'fixtures','stage-plan-golden.json');
const STAGES=Array.from({length:10},(_,i)=>'2603-'+String(i+1).padStart(2,'0'));
const RANGES={dev:{first:'2603-02',last:'2603-08'},test:{first:'2603-03',last:'2603-10'}};

// mulberry32: the same seed gives the same basket on every machine.
function random(seed){return ()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}

function basket({seed,count,entered,depRate,poolRate,profile}){
 const r=random(seed),pick=list=>list[Math.floor(r()*list.length)],chance=p=>r()<p;
 const hours=()=>chance(0.06)?null:Math.round(r()*40*2)/2;
 const status=()=>{const x=r();return x<0.72?'Open':x<0.80?'Ready to Design':x<0.86?'Ready to Implement':x<0.90?'Dev Resolve':x<0.94?'Ready to Test':x<0.97?'Closed':'Cancelled';};
 const stage=()=>chance(entered)?pick(STAGES):null;
 const keys=Array.from({length:count},(_,i)=>'S-'+(i+1));
 const stories=keys.map((key,i)=>{
  const preds=[];
  if(i&&chance(depRate)){preds.push(keys[Math.floor(r()*i)]);if(chance(0.3))preds.push(keys[Math.floor(r()*i)]);}
  if(chance(0.04))preds.push('EXT-'+(1+Math.floor(r()*3)));
  return {'Issue Key':key,Status:status(),'Analysis Level':pick(['No Need','No Need','User Story','Grooming','Full']),
   'UI UX Requirement':pick([null,'No Need','No Need','Required']),
   'Analysis Time':hours(),'UI UX Time':hours(),'Dev Time':hours(),'Test Time':hours(),
   'Analysis Stage':stage(),'UX Stage':stage(),'Dev Stage':stage(),'Test Stage':stage(),
   Predecessor:[...new Set(preds)].join(' ')||null,
   'Change BacklogRank':chance(0.1)?'':String(1+Math.floor(r()*500))};
 });
 const dependencies=[1,2,3].map(n=>({'Issue Key':'EXT-'+n,Status:pick(['Open','Ready to Test','Closed']),'Analysis Level':'No Need','UI UX Requirement':null,
  'Dev Time':10,'Test Time':5,'Dev Stage':pick(STAGES),Successor:chance(0.5)?keys[Math.floor(r()*count)]:null}));
 const team=new Map(keys.map(k=>[k,chance(poolRate)?pick(['T1','T2','T3']):null]));
 const table=new Map();
 for(const pool of ['T1','T2','T3','BA','UX','QA'])for(const a of ['analysis','ux','dev','test'])for(const s of STAGES)
  table.set(pool+a+s,{cap:chance(0.08)?null:Math.round(r()*count*6),base:chance(0.5)?Math.round(r()*count):0});
 return {stories,dependencies,stageList:STAGES,ranges:RANGES,profile,
  pool:(s,a)=>{const t=team.get(s['Issue Key']);return a==='dev'?t:t==null?null:a==='test'?'QA':a==='analysis'?'BA':'UX';},
  capacity:(pool,a,s)=>table.get(pool+a+s)?.cap??null,
  baseLoad:(pool,a,s)=>table.get(pool+a+s)?.base??0};
}

const LOCAL={search:{exhaustiveLimit:0}};
const SCENARIOS=[];
for(const [count,entered,seeds] of [[6,0,[1,2,3]],[6,0.5,[4,5]],[20,0,[6,7,8]],[20,0.6,[9,10]],[40,0,[11,12]],[40,0.8,[13]],[80,0,[14,15]],[80,0.5,[16]],[160,0,[17]],[160,0.8,[18]]])
 for(const seed of seeds){
  SCENARIOS.push({name:`${count} stories, ${entered*100}% entered, seed ${seed}`,seed,count,entered,depRate:0.35,poolRate:0.9,profile:count<=6?{}:LOCAL});
  if(count<=40)SCENARIOS.push({name:`${count} stories, ${entered*100}% entered, seed ${seed}, local search, weights`,seed:seed+100,count,entered,depRate:0.5,poolRate:0.75,
   profile:{...LOCAL,criteria:{P01:{weight:250},P03:{enabled:false},P06:{weight:400}},overloadFullAt:1.3}});
 }
SCENARIOS.push({name:'40 stories, no capacity pools',seed:200,count:40,entered:0,depRate:0.4,poolRate:0,profile:LOCAL});
SCENARIOS.push({name:'40 stories, P01 and P06 off',seed:201,count:40,entered:0.2,depRate:0.4,poolRate:1,profile:{...LOCAL,criteria:{P01:{enabled:false},P06:{enabled:false}}}});

function fingerprint(input){
 let result;
 try{result=E.plan(input);}catch(error){return {hash:sha({error:error.message}),total:null,suggested:null,method:'error'};}
 const suggested=result.stories.filter(s=>s.status==='Suggested').map(s=>s.key);
 const sample=[...new Set([suggested[0],suggested[Math.floor(suggested.length/2)],suggested[suggested.length-1]])].filter(Boolean);
 const alternatives=Object.fromEntries(sample.map(k=>[k,result.alternatives(k)]));
 return {hash:sha({result,alternatives}),total:result.total,suggested:result.suggested,method:result.search.method};
}
function sha(value){return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');}

const record=process.argv.includes('--record'),seen={};
for(const s of SCENARIOS)seen[s.name]=fingerprint(basket(s));
if(record){
 fs.writeFileSync(FIXTURE,JSON.stringify(seen,null,1)+'\n');
 console.log(`Recorded ${SCENARIOS.length} stage plan fingerprints in ${path.relative(process.cwd(),FIXTURE)}`);
}else{
 const expected=JSON.parse(fs.readFileSync(FIXTURE,'utf8'));
 assert.deepEqual(Object.keys(seen),Object.keys(expected),'the scenario list matches the recorded one');
 const methods=new Set(Object.values(seen).map(f=>f.method));
 assert.ok(methods.has('exhaustive')&&methods.has('local search'),'both search methods are covered');
 for(const name of Object.keys(expected))assert.deepEqual(seen[name],expected[name],`stage plan changed: ${name}`);
 console.log(`stage plan golden: ${SCENARIOS.length} scenarios match`);
}
