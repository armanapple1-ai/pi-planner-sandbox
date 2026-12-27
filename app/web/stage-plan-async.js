/* Stage suggestions off the page's main thread (6 December 2026): the page's side of stage-plan-worker.js.
 * plan(input, {channel}) packs the engine's input (stage-plan-transfer.js), posts it to the channel's worker and
 * resolves with the same result PIPlannerStagePlan.plan(input) gives, plus two non-enumerable properties:
 *   alternatives(key) -> Promise of the engine's alternatives(key), asked of the worker on demand (the reasons dialog)
 *   engineMs           how long the engine itself took
 * Each channel ('planning', 'saved', 'preview', ...) has its own worker and at most one plan calculating: a newer
 * request replaces an unfinished one (its worker is stopped and the old promise rejects with an error whose
 * `superseded` is true), so slider moves never queue up stale plans. Callers keep showing their last plan meanwhile.
 * Without Web Workers, or when the worker cannot load, plan() runs the engine on the page as before; results are
 * the same, only the page waits for them. idle() resolves once nothing is calculating (for tests).
 */
(function(){
'use strict';
const SELF=document.currentScript?.src||'';
const WORKER_URL=SELF?SELF.replace(/stage-plan-async\.js/,'stage-plan-worker.js'):'';
// The worker loads exactly the files, and cache versions, this page loaded.
const SCRIPTS=['stage-plan-rules.js','stage-plan-engine.js','stage-plan-transfer.js'];
const scriptUrl=name=>document.querySelector(`script[src*="${name}"]`)?.src||'';
let usable=typeof Worker==='function'&&!!WORKER_URL;
let seq=0;
const channels=new Map(),inflight=new Set();
const superseded=()=>Object.assign(new Error('A newer stage plan replaced this one.'),{name:'StagePlanSuperseded',superseded:true});

function track(promise){
 inflight.add(promise);
 const done=()=>inflight.delete(promise);
 promise.then(done,done);
 return promise;
}
// The page's own calculation: the fallback without a usable worker.
function onPage(input){
 return track(new Promise(resolve=>{
  const started=performance.now(),result=PIPlannerStagePlan.plan(input);
  Object.defineProperty(result,'engineMs',{enumerable:false,value:performance.now()-started});
  resolve(result);   // its own alternatives() answers at once; callers await it either way
 }));
}
function channelOf(name){
 let ch=channels.get(name);
 if(!ch)channels.set(name,ch={name,worker:null,pending:new Map(),planning:null,answered:false});
 return ch;
}
function stop(ch,reason){
 ch.worker?.terminate();
 ch.worker=null;ch.planning=null;ch.answered=false;
 const waiting=[...ch.pending.values()];ch.pending.clear();
 for(const p of waiting)p.reject(reason);
}
function start(ch){
 const urls=SCRIPTS.map(scriptUrl);
 let worker;
 try{
  if(urls.some(u=>!u))throw new Error('The stage plan scripts are not on this page.');
  worker=new Worker(WORKER_URL,{name:JSON.stringify(urls)});
 }catch(error){throw Object.assign(error instanceof Error?error:new Error(String(error)),{noWorker:true});}
 worker.onmessage=e=>{
  const m=e.data,p=ch.pending.get(m?.id);
  if(ch.worker!==worker||!p)return;
  ch.answered=true;ch.pending.delete(m.id);
  if(ch.planning===m.id)ch.planning=null;
  if(m.ok)p.resolve(m);else p.reject(new Error(m.error));
 };
 // A worker that fails before its first answer could not load: plan on the page from now on, these requests too.
 worker.onerror=e=>{
  e.preventDefault?.();
  if(ch.worker!==worker)return;
  const loaded=ch.answered,waiting=[...ch.pending.values()];
  ch.pending.clear();stop(ch,null);
  if(!loaded)usable=false;
  for(const p of waiting){
   if(!loaded&&p.input)onPage(p.input).then(p.resolveResult,p.reject);
   else p.reject(new Error(e.message||'The stage plan could not be calculated.'));
  }
 };
 ch.worker=worker;
 return worker;
}
function send(ch,message,extra={}){
 return new Promise((resolve,reject)=>{
  const worker=ch.worker||start(ch);
  ch.pending.set(message.id,{resolve,reject,...extra});
  try{worker.postMessage(message);}
  catch(error){ch.pending.delete(message.id);if(ch.planning===message.id)ch.planning=null;reject(error);}
 });
}
function wrap(ch,worker,id,result,ms){
 Object.defineProperty(result,'alternatives',{enumerable:false,value:key=>{
  if(ch.worker!==worker)return Promise.reject(new Error('This plan is no longer available.'));
  return track(send(ch,{type:'alternatives',id:++seq,plan:id,key}).then(m=>m.value));
 }});
 Object.defineProperty(result,'engineMs',{enumerable:false,value:ms});
 return result;
}

function plan(input,{channel='default'}={}){
 if(!usable)return onPage(input);
 const ch=channelOf(channel);
 if(ch.planning!=null)stop(ch,superseded());   // the unfinished plan is stale: stop calculating it
 let packed;
 try{packed=PIPlannerStagePlanTransfer.pack(input);}catch(error){return track(Promise.reject(error));}
 const id=++seq;
 let resolveResult;
 const fromPage=new Promise(r=>{resolveResult=r;});
 ch.planning=id;
 const asked=send(ch,{type:'plan',id,input:packed},{input,resolveResult:r=>resolveResult({page:r})}).catch(error=>{
  // No worker could start here, or the input holds something a worker cannot receive: plan it on the page instead.
  if(error?.noWorker)usable=false;
  if(error?.noWorker||error?.name==='DataCloneError')return onPage(input).then(page=>({page}));
  throw error;
 });
 const worker=ch.worker;
 return track(Promise.race([asked,fromPage]).then(m=>m.page||wrap(ch,worker,id,m.result,m.ms)));
}
async function idle(){
 while(inflight.size){
  await Promise.allSettled([...inflight]);
  await new Promise(r=>setTimeout(r,0));   // let the callers' own handlers and redraws run
 }
}
window.PIPlannerStagePlanAsync={plan,idle,usesWorker:()=>usable};
})();
