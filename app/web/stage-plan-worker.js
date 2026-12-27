/* Stage suggestions off the page's main thread (6 December 2026). A dedicated worker that runs
 * stage-plan-engine.js plan() on input packed by stage-plan-transfer.js, so Planning stays responsive while a large
 * basket is planned. stage-plan-async.js starts it and talks to it; nothing here reads the page, `data` or the server.
 * The worker's name is a JSON list of the script URLs to load: the same files, with the same cache versions, as the
 * page's own <script> tags, so the worker always runs the engine the page has.
 * Messages in:  {type:'plan', id, input}            -> {id, ok:true, result, ms} or {id, ok:false, error}
 *               {type:'alternatives', id, plan, key} -> {id, ok:true, value} (result.alternatives(key)) or {id, ok:false, error}
 * The last few plans are kept for their alternatives(), which the reasons dialog asks for on demand.
 */
'use strict';
importScripts(...JSON.parse(self.name||'[]'));
const KEEP=4;
const plans=new Map();
const errorText=error=>String(error&&error.message||error);
self.onmessage=event=>{
 const m=event.data||{};
 if(m.type==='plan'){
  try{
   const started=performance.now(),result=PIPlannerStagePlan.plan(PIPlannerStagePlanTransfer.unpack(m.input)),ms=performance.now()-started;
   plans.set(m.id,result);
   while(plans.size>KEEP)plans.delete(plans.keys().next().value);
   postMessage({id:m.id,ok:true,result,ms});
  }catch(error){postMessage({id:m.id,ok:false,error:errorText(error)});}
  return;
 }
 if(m.type==='alternatives'){
  const result=plans.get(m.plan);
  if(!result){postMessage({id:m.id,ok:false,error:'This plan is no longer available.'});return;}
  try{postMessage({id:m.id,ok:true,value:result.alternatives(m.key)});}
  catch(error){postMessage({id:m.id,ok:false,error:errorText(error)});}
 }
};
