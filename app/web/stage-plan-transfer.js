/* Stage suggestions: the engine's input as plain data, so stage-plan-worker.js can plan it off the page's main thread.
 * The input of stage-plan-engine.js plan() carries functions (pool, capacity, and optionally baseLoad and rank), which
 * cannot be posted to a worker. pack() asks them once for everything the engine can ask and stores the answers in
 * tables; unpack() turns the tables back into functions that give the same answers, so the plan is identical.
 *   pool(story, activity)          asked for every story and dependency and every activity; stored per record, in order
 *   capacity / baseLoad(pool, activity, stage)   asked for every pool pool() named, every activity and every stage
 *   rank(story)                    asked for every story and dependency
 * Pure: no page and no worker; the node tests run it.
 */
(function(root){
'use strict';
const Rules=typeof module!=='undefined'&&module.exports?require('./stage-plan-rules.js'):root.PIPlannerStageRules;
const IDS=Object.freeze(Rules.ACTIVITIES.map(a=>a.id));
const FUNCTIONS=Object.freeze(['pool','capacity','baseLoad','rank']);
const cellKey=(pool,id,stage)=>id+'\u0001'+stage+'\u0001'+pool;

// input -> {data, pools, capacity, baseLoad, rank}: plain values only (structured-cloneable).
function pack(input){
 const data={};
 for(const [k,v] of Object.entries(input||{}))if(!FUNCTIONS.includes(k))data[k]=v;
 const records=[...(input.stories||[]),...(input.dependencies||[])],list=[...(input.stageList||[])];
 const pools=typeof input.pool==='function'?records.map(s=>Object.fromEntries(IDS.map(id=>[id,input.pool(s,id)??null]))):null;
 const names=new Set();
 if(pools)for(const row of pools)for(const id of IDS)if(row[id]!=null)names.add(row[id]);
 const table=read=>{
  if(typeof read!=='function')return null;
  const out={};
  for(const pool of names)for(const id of IDS)for(const stage of list)out[cellKey(pool,id,stage)]=read(pool,id,stage);
  return out;
 };
 return {data,pools,capacity:table(input.capacity),baseLoad:table(input.baseLoad),
  rank:typeof input.rank==='function'?records.map(s=>input.rank(s)):null};
}

// packed -> the engine's input, with functions that read the tables. Records are matched by position, as packed.
function unpack(packed){
 const input={...packed.data},records=[...(input.stories||[]),...(input.dependencies||[])];
 const at=new Map();
 records.forEach((s,i)=>{if(!at.has(s))at.set(s,i);});
 const index=story=>{const i=at.get(story);if(i==null)throw new Error('The stage plan asked about a story it was not given.');return i;};
 const lookup=table=>(pool,id,stage)=>table[cellKey(pool,id,stage)];
 if(packed.pools)input.pool=(story,id)=>packed.pools[index(story)][id]??null;
 if(packed.capacity)input.capacity=lookup(packed.capacity);
 if(packed.baseLoad)input.baseLoad=lookup(packed.baseLoad);
 if(packed.rank)input.rank=story=>packed.rank[index(story)];
 return input;
}

const api={pack,unpack};
if(typeof module!=='undefined'&&module.exports){module.exports=api;return;}
root.PIPlannerStagePlanTransfer=api;
})(typeof window!=='undefined'?window:globalThis);
