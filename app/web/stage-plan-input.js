/* Stage suggestions: from the planner's workspace to the engine's input (stage-plan-engine.js plan()).
 * build() decides which stories are planned, turns the saved settings into the plan's CC and CF ranges and the
 * scoring profile, and says whose capacity each activity uses. Pure: the page passes its data and helpers in
 * (stage-plan-settings.js), so the node tests run it without a page.
 */
(function(root){
'use strict';
const Rules=typeof module!=='undefined'&&module.exports?require('./stage-plan-rules.js'):root.PIPlannerStageRules;
const CRITERIA=Object.freeze(['P01','P02','P03','P04','P05','P06']);
const RANGED=Object.freeze(['P02','P04','P05']);   // scored against an hour range fixed for the PI
const MAX_RANGE_HOURS=10000;
const STAGES=8;   // sprints in a basket
const STAGE_LABELS=Object.freeze({devFirstStage:'The first CC stage',devLastStage:'The last CC stage',testFirstStage:'The first Test stage',testLastStage:'The CF stage'});
const OVERLOAD_LABEL='Overload costs one full weight at';
/* The same defaults as app/stage_plan_settings.py, for a workspace that carries no settings: CC 01-06, CF 07,
 * weights 100. overloadFullAt is a whole percent here (the engine takes 110 as 1.1); defaultRanges are the hours at
 * which P02, P04 and P05 score 0 and 1 when the PI has no ranges of its own. */
const DEFAULT_SETTINGS=Object.freeze({
 devFirstStage:1,devLastStage:6,testFirstStage:2,testLastStage:7,
 criteria:Object.freeze(Object.fromEntries(CRITERIA.map(id=>[id,Object.freeze({enabled:true,weight:100})]))),
 gapScores:Object.freeze({same:0,one:1,more:0.5}),
 overloadFullAt:110,
 defaultRanges:Object.freeze({P02:Object.freeze({lo:0,hi:200}),P04:Object.freeze({lo:0,hi:40}),P05:Object.freeze({lo:0,hi:40})})
});
const isObject=v=>v!=null&&typeof v==='object'&&!Array.isArray(v);
const hours=v=>typeof v==='number'&&v>=0&&v<=MAX_RANGE_HOURS;   // NaN fails too
const basketText=v=>String(v??'').trim();
const STAGE_FIELDS=Object.freeze(Rules.ACTIVITIES.map(a=>a.stage));

/* Rule 3 fixes only the stages Jira holds, not the signed-in person's unapplied drafts. The workspace row shows the
 * draft and keeps Jira's value beside it (private_drafts.py overlay): 'Jira Dev Stage' and 'Jira Stage Values' for a
 * stage draft, 'Jira Values' for field edits. They are read back in the order pending_changes.discard_story restores
 * them. -> a copy of the story with Jira's four stages; any other drafted field (a time, say) is left as drafted. */
function jiraStages(story){
 const stage=!!story['Local Dev Stage'],fields=isObject(story['Jira Values'])?story['Jira Values']:{};
 const edited=STAGE_FIELDS.filter(f=>Object.hasOwn(fields,f));
 if(!stage&&!edited.length)return story;
 const out={...story};
 if(stage){
  out['Dev Stage']=story['Jira Dev Stage']??story['Dev Stage'];
  const saved=isObject(story['Jira Stage Values'])?story['Jira Stage Values']:{};
  for(const f of STAGE_FIELDS)if(f!=='Dev Stage'&&Object.hasOwn(saved,f))out[f]=saved[f];
 }
 for(const f of edited)out[f]=fields[f];
 return out;
}

/* Complete settings from what the workspace holds, with the default for anything it does not. Always a fresh copy.
 * Only known settings are read, so ones saved before they were removed (normalization, capacityScores) are dropped. */
function settings(saved){
 const d=DEFAULT_SETTINGS,s=isObject(saved)?saved:{},out={};
 for(const name of Object.keys(STAGE_LABELS))out[name]=s[name]??d[name];
 out.criteria=Object.fromEntries(CRITERIA.map(id=>[id,{...d.criteria[id],...(isObject(s.criteria)&&isObject(s.criteria[id])?s.criteria[id]:null)}]));
 out.gapScores={...d.gapScores,...(isObject(s.gapScores)?s.gapScores:null)};
 out.overloadFullAt=s.overloadFullAt??d.overloadFullAt;
 out.defaultRanges=Object.fromEntries(RANGED.map(id=>{
  const g=isObject(s.defaultRanges)&&isObject(s.defaultRanges[id])?s.defaultRanges[id]:{};
  return [id,{lo:g.lo??d.defaultRanges[id].lo,hi:g.hi??d.defaultRanges[id].hi}];
 }));
 return out;
}

// Why these settings cannot be used, or null. The server refuses the same things (app/stage_plan_settings.py normalize).
function check(s){
 const whole=(v,low,high)=>Number.isInteger(v)&&v>=low&&v<=high;
 for(const [name,label] of Object.entries(STAGE_LABELS))if(!whole(s[name],1,STAGES))return `${label} must be a whole number from 1 to ${STAGES}.`;
 if(s.testFirstStage<2)return 'Test starts at Stage 02 or later.';
 if(s.devFirstStage>s.devLastStage)return 'The first CC stage cannot be after the last CC stage.';
 if(s.testFirstStage>s.testLastStage)return 'The first Test stage cannot be after the CF stage.';
 if(s.testLastStage<s.devFirstStage)return 'The CF stage cannot be before the first CC stage.';
 for(const id of CRITERIA){
  const c=s.criteria?.[id];
  if(typeof c?.enabled!=='boolean')return `${id} must be switched on or off.`;
  if(!whole(c.weight,0,100))return `The weight of ${id} must be a whole number from 0 to 100.`;
 }
 for(const name of Object.keys(DEFAULT_SETTINGS.gapScores)){
  const v=s.gapScores?.[name];
  if(typeof v!=='number'||!Number.isFinite(v)||v<-10||v>10)return 'The gap score must be a number from -10 to 10.';
 }
 if(!whole(s.overloadFullAt,101,300))return `${OVERLOAD_LABEL} must be a whole number from 101 to 300.`;
 for(const id of RANGED){
  const r=s.defaultRanges?.[id];
  if(!isObject(r)||!hours(r.lo)||!hours(r.hi)||r.lo>=r.hi)return `The ${id} default range needs a low below its high, from 0 to ${MAX_RANGE_HOURS} hours.`;
 }
 return null;
}

/* w: {stories, dependencies, basket, stageList, settings, teamGroups, ignoreExistingStages,
 *     valueRanges: the PI's {P02, P04, P05} ranges, each {lo, hi, ...} (stage-plan-ranges.js), or absent,
 *     basketOf(story), technologyOf(story) -> 'java' | 'dotnet' | anything else for neither,
 *     capacity(team, technology, stage) -> usable hours, or null when not known}
 * -> the input of PIPlannerStagePlan.plan(). A criterion without a usable PI range (0 � lo < hi) uses the settings'
 * default range, so the engine never refuses the profile. */
function build(w){
 const merged=settings(w.settings);
 if(merged.testFirstStage===1)merged.testFirstStage=2;
 const s=check(merged)?settings(null):merged,list=w.stageList||[];
 const usable=r=>isObject(r)&&Number.isFinite(r.lo)&&Number.isFinite(r.hi)&&r.lo>=0&&r.lo<r.hi;
 const valueRanges=Object.fromEntries(RANGED.map(id=>{const r=w.valueRanges?.[id];return [id,usable(r)?{lo:r.lo,hi:r.hi}:{...s.defaultRanges[id]}];}));
 const stage=n=>list[Math.min(n,list.length)-1];
 const groupOf=team=>w.teamGroups?.[team]||'Development';
 const byName=new Intl.Collator(undefined,{numeric:true}).compare,pools=new Map();
 const named=(name,team,technology)=>{pools.set(name,{team,technology});return name;};
 // The teams a story is related to: its Teams when Jira gave them, otherwise the team that owns it.
 const related=story=>Array.isArray(story.Teams)&&story.Teams.length?story.Teams:[story.Team];
 /* Whose capacity an activity uses. Dev: the owning development team, and for Framework its Java or .NET pool.
  * Analysis and Test: the story's first related team of that group. UX has no capacity in the planner. */
 function pool(story,activity){
  if(activity==='dev'){
   const team=story.Team;
   if(!team||groupOf(team)!=='Development')return null;
   if(team!=='Framework')return named(team,team,undefined);
   const technology=w.technologyOf(story);
   return technology==='java'||technology==='dotnet'?named(`${team} (${technology})`,team,technology):null;
  }
  if(activity!=='analysis'&&activity!=='test')return null;
  const group=activity==='analysis'?'Analysis':'Test';
  const team=related(story).filter(t=>t&&groupOf(t)===group).sort(byName)[0];
  return team?named(team,team,undefined):null;
 }
 const capacity=(name,activity,at)=>{const p=pools.get(name)||{team:name};return w.capacity(p.team,p.technology,at)??null;};
 /* Only suggest stages for stories in the selected basket. A linked record of the basket
  * that is not among the stories stays known and keeps its stages. Every other story, of another basket, without a
  * basket or not loaded, is left out (Rules.context basketOnly): its links limit no stage, block nothing, add no
  * dependent work and mark nothing red; each such link is listed on the story (result.ignored) for the reasons dialog.
  * The engine sees Jira's stages (jiraStages), so every stage entered in Jira is kept (Rule 3) and a draft fixes nothing.
  * ignoreExistingStages is an opt-in what-if ("Assume no stages are entered", off by default): clone records before
  * removing the four stage bounds. Saved/Jira values, private drafts, and the records used by hint() and take() stay
  * intact. Include external dependencies so their saved stages neither constrain this scenario nor reserve capacity
  * in it. Status rules still apply. */
 const blank=Object.fromEntries(STAGE_FIELDS.map(f=>[f,null]));
 const openStatus=story=>w.assumeOpen&&!Rules.isCancelled(story)?{...story,Status:'Open'}:story;
 const forPlan=story=>openStatus(w.ignoreExistingStages?{...story,...blank}:jiraStages(story));
 // A story of the basket keeps the stages its status leaves unsuggested (Rule 9), at Jira's values: Ready to Test and
 // Ready to Demo their Analysis, UX and Dev, so Test cannot land before the real Dev; Ready to Implement and later their
 // Analysis. A Closed story gets no suggestion and is assumed blank like the rest.
 const forBasket=story=>{
  const s0=openStatus(jiraStages(story));
  if(!w.ignoreExistingStages)return s0;
  return Rules.isFinished(s0)&&!Rules.isTestOnly(s0)?{...s0,...blank}
   :{...s0,...Object.fromEntries(Rules.ACTIVITIES.filter(a=>!Rules.gated(s0,a.id)).map(a=>[a.stage,null]))};
 };
 const want=basketText(w.basket),inBasket=story=>!!want&&basketText(w.basketOf(story))===want;
 const planned=[],known=[],outside=[],seen=new Set();
 const away=story=>({'Issue Key':story['Issue Key'],Basket:basketText(w.basketOf(story)),Status:story.Status,Predecessor:story.Predecessor,Successor:story.Successor});
 for(const story of w.stories||[]){
  if(inBasket(story)){planned.push(forBasket(story));seen.add(story['Issue Key']);}
  else outside.push(away(story));
 }
 // A linked record whose Basket Jira did not give (not returned, or the field could not be read) has an unknown basket:
 // neither planned nor outside, so its links stay unknown links (Rules.context). A linked Bug or Task is not a story: outside.
 const unknownBasket=s=>!basketText(w.basketOf(s))&&(s['Dependency Unavailable']&&!s['Issue Type']||!!s['Dependency Warning']);
 for(const story of w.dependencies||[]){
  if(seen.has(story['Issue Key']))continue;
  if(inBasket(story))known.push(forPlan(story));else if(!unknownBasket(story))outside.push(away(story));
 }
 return {stories:planned,dependencies:known,outside,basketOnly:true,stageList:list,
  ranges:{dev:{first:stage(s.devFirstStage),last:stage(s.devLastStage)},test:{first:stage(s.testFirstStage),last:stage(s.testLastStage)}},
  profile:{criteria:s.criteria,gapScores:s.gapScores,valueRanges,overloadFullAt:s.overloadFullAt/100},pool,capacity};
}

/* What Planning shows under one stage of a story. result: the story's entry in the plan; field: 'Dev Stage',
 * 'Analysis Stage', 'UX Stage' or 'Test Stage'.
 * -> {kind:'suggested', stage} when a stage is suggested that differs from the one the story has now,
 *    {kind:'none', severity} on the Dev Stage of a story with no valid stage (severity 'red', 'yellow' or null),
 *    on the Test Stage for a Ready to Test story (result.testOnly), whose Test alone is planned,
 *    otherwise null: nothing to say. */
function hint(result,record,field){
 if(!result)return null;
 if(result.status==='No Valid Stage')return field===(result.testOnly?'Test Stage':'Dev Stage')?{kind:'none',severity:result.severity||null}:null;
 if(result.status!=='Suggested')return null;
 const stage=result.stages[field];
 return stage&&stage!==(record?.[field]||'')?{kind:'suggested',stage}:null;
}

/* "Use these stages": the stages of a suggestion that differ from the story's, in the order they are saved.
 * Dev Stage goes first (/api/stage), then Analysis and Test (/api/field-edit), so the field drafts are the last
 * word on those two. UX Stage cannot be drafted in the planner; it is listed in `skipped` to be set in Jira.
 * -> {save:[{field, from, to}], skipped:[{field, from, to}]}, or null when the plan suggests nothing for the story. */
const TAKE_ORDER=Object.freeze(['Dev Stage','Analysis Stage','Test Stage','UX Stage']);
function take(result,record){
 if(result?.status!=='Suggested')return null;
 const out={save:[],skipped:[]};
 for(const field of TAKE_ORDER){
  const to=result.stages[field],from=record?.[field]||'';
  if(to&&to!==from)out.save.push({field,from,to});
 }
 return out;
}

/* Planning suggestion mode: hours per stage if the plan were taken. byKey: plan stories by key; records: the stories
 * to count; field: the stage field whose time is counted; hoursOf(record): that time, or null when unknown.
 * As take() does, a story moves only to a non-empty suggested stage and otherwise keeps its own: Suggested stories
 * count at their suggested stage (or their own when the field has none), and Finished, Kept (Reopen), No Valid Stage and unplanned
 * stories at their own stage. Cancelled ones count not at all.
 * -> {planned: hours per entry of stageList, unplaced: No Valid Stage or unplanned stories with no stage in stageList} */
function stageLoad(byKey,records,stageList,field,hoursOf){
 const planned=stageList.map(()=>0);let unplaced=0;
 for(const record of records||[]){
  const r=byKey.get(record?.['Issue Key']);
  if(r?.status==='Cancelled')continue;
  const at=stageList.indexOf(r?.status==='Suggested'&&r.stages?.[field]||record?.[field]);
  if(at>=0)planned[at]+=Number(hoursOf(record))||0;
  else if(!['Suggested','Finished','Kept'].includes(r?.status))unplaced++;
 }
 return {planned,unplaced};
}

// Resolve the live planner's callbacks before handing the input to a worker.
function workerData({pool,capacity,...input}){
 const pools=Object.create(null),capacities=Object.create(null);
 for(const story of input.stories){
  const key=story['Issue Key'];
  pools[key]=Object.fromEntries(Rules.ACTIVITIES.map(({id})=>[id,pool(story,id)]));
  for(const [id,name] of Object.entries(pools[key])){
   if(name==null)continue;
   for(const stage of input.stageList){
    const ref=JSON.stringify([name,id,stage]);
    if(!Object.hasOwn(capacities,ref))capacities[ref]=capacity(name,id,stage);
   }
  }
 }
 return {input,pools,capacities};
}

const api={CRITERIA,DEFAULT_SETTINGS,settings,check,jiraStages,build,hint,take,stageLoad,workerData};
if(typeof module!=='undefined'&&module.exports){module.exports=api;return;}
root.PIPlannerStagePlanInput=api;
})(typeof window!=='undefined'?window:globalThis);
