/* Stage suggestions: scoring, plan search and final validation ("Stage Suggestion Scoring System and Preferences").
 * plan(input) applies the Hard Constraints (stage-plan-rules.js), scores the valid stages with the weighted
 * preferences P01–P06, chooses the stages of all stories together, then checks every Hard Constraint again and
 * presents only a plan that passes. Pure: no page, no `data`, no server calls; the same input gives the same plan.
 *
 *   Total Score = SUM(Weight x Normalized Score), counted per story and activity:
 *   P02 through P05 contribute to Dev priority. Each priority counts once for every
 *   stage the chosen stage lies before the end of that activity's range. P01 scores the Dev gap to predecessors that
 *   are not finished yet. P06 scores the overload of each pool and stage after all suggestions, once per pool and
 *   stage; a story's row carries its share of it by its hours there. Test and Dev Time are scored once, through priority.
 *   Hours (P02, P04, P05) are scored against ranges fixed for the PI (profile.valueRanges), never against the other
 *   stories of the plan; Backlog Rank (P03) by its position among the plan's ranks (rank-order centroid).
 *   A weight is what one stage is worth at full strength: one stage earlier for a story at the top of a range, the
 *   ideal gap instead of the same stage; for P06, the points lost when a pool and stage reaches the overload point
 *   (overloadFullAt); more overload costs more, with the square.
 *
 * input: everything stage-plan-rules.js context() takes, plus
 *   profile                       weights, switches, gap scores, value ranges and the overload point (DEFAULT_PROFILE)
 *   pool(story, activity)         the capacity pool that does this activity, or null when none is defined
 *   capacity(pool, activity, stage)   usable hours, or null when not defined
 *   baseLoad(pool, activity, stage)   hours already assigned there by work outside `stories`
 *   rank(story)                   Backlog Rank of the Parent request; default story['Change BacklogRank']
 */
