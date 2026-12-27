importScripts('stage-plan-rules.js','stage-plan-engine.js?v=20261206-preference-results');
onmessage=({data})=>{
 try{
  const {input,pools,capacities}=data;
  input.pool=(story,id)=>pools[story['Issue Key']]?.[id];
  input.capacity=(pool,id,stage)=>capacities[JSON.stringify([pool,id,stage])];
  if(data.recommend){
   const deadline=performance.now()+5000;
   postMessage(PIPlannerStagePlan.recommendWeights(input,()=>performance.now()>=deadline));
   return;
  }
  input.profile.search={exact:1};
  const result=PIPlannerStagePlan.plan(input);
  if(!result.search.provenBest||!result.validation.passed)throw new Error('Snapshot validation failed.');
  if(result.stories.some(s=>s.reasons?.some(r=>r.cycle)))throw new Error('Resolve the dependency cycle before taking a snapshot.');
  postMessage({stages:Object.fromEntries(result.stories.filter(s=>s.status==='Suggested').map(s=>[s.key,s.stages]))});
 }catch(error){postMessage({error:error.message});}
};
