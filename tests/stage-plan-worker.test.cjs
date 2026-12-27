// Stage suggestions off the main thread: stage-plan-transfer.js packs the engine's input into plain data and
// stage-plan-worker.js plans it. The plan, and every alternatives(key), must be exactly what the engine gives on the page.
// Run: node tests/stage-plan-worker.test.cjs
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const web=path.join(__dirname,'../app/web/');
const E=require(web+'stage-plan-engine.js'),T=require(web+'stage-plan-transfer.js');
const F=require('../tools/stage-plan-export/plan_from_export.cjs');
const I=require(web+'stage-plan-input.js');

// A synthetic basket: Framework (Java/.NET), two other development teams, one analysis and one test team; chained
// dependencies, some stages entered in Jira, some statuses that keep their stages, and some linked stories outside it.
function basketOf(n,seed){
 let x=seed;const rnd=()=>(x=(x*1103515245+12345)%2147483648)/2147483648,pick=a=>a[Math.floor(rnd()*a.length)];
 const catalog=[{'Related Teams':'team-Framework',Type:'Dev'},{'Related Teams':'team-CoreUI',Type:'Dev'},{'Related Teams':'team-Gateway',Type:'Dev'},
  {'Related Teams':'team-A-Core',Type:'Analysis'},{'Related Teams':'team-CoreTest',Type:'Functional Test'}];
 const schedule=[8,10,10,10,9,9,9,5].map(workingDays=>({workingDays}));
 const stories=[];
 for(let i=0;i<n;i++){
  const dev=pick(['team-Framework','team-CoreUI','team-Gateway']),links=[];
  if(i>3&&rnd()<0.5)links.push({key:'S-'+Math.floor(rnd()*i),relation:'predecessor'});
  if(rnd()<0.05)links.push({key:'X-'+i,relation:'predecessor'});
  const analysis=rnd()<0.4;
  stories.push({key:'S-'+i,inBasket:true,issueType:'Story',status:pick(['Open','Open','Open','Ready to Implement','In Progress','Ready to Test','Closed','Reopen','Cancelled']),
   relatedTeams:[dev,'team-A-Core','team-CoreTest'],basket:'2603 (CMDB-1)',labels:dev==='team-Framework'?[pick(['java','dotnet','java'])]:[],
   devTime:rnd()<0.03?null:Math.round(rnd()*40),testTime:Math.round(rnd()*12),analysisTime:analysis?Math.round(rnd()*16):null,uxTime:null,uxRequirement:null,
   analysisLevel:analysis?'Use Case':'No Need',parent:'CH-'+(i%7),links,
   devStage:rnd()<0.2?'2603-0'+(1+Math.floor(rnd()*6)):'',testStage:'',analysisStage:'',uxStage:''});
 }
 for(const s of stories)for(const l of s.links)if(l.key.startsWith('X-'))stories.push({key:l.key,inBasket:false,issueType:'Story',status:'Open',
  relatedTeams:['team-Gateway'],basket:'2602 (CMDB-0)',labels:[],devTime:8,testTime:2,analysisTime:null,analysisLevel:'No Need',links:[],devStage:'2602-05'});
 const exported={format:'pi-planner-stage-plan-input/1',basketLabel:'2603 (CMDB-1)',includesStages:true,stories,
  parents:Array.from({length:7},(_,i)=>({key:'CH-'+i,backlogRank:i===3?null:(i+1)*10})),
  teams:[{relatedTeams:['team-Framework'],tsrCapacity:700},{relatedTeams:['team-CoreUI'],tsrCapacity:400},{relatedTeams:['team-Gateway'],tsrCapacity:300},
   {relatedTeams:['team-A-Core'],tsrCapacity:200},{relatedTeams:['team-CoreTest'],tsrCapacity:350}],warnings:[]};
 const w=F.fromExport(exported,{catalog,schedule});
 const technologyOf=s=>{const l=(s.Labels||[]).map(String);return l.includes('java')?'java':l.includes('dotnet')?'dotnet':'unclassified';};
 return I.build({stories:w.stories,dependencies:w.dependencies,basket:w.basket,stageList:w.stageList,teamGroups:w.teamGroups,
  settings:{criteria:{P03:{enabled:true,weight:60}}},basketOf:s=>s.Basket,technologyOf,capacity:w.capacity});
}