(function(root){
'use strict';
const Rules=typeof module!=='undefined'&&module.exports?require('./stage-plan-rules.js'):root.PIPlannerStageRules;
const EPS=1e-9,MAX_ROUNDS=20,NONE=Object.freeze([null]);
const IDS=Object.freeze(Rules.ACTIVITIES.map(a=>a.id));
const ACT=Object.freeze(Object.fromEntries(Rules.ACTIVITIES.map(a=>[a.id,a])));
const CRITERIA=Object.freeze([
 {id:'P01',name:'Stage gap after predecessors',activity:'dev'},
 {id:'P02',name:'Dependency Impact',activity:'dev'},
 {id:'P03',name:'Parent Backlog Rank',activity:'dev'},
 {id:'P04',name:'Test Time',activity:'dev'},
 {id:'P05',name:'Dev Time',activity:'dev'},
 {id:'P06',name:'Capacity',activity:null}
].map(Object.freeze));
const NAME=Object.freeze(Object.fromEntries(CRITERIA.map(c=>[c.id,c.name])));
const RANGED=Object.freeze(['P02','P04','P05']);
/* Weights are plain multipliers, not percentages.
 * gapScores: predecessor and dependent story in the same Dev Stage, one stage apart, further apart.
 * valueRanges: the hours of P02, P04 and P05 at which a story scores 0 (lo) and 1 (hi); fixed for the PI.
 * overloadFullAt: the utilization (1.1 = 110 %) at which a pool and stage's overload costs one full weight. Every load
 * up to 100 % scores 0, so work is not pushed later only to keep a stage half empty; above it the penalty grows with
 * the square of the overload and has no lower limit, so piling more work onto an overloaded stage always costs more.
 * search: plans with at most exhaustiveLimit combinations are compared one by one; larger ones are improved story by
 * story for at most maxPasses rounds. */
const DEFAULT_PROFILE=Object.freeze({
 criteria:Object.freeze(Object.fromEntries(CRITERIA.map(c=>[c.id,Object.freeze({enabled:true,weight:100})]))),
 gapScores:Object.freeze({same:0,one:1,more:0.5}),
 valueRanges:Object.freeze({P02:Object.freeze({lo:0,hi:200}),P04:Object.freeze({lo:0,hi:40}),P05:Object.freeze({lo:0,hi:40})}),
 overloadFullAt:1.1,
 search:Object.freeze({exhaustiveLimit:20000,maxPasses:50})
});
const keyOf=s=>s['Issue Key'];
const num=n=>String(Math.round(n*100)/100);
const inOrder=(earlier,later)=>earlier==null||later==null||earlier<=later;
const gapBand=gap=>gap<=0?'same':gap===1?'one':'more';

// For an unscored activity, its earliest compatible stage leaves the most room for the activities that follow.
function stageChoices(stages,after,firstOnly=false){
 if(!stages)return NONE;
 if(!firstOnly&&inOrder(after,stages[0]))return stages;
 const first=stages.findIndex(at=>inOrder(after,at));
 return first<0?[]:stages.slice(first,firstOnly?first+1:undefined);
}

// Keys the engine no longer reads (normalization, capacityScores) are ignored.
function profile(given={}){
 const d=DEFAULT_PROFILE,criteria={},valueRanges={};
 const finite=v=>typeof v==='number'&&Number.isFinite(v);
 for(const c of CRITERIA){
  const merged={...d.criteria[c.id],...given.criteria?.[c.id]};
  if(!finite(merged.weight)||merged.weight<0)throw new Error(`The weight of ${c.id} must be a number of zero or more.`);
  criteria[c.id]={...merged,enabled:merged.enabled!==false};
 }
 for(const id of RANGED){
  const g=given.valueRanges?.[id],lo=g?.lo??d.valueRanges[id].lo,hi=g?.hi??d.valueRanges[id].hi;
  if(!finite(lo)||!finite(hi)||lo<0||lo>=hi)throw new Error(`The ${NAME[id]} range (${id}) must be two numbers with 0 ≤ low < high.`);
  valueRanges[id]={lo,hi};
 }
 const fullAt=given.overloadFullAt??d.overloadFullAt;
 if(!finite(fullAt)||fullAt<=1)throw new Error('The overload point (overloadFullAt) must be a number above 1 (100 %).');
 const numbers=name=>{
  const out={...d[name],...given[name]};
  for(const [k,v] of Object.entries(out))if(typeof v!=='number'||!Number.isFinite(v))throw new Error(`${name}.${k} must be a number.`);
  return out;
 };
 return {criteria,gapScores:numbers('gapScores'),valueRanges,overloadFullAt:fullAt,search:numbers('search')};
}

/* P02: every story that depends on this one, directly or not, each counted once at the level closest to it.
 * Cancelled stories and what lies only behind them are left out; a missing Dev Time is reported, never read as zero. */
function impact(ctx,key){
 const seen=new Set([key]),levels=[],missing=[];let frontier=[key],hours=0,count=0;
 while(frontier.length){
  const next=[];
  for(const k of frontier)for(const q of [...ctx.succs(k),...ctx.unknownSuccs(k)])if(!seen.has(q)){seen.add(q);next.push(q);}
  if(!next.length)break;
  let sum=0;
  for(const q of next){const record=ctx.records.get(q),h=record?Rules.hours(record,'dev'):null;if(h==null)missing.push(q);else sum+=h;}
  levels.push({level:levels.length+1,hours:sum,stories:next});
  hours+=sum;count+=next.length;frontier=next;
 }
 return {hours,count,incomplete:missing.length>0,missing,levels};
}

/* utilization is workload / capacity. A capacity of 0 counts as 1 hour, so its penalty stays finite and grows with the
 * load (an infinite one would make the search's score differences NaN). */
const utilizationOf=(load,capacity)=>capacity>0?load/capacity:load;

// P02, P04, P05: hours against the PI's fixed range {lo, hi}, clamped to 0..1.
function rangeScore(x,range){
 const v=(x-range.lo)/(range.hi-range.lo);
 return v>=1?1:v>0?v:0;
}
/* P03: rank-order centroid of the distinct valid ranks (lower is better); equal ranks share a position.
 * ROC_i = (1/n) x SUM(1/k, k=i..n), divided by ROC_1 so the best rank scores 1. No rank: 0. */
function rocScores(values){
 const ranks=[...new Set([...values.values()].filter(v=>typeof v==='number'&&Number.isFinite(v)))].sort((a,b)=>a-b),n=ranks.length;
 const tail=new Array(n+1).fill(0),position=new Map(ranks.map((v,i)=>[v,i+1])),out=new Map();
 for(let k=n;k>=1;k--)tail[k-1]=tail[k]+1/k;   // tail[i-1] = SUM(1/k, k=i..n); the 1/n cancels in the quotient
 for(const [key,v] of values){const i=position.get(v);out.set(key,i==null?{score:0,position:null,of:n}:{score:tail[i-1]/tail[0],position:i,of:n});}
 return out;
}
// P06: 0 up to 100 %, then -((u-1)/(fullAt-1))^2 with no lower limit: -1 at fullAt, -4 at twice that overload.
function overloadScore(utilization,fullAt){
 const u=Math.round(utilization*1e9)/1e9;
 return -(u*u) - (u>1?((u-1)/(fullAt-1))**2:0);
}

// What the criteria measure on each story, and the capacity figures: read once per plan.
function measure(ctx,P,input){
 const rankOf=input.rank||(s=>s['Change BacklogRank']);
 const impacts=new Map(),raw={P02:new Map(),P03:new Map(),P04:new Map(),P05:new Map()};
 for(const s of ctx.stories){
  if(Rules.isCancelled(s))continue;
  const k=keyOf(s),im=impact(ctx,k),r=rankOf(s),rank=r==null||String(r).trim()===''?NaN:Number(r);
  impacts.set(k,im);
  raw.P02.set(k,im.hours);
  raw.P03.set(k,Number.isFinite(rank)&&rank>0?rank:null);
  raw.P04.set(k,Rules.hours(s,'test')??0);
  raw.P05.set(k,Rules.hours(s,'dev')??0);
 }
 const ranged=id=>new Map([...raw[id]].map(([k,v])=>[k,rangeScore(v,P.valueRanges[id])])),roc=rocScores(raw.P03);
 const norm={P02:ranged('P02'),P03:new Map([...roc].map(([k,x])=>[k,x.score])),P04:ranged('P04'),P05:ranged('P05')};
 const cache=(read,usable)=>{const seen=new Map();return (pool,id,i)=>{
  const k=id+'\u0001'+i+'\u0001'+pool;
  if(!seen.has(k)){const v=read?read(pool,id,ctx.list[i]):null,n=v==null||v===''?NaN:Number(v);seen.set(k,usable(n));}
  return seen.get(k);};};
 return {impacts,raw,norm,roc,
  poolOf:(story,id)=>input.pool?input.pool(story,id)??null:null,
  capacityOf:cache(input.capacity,n=>Number.isFinite(n)&&n>=0?n:null),
  baseOf:cache(input.baseLoad,n=>Number.isFinite(n)&&n>0?n:0)};
}

// Steps 2 to 9 for one set of rejections: the domains, then the valid combination with the highest total score.
function solve(ctx,P,M,rejections){
 const prep=Rules.prepare(ctx,rejections),list=ctx.list,R=ctx.ranges;
 const weight=id=>P.criteria[id].enabled?P.criteria[id].weight:0,w1=weight('P01'),w6=weight('P06');
 const span={analysis:{first:0,last:R.dev.last-1},ux:{first:0,last:R.dev.last-1},dev:R.dev,test:R.test};
 // Stages between the chosen one and the end of the activity's range: a priority earns its points once per stage.
 const ahead=(id,i)=>Math.max(0,span[id].last-i);
 const gapScore=gap=>P.gapScores[gapBand(gap)];
 const bucketKey=(pool,id,i)=>id+'\u0001'+i+'\u0001'+pool;

 // Stories of the plan that get no suggestion keep their current stages, and the hours they hold there; so do the
 // kept stages of a suggested story (Rule 3: entered in Jira; Rule 9: Ready to Test and later, Ready to Implement and later).
 // fixed: a story whose Dev is not chosen here, so its Dev Stage is where it is.
 const idle=new Map(),fixed=k=>!prep.valid.has(k)||!!prep.valid.get(k).fixed;
 for(const s of ctx.stories){
  const v=prep.valid.get(keyOf(s));
  if(Rules.isCancelled(s))continue;
  for(const a of Rules.ACTIVITIES){
   if(v&&!Rules.kept(s,a.id))continue;
   const i=ctx.index(s[a.stage]),h=Rules.hours(s,a.id),pool=h>0&&i!=null?M.poolOf(s,a.id):null;
   if(pool!=null){const k=bucketKey(pool,a.id,i);idle.set(k,(idle.get(k)||0)+h);}
  }
 }
 /* map keeps the buckets by bucketKey in the order they were first used (totals add them up in that order). The search
  * asks for a bucket millions of times on a big basket, so `at` finds an existing one through `index` (pool, then
  * activity, then stage), which needs no key string; the bucket, its key and its place in `map` stay the same. */
 const buckets=()=>{
  const map=new Map(),index=new Map();
  return {map,at(pool,id,i){
   const name=String(pool);
   let byId=index.get(name);if(!byId)index.set(name,byId=new Map());
   let row=byId.get(id);if(!row)byId.set(id,row=Object.create(null));
   let b=row[i];
   if(!b){const k=bucketKey(pool,id,i);b={pool,id,i,capacity:M.capacityOf(pool,id,i),load:M.baseOf(pool,id,i)+(idle.get(k)||0),planned:0};map.set(k,b);row[i]=b;}
   return b;}};
 };
 /* What a pool and stage's capacity contributes, once, while a suggested story is in it: the overload of its load.
  * planned: the suggested stories' hours there; hours that are not suggested raise the load but carry no share. */
 const bucketPoints=(b,load,planned)=>b.capacity==null||!(planned>EPS)?0:w6*overloadScore(utilizationOf(load,b.capacity),P.overloadFullAt);

 const info=new Map();
 for(const k of prep.valid.keys()){
  const s=ctx.records.get(k),hours={},pools={},kept={},n=id=>M.norm[id].get(k)||0,v=prep.valid.get(k),testOnly=!!v.testOnly,devFixed=!!v.fixed;
  // A kept stage is not chosen here: its hours are idle above and its activity scores nothing.
  for(const id of IDS){kept[id]=Rules.kept(s,id);hours[id]=Rules.hours(s,id);pools[id]=hours[id]>0&&!kept[id]?M.poolOf(s,id):null;}
  /* Neighbours with a Dev position: `at` for one that keeps its Dev Stage, null for one whose Dev is planned here.
   * done: one at Ready to Test or later, whose Dev work is finished; it still bounds the order (R11) but needs no gap. */
  const neighbours=keys=>{const out=[];for(const p of keys){if(!fixed(p))out.push({key:p,at:null});else{const r=ctx.records.get(p),at=ctx.position(r['Dev Stage']);if(at!=null)out.push({key:p,at,...(Rules.isFinished(r)?{done:true}:{})});}}return out;};
  const dev=v.dev,preds=devFixed?[]:neighbours(ctx.preds(k));
  info.set(k,{key:k,story:s,hours,pools,kept,dev,testOnly,devFixed,options:new Map(dev.map(d=>[d,Rules.options(ctx,s,d,rejections.bans)])),
   // Story Priority Score per activity; UX has no criterion of its own.
   priority:{analysis:0,ux:0,dev:devFixed?0:weight('P02')*n('P02')+weight('P03')*n('P03')+weight('P04')*n('P04')+weight('P05')*n('P05'),
    test:0},
   preds,gapPreds:preds.filter(p=>!p.done),succs:devFixed?[]:neighbours(ctx.succs(k))});
 }
 const devOf=(assign,x)=>x.at!=null?x.at:assign.get(x.key)?.dev;
 const gapMean=(assign,I,d)=>{const P=I.gapPreds;if(!P.length)return null;let sum=0;for(const p of P)sum+=gapScore(d-devOf(assign,p));return sum/P.length;};

 // The total score of a whole combination, from nothing; with `detail`, the rows behind each story's score as well.
 function evaluate(assign,detail){
  const B=buckets();let total=0;
  for(const [k,pick] of assign){const I=info.get(k);for(const id of IDS)if(pick[id]!=null&&I.pools[id]!=null){const b=B.at(I.pools[id],id,pick[id]);b.load+=I.hours[id];b.planned+=I.hours[id];}}
  if(detail){
   const scores=new Map();
   for(const [k,pick] of assign){const rows=describe(info.get(k),pick,assign,B),sum=rows.reduce((t,r)=>t+r.points,0);scores.set(k,{total:sum,rows});total+=sum;}
   return {total,scores,buckets:[...B.map.values()]};
  }
  for(const [k,pick] of assign){
   const I=info.get(k);
   for(const id of IDS)if(pick[id]!=null)total+=I.priority[id]*ahead(id,pick[id]);
   if(w1){const g=gapMean(assign,I,pick.dev);if(g!=null)total+=w1*g;}
  }
  for(const b of B.map.values())total+=bucketPoints(b,b.load,b.planned);
  return {total};
 }

 // Section 7: one row per criterion, with what it measured, its weight and its points.
 function describe(I,pick,assign,B){
  const k=I.key,s=I.story,rows=[];
  const row=(id,activity,fields)=>{
   const c=P.criteria[id],points=c.enabled&&c.weight&&fields.applicable?c.weight*fields.score:0;
   rows.push({id,name:NAME[id],activity,enabled:c.enabled,weight:c.weight,stagesAhead:null,...fields,points,effect:points>0?'Positive':points<0?'Negative':'Neutral'});
  };
  /* stagesAhead: how many stages the chosen one lies before the end of the activity's range.
   * range: the fixed range of an hours criterion; position, of: the rank's place among the plan's distinct ranks. */
  const priority=(id,activity,applicable,raw,status)=>{
   const normalized=M.norm[id].get(k)||0,stagesAhead=ahead(activity,pick[activity]),r=M.roc.get(k);
   const used=P.valueRanges[id]?{range:{...P.valueRanges[id]}}:id==='P03'?{position:r?r.position:null,of:r?r.of:0}:{};
   row(id,activity,{applicable,raw,normalized,...used,stagesAhead,score:normalized*stagesAhead,status});
  };
  // share: the story's hours in the pool and stage against all suggested hours there, so the rows add up to its penalty.
  const capacity=(id,b,where)=>{
   const utilization=utilizationOf(b.load,b.capacity),normalized=overloadScore(utilization,P.overloadFullAt),share=b.planned>EPS?I.hours[id]/b.planned:0;
   row('P06',id,{applicable:true,raw:{load:b.load,capacity:b.capacity},utilization,fullAt:P.overloadFullAt,share,normalized,score:normalized*share,
    status:b.capacity>0?`${num(utilization*100)}% of ${I.pools[id]} ${where} capacity used in ${list[pick[id]]}`:`${I.pools[id]} has no ${where} capacity in ${list[pick[id]]}`});
  };
  // A kept stage (Rule 3, Rule 9) is not chosen here, so the criteria of its activity do not apply.
  const off=(id,activity,status)=>row(id,activity,{applicable:false,raw:null,normalized:0,score:0,status});
  const keptText=id=>Rules.gated(s,id)?`At ${String(s.Status).trim()} no ${ACT[id].stage} is suggested`:`${ACT[id].stage} ${String(s[ACT[id].stage]).trim()} is entered in Jira and kept`;
  if(I.testOnly){
   const b=I.pools.test==null?null:B.at(I.pools.test,'test',pick.test);
   if(b?.capacity==null)off('P06',null,I.kept.test?keptText('test'):'No Test capacity is defined for this story');
   else capacity('test',b,'Test');
   return rows;
  }
  if(I.devFixed)for(const id of ['P01','P02','P03'])off(id,'dev',keptText('dev'));
  else{
   const gaps=I.gapPreds.map(p=>({key:p.key,gap:pick.dev-devOf(assign,p)})),mean=gapMean(assign,I,pick.dev),done=I.preds.filter(p=>p.done).map(p=>p.key);
   const finished=done.length?`${done.join(', ')} ${done.length>1?'are':'is'} finished, so no gap is needed`:'';
   row('P01','dev',{applicable:mean!=null,raw:gaps,normalized:mean??0,score:mean??0,
    status:[...gaps.map(g=>g.gap<=0?`same stage as ${g.key}`:`${g.gap} stage${g.gap>1?'s':''} after ${g.key}`),finished].filter(Boolean).join('; ')||'No predecessor with a Dev Stage'});
   const im=M.impacts.get(k);
   priority('P02','dev',true,im.hours,im.count?`${num(im.hours)} hours of dependent work`+(im.incomplete?`; Dev Time is missing for ${im.missing.join(', ')}`:''):'No dependent stories');
   const rank=M.raw.P03.get(k);
   priority('P03','dev',rank!=null,rank,rank!=null?`Parent Backlog Rank ${rank}`:'No Parent Backlog Rank');
  }
  for(const [id,label] of [['P04','testing'],['P05','development']]){
   const hours=M.raw[id].get(k);
   if(I.devFixed)off(id,'dev',keptText('dev'));
   else priority(id,'dev',hours>0,hours,num(hours)+' hours of '+label);
  }
  let capacityRows=0;
  for(const id of IDS){
   if(pick[id]==null||I.pools[id]==null)continue;
   const b=B.at(I.pools[id],id,pick[id]);if(b.capacity==null)continue;
   capacity(id,b,ACT[id].name);
   capacityRows++;
  }
  if(!capacityRows)row('P06',null,{applicable:false,raw:null,normalized:0,score:0,status:'No capacity is defined for this story'});
  return rows;
 }

 // Small plans: every valid combination, so the best one is certain. Ties keep the earliest stages, in story order.
 function combinations(limit){
  let n=1;
  for(const I of info.values()){
   let own=0;
   for(const d of I.dev){const o=I.options.get(d);own+=(o.analysis?o.analysis.length:1)*(o.ux?o.ux.length:1)*(o.test?o.test.length:1);}
   n*=own;if(n>limit)return Infinity;
  }
  return n;
 }
 function exhaustive(seed){
  const order=prep.order,assign=new Map();let top=seed?evaluate(seed,false).total:-Infinity,found=seed||new Map(),seen=0;
  // Dropping capacity penalties and granting the best gap bounds all remaining choices from above.
  const ceiling=new Array(order.length+1).fill(0);
  const maxGap=Math.max(...Object.values(P.gapScores));
  for(let i=order.length-1;i>=0;i--){
   const I=info.get(order[i]);
   ceiling[i]=ceiling[i+1]+Math.max(...I.dev.map(d=>I.priority.dev*ahead('dev',d)))+(I.gapPreds.length?w1*maxGap:0);
  }
  const ledger=buckets();
  function add(I,pick){
   let delta=0;const undo=[];
   for(const id of IDS){
    if(pick[id]==null||I.pools[id]==null||!w6)continue;
    const b=ledger.at(I.pools[id],id,pick[id]);undo.push([b,b.load,b.planned]);
    const old=bucketPoints(b,b.load,b.planned);
    b.load+=I.hours[id];b.planned+=I.hours[id];
    delta+=bucketPoints(b,b.load,b.planned)-old;
   }
   return {delta,undo};
  }
  const walk=(i,points)=>{
   if(points+ceiling[i]<=top+EPS)return;
   if(i===order.length){seen++;const t=evaluate(assign,false).total;if(t>top+EPS){top=t;found=new Map([...assign].map(([k,p])=>[k,{...p}]));}return;}
   const I=info.get(order[i]);let lo=-Infinity;
   for(const p of I.preds){const at=devOf(assign,p);if(at>lo)lo=at;}
   for(const d of I.dev){
    if(d<lo)continue;
    const o=I.options.get(d);
    const choices=(id,after)=>stageChoices(o[id],after,I.pools[id]==null||!w6);
    for(const analysis of choices('analysis'))for(const ux of choices('ux',analysis))for(const test of choices('test',ux)){
     const pick={analysis,ux,dev:d,test};assign.set(I.key,pick);
     const {delta,undo}=add(I,pick);
     walk(i+1,points+delta+I.priority.dev*ahead('dev',d)+(gapMean(assign,I,d)??0)*w1);
     for(const [b,load,planned] of undo){b.load=load;b.planned=planned;}
    }
   }
   assign.delete(I.key);
  };
  walk(0,0);
  return {assign:found,search:{method:'exhaustive',provenBest:true,combinations:seen,passes:0}};
 }

 // Larger plans: place the stories in dependency order, the higher Dev priority first, then move one story at a time
 // to its best stages given all the others, until no move raises the total. Good, but not proven to be the best.
 function localSearch(){
  const assign=new Map(),B=buckets();
  /* The search asks for the same pools and stages millions of times in large plans, so each story keeps a direct
   * reference to its bucket per activity and stage. Buckets are never removed from B, so a reference stays valid. */
  const cells=new Map([...info.values()].map(I=>[I,{analysis:[],ux:[],dev:[],test:[]}]));
  const cell=(I,id,i)=>{const row=cells.get(I)[id];return row[i]||(row[i]=B.at(I.pools[id],id,i));};
  const settle=(I,pick,sign)=>{for(const id of IDS)if(pick[id]!=null&&I.pools[id]!=null){
   const b=cell(I,id,pick[id]),members=b.members||(b.members=new Set());
   b.load+=sign*I.hours[id];b.planned+=sign*I.hours[id];if(sign>0)members.add(I.key);else members.delete(I.key);}};
  // What the total gains when the story, taken out of the buckets, takes stage i for one activity.
  const gain=(I,id,i)=>{
   let v=I.priority[id]*ahead(id,i);
   if(I.pools[id]!=null&&w6){const b=cell(I,id,i);v+=bucketPoints(b,b.load+I.hours[id],b.planned+I.hours[id])-bucketPoints(b,b.load,b.planned);}
   return v;
  };
  const devGain=(I,d)=>{
   let v=gain(I,'dev',d);
   if(!w1)return v;
   const g=gapMean(assign,I,d);if(g!=null)v+=w1*g;
   for(const q of I.succs){if(q.at!=null)continue;const at=assign.get(q.key)?.dev;if(at!=null)v+=w1*gapScore(at-d)/info.get(q.key).gapPreds.length;}
   return v;
  };
  const valueOf=(I,pick)=>{let v=devGain(I,pick.dev);for(const id of ['analysis','ux','test'])if(pick[id]!=null)v+=gain(I,id,pick[id]);return v;};
  // The Dev positions the story may take while its predecessors and successors stay where they are (R11).
  const reach=I=>{
   let lo=-Infinity,hi=Infinity;
   for(const p of I.preds){const at=devOf(assign,p);if(at>lo)lo=at;}
   for(const q of I.succs){const at=devOf(assign,q);if(at<hi)hi=at;}
   return I.dev.filter(d=>d>=lo&&d<=hi);
  };
 const bestStage=(I,id,stages,earliest,latest)=>{
  if(!stages)return {at:null,score:0};
  let at=null,score=-Infinity;
  for(const i of stages){
   if(!inOrder(earliest,i)||!inOrder(i,latest))continue;
   const value=gain(I,id,i);
   if(value>score+EPS){at=i;score=value;}
  }
  return {at,score};
 };
 // Dev at d with the best compatible stages for the other activities.
  const around=(I,d)=>{
  const o=I.options.get(d),dev=devGain(I,d);
  const analysis=bestStage(I,'analysis',o.analysis),ux=bestStage(I,'ux',o.ux),test=bestStage(I,'test',o.test);
  const result=(a,u,t)=>({total:dev+a.score+u.score+t.score,pick:{analysis:a.at,ux:u.at,dev:d,test:t.at}});
  if(inOrder(analysis.at,ux.at)&&inOrder(ux.at,test.at))return result(analysis,ux,test);
  let best=null;
  for(const at of o.ux){
   const candidate=result(bestStage(I,'analysis',o.analysis,null,at),{at,score:gain(I,'ux',at)},bestStage(I,'test',o.test,at));
   if(!best||candidate.total>best.total+EPS)best=candidate;
   }
  return best;
  };
  const best=I=>{let top=null;for(const d of reach(I)){const found=around(I,d);if(!top||found.total>top.total+EPS)top=found;}return top;};
  /* One story alone cannot leave a stage it shares when every single step looks worse, although two stories trading
   * places would gain. So: the story takes another stage, even at a loss, and one story it now meets there (or one
   * of its neighbours in the dependency chain) answers with its own best stages. Kept only when the two together gain. */
  const PARTNERS=4;
  const exchange=k=>{
   const I=info.get(k),current=assign.get(k);
   settle(I,current,-1);
   const base=valueOf(I,current),others=[],here=I.options.get(current.dev);
   for(const d of reach(I))if(d!==current.dev)others.push(around(I,d).pick);
  for(const id of ['analysis','ux','test'])for(const i of here[id]||[]){
   if(i===current[id])continue;
   const pick={...current,[id]:i};
   if(inOrder(pick.analysis,pick.ux)&&inOrder(pick.ux,pick.test))others.push(pick);
  }
   for(const other of others){
    const first=valueOf(I,other)-base,partners=new Set();
    assign.set(k,other);settle(I,other,1);
    for(const id of IDS){
     if(other[id]===current[id]||I.pools[id]==null)continue;
     const met=[...cell(I,id,other[id]).members].filter(j=>j!==k).sort((a,b)=>info.get(a).priority[id]-info.get(b).priority[id]);
     for(const j of met.slice(0,PARTNERS))partners.add(j);
    }
    if(other.dev!==current.dev)for(const x of [...I.preds,...I.succs])if(x.at==null)partners.add(x.key);
    for(const j of partners){
     const J=info.get(j),was=assign.get(j);
     settle(J,was,-1);
     const top=best(J);
     if(first+top.total-valueOf(J,was)>EPS){assign.set(j,top.pick);settle(J,top.pick,1);return true;}
     settle(J,was,1);
    }
    settle(I,other,-1);assign.set(k,current);
   }
   settle(I,current,1);
   return false;
  };
  const rank=new Map(prep.order.map((k,i)=>[k,i])),waiting=new Map(prep.order.map(k=>[k,info.get(k).preds.filter(p=>p.at==null).length]));
  const ready=prep.order.filter(k=>!waiting.get(k)),order=[];
  while(ready.length){
   let first=0;
   for(let i=1;i<ready.length;i++){
    const a=info.get(ready[i]).priority.dev,b=info.get(ready[first]).priority.dev;
    if(a>b+EPS||(Math.abs(a-b)<=EPS&&rank.get(ready[i])<rank.get(ready[first])))first=i;
   }
   const k=ready.splice(first,1)[0];order.push(k);
   for(const q of info.get(k).succs)if(q.at==null){waiting.set(q.key,waiting.get(q.key)-1);if(!waiting.get(q.key))ready.push(q.key);}
  }
  for(const k of order){const I=info.get(k),top=best(I);assign.set(k,top.pick);settle(I,top.pick,1);}
  const alone=k=>{
   const I=info.get(k),current=assign.get(k);
   settle(I,current,-1);
   const now=valueOf(I,current),top=best(I);
   if(top.total>now+EPS){assign.set(k,top.pick);settle(I,top.pick,1);return true;}
   settle(I,current,1);return false;
  };
  // A pass tries every story once. Single moves until none helps, then one pass of exchanges; repeat while they help.
  let passes=0;
  for(let move=alone;passes<P.search.maxPasses;){
   let improved=false;passes++;
   for(const k of order)if(move(k))improved=true;
   if(move===alone){if(!improved)move=exchange;}
   else if(improved)move=alone;
   else break;
  }
  return {assign,search:{method:'local search',provenBest:false,combinations:null,passes}};
 }

 /* The reasons dialog: this story with Dev in each stage of its range while every other story keeps its planned
  * stages. For each allowed Dev stage, the other activities take the stages that give the highest plan total; the
  * chosen Dev stage keeps the plan's own stages. Positions before a predecessor or after a successor are not allowed. */
 function alternatives(assign,k){
  const I=info.get(k),current=assign.get(k);
  if(!I||!current||I.devFixed)return null;   // a kept Dev Stage (Rule 3, Rule 9) has no other stage to compare
  let lo=-Infinity,hi=Infinity,loKey=null,hiKey=null;
  for(const p of I.preds){const at=devOf(assign,p);if(at!=null&&at>lo){lo=at;loKey=p.key;}}
  for(const q of I.succs){const at=devOf(assign,q);if(at!=null&&at<hi){hi=at;hiKey=q.key;}}
  // Story k's rows, the plan total and the hours in each stage of k's Dev pool, for one pick of k.
  const trial=pick=>{
   const next=new Map(assign);next.set(k,pick);
   const B=buckets();let total=0;
   for(const [j,p] of next){const J=info.get(j);for(const id of IDS)if(p[id]!=null&&J.pools[id]!=null){const b=B.at(J.pools[id],id,p[id]);b.load+=J.hours[id];b.planned+=J.hours[id];}}
   for(const [j,p] of next){const J=info.get(j);for(const id of IDS)if(p[id]!=null)total+=J.priority[id]*ahead(id,p[id]);if(w1){const g=gapMean(next,J,p.dev);if(g!=null)total+=w1*g;}}
   for(const b of B.map.values())total+=bucketPoints(b,b.load,b.planned);
   const rows=describe(I,pick,next,B);
   const pool=I.pools.dev,capacity=pool==null?null:list.map((_,i)=>{const b=B.at(pool,'dev',i);return {load:b.load,capacity:b.capacity};});
   return {rows,score:rows.reduce((t,r)=>t+r.points,0),total,capacity};
  };
  const out=[];
  for(let d=R.dev.first;d<=R.dev.last;d++){
   if(d<lo){out.push({dev:d,allowed:false,reason:'before',key:loKey});continue;}
   if(d>hi){out.push({dev:d,allowed:false,reason:'after',key:hiKey});continue;}
   if(!I.options.has(d)){out.push({dev:d,allowed:false,reason:'rules'});continue;}
   if(d===current.dev){out.push({dev:d,allowed:true,chosen:true,pick:{...current},...trial(current)});continue;}
   const o=I.options.get(d);let top=null;
   for(const analysis of stageChoices(o.analysis))for(const ux of stageChoices(o.ux,analysis))for(const test of stageChoices(o.test,ux)){
    const pick={analysis,ux,dev:d,test},t=trial(pick);
    if(!top||t.total>top.total+EPS)top={pick,...t};
   }
   if(top)out.push({dev:d,allowed:true,chosen:false,...top});
   else out.push({dev:d,allowed:false,reason:'rules'});
  }
  const neighbour=x=>({key:x.key,dev:devOf(assign,x),planned:x.at==null});
  return {options:out,pools:{...I.pools},hours:{...I.hours},preds:I.preds.map(neighbour),succs:I.succs.map(neighbour)};
 }

 const found=combinations(P.search.exhaustiveLimit)<=P.search.exhaustiveLimit?exhaustive():P.search.exact?exhaustive(localSearch().assign):localSearch();
 return {prep,info,assign:found.assign,search:found.search,evaluate,alternatives};
}

/* -> {stories:[{key, status, severity, reasons, stages, kept, testOnly, score:{total, rows}, priority, impact, execution, notes, validation}],
 *     suggested, total, validation:{passed, checks, rounds, rejected}, search, capacity, profile}
 * status is Suggested, No Valid Stage, Finished (Closed), Kept (Reopen: no new suggestion) or Cancelled. hooks.validate replaces the final check (stage-plan-rules.js validate). */
function plan(input,hooks={}){
 const validate=hooks.validate||Rules.validate,P=profile(input.profile),ctx=Rules.context(input),M=measure(ctx,P,input);
 // Both the chosen plan and its alternatives include the values fixed by Jira or the story's status.
 const stagesOf=(story,pick)=>Object.fromEntries(Rules.ACTIVITIES.map(a=>[a.stage,
  Rules.kept(story,a.id)?story[a.stage]||null:pick[a.id]==null?null:ctx.list[pick[a.id]]]));
 const bans=new Set(),dropped=new Map(),rejected=[];
 let rounds=0,solved,codes,check;
 for(;;){
  rounds++;
  solved=solve(ctx,P,M,{bans,dropped});
  codes=new Map();
  for(const [k,pick] of solved.assign)codes.set(k,stagesOf(ctx.records.get(k),pick));
  check=validate(ctx,codes);
  if(check.passed)break;
  // Step 11: reject this combination and examine another one without the stages that failed.
  let progress=false;
  for(const v of check.violations){
   rejected.push(v);
   if(!solved.assign.has(v.key))continue;
   const i=v.activity&&v.stage!=null?ctx.index(v.stage):null,ban=i==null?null:Rules.banKey(v.key,v.activity,i);
   if(ban&&rounds<MAX_ROUNDS){if(!bans.has(ban)){bans.add(ban);progress=true;}}
   else{dropped.set(v.key,[...(dropped.get(v.key)||[]),{rule:v.rule,text:v.text}]);progress=true;}
  }
  if(!progress)throw new Error('The final validation rejected the plan without naming a suggested stage.');
 }
 const detail=solved.evaluate(solved.assign,true),prep=solved.prep,stories=[];
 for(const s of ctx.stories){
  const k=keyOf(s),e=prep.eligibility.get(k),away=ctx.ignored(k),ignored=away.length?{ignored:away}:{};
  if(e.status==='Cancelled'||e.status==='Finished'||e.status==='Kept'){stories.push({key:k,status:e.status,severity:null,reasons:e.reasons,stages:null,...ignored});continue;}
  // testOnly: Ready to Test or Ready to Demo, for which only the Test Stage is planned.
  // kept: the stage fields that keep the story's own value (Rule 3: entered in Jira; Rule 9: status).
  const common={impact:M.impacts.get(k),execution:Rules.execution(ctx,k),...(e.testOnly?{testOnly:true}:{}),...ignored,
   kept:Rules.ACTIVITIES.filter(a=>Rules.kept(s,a.id)).map(a=>a.stage)};
  if(e.status!=='Eligible'){stories.push({key:k,status:e.status,severity:e.severity,reasons:e.reasons,blockedBy:e.blockedBy,stages:null,...common});continue;}
  if(prep.conflicts.has(k)){
   const reasons=[...prep.conflicts.get(k)];
   for(const v of rejected)if(v.key===k&&!reasons.some(r=>r.text===v.text))reasons.push({rule:v.rule,text:v.text});
   stories.push({key:k,status:'No Valid Stage',severity:null,reasons,stages:null,...common});continue;
  }
  const I=solved.info.get(k);
  stories.push({key:k,status:'Suggested',severity:null,reasons:[],stages:codes.get(k),score:detail.scores.get(k),
   priority:{analysis:I.priority.analysis,dev:I.priority.dev,test:I.priority.test},...common,notes:prep.notes.get(k)||[],validation:{passed:true}});
 }
 const capacity=detail.buckets.filter(b=>b.capacity!=null).sort((a,b)=>IDS.indexOf(a.id)-IDS.indexOf(b.id)||String(a.pool).localeCompare(String(b.pool))||a.i-b.i).map(b=>{
  const utilization=utilizationOf(b.load,b.capacity);
  return {pool:b.pool,activity:b.id,stage:ctx.list[b.i],load:b.load,capacity:b.capacity,utilization,score:overloadScore(utilization,P.overloadFullAt)};
 });
 const result={stories,suggested:solved.assign.size,total:detail.total,validation:{passed:true,checks:check.checks,rounds,rejected},search:solved.search,capacity,profile:P};
 /* alternatives(key): what-if scores for a Suggested story's other Dev stages (solve() alternatives), in stage codes.
  * Calculated on request only and not enumerable, so the plan's data and comparisons are unchanged. */
 const code=i=>i==null?null:i<0?'before '+ctx.list[0]:ctx.list[i]??null;
 Object.defineProperty(result,'alternatives',{enumerable:false,value:key=>{
  const a=solved.alternatives(solved.assign,key);
  if(!a)return null;
  const story=ctx.records.get(key);
  return {stageList:[...ctx.list],ranges:{dev:[ctx.list[ctx.ranges.dev.first],ctx.list[ctx.ranges.dev.last]],test:[ctx.list[ctx.ranges.test.first],ctx.list[ctx.ranges.test.last]]},
   pools:a.pools,hours:a.hours,preds:a.preds.map(p=>({...p,dev:code(p.dev)})),succs:a.succs.map(p=>({...p,dev:code(p.dev)})),
   options:a.options.map(o=>o.allowed?{stage:ctx.list[o.dev],allowed:true,chosen:o.chosen,stages:stagesOf(story,o.pick),score:{total:o.score,rows:o.rows},planTotal:o.total,capacity:o.capacity}
    :{stage:ctx.list[o.dev],allowed:false,reason:o.reason,key:o.key??null})};
 }});
 return result;
}

// Compare only distinct priorities. Count lower-priority stories by stage so large baskets need no pair list.
function priorityResults(rows){
 rows.sort((a,b)=>a.normalized-b.normalized);
 const byStage=new Map();
 let met=0,total=0;
 for(let start=0;start<rows.length;){
  let end=start+1;
  while(end<rows.length&&rows[end].normalized===rows[start].normalized)end++;
  total+=(end-start)*start;
  for(let i=start;i<end;i++){
   for(const [stage,count] of byStage)if(stage<rows[i].stagesAhead)met+=count;
  }
  for(let i=start;i<end;i++){
   const stage=rows[i].stagesAhead;
   byStage.set(stage,(byStage.get(stage)||0)+1);
  }
  start=end;
 }
 return {met,total};
}

// Read the final validated plan independently of weights. The cases are dependency edges, ordered story pairs,
// or pool/stage combinations, so each preference contributes one rate to the group average.
function preferenceResults(result){
 const gaps=result.profile.gapScores;
 const bestGap=Math.max(gaps.same,gaps.one,gaps.more);
 const gapVaries=!(gaps.same===gaps.one&&gaps.one===gaps.more);
 const gapResults={met:0,total:0},capacityResults={met:0,total:0};
 const priorities={P02:[],P03:[],P04:[],P05:[]};
 for(const story of result.stories){
  for(const row of story.score?.rows||[]){
   if(!row.applicable)continue;
   if(row.id==='P01'&&gapVaries){
    for(const {gap} of row.raw){
     gapResults.total++;
     if(gaps[gapBand(gap)]===bestGap)gapResults.met++;
    }
   }else if(priorities[row.id])priorities[row.id].push(row);
  }
 }
 for(const {load,capacity} of result.capacity){
  capacityResults.total++;
  if(capacity>0&&load<=capacity+EPS)capacityResults.met++;
 }
 const counts={P01:gapResults,P06:capacityResults};
 for(const [id,rows] of Object.entries(priorities))counts[id]=priorityResults(rows);
 const rows=CRITERIA.map(({id})=>{
  const {met,total}=counts[id];
  return {id,met,unmet:total-met,percent:total?Math.round(100*met/total):null};
 });
 const applicable=rows.filter(row=>row.percent!=null);
 const rate=applicable.length?applicable.reduce((sum,row)=>{
  const {met,total}=counts[row.id];
  return sum+met/total;
 },0)/applicable.length:null;
 return {rows,average:rate==null?null:Math.round(100*rate),rate};
}

// Try a bounded mix of broad alternatives and adjustments around the strongest result.
function recommendWeights(input,shouldStop=()=>false){
 const initial=plan(input),baseline=preferenceResults(initial);
 const ids=CRITERIA.map(({id})=>id);
 const start=ids.map(id=>initial.profile.criteria[id].enabled?initial.profile.criteria[id].weight:0);
 const planned=new Set(initial.stories.filter(story=>story.status==='Suggested').map(story=>story.key));
 const seen=new Set([start.join(',')]);
 let best=start,rate=baseline.rate;
 function tryWeights(weights){
  if(shouldStop()||rate>=1-EPS)return;
  const key=weights.join(',');
  if(seen.has(key))return;
  seen.add(key);
  const criteria=Object.fromEntries(ids.map((id,i)=>[id,{enabled:weights[i]>0,weight:weights[i]}]));
  const result=plan({...input,profile:{...initial.profile,criteria}});
  const kept=result.stories.filter(story=>planned.has(story.key)&&story.status==='Suggested').length;
  if(kept!==planned.size)return;
  const proposed=preferenceResults(result).rate;
  if(proposed!=null&&proposed>rate+EPS){best=weights;rate=proposed;}
 }
 if(rate!=null&&rate<1-EPS){
  tryWeights(start.map(()=>100));
  for(let i=0;i<ids.length;i++){
   tryWeights(start.map((weight,j)=>i===j?0:weight));
   tryWeights(start.map((weight,j)=>i===j?100:0));
  }
  for(const step of [50,25]){
   for(let i=0;i<ids.length;i++){
    const weights=best;
    for(const delta of [-step,step]){
     tryWeights(weights.map((weight,j)=>i===j?Math.max(0,Math.min(100,weight+delta)):weight));
    }
   }
  }
 }
 return {weights:best===start?null:Object.fromEntries(ids.map((id,i)=>[id,best[i]])),tested:seen.size};
}

/* Per-criterion target attainment (0..1) of a finished plan across the whole basket.
 * P01: mean normalized gap score across all unfinished predecessor links of Suggested stories.
 * P02/P03/P04/P05: weighted ratio of achieved stagesAhead to max possible stagesAhead for the Dev range.
 * P06: share of planned hours across known-capacity team-stages that stay within 100% capacity. */
function attainment(result,spans={}){
 const clamp=v=>v>=1?1:v>0?v:0;
 const stories=(result?.stories||[]).filter(s=>s.status==='Suggested'&&Array.isArray(s.score?.rows));
 const out={};
 // P01: Stage gap
 {
  const gs=result?.profile?.gapScores||DEFAULT_PROFILE.gapScores;
  const lo=Math.min(gs.same,gs.one,gs.more),hi=Math.max(gs.same,gs.one,gs.more),range=hi-lo;
  let total=0,ideal=0,wider=0,same=0,sum=0;
  for(const s of stories){
   const r=s.score.rows.find(x=>x.id==='P01'&&x.applicable&&Array.isArray(x.raw));
   if(!r)continue;
   for(const g of r.raw){
    total++;
    if(g.gap<=0){same++;sum+=gs.same;}
    else if(g.gap===1){ideal++;sum+=gs.one;}
    else{wider++;sum+=gs.more;}
   }
  }
  if(!total)out.P01={ratio:null,pct:null,count:0,detail:'No predecessor gaps to score in this basket'};
  else{
   const ratio=range>EPS?clamp((sum/total-lo)/range):1,pct=Math.round(ratio*100);
   const parts=[];
   if(wider)parts.push(`${wider} wider`);
   if(same)parts.push(`${same} same stage`);
   out.P01={ratio,pct,count:total,detail:`${pct}% of target · ${ideal} of ${total} predecessor gaps at 1 stage${parts.length?` (${parts.join(', ')})`:''}`};
  }
 }
 // All four priority criteria now reward an earlier Dev Stage.
 const maxAhead=Math.max(0,Number(spans.dev??5)||0);
 for(const id of ['P02','P03','P04','P05']){
  let achieved=0,possible=0,count=0;
  for(const s of stories){
   const r=s.score.rows.find(x=>x.id===id&&x.applicable&&x.normalized>EPS);
   if(!r)continue;
   count++;
   achieved+=r.normalized*(r.stagesAhead||0);
   possible+=r.normalized*maxAhead;
  }
  if(!count)out[id]={ratio:null,pct:null,count:0,detail:'No applicable stories in this basket'};
  else{
   const ratio=maxAhead>0&&possible>EPS?clamp(achieved/possible):1,pct=Math.round(ratio*100);
   out[id]={ratio,pct,count,detail:`${pct}% of earliest-stage target across ${count} ${count===1?'story':'stories'}`};
  }
 }
 // P06: Capacity
 {
  const buckets=(result?.capacity||[]).filter(b=>b.capacity!=null&&b.load>EPS);
  let totalLoad=0,excess=0,over=0;
  for(const b of buckets){
   totalLoad+=b.load;
   if(b.load>b.capacity)excess+=b.load-b.capacity;
   if(b.load>b.capacity+EPS)over++;
  }
  if(!buckets.length||!(totalLoad>EPS))out.P06={ratio:null,pct:null,count:0,detail:'No known capacity for suggested stories'};
  else{
   const ratio=clamp(1-excess/totalLoad),pct=Math.round(ratio*100);
   out.P06={ratio,pct,count:buckets.length,detail:over===0
    ?`100% within capacity · all ${buckets.length} team-stages ≤ 100%`
    :`${pct}% of planned hours within capacity · ${over} of ${buckets.length} team-stages over (${num(excess)}h excess)`};
  }
 }
 return out;
}

/* Breakdown of missing required estimates (R03) across the basket's stories.
 * -> { stories, waiting, totalFields, fields: [{ id, label, count, pct, keys }] } */
function missingBreakdown(result){
 const fields=Rules.ACTIVITIES.map(a=>({id:a.id,label:a.timeName,count:0,pct:0,keys:[]}));
 const byId=new Map(fields.map(f=>[f.id,f]));
 let stories=0,waiting=0,totalFields=0;
 for(const s of result?.stories||[]){
  if(s.status!=='No Valid Stage'||!Array.isArray(s.reasons))continue;
  const own=new Set();
  let waits=false;
  for(const r of s.reasons){
   if(r.rule!=='R03')continue;
   if(Array.isArray(r.activities))for(const id of r.activities)if(byId.has(id))own.add(id);
   if(Array.isArray(r.stories)&&r.stories.length)waits=true;
  }
  if(own.size){
   stories++;
   for(const id of own){const f=byId.get(id);f.count++;f.keys.push(s.key);totalFields++;}
  }else if(waits)waiting++;
 }
 for(const f of fields)f.pct=totalFields?Math.round(f.count/totalFields*100):0;
 return {stories,waiting,totalFields,fields};
}

const api={CRITERIA,DEFAULT_PROFILE,profile,impact,rangeScore,rocScores,overloadScore,plan,attainment,missingBreakdown,preferenceResults,recommendWeights};
if(typeof module!=='undefined'&&module.exports){module.exports=api;return;}
root.PIPlannerStagePlan=api;
})(typeof window!=='undefined'?window:globalThis);
