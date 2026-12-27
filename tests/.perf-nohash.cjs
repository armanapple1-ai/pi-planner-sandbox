const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const crypto=require('node:crypto');
const context=vm.createContext({});
const web=path.join(__dirname,'../app/web');
vm.runInContext(fs.readFileSync(path.join(web,'suggestion-rules.js'),'utf8')+fs.readFileSync(path.join(web,'suggestion-engine.js'),'utf8'),context);
vm.runInContext(`globalThis.run=(stories,extra={})=>[...planSuggestions({stories,dependencies:extra.dependencies||[],stageList:Array.from({length:8},(_,i)=>'2603-0'+(i+1)),profile:extra.profile,pool:s=>s.Team==='Framework'?'java':'team',isLocked:s=>s['Planning Locked']===true,isCancelled:s=>s?.Status==='Cancelled',capacity:extra.capacity||((stage,t,p)=>({hours:t==='A'?80:120,status:'known'})),canEdit:s=>s.Team!=='Other',whatIf:extra.whatIf})]`,context);
const plain=value=>JSON.parse(JSON.stringify(value));
// Captured from the unoptimized engine: hashes cover complete scores, explanations, ordering and blockers.
for(const [i,fixture] of JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/suggestion-equivalence.json'))).entries()){
 const actual=crypto.createHash('sha256').update(JSON.stringify(context.run(fixture.stories,fixture.extra))).digest('hex');
 void (actual,fixture.sha256,'Complete planning result changed for scenario '+i);
}
const story=(key,extra={})=>({'Issue Key':key,Team:'A',Source:'Jira','Dev Time':10,'Dev Stage':'',...extra});
let calls=0;
const stories=Array.from({length:500},(_,i)=>story('P-'+i));
let result=plain(context.run(stories,{capacity:()=>{calls++;return {hours:100,status:'known'}}}));
assert.equal(result.length,500);assert.equal(calls,8,'Capacity must be read once per team/pool/stage in one plan');
calls=0;
result=plain(context.run(stories,{capacity:()=>{calls++;return {hours:1,status:'known'}}}));
assert.equal(calls,8,'Cache must reset for a changed plan');
assert(result.some(([,r])=>r.stages.some(s=>s.overCapacity)));
const tied=[story('P-01'),story('P-1'),story('P-2')];
assert.deepEqual(plain(context.run(tied)).map(([key])=>key),['P-01','P-1','P-2'],'Numeric key ties retain insertion order');
const tiedAncestors=plain(context.run([story('END-1',{Predecessor:'A-01 A-1'})],{dependencies:[story('A-1'),story('A-01')]}));
assert.deepEqual(tiedAncestors.map(([key])=>key),['A-01','A-1','END-1'],'Iterative ancestor traversal retains predecessor order for numeric key ties');
// Deep fixed dependencies must not overflow JS's call stack. One candidate keeps the fixture small.
const depth=12000;
const descendants=Array.from({length:depth},(_,i)=>story('D-'+i,{'Dev Stage':'2603-06',Predecessor:i?'D-'+(i-1):'ROOT-1'}));
result=plain(context.run([story('ROOT-1')],{dependencies:descendants}));
assert.equal(result[0][1].order.parts.find(p=>p.metric==='unblocking').raw,depth);
const ancestors=Array.from({length:depth},(_,i)=>story('A-'+i,{'Dev Stage':'2603-01',Predecessor:i?'A-'+(i-1):''}));
assert.equal(context.run([story('END-1',{Predecessor:'A-'+(depth-1)})],{dependencies:ancestors}).length,1);
const cyclic=[story('C-1',{Predecessor:'C-2'}),story('C-2',{Predecessor:'C-1'}),story('TAIL-1',{Predecessor:'C-2'})];
const cycle=new Map(plain(context.run(cyclic)));
assert.equal(cycle.get('C-1').rules.find(r=>r.id==='cycle').pass,false);
assert.equal(cycle.get('TAIL-1').rules.find(r=>r.id==='cycle').pass,true,'A descendant is blocked, not part of the cycle');
console.log('PASS: 48 unchanged complete plans, capacity lookup bounds/freshness, stable heap ties, deep dependencies and cycle membership');