// What a worker receives: the packed input after a structured clone, as postMessage does.
const overTheWire=input=>T.unpack(structuredClone(T.pack(input)));
const same=(a,b,what)=>assert.deepStrictEqual(structuredClone(a),structuredClone(b),what);
const suggested=result=>result.stories.filter(s=>s.status==='Suggested'&&!s.testOnly&&!s.kept?.includes('Dev Stage')).map(s=>s.key);

// 1. pack()/unpack(): the same plan and the same alternatives, for a plan searched exhaustively and a large one.
for(const [n,method] of [[6,'exhaustive'],[220,'local search']]){
 const input=basketOf(n,n*7+1),direct=E.plan(input),packed=E.plan(overTheWire(input));
 assert.equal(direct.search.method,method,`the ${n}-story basket uses the ${method}`);
 assert.ok(suggested(direct).length>=2,'some stories have their Dev Stage planned');
 assert.ok(direct.capacity.length>0&&direct.capacity.some(c=>/\(java\)|\(dotnet\)/.test(c.pool)),'capacity, Framework split by technology');
 same(packed,direct,`the ${n}-story plan is identical through the worker's input`);
 for(const key of suggested(direct).slice(0,5))same(packed.alternatives(key),direct.alternatives(key),`alternatives(${key})`);
 assert.doesNotThrow(()=>structuredClone(direct),'the result can be posted back to the page');
}

// 2. Every function the engine takes is carried: baseLoad and rank as well as pool and capacity.
{
 const input=basketOf(40,99);
 input.baseLoad=(pool,id,stage)=>id==='dev'&&stage.endsWith('-03')?7:0;
 input.rank=s=>s['Issue Key'].length;
 same(E.plan(overTheWire(input)),E.plan(input),'baseLoad and rank survive the trip');
 const packed=T.pack(input);
 assert.equal(['pool','capacity','baseLoad','rank'].some(k=>typeof packed.data[k]==='function'),false,'no function left in the data');
 assert.throws(()=>T.unpack(packed).pool({'Issue Key':'nobody'},'dev'),/not given/,'a story outside the input is refused, not guessed');
}

// 3. The worker script itself, in a stand-in worker scope: it loads the scripts named in its name, plans, answers
//    alternatives for the last plans, and reports errors as messages.
{
 const sent=[],files=['stage-plan-rules.js','stage-plan-engine.js','stage-plan-transfer.js'].map(f=>web+f);
 const scope={name:JSON.stringify(files),performance,postMessage:m=>sent.push(structuredClone(m))};
 scope.self=scope;
 scope.importScripts=(...urls)=>{for(const u of urls)vm.runInContext(fs.readFileSync(u,'utf8'),scope,{filename:u});};
 vm.createContext(scope);
 vm.runInContext(fs.readFileSync(web+'stage-plan-worker.js','utf8'),scope,{filename:'stage-plan-worker.js'});
 const post=m=>{scope.onmessage({data:structuredClone(m)});return sent.pop();};
 const input=basketOf(120,5),direct=E.plan(input);
 const reply=post({type:'plan',id:1,input:T.pack(input)});
 assert.equal(reply.ok,true);assert.equal(reply.id,1);assert.ok(reply.ms>=0);
 same(reply.result,direct,'the worker posts the same plan');
 const key=suggested(direct)[0];
 same(post({type:'alternatives',id:2,plan:1,key}).value,direct.alternatives(key),'and the same alternatives on request');
 for(let id=3;id<=7;id++)post({type:'plan',id,input:T.pack(basketOf(5,id))});
 assert.match(post({type:'alternatives',id:8,plan:1,key}).error,/no longer available/,'only the last few plans are kept');
 const bad=T.pack(input);bad.data.stageList=['2603-01','2603-01'];
 assert.deepEqual(post({type:'plan',id:9,input:bad}),{id:9,ok:false,error:'The plan needs a list of distinct stages.'},'an engine error comes back as a message');
}
console.log('stage-plan-worker tests passed: identical plans and alternatives through the worker (exhaustive and local search), baseLoad and rank carried, worker messages.');
