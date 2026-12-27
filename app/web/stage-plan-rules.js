/* Stage suggestions: the Hard Constraints, rules R01-R11 of "Rules for Suggesting Story Stages", as the PI Planner
 * analysis document (????? ????? PI Planner, 26 Nov 2026) sets them: Rule 3, an entered stage is never changed (R06);
 * Rule 9, status gates; Note 5, Analysis may share the Dev stage at Analysis Level User Story or Grooming.
 * These decide which stages are valid; stage-plan-engine.js only scores and searches inside them, and validate()
 * checks every rule again on the finished plan. Pure: no page, no `data`, no server calls.
 * A stage is the sprint by whose end an activity is completed. Positions are 0-based indexes into the plan's stage list.
 */
(function(root){
'use strict';
const ACTIVITIES=Object.freeze([
 {id:'analysis',stage:'Analysis Stage',time:'Analysis Time',timeName:'Analysis Time',name:'Analysis'},
 {id:'ux',stage:'UX Stage',time:'UI UX Time',timeName:'UI/UX Time',name:'UX'},
 {id:'dev',stage:'Dev Stage',time:'Dev Time',timeName:'Dev Time',name:'Dev'},
 {id:'test',stage:'Test Stage',time:'Test Time',timeName:'Test Time',name:'Test'}
].map(Object.freeze));
const ACT=Object.freeze(Object.fromEntries(ACTIVITIES.map(a=>[a.id,a])));
/* Rule 9 of "????? ????? PI Planner": the story workflow in order (sprint-calendar.js storyDelay uses the same statuses).
 * Closed gets no suggestion, Ready to Test and later no Dev Stage, Ready to Implement and later no Analysis Stage.
 * Two statuses outside this list (release rule, 26 Nov 2026): In Progress gets no Analysis or UX Stage, and Reopen gets no new
 * suggestion at all, so the stages it has (earlier suggestions among them) stay as they are. Other statuses are not gated. */
const WORKFLOW=Object.freeze(['open','ready to design','ready to implement','dev resolve','ready to test','ready to demo','closed']);
const RTI=WORKFLOW.indexOf('ready to implement'),RTT=WORKFLOW.indexOf('ready to test'),CLOSED=WORKFLOW.indexOf('closed');
const REOPEN=/^reopen(ed)?$/;
const EMPTY=Object.freeze([]);
const keyOf=s=>s['Issue Key'];
const ids=v=>String(v??'').split(/[;,\s]+/).filter(Boolean);
const isNull=v=>v==null||String(v).trim()==='';
const lower=v=>String(v??'').trim().toLowerCase();
const compareKeys=new Intl.Collator(undefined,{numeric:true}).compare;
const clean=r=>({rule:r.rule,text:r.text});
const banKey=(key,id,i)=>key+'|'+id+'|'+i;

function isCancelled(story){return /^cancell?ed$/.test(lower(story?.Status));}
const phase=story=>WORKFLOW.indexOf(lower(story?.Status));
// Ready to Test and later (R11.1): the development is done. Its Dev Stage still bounds its successors, its hours
// stay in its stages, and a missing time on it blocks nobody.
function isFinished(story){return phase(story)>=RTT;}
// Ready to Test and Ready to Demo keep Analysis and Dev. Test and any needed UX may still be planned.
// A Closed story keeps every stage and gets no suggestion.
function isTestOnly(story){const p=phase(story);return p>=RTT&&p<CLOSED;}
function isReopened(story){return REOPEN.test(lower(story?.Status));}
// Rule 9 and the two statuses above: the activities the status leaves without a suggestion. They keep the stage they have.
function gated(story,id){
 const p=phase(story);
 if(p>=RTT)return p>=CLOSED||id==='analysis'||id==='dev';
 return p>=RTI&&id==='analysis';
}
// R04 and the UX exception: Analysis is not needed at Analysis Level "No Need", UX not at UI/UX Requirement NULL or "No Need".
function needs(story,id){
 if(id==='analysis')return lower(story['Analysis Level'])!=='no need';
 if(id==='ux')return !isNull(story['UI UX Requirement'])&&lower(story['UI UX Requirement'])!=='no need';
 return true;
}
/* Whether the suggestion keeps the story's own stage for an activity instead of choosing one: Rule 9's status gates,
 * and Rule 3, a stage entered in Jira is never changed. Only the empty stages of needed activities are planned. */
function kept(story,id){return gated(story,id)||!isNull(story[ACT[id].stage]);}
// Note 5: at Analysis Level User Story or Grooming with UI/UX Requirement No Need, Analysis may finish in the Dev stage.
function sameStage(story,id){
 return id==='analysis'&&['user story','grooming'].includes(lower(story['Analysis Level']))&&lower(story['UI UX Requirement'])==='no need';
}
// An activity's hours, or null when its time is NULL (R03). Zero is a time like any other (R02).
function hours(story,id){
 const raw=story[ACT[id].time];if(isNull(raw))return null;
 const n=Number(raw);return Number.isFinite(n)&&n>=0?n:null;
}
// Story eligibility requires Dev and Test estimates plus Analysis when needed.
function missingTimes(story){return ACTIVITIES.filter(a=>a.id!=='ux'&&needs(story,a.id)&&hours(story,a.id)==null).map(a=>a.id);}

/* input: {stories (the stories to plan), dependencies (other known stories; they keep their stages), stageList,
 * ranges:{dev:{first,last},test:{first,last}}}. The ranges are the plan's CC range and its 02-to-CF range, given as
 * stages of stageList (R09, R10): another basket or another range needs no change here. */
function context(input){
 const list=[...(input.stageList||[])];
 if(!list.length||new Set(list).size!==list.length)throw new Error('The plan needs a list of distinct stages.');
 const at=new Map(list.map((s,i)=>[s,i]));
 const index=stage=>at.get(String(stage??'').trim())??null;
 const number=stage=>{const m=/^(\d+)-(\d+)$/.exec(String(stage??'').trim());return m?Number(m[1])*1000+Number(m[2]):null;};
 const firstNo=number(list[0]),lastNo=number(list[list.length-1]);
 // Where any stage stands against this plan: its index, -1 before the list, list.length after it, null when blank or unreadable.
 const position=stage=>{
  if(isNull(stage))return null;
  const i=index(stage);if(i!=null)return i;
  const n=number(stage);return n==null||firstNo==null||lastNo==null?null:n<firstNo?-1:n>lastNo?list.length:null;
 };
 // The plan uses a single position for earlier baskets, but fixed stages there still have a relative order.
 const compareStages=(first,second)=>{
  const a=position(first),b=position(second);
  if(a==null||b==null)return null;
  return a===b&&(a<0||a>=list.length)?number(first)-number(second):a-b;
 };
 const stageName=i=>i<0?'a stage before '+list[0]:i>=list.length?'a stage after '+list[list.length-1]:list[i];
 const range=id=>{
  const r=input.ranges?.[id],first=index(r?.first),last=index(r?.last);
  if(first==null||last==null||first>last)throw new Error(`The ${ACT[id].name} range must name a first and a last stage of this plan.`);
  return {first,last};
 };
 const ranges={dev:range('dev'),test:range('test')};

 if(/-01$/.test(list[ranges.test.first]))throw new Error('Testing starts at Stage 02 or later.');
 const stories=[...(input.stories||[])],records=new Map();
 for(const s of input.dependencies||[])records.set(keyOf(s),s);
 for(const s of stories)records.set(keyOf(s),s);
 const preds=new Map(),succs=new Map(),unknownPreds=new Map(),unknownSuccs=new Map(),ignored=new Map();
 const basketOnly=!!input.basketOnly,away=new Map();
 if(basketOnly)for(const s of input.outside||[])if(!records.has(keyOf(s)))away.set(keyOf(s),s);
 const add=(map,k,v)=>{if(!map.has(k))map.set(k,new Set());map.get(k).add(v);};
 // An ignored link, once per story, other story and relation; basket: the other story's, or null when it is not loaded.
 const ignore=(k,other,relation)=>{
  if(!ignored.has(k))ignored.set(k,new Map());
  const basket=away.has(other)?String(away.get(other).Basket??'').trim():null;
  ignored.get(k).set(relation+'\u0001'+other,{key:other,relation,basket});
 };
 const link=(p,s)=>{

  const a=records.get(p),b=records.get(s);
  if((a&&isCancelled(a))||(b&&isCancelled(b)))return;   // R01: a Cancelled story does not exist for its dependents
  // A story known to be outside the basket is dropped. One whose basket is unknown (not loaded, or Jira did not return
  // its Basket) may be of this basket, so it stays an unknown link, as before: it still blocks work, marks red, and
  // leaves dependent work incomplete.
  if(basketOnly&&(!a||!b)&&away.has(a?s:p)){
   if(isCancelled(away.get(a?s:p)))return;
   if(a)ignore(p,s,'successor');if(b)ignore(s,p,'predecessor');return;
  }
  if(!a)return add(unknownPreds,s,p);
  if(!b)return add(unknownSuccs,p,s);
  add(preds,s,p);add(succs,p,s);
 };
 for(const s of [...records.values(),...away.values()]){ids(s.Predecessor).forEach(p=>link(p,keyOf(s)));ids(s.Successor).forEach(n=>link(keyOf(s),n));}
 const frozen=map=>{const out=new Map();for(const [k,v] of map)out.set(k,Object.freeze([...v]));return out;};
 const P=frozen(preds),N=frozen(succs),UP=frozen(unknownPreds),UN=frozen(unknownSuccs);
 const I=new Map([...ignored].map(([k,m])=>[k,Object.freeze([...m.values()].sort((x,y)=>x.relation.localeCompare(y.relation)||compareKeys(x.key,y.key)).map(Object.freeze))]));
 return {list,stories,records,planned:new Set(stories.map(keyOf)),ranges,index,position,compareStages,stageName,
  preds:k=>P.get(k)||EMPTY,succs:k=>N.get(k)||EMPTY,unknownPreds:k=>UP.get(k)||EMPTY,unknownSuccs:k=>UN.get(k)||EMPTY,
  ignored:k=>I.get(k)||EMPTY};
}

function eligibility(ctx){
 const out=new Map();
 for(const s of ctx.stories){
  const k=keyOf(s);
  if(isCancelled(s)){out.set(k,{status:'Cancelled',reasons:[{rule:'R01',text:'Cancelled stories get no suggested stage.'}]});continue;}
  if(phase(s)>=CLOSED){out.set(k,{status:'Finished',reasons:[{rule:'finished',text:`It is ${String(s.Status).trim()}: Closed stories keep their stages and get no suggested stage.`}]});continue;}
  const missing=missingTimes(s),reasons=[];
  if(missing.length)reasons.push({rule:'R03',activities:missing,text:`${missing.map(id=>ACT[id].timeName).join(', ')} ${missing.length>1?'are':'is'} missing.`});

  if(!reasons.length){out.set(k,{status:'Eligible',testOnly:isTestOnly(s)});continue;}
  // R05: red when a story is waiting for this one; finished dependents wait for nothing.
  const dependents=ctx.succs(k).filter(q=>!isFinished(ctx.records.get(q))).length+ctx.unknownSuccs(k).length;
  out.set(k,{status:'No Valid Stage',severity:missing.length?(dependents?'red':'yellow'):null,reasons,blockedBy:[]});
 }
 return out;
}

// R11.1 and R11.2: work on a story is blocked until every predecessor that is not Cancelled is Ready to Test or later.
// This is separate from having no valid stage: a blocked story still gets its suggestion.
function execution(ctx,key){
 const unresolved=[];
 for(const p of ctx.preds(key)){const record=ctx.records.get(p);if(!isFinished(record))unresolved.push({key:p,status:record.Status??null});}
 for(const p of ctx.unknownPreds(key))unresolved.push({key:p,status:null});
 return {blocked:unresolved.length>0,unresolved};
}

const own=(story,id)=>String(story[ACT[id].stage]??'').trim();
const enteredText=(story,id)=>`${ACT[id].stage} ${own(story,id)} is entered in Jira and can't be changed.`;

// Check the known stages in the sequence. A blank activity gives no stage to compare.
function checkActivityOrder(ctx,story,stageOf,check){
 const stages={analysis:stageOf('analysis'),ux:stageOf('ux'),dev:stageOf('dev'),test:stageOf('test')};
 const order=(earlier,later,allowSame,rule)=>{
  const cmp=ctx.compareStages(stages[earlier],stages[later]);
  if(cmp==null)return;
  const ok=cmp<0||cmp===0&&allowSame;
  check(ok,rule,later,stages[later],ok?null:
   `${ACT[later].stage} ${stages[later]} must be ${allowSame?'at or after':'after'} ${ACT[earlier].stage} ${stages[earlier]}.`);
 };
 order('analysis','ux',true,'R07');
 order('analysis','dev',sameStage(story,'analysis'),'R07');
 order('ux','dev',false,'R07');
 if(ctx.position(stages.dev)==null){
  order('analysis','test',true,'R08');
  order('ux','test',true,'R08');
 }else order('dev','test',true,'R08');
}

function sequenceIssues(ctx,story,stageOf){
 const issues=[];
 checkActivityOrder(ctx,story,stageOf,(ok,rule,activity,stage,text)=>{if(!ok)issues.push({rule,activity,stage,text});});
 return issues;
}

/* Allowed activity positions around Dev, with null for a kept or unneeded activity. Fixed stages bound the lists.
 * When both activities are being suggested, the search pairs Analysis <= UX and UX <= Test. */
function options(ctx,story,d,bans){
 const k=keyOf(story),R=ctx.ranges,free=(id,i)=>!bans||!bans.has(banKey(k,id,i)),at=id=>ctx.position(story[ACT[id].stage]);
 const inList=i=>i!=null&&i>=0&&i<ctx.list.length;
 const testOnly=isTestOnly(story),fixed=id=>kept(story,id)?at(id):null;
 const analysis=fixed('analysis'),ux=fixed('ux');
 const out={analysis:null,ux:null,test:null},testFrom=Math.max(d??0,analysis??0,ux??0,R.test.first);
 if(kept(story,'test')){const t=at('test');if(t==null||t<testFrom||t>R.test.last||!free('test',t))return null;}
 else{
  out.test=[];
  for(let i=testFrom;i<=R.test.last;i++)if(free('test',i))out.test.push(i);
  if(!out.test.length)return null;
 }
 if(!testOnly&&!free('dev',d))return null;
 if(sequenceIssues(ctx,story,id=>id==='dev'?(testOnly?own(story,id):ctx.list[d]):kept(story,id)?own(story,id):null).length)return null;
 for(const id of ['analysis','ux']){
  if(kept(story,id)){const p=at(id);if(inList(p)&&!free(id,p))return null;continue;}
  if(!needs(story,id))continue;
  const beforeDev=(d??R.dev.last)-(sameStage(story,id)?0:1);
  const first=id==='ux'?Math.max(0,analysis??0):0;
  const last=Math.min(beforeDev,id==='analysis'?ux??Infinity:out.test?.at(-1)??at('test'));
  out[id]=[];
  for(let i=first;i<=last;i++)if(free(id,i))out[id].push(i);
  if(!out[id].length)return null;
 }
 if(out.analysis&&out.ux){
  out.analysis=out.analysis.filter(i=>i<=out.ux.at(-1));
  if(!out.analysis.length)return null;
  out.ux=out.ux.filter(i=>i>=out.analysis[0]);
 }
 return out;
}

// The Dev positions a story's own fields allow, with the rule that decides each end (R06, R07, R08, R09, R10).
function ownDomain(ctx,story,bans){
 const R=ctx.ranges,list=ctx.list,at=id=>ctx.position(story[ACT[id].stage]);
 const low=[{at:R.dev.first,rule:'R09',text:`Dev Stage cannot be before ${list[R.dev.first]}, the start of the Dev range.`}];
 const high=[{at:R.dev.last,rule:'R09',text:`Dev Stage cannot be after ${list[R.dev.last]}, the end of the Dev range.`},
  {at:R.test.last,rule:'R10',text:`Test cannot be before Dev and must be finished by ${list[R.test.last]}, the end of the Test range.`}];
 // Rule 3: an entered Dev Stage is the only one.
 if(kept(story,'dev')){
  const dev=at('dev'),fixed={at:dev,rule:'R06',text:enteredText(story,'dev')};
  if(dev==null)return {dev:[],reasons:[clean(fixed),{rule:'R09',text:`Dev Stage ${own(story,'dev')} is not a stage this plan can read.`}]};
  low.push(fixed);high.push(fixed);
 }
 for(const id of ['analysis','ux']){
  const same=sameStage(story,id),name=ACT[id].name;
  if(!kept(story,id)){
   if(needs(story,id))low.push({at:same?0:1,rule:'R07',text:`Dev must come after ${name}.`});
   continue;
  }
  const p=at(id);
  if(p!=null)low.push({at:p+(same?0:1),rule:'R07',text:`Dev must come ${same?'in or after':'after'} ${name}, which keeps its stage ${own(story,id)}${gated(story,id)?` at ${String(story.Status).trim()}`:' as entered in Jira'}.`});
 }
 if(kept(story,'test')){
  const t=at('test');
  if(t==null||t<R.test.first||t>R.test.last)return {dev:[],reasons:[{rule:'R06',text:enteredText(story,'test')},
   {rule:'R10',text:`Test Stage must be between ${list[R.test.first]} and ${list[R.test.last]}, the Test range.`}]};
  high.push({at:t,rule:'R08',text:`Dev cannot come after Test Stage ${own(story,'test')}, which is entered in Jira.`});
 }
 const lo=low.reduce((a,b)=>b.at>a.at?b:a),hi=high.reduce((a,b)=>b.at<a.at?b:a),valid=[];
 for(let d=lo.at;d<=hi.at;d++)if(options(ctx,story,d,bans))valid.push(d);
 if(valid.length)return {dev:valid,lo,hi,reasons:null};
 const sequence=sequenceIssues(ctx,story,id=>kept(story,id)?own(story,id):null);
 return {dev:valid,reasons:lo.at>hi.at?[clean(lo),clean(hi)]:sequence.length?sequence.map(clean):
  [{rule:'R07',text:'No available stages fit the order Analysis, UX, Dev and Test.'}]};
}

// Ready to Test and later: Dev stays at its own position; why no Test stage fits, when none does.
function testOnlyDomain(ctx,story,bans){
 const R=ctx.ranges,list=ctx.list,dev=ctx.position(story['Dev Stage']),test=ctx.position(story['Test Stage']);
 if(options(ctx,story,dev,bans))return {dev:[dev],testOnly:true,fixed:true,reasons:null};
 const afterRange={rule:'R10',text:`Test Stage cannot be after ${list[R.test.last]}, the end of the Test range.`};
 if(kept(story,'test')){   // Rule 3: the entered Test Stage itself breaks a rule
  const entered={rule:'R06',text:enteredText(story,'test')};
  if(test==null||test>R.test.last)return {reasons:[entered,afterRange]};
  if(test<R.test.first)return {reasons:[entered,{rule:'R10',text:`Test Stage cannot be before ${list[R.test.first]}, the start of the Test range.`}]};
  if(dev!=null&&test<dev)return {reasons:[entered,{rule:'R08',text:`Test cannot be before its Dev Stage ${story['Dev Stage']}.`}]};
 }
 const low=[{at:R.test.first,rule:'R10',text:`Test Stage cannot be before ${list[R.test.first]}, the start of the Test range.`}];
 if(dev!=null)low.push({at:dev,rule:'R08',text:`Test cannot be before its Dev Stage ${story['Dev Stage']}.`});
 const lo=low.reduce((a,b)=>b.at>a.at?b:a);
 const sequence=sequenceIssues(ctx,story,id=>kept(story,id)?own(story,id):null);
 return {reasons:lo.at>R.test.last?[clean(lo),afterRange]:sequence.length?sequence.map(clean):
  [{rule:'R07',text:'No available stages fit the order Analysis, UX, Dev and Test.'}]};
}

// Members of dependency cycles: key -> the keys of its cycle. Iterative, so a long chain cannot overflow the call stack.
function cycles(keys,succs){
 const index=new Map(),low=new Map(),onStack=new Set(),stack=[],out=new Map();let next=0;
 for(const start of keys){
  if(index.has(start))continue;
  const work=[[start,0]];
  while(work.length){
   const frame=work[work.length-1],v=frame[0],links=succs(v);
   if(frame[1]===0&&!index.has(v)){index.set(v,next);low.set(v,next);next++;stack.push(v);onStack.add(v);}
   if(frame[1]<links.length){
    const w=links[frame[1]++];
    if(!index.has(w))work.push([w,0]);else if(onStack.has(w))low.set(v,Math.min(low.get(v),index.get(w)));
    continue;
   }
   work.pop();
   if(work.length){const parent=work[work.length-1][0];low.set(parent,Math.min(low.get(parent),low.get(v)));}
   if(low.get(v)===index.get(v)){
    const group=[];let w;do{w=stack.pop();onStack.delete(w);group.push(w);}while(w!==v);
    if(group.length>1||succs(v).includes(v))for(const m of group)out.set(m,group);
   }
  }
 }
 return out;
}

// Predecessors before successors, otherwise in the given order.
function topological(keys,ctx){
 const inside=new Set(keys),waiting=new Map(keys.map(k=>[k,ctx.preds(k).filter(p=>inside.has(p)).length]));
 const ready=keys.filter(k=>!waiting.get(k));
 for(let i=0;i<ready.length;i++)for(const q of ctx.succs(ready[i]))if(inside.has(q)){waiting.set(q,waiting.get(q)-1);if(!waiting.get(q))ready.push(q);}
 return ready;
}

/* Steps 2 and 3 of the algorithm: the stage domains before any stage is chosen.
 * -> {eligibility, valid: key -> {dev:[positions], fixed (Dev kept), testOnly}, conflicts: key -> reasons, order (predecessors first), notes}.
 * Every Dev position in `valid` can be completed: whatever a predecessor takes from its own list, each successor still
 * has a position at or after it (R11), and options() has stages for the other activities.
 * A story that fits no stage is left out with its reasons and from then on counts with its current Dev Stage, like any
 * story that is not being planned. When two planned stories block each other, the one later in the order is left out.
 * opts.bans / opts.dropped: positions and stories rejected by the final check (stage-plan-engine.js). */
function prepare(ctx,opts={}){
 const elig=eligibility(ctx),conflicts=new Map(),own=new Map(),testOnly=new Map();
 const cyclic=cycles([...ctx.records.keys()],ctx.succs);
 for(const s of ctx.stories){
  const k=keyOf(s);
  if(elig.get(k).status!=='Eligible')continue;
  if(opts.dropped?.has(k)){conflicts.set(k,opts.dropped.get(k));continue;}
  // Ready to Test and later: its Dev Stage is finished, so it neither takes part in the Dev order nor in a cycle's conflict.
  if(cyclic.size){
   const cycle=[...cyclic.keys()].sort(compareKeys);
   conflicts.set(k,[{rule:'R11',cycle,text:`The plan contains a dependency cycle (${cycle.join(', ')}), so no order of Dev Stages can be chosen.`}]);continue;
  }
  if(elig.get(k).testOnly){const d=testOnlyDomain(ctx,s,opts.bans);if(d.reasons)conflicts.set(k,d.reasons);else testOnly.set(k,{dev:d.dev,testOnly:true,fixed:true});continue;}
  const d=ownDomain(ctx,s,opts.bans);
  if(d.reasons)conflicts.set(k,d.reasons);else own.set(k,d);
 }
 const fixedAt=k=>ctx.position(ctx.records.get(k)['Dev Stage']);
 let order,valid;
 for(;;){
  order=topological([...own.keys()],ctx);
  const least=new Map(),most=new Map(),need=new Map(),cap=new Map();
  for(const k of order){
   let bound=-Infinity,from=null;
   for(const p of ctx.preds(k)){const at=own.has(p)?least.get(p):fixedAt(p);if(at!=null&&at>bound){bound=at;from=p;}}
   need.set(k,{at:bound,from});least.set(k,own.get(k).dev.find(v=>v>=bound)??bound);
  }
  for(let i=order.length-1;i>=0;i--){
   const k=order[i];let bound=Infinity,from=null;
   for(const q of ctx.succs(k)){const at=own.has(q)?most.get(q):fixedAt(q);if(at!=null&&at<bound){bound=at;from=q;}}
   cap.set(k,{at:bound,from});most.set(k,own.get(k).dev.findLast(v=>v<=bound)??bound);
  }
  valid=new Map();let stuck=null;
  for(const k of order){
   const dev=own.get(k).dev.filter(v=>v>=need.get(k).at&&v<=cap.get(k).at);
   // fixed: an entered Dev Stage (Rule 3), so Dev is not chosen; it still takes part in the order (R11).
   if(dev.length)valid.set(k,kept(ctx.records.get(k),'dev')?{dev,fixed:true}:{dev});else stuck=k;
  }
  if(stuck==null){for(const [k,d] of testOnly){valid.set(k,d);order.push(k);}break;}
  const d=own.get(stuck),lo=need.get(stuck),hi=cap.get(stuck),stageOf=k=>ctx.records.get(k)['Dev Stage'];
  conflicts.set(stuck,[
   lo.from==null||lo.at<=d.dev[0]?clean(d.lo):{rule:'R11',story:lo.from,text:own.has(lo.from)
    ?`Predecessor ${lo.from} cannot have a Dev Stage before ${ctx.stageName(lo.at)}, so neither can this story.`
    :`Predecessor ${lo.from} has Dev Stage ${stageOf(lo.from)}, so this story's Dev Stage cannot be earlier.`},
   hi.from==null||hi.at>=d.dev[d.dev.length-1]?clean(d.hi):{rule:'R11',story:hi.from,text:own.has(hi.from)
    ?`Successor ${hi.from} cannot have a Dev Stage after ${ctx.stageName(hi.at)}, so neither can this story.`
    :`Successor ${hi.from} has Dev Stage ${stageOf(hi.from)}, so this story's Dev Stage cannot be later.`}]);
  own.delete(stuck);
 }
 const notes=new Map();
 for(const [k,d] of valid){
  if(d.testOnly)continue;
  const list=[];
  for(const p of ctx.preds(k))if(!valid.has(p)&&fixedAt(p)==null)list.push({rule:'R11',story:p,text:`Predecessor ${p} has no Dev Stage, so the order with it is not checked.`});
  for(const p of ctx.unknownPreds(k))list.push({rule:'R11',story:p,text:`Predecessor ${p} is not among the known stories, so the order with it is not checked.`});
  if(list.length)notes.set(k,list);
 }
 return {eligibility:elig,valid,conflicts,order,notes};
}

/* Step 10, the final Hard Constraint validation. assignment: key -> {'Analysis Stage','UX Stage','Dev Stage','Test Stage'}
 * (a stage code, or null for an activity that gets none). Works from the stories and the stage codes alone, not from
 * the domains above, so a mistake made while searching cannot hide here.
 * -> {passed, violations:[{rule, key, activity, stage, text}], checks}. */
function validate(ctx,assignment){
 const violations=[],cyclic=cycles([...ctx.records.keys()],ctx.succs),R=ctx.ranges;let checks=0;
 const check=(ok,rule,key,activity,stage,text)=>{checks++;if(!ok)violations.push({rule,key,activity,stage:stage??null,text});return ok;};
 const devOf=k=>assignment.has(k)?assignment.get(k)['Dev Stage']:ctx.records.get(k)?.['Dev Stage'];
 const inside=(p,r)=>p!=null&&p>=r.first&&p<=r.last;
 for(const [k,a] of assignment){
  const s=ctx.records.get(k);
  if(!check(!!s&&ctx.planned.has(k),'plan',k,null,null,'It is not a story of this plan.'))continue;
  check(!isCancelled(s),'R01',k,null,null,'A Cancelled story must not get a suggested stage.');
  check(!cyclic.size,'R11',k,null,null,'The plan contains a dependency cycle.');
  const same=field=>String(a[field]??'').trim()===String(s[field]??'').trim();
  const checkKept=id=>{
   const {stage}=ACT[id],entered=!isNull(s[stage]);
   check(same(stage),entered?'R06':'plan',k,id,a[stage],entered?enteredText(s,id):
    `At ${String(s.Status).trim()} no ${stage} is suggested, so it stays empty.`);
  };
  const checkSequence=()=>checkActivityOrder(ctx,s,id=>kept(s,id)?own(s,id):needs(s,id)?a[ACT[id].stage]:null,
   (ok,rule,activity,stage,text)=>check(ok,rule,k,activity,stage,text));
  if(isTestOnly(s)){   // Analysis and Dev are fixed by status. UX and Test may still be planned.
   const code=a['Test Stage']??null;
   checkKept('analysis');
   checkKept('dev');
   if(kept(s,'ux'))checkKept('ux');
   else if(needs(s,'ux')){
    const ux=ctx.index(a['UX Stage']),dev=ctx.position(s['Dev Stage']);
    check(ux!=null&&(dev!=null||ux<R.dev.last),'R07',k,'ux',a['UX Stage'],'UX needs a stage in the plan before Development.');
   }else check(a['UX Stage']==null,'plan',k,'ux',a['UX Stage'],'UX is not needed, so UX Stage must stay empty.');
   check(!missingTimes(s).length,'R03',k,null,null,`A ${String(s.Status).trim()} story needs a Test Time to get a Test Stage.`);
   if(kept(s,'test'))checkKept('test');
   if(check(code!=null,'plan',k,'test',null,'Test Stage is missing.')){
    check(ctx.index(code)!=null&&inside(ctx.position(code),R.test),'R10',k,'test',code,`Test Stage ${code} is outside ${ctx.list[R.test.first]} to ${ctx.list[R.test.last]}.`);
   }
   checkSequence();
   continue;
  }

  if(!check(!isFinished(s),'finished',k,null,null,'A Closed story keeps its stages and must not get a suggested stage.'))continue;
  check(!missingTimes(s).length,'R03',k,null,null,'A story with a missing required time must not get a suggested stage.');
  const pos={};
  for(const act of ACTIVITIES){
   const id=act.id,code=a[act.stage]??null;
   // Rule 3 and Rule 9: a kept stage comes back as the story has it, and a needed one still has to fit around Dev.
   if(kept(s,id)){
    checkKept(id);
    if(own(s,id))pos[id]=ctx.position(own(s,id));
    continue;
   }
   if(!needs(s,id)){check(code==null,id==='analysis'?'R04':'plan',k,id,code,`${act.name} is not needed, so ${act.stage} must stay empty.`);continue;}
   if(!check(code!=null,'plan',k,id,null,`${act.stage} is missing.`))continue;
   pos[id]=ctx.position(code);
   if(id==='analysis'||id==='ux')check(ctx.index(code)!=null,'plan',k,id,code,`${act.stage} ${code} is not a stage of this plan.`);
  }
  if('dev' in pos)check(ctx.index(a['Dev Stage'])!=null&&inside(pos.dev,R.dev),'R09',k,'dev',a['Dev Stage'],`Dev Stage ${a['Dev Stage']} is outside ${ctx.list[R.dev.first]} to ${ctx.list[R.dev.last]}.`);
  if('test' in pos)check(ctx.index(a['Test Stage'])!=null&&inside(pos.test,R.test),'R10',k,'test',a['Test Stage'],`Test Stage ${a['Test Stage']} is outside ${ctx.list[R.test.first]} to ${ctx.list[R.test.last]}.`);
  checkSequence();
  if(pos.dev==null)continue;
  for(const p of ctx.preds(k)){const at=ctx.position(devOf(p));if(at!=null)check(at<=pos.dev,'R11',k,'dev',a['Dev Stage'],`Dev Stage ${a['Dev Stage']} is before predecessor ${p}'s Dev Stage ${devOf(p)}.`);}
  // A successor that also gets a suggestion is compared from its own side, above.
  for(const q of ctx.succs(k))if(!assignment.has(q)){const at=ctx.position(devOf(q));if(at!=null)check(at>=pos.dev,'R11',k,'dev',a['Dev Stage'],`Dev Stage ${a['Dev Stage']} is after successor ${q}'s Dev Stage ${devOf(q)}.`);}
 }
 return {passed:!violations.length,violations,checks};
}

const api={ACTIVITIES,WORKFLOW,isCancelled,isFinished,isTestOnly,isReopened,gated,needs,kept,sameStage,hours,missingTimes,context,eligibility,execution,options,prepare,validate,banKey};
if(typeof module!=='undefined'&&module.exports){module.exports=api;return;}
root.PIPlannerStageRules=api;
})(typeof window!=='undefined'?window:globalThis);
