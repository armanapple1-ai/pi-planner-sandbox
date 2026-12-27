/* Settings › Stage suggestions: the CC and CF stage ranges, the weights and scores of the preferences, and the PI's
 * scoring ranges. app/stage_plan_settings.py keeps one shared set of settings and the frozen ranges per basket;
 * stage-plan-input.js hands them to the engine (stage-plan-engine.js). Only accounts with stage suggestions receive
 * them (/api/data); saving, freezing and recalculating also need Manage access. "Preview suggestions" runs the engine
 * on this basket with the values on screen, saved or not, and changes nothing: no stage, no draft, no Jira call. It is
 * calculated in a worker (stagePlanRequest), so the page stays usable; the small Sample basket is calculated on the page.
 * Scoring ranges (stage-plan-ranges.js): Dependency impact, Test Time and Dev Time score 0 at a range's low and 1
 * at its high. They are calculated from the Jira-confirmed times of the loaded stories until an admin freezes them for
 * the basket (/api/stage-plan-ranges); a frozen basket keeps them, typed overrides included, until Recalculate.
 */
const STAGE_PLAN_CRITERIA=[
 {id:'P01',name:'Stage gap',text:'Prefer one stage between a predecessor and the story that depends on it, unless the predecessor is already Ready to Test or later.'},
 {id:'P02',name:'Dependency impact',text:'The more Dev hours wait behind a story, the earlier its Dev Stage, measured against the PI’s fixed range.'},
 {id:'P03',name:'Parent Backlog Rank',text:'The higher the rank of the parent Change, the earlier the Dev Stage. Only the order of the ranks counts.'},
 {id:'P04',name:'Test Time',text:'The more Test Time, the earlier the Dev Stage, measured against the PI’s fixed range.'},
 {id:'P05',name:'Dev Time',text:'The more Dev Time, the earlier the Dev Stage, measured against the PI’s fixed range.'},
 {id:'P06',name:'Capacity',text:'Spread workload across stages and penalize overload.'},
];
const STAGE_PLAN_RANGES=[['devFirstStage','CC from'],['devLastStage','CC to'],['testFirstStage','Test from'],['testLastStage','CF (last Test stage)']];
const STAGE_PLAN_GAPS=[['same','Same stage as the predecessor'],['one','One stage after it'],['more','Two or more stages after it']];
// The preferences scored against an hour range fixed for the PI, and the highest hours the server accepts in a range.
const STAGE_PLAN_RANGED=['P02','P04','P05'],STAGE_PLAN_RANGE_MAX=10000;
// Values changed on screen but not saved yet; they survive a redraw of the page.
let stagePlanDraft=null;
// Scoring range bounds typed on screen but not frozen yet: {basket, values:{P02:{lo,hi}, ...}}, only the criteria typed.
let stagePlanRangeDraft=null;
/* "Assume no stages are entered": an opt-in what-if, personal to this browser and off by default, because a stage entered
 * in Jira is never changed (Rule 3 of the PI Planner analysis document). Never stored in shared settings or story drafts.
 * A new key (26 Nov 2026): the old one held the earlier default (on), so everyone starts from off. */
const STAGE_PLAN_BLANK_SWITCH='sp-stage-plan-what-if-blank';
function stagePlanAssumeBlank(){try{return localStorage.getItem(STAGE_PLAN_BLANK_SWITCH)==='on';}catch{return false;}}
// Settings › Stage suggestions and Planning's suggestion mode sidebar share this switch. -> false when the browser cannot store it.
function stagePlanSetAssumeBlank(on){try{localStorage.setItem(STAGE_PLAN_BLANK_SWITCH,on?'on':'off');return true;}catch{return false;}}
const STAGE_PLAN_OPEN_SWITCH='sp-stage-plan-what-if-open';
function stagePlanAssumeOpen(){try{return localStorage.getItem(STAGE_PLAN_OPEN_SWITCH)==='on';}catch{return false;}}
function stagePlanSetAssumeOpen(on){try{localStorage.setItem(STAGE_PLAN_OPEN_SWITCH,on?'on':'off');return true;}catch{return false;}}

function stagePlanSaved(){return PIPlannerStagePlanInput.settings(data.stagePlanSettings?.settings);}
function stagePlanShown(){return stagePlanDraft||stagePlanSaved();}
function stagePlanStageNo(n){return String(n).padStart(2,'0');}
function stagePlanStatus(){const s=stagePlanSaved();return `CC ${stagePlanStageNo(s.devFirstStage)}–${stagePlanStageNo(s.devLastStage)} · CF ${stagePlanStageNo(s.testLastStage)}`;}
// The CC and CF ranges of these settings as stages of this basket, named exactly as stage-plan-input.js build() names them.
function stagePlanStageRanges(s){
 const list=stages(),stage=n=>list[Math.min(n,list.length)-1];
 return {dev:{first:stage(s.devFirstStage),last:stage(s.devLastStage)},test:{first:stage(s.testFirstStage),last:stage(s.testLastStage)}};
}
/* A record's basket for stage suggestions: its Basket field and nothing else (no guess from the Dev Stage), so a stage of
 * The default basket is only ever suggested to, and only counts, a story matching that Basket. A record without one has no basket. */
function stagePlanBasketOf(s){return String(s?.Basket??'').trim();}
// Preserve the dependency key, while keeping Bug display fields out of Story scoring and stage constraints.
function stagePlanDependencies(){
 return (data.dependencies||[]).map(record=>String(record['Issue Type']||'').toLowerCase()==='bug'
  ? {'Issue Key':record['Issue Key'],'Basket':''} : record);
}
/* The PI's P02, P04 and P05 ranges for the selected basket: the frozen entry when an admin saved one, otherwise calculated
 * from the Jira-confirmed times of the loaded stories (stage-plan-ranges.js), falling back to these settings' default
 * ranges. Settings that fail the check count as the defaults, as in build(). Without a basket there is nothing to
 * calculate from. -> {P02, P04, P05}, each {lo, hi, source, sample, baskets} */
function stagePlanValueRanges(settings=data.stagePlanSettings?.settings){
 const I=PIPlannerStagePlanInput,merged=I.settings(settings),s=I.check(merged)?I.settings(null):merged;
 const calculated=basket?PIPlannerStageRanges.calculate({stories:data.stories||[],dependencies:stagePlanDependencies(),basket,basketOf:stagePlanBasketOf,
  stageList:stages(),ranges:stagePlanStageRanges(s),defaults:s.defaultRanges})
  :Object.fromEntries(STAGE_PLAN_RANGED.map(id=>[id,{...s.defaultRanges[id],source:'default',sample:0,baskets:[]}]));
 return PIPlannerStageRanges.resolve(calculated,data.stagePlanRanges?.[basket]??null);
}
// The engine's input for this basket: every team's stories in it, each against its own team's capacity.
// ignoreExistingStages: the "Assume no stages are entered" what-if, in Settings and in Planning's suggestion mode alike.
// valueRanges: the PI's scoring ranges; Settings' preview passes the ones on screen.
function stagePlanInput(settings=data.stagePlanSettings?.settings,ignoreExistingStages=stagePlanAssumeBlank(),valueRanges=stagePlanValueRanges(settings),assumeOpen=stagePlanAssumeOpen()){
 return PIPlannerStagePlanInput.build({stories:data.stories||[],dependencies:stagePlanDependencies(),basket,stageList:stages(),settings,ignoreExistingStages,assumeOpen,
  valueRanges,teamGroups:data.teamGroups,basketOf:stagePlanBasketOf,technologyOf:storyTechnology,
  capacity:(t,tech,stage)=>{
   const entry=capacityEntry(stage,t,tech);
   if(entry)return entry.status==='unknown'?null:entry.hours??0;
   return null;
  }});
}
function stagePlan(settings,ignoreExistingStages,valueRanges,assumeOpen){return PIPlannerStagePlan.plan(stagePlanInput(settings,ignoreExistingStages,valueRanges,assumeOpen));}
/* The same plan, calculated off the page's main thread (stage-plan-async.js and stage-plan-worker.js). The input is
 * read from the workspace now; the promise resolves with the result stagePlan() gives, whose alternatives(key) returns a
 * promise. A newer request on the same channel replaces an unfinished one, which rejects with `superseded` set. */
function stagePlanRequest(settings,ignoreExistingStages,valueRanges,{channel='default',assumeOpen=stagePlanAssumeOpen()}={}){
 let input;
 try{input=stagePlanInput(settings,ignoreExistingStages,valueRanges,assumeOpen);}catch(error){return Promise.reject(error);}
 return window.PIPlannerStagePlanAsync?PIPlannerStagePlanAsync.plan(input,{channel}):Promise.resolve().then(()=>PIPlannerStagePlan.plan(input));
}

// The scoring ranges Settings shows: the PI's ranges, with the values typed on screen over them as the admin's.
const stagePlanRangesTyped=()=>stagePlanRangeDraft?.basket===basket?stagePlanRangeDraft.values:{};
function stagePlanRangesShown(settings){
 const ranges=stagePlanValueRanges(settings),typed=stagePlanRangesTyped();
 return Object.fromEntries(STAGE_PLAN_RANGED.map(id=>[id,typed[id]?{lo:typed[id].lo,hi:typed[id].hi,source:'admin',sample:0,baskets:[]}:ranges[id]]));
}
function stagePlanRangeSource(r){
 if(r.source==='history')return `From PIs ${r.baskets.join(', ')} · ${r.sample} stories`;
 if(r.source==='basket')return `From this PI · ${r.sample} stories`;
 return r.source==='admin'?'Set by an admin':'Default';
}
// Calculated bounds are shown to two decimals; Freeze saves them unrounded.
const stagePlanRangeValue=v=>Number.isFinite(v)?String(Math.round(v*100)/100):'';
/* What Freeze saves (and the preview uses while something is typed): every range on screen with its source. A typed
 * criterion is the admin's and must be valid; a calculated one is kept within what the server accepts (finite,
 * 0 ≤ low < high ≤ 10000): a high above that is lowered to it, a missing bound is the default's, and a range that is
 * still unusable becomes the default range. settings: values that passed the check. -> {ranges} or {problem} */
function stagePlanFreezeRanges(settings){
 const shown=stagePlanRangesShown(settings),typed=stagePlanRangesTyped(),ranges={};
 for(const id of STAGE_PLAN_RANGED){
  const r=shown[id],d=settings.defaultRanges[id];
  if(typed[id]){
   if(!(Number.isFinite(r.lo)&&Number.isFinite(r.hi)&&r.lo>=0&&r.lo<r.hi&&r.hi<=STAGE_PLAN_RANGE_MAX))
    return {problem:`The ${id} range needs a low below its high, from 0 to ${STAGE_PLAN_RANGE_MAX} hours.`};
   ranges[id]={lo:r.lo,hi:r.hi,source:'admin',sample:0,baskets:[]};continue;
  }
  const lo=Number.isFinite(r.lo)?r.lo:d.lo,hi=Math.min(Number.isFinite(r.hi)?r.hi:d.hi,STAGE_PLAN_RANGE_MAX);
  ranges[id]=lo>=0&&lo<hi?{lo,hi,source:r.source,sample:Number.isInteger(r.sample)&&r.sample>=0?r.sample:0,baskets:Array.isArray(r.baskets)?r.baskets.map(String):[]}
   :{lo:d.lo,hi:d.hi,source:'default',sample:0,baskets:[]};
 }
 return {ranges};
}

// Synthetic basket. The preview and planner share the same Change ranks, edges and capacity calendar.
const stagePlanSampleChanges=[
 {key:'CHG-101',name:'Checkout recovery',rank:1,goal:'Keep payment retries from creating duplicate orders.'},
 {key:'CHG-102',name:'Catalog search',rank:2,goal:'Let shoppers find products by keyword and filter.'},
 {key:'CHG-103',name:'Mobile storefront',rank:3,goal:'Bring product discovery and secure checkout to the mobile app.'},
 {key:'CHG-104',name:'Order tracking',rank:4,goal:'Show customers the latest shipment status across channels.'}
];
const stagePlanSampleStages=Array.from({length:8},(_,i)=>'1000-'+stagePlanStageNo(i+1));
const stagePlanSampleTeams={
 Platform:{group:'Development',hours:[20,20,14,20,20,16,20,20]},
 Web:{group:'Development',hours:[16,12,16,16,12,16,16,16]},
 Mobile:{group:'Development',hours:[12,12,16,16,12,12,16,16]},
 Analysts:{group:'Analysis',hours:[8,6,8,8,6,8,8,8]},
 QA:{group:'Test',hours:[10,12,8,12,16,12,16,12]}
};
function sampleStory(id,changeKey,summary,team,dev,test,analysis,predecessors=[]){
 const change=stagePlanSampleChanges.find(c=>c.key===changeKey);
 return {'Issue Key':'SAMPLE-'+id,Summary:summary,Team:team,Teams:[team,'QA','Analysts'],Status:'Open',
  'Change Key':changeKey,'Change BacklogRank':change.rank,'Dev Time':dev,'Test Time':test,'Analysis Time':analysis,
  'Analysis Level':analysis?'Use Case':'No Need',Predecessor:predecessors.map(n=>'SAMPLE-'+n).join(' ')};
}
const stagePlanSampleStories=[
 sampleStory(1,'CHG-101','Guard against duplicate payments','Platform',16,6,0),
 sampleStory(2,'CHG-101','Add payment retry API','Platform',12,5,3,[1]),
 sampleStory(3,'CHG-101','Recover failed checkouts','Web',14,7,4,[2]),
 sampleStory(4,'CHG-101','Show a retry receipt','Mobile',8,3,0,[2]),
 sampleStory(5,'CHG-102','Index product attributes','Platform',14,4,5),
 sampleStory(6,'CHG-102','Build search API','Platform',12,3,0,[5]),
 sampleStory(7,'CHG-102','Add search filters','Web',10,6,4,[6]),
 sampleStory(8,'CHG-102','Improve empty search results','Web',8,3,0,[6]),
 sampleStory(9,'CHG-103','Build product cards','Mobile',10,4,3),
 sampleStory(10,'CHG-103','Connect mobile search','Mobile',12,6,0,[6,9]),
 sampleStory(11,'CHG-103','Add secure payment sheet','Mobile',14,8,4,[2]),
 sampleStory(12,'CHG-103','Save recent searches','Mobile',6,3,0,[10]),
 sampleStory(13,'CHG-104','Publish shipment events','Platform',16,5,4),
 sampleStory(14,'CHG-104','Build order status page','Web',12,6,3,[13]),
 sampleStory(15,'CHG-104','Send delivery notifications','Mobile',10,5,0,[13]),
 sampleStory(16,'CHG-104','Link receipts to tracking','Web',8,4,0,[3,14])
];
// The fictional basket has no history, so it scores against the default ranges of the settings on screen.
function stagePlanSample(settings){
 const input=PIPlannerStagePlanInput.build({stories:stagePlanSampleStories,stageList:stagePlanSampleStages,settings,valueRanges:settings.defaultRanges,
  basket:'sample',basketOf:()=>'sample',teamGroups:Object.fromEntries(Object.entries(stagePlanSampleTeams).map(([team,t])=>[team,t.group])),
  capacity:(team,tech,stage)=>stagePlanSampleTeams[team].hours[stagePlanSampleStages.indexOf(stage)]});
 return PIPlannerStagePlan.plan(input);
}
function sampleCapacityTable(plan){
 const loads=new Map(plan.capacity.map(c=>[c.pool+'|'+c.stage,c.load]));
 const rows=Object.entries(stagePlanSampleTeams).map(([team,t])=>{
  const cells=stagePlanSampleStages.map((stage,i)=>{
   const load=loads.get(team+'|'+stage)||0,available=t.hours[i];
   return `<td${load>available?' class="sample-over"':''}>${load}/${available}</td>`;
  }).join('');
  return `<tr><th scope="row">${team}</th>${cells}</tr>`;
 }).join('');
 return `<h4>Team capacity</h4><p class="stage-plan-caption">Planned / available hours in each stage. Bold cells are over capacity.</p>
 <div class="sample-capacity-scroll" tabindex="0" role="region" aria-label="Team capacity by stage"><table><thead><tr><th scope="col">Team</th>${stagePlanSampleStages.map(s=>`<th scope="col">${s.slice(-2)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

const stagePlanMixes=[
 {id:'equal',label:'Equal importance',weight:()=>100},
 {id:'capacity',label:'Capacity only',weight:id=>id==='P06'?100:0},
 {id:'ignore',label:'Ignore capacity',weight:id=>id==='P06'?0:100}
];
let stagePlanSampleActivity='Dev';
function stagePlanSelectedMix(settings){
 return stagePlanMixes.find(mix=>STAGE_PLAN_CRITERIA.every(({id})=>{
  const c=settings.criteria[id];
  return (c.enabled?c.weight:0)===mix.weight(id);
 }))?.id;
}

// Compare two runs over identical inputs so differences reflect only the settings being tried.
function stagePlanDecisionImpact(before,after,records,baselineLabel){
 const previous=new Map(before.stories.map(story=>[story.key,story]));
 const names=new Map(records.map(story=>[story['Issue Key'],story.Summary||story['Issue Key']]));
 const shifts=[];
 let gained=0,lost=0;
 for(const story of after.stories){
  const old=previous.get(story.key);
  const from=old?.stages?.['Test Stage'],to=story.stages?.['Test Stage'];
  if(from&&to&&from!==to)shifts.push({key:story.key,from,to,delta:Number(to.slice(-2))-Number(from.slice(-2))});
  if(!from&&to)gained++;
  if(from&&!to)lost++;
 }
 const earlier=shifts.filter(s=>s.delta<0).sort((a,b)=>a.delta-b.delta);
 const later=shifts.filter(s=>s.delta>0).sort((a,b)=>b.delta-a.delta);
 const excess=plan=>plan.capacity.reduce((total,row)=>total+Math.max(0,row.load-row.capacity),0);
 const hours=value=>Number(value.toFixed(2));
 const fromHours=hours(excess(before)),toHours=hours(excess(after));
 const workload=before.capacity.length||after.capacity.length
  ?`${fromHours}h → ${toHours}h above known team capacity`:'Team capacity unavailable';
 const timing=shifts.length?`${earlier.length} earlier · ${later.length} later`:'No earlier or later tests';
 const examples=[earlier[0],later[0]].filter(Boolean).map(s=>
  `<li><strong>${esc(names.get(s.key)||s.key)}</strong> moves from test stage ${esc(s.from.slice(-2))} to ${esc(s.to.slice(-2))}.</li>`).join('');
 const availability=gained||lost?`<p>${gained} stories gain a test stage and ${lost} lose one.</p>`:'';
 const short=`Testing: ${timing}. ${workload}.`;
 return {short,html:`<h4>Impact of your decision</h4><p class="stage-plan-caption">Compared with ${baselineLabel}, using the same stories and capacity.</p>
 <div class="decision-metrics"><div><small>Stories finishing testing</small><strong>${timing}</strong></div><div><small>Workload across all stages</small><strong>${workload}</strong></div></div>
 ${availability}${examples?`<ul>${examples}</ul>`:''}`};
}
function stagePlanBaselineLabel(){return data.stagePlanSettings?.settings?'saved settings':'the starting defaults';}

function stagePlanDecisionDescription(settings,saved){
 if(JSON.stringify(settings)===JSON.stringify(saved))return 'Choose a different mix or move a slider to compare the two plans.';
 const effective=(s,id)=>s.criteria[id].enabled?s.criteria[id].weight:0;
 const changed=STAGE_PLAN_CRITERIA.filter(c=>effective(settings,c.id)!==effective(saved,c.id));
 if(changed.length===1){
  const c=changed[0];
  return `${c.name} importance changed from ${effective(saved,c.id)} to ${effective(settings,c.id)}. ${c.text}`;
 }
 if(!changed.length)return 'This comparison shows the values on screen against the starting plan.';
 switch(stagePlanSelectedMix(settings)){
  case 'capacity':return 'Only team capacity earns points in this mix. Work can move to a later stage when a team has more room.';
  case 'ignore':return 'Capacity carries zero weight. Stories can move earlier even when the team already has a full stage.';
  case 'equal':return 'All seven preferences now pull equally hard: at full strength, each is worth the same points for one stage.';
  default:return `${changed.length} importance settings changed. The results show their combined effect.`;
 }
}

let stagePlanSampleSaved=null;   // {json, plan}: the sample's plan for the saved settings
function stagePlanSampleResults(settings){
 const problem=PIPlannerStagePlanInput.check(settings);
 if(problem)return {capacity:'',impact:esc(problem),short:esc(problem),schedule:''};
 const current=stagePlanSample(settings),saved=stagePlanSaved(),savedJson=JSON.stringify(saved);
 // The sample basket is fixed, so the plan for the saved settings only changes when they do: kept between slider moves.
 if(stagePlanSampleSaved?.json!==savedJson)stagePlanSampleSaved={json:savedJson,plan:JSON.stringify(settings)===savedJson?current:stagePlanSample(saved)};
 const baseline=JSON.stringify(settings)===savedJson?current:stagePlanSampleSaved.plan;
 const impact=stagePlanDecisionImpact(baseline,current,stagePlanSampleStories,stagePlanBaselineLabel());
 const activity=stagePlanSampleActivity,field=activity+' Stage';
 let moved=0;
 const storyRow=story=>{
  const find=plan=>plan.stories.find(row=>row.key===story['Issue Key']);
  const before=find(baseline),after=find(current);
  if(['Analysis Stage','Dev Stage','Test Stage'].some(f=>before.stages?.[f]!==after.stages?.[f]))moved++;
  const from=before.stages?.[field],to=after.stages?.[field];
  const delta=from&&to?stagePlanSampleStages.indexOf(to)-stagePlanSampleStages.indexOf(from):0;
  const hours=story[activity+' Time']||0;
  const change=delta?`${Math.abs(delta)} ${Math.abs(delta)===1?'stage':'stages'} ${delta<0?'earlier':'later'}`:'';
  const status=after.status!=='Suggested'?esc(after.status):to?`Stage ${to.slice(-2)}${change?' · '+change:''}`:'No '+activity.toLowerCase()+' needed';
  const track=stagePlanSampleStages.map((stage,i)=>{
   const kind=stage===to?'current':stage===from?'baseline':'';
   return `<span class="${kind}">${stagePlanStageNo(i+1)}</span>`;
  }).join('');
  const id=story['Issue Key'];
  const predecessors=story.Predecessor.split(' ').filter(Boolean);
  const successors=stagePlanSampleStories.filter(s=>s.Predecessor.split(' ').includes(id)).map(s=>s['Issue Key']);
  const linked=keys=>keys.map(k=>{
   const target=stagePlanSampleStories.find(s=>s['Issue Key']===k);
   return `${k} · ${target.Summary} (${target.Team}, ${target['Change Key']})`;
  }).join('<br>');
  return `<li><div class="sample-story"><strong>${story.Summary}</strong><span>${id} · ${story.Team} · ${hours}h ${activity.toLowerCase()}</span></div>
    <div class="sample-track" aria-hidden="true">${track}</div>
    <small class="${change?'sample-stage-change':''}">${status}${change?` (from ${from.slice(-2)})`:''}</small>
    <details class="sample-links"><summary>Dependencies · ${predecessors.length} before / ${successors.length} after</summary>
    <dl><dt>Depends on</dt><dd>${linked(predecessors)||'None'}</dd><dt>Needed by</dt><dd>${linked(successors)||'None'}</dd>
    <dt>Workload</dt><dd>${story['Analysis Time']}h analysis · ${story['Dev Time']}h development · ${story['Test Time']}h testing</dd></dl></details></li>`;
 };
 const groups=stagePlanSampleChanges.map((c,i)=>{
  const stories=stagePlanSampleStories.filter(s=>s['Change Key']===c.key);
  return `<details class="sample-change" data-sample-change="${c.key}"${i===0?' open':''}><summary><strong>${c.name}</strong><small>${c.key} · rank ${c.rank} · ${stories.length} stories</small></summary>
  <p class="stage-plan-caption">${c.goal}</p><ol class="sample-schedule">${stories.map(storyRow).join('')}</ol></details>`;
 }).join('');
 const schedule=`<div class="sample-outcome"><strong>${moved?`${moved} of ${stagePlanSampleStories.length} stories move`:'Same stages as the starting plan'}</strong></div>
 ${groups}<p class="sample-score">Score for this mix · ${Number(current.total.toFixed(1))} points</p>`;
 return {capacity:sampleCapacityTable(current),schedule,impact:impact.html+`<p class="stage-plan-caption">${stagePlanDecisionDescription(settings,saved)}</p>`,short:impact.short};
}

function stagePlanSamplePanel(settings,preview){
 const selected=stagePlanSelectedMix(settings);
 return `<section class="stage-plan-sample" aria-labelledby="stage-plan-sample-heading">
 <div class="sample-intro"><h3 id="stage-plan-sample-heading">Sample basket</h3>
 <p>Explore ${stagePlanSampleStories.length} fictional stories across ${stagePlanSampleChanges.length} Changes and ${Object.keys(stagePlanSampleTeams).length} teams. Changes stay on screen until you save.</p></div>
 <div class="sample-controls"><div class="sample-mixes" role="group" aria-label="Importance mix">${stagePlanMixes.map(m=>`<button type="button" data-sample-mix="${m.id}" aria-pressed="${m.id===selected}">${m.label}</button>`).join('')}</div>
 <small id="sample-custom" ${selected?'hidden':''}>Custom slider mix</small></div>
 <div id="sample-impact" class="decision-impact" aria-live="polite">${preview.impact}</div>
 <div id="sample-capacity" class="sample-capacity">${preview.capacity}</div>
 <div class="sample-chart"><div class="sample-chart-heading"><h4>Stage comparison</h4><select id="sample-activity" aria-label="Activity to compare">${[['Dev','Development'],['Test','Testing'],['Analysis','Analysis']].map(([id,label])=>`<option value="${id}"${id===stagePlanSampleActivity?' selected':''}>${label}</option>`).join('')}</select></div>
 <div class="sample-legend"><span><i class="current"></i>Your mix</span><span><i class="baseline"></i>Starting plan (if different)</span></div>
 <div id="stage-plan-sample-results" aria-live="polite">${preview.schedule}</div></div>
</section>`;
}
let stagePlanSampleTimer;
function scheduleStagePlanSample(settings){
 clearTimeout(stagePlanSampleTimer);
 const selected=stagePlanSelectedMix(settings);
 document.querySelectorAll('[data-sample-mix]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.sampleMix===selected)));
 document.getElementById('sample-custom').hidden=!!selected;
 const host=document.getElementById('stage-plan-sample-results');
 stagePlanSampleTimer=setTimeout(()=>{
  if(!host?.isConnected)return;
  const expanded=[...host.querySelectorAll('details')].map(d=>d.open);
  const preview=stagePlanSampleResults(settings);
  document.getElementById('sample-impact').innerHTML=preview.impact;
  document.getElementById('slider-impact').textContent=preview.short;
  document.getElementById('sample-capacity').innerHTML=preview.capacity;
  host.innerHTML=preview.schedule;
  host.querySelectorAll('details').forEach((d,i)=>{if(i<expanded.length)d.open=expanded[i];});
 },120);
}

/* The Priorities box: the impact line, the seven importance sliders and their caption. Settings › Stage suggestions
 * and Planning's suggestion mode (planning-suggestions.js) both use it, so the two cannot drift apart. */
function stagePlanPrioritiesHtml(s,{impactLabel,impactText,idPrefix,compact=false}){
 const impactId=idPrefix==='stage-plan'?'slider-impact':idPrefix+'-impact';
 const weight=(c,v)=>`<div class="stage-plan-weight-control"><input type="range" id="${idPrefix}-weight-${c.id}" data-stage-plan-weight="${c.id}" min="0" max="100" step="1" value="${esc(v)}" style="--stage-plan-weight:${esc(v)}%" aria-label="${esc(c.name)}: importance"><output for="${idPrefix}-weight-${c.id}" aria-hidden="true">${esc(v)}</output></div>`;
 if(compact) return STAGE_PLAN_CRITERIA.map(c=>{
   const v=s.criteria[c.id];
   // data-stage-plan-explain: hovering the name opens its explainer card (stage-plan-explainers.js).
   return `<div class="suggestion-priority"><div class="suggestion-priority-head"><label for="${idPrefix}-weight-${c.id}" data-stage-plan-explain="${c.id}">${esc(c.name)}</label><span class="suggestion-attainment is-empty" data-stage-plan-attainment="${c.id}" title="Calculating…">—</span></div>${weight(c,v.enabled?v.weight:0)}</div>`;
 }).join('');
 const impact=impactLabel?`<div class="slider-impact"><strong>${esc(impactLabel)}</strong><span id="${impactId}">${impactText}</span></div>`:'';
 return `${impact}<div class="table-scroll stage-plan-weights"><table><thead><tr><th scope="col">Preference</th><th scope="col">Importance</th></tr></thead><tbody>${STAGE_PLAN_CRITERIA.map(c=>{const v=s.criteria[c.id];
   return `<tr><td><strong>${c.name}</strong><small>${c.text}</small></td><td>${weight(c,v.enabled?v.weight:0)}</td></tr>`;}).join('')}</tbody></table></div>
   <p class="stage-plan-caption">Importance is the points a story at the top of a range earns for each stage earlier. For Stage gap it is the points for the ideal gap; for Capacity, the points lost when a team reaches the overload point; more overload costs more, with the square. Set it to 0 to leave it out.</p>`;
}
/* Settings › Stage suggestions › Scoring ranges: the basket's ranges with their sources, Freeze and Recalculate (the
 * admin's), then the settings saved with Save settings: the default ranges, the overload point and the gap scores. */
function stagePlanScoringHtml(s,num,score){
 const name=id=>STAGE_PLAN_CRITERIA.find(c=>c.id===id).name,shown=stagePlanRangesShown(s),typed=stagePlanRangesTyped(),frozen=data.stagePlanRanges?.[basket];
 const hours=(attr,id,bound,value,label)=>num(`${attr}="${id}.${bound}"`,value,0,STAGE_PLAN_RANGE_MAX,0.5,`${name(id)}: ${label}`);
 const table=(head,rows)=>`<div class="table-scroll"><table><thead><tr><th scope="col">Preference</th><th scope="col">Low (h)</th><th scope="col">High (h)</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
 // Typed values are shown as typed; calculated and frozen ones to two decimals.
 const ranges=STAGE_PLAN_RANGED.map(id=>{const r=shown[id],v=b=>typed[id]?(Number.isFinite(r[b])?String(r[b]):''):stagePlanRangeValue(r[b]);
  return `<tr><th scope="row">${esc(name(id))}</th><td>${hours('data-stage-plan-range',id,'lo',v('lo'),'low')}</td><td>${hours('data-stage-plan-range',id,'hi',v('hi'),'high')}</td><td data-stage-plan-range-source="${id}">${esc(stagePlanRangeSource(r))}</td></tr>`;}).join('');
 const defaults=STAGE_PLAN_RANGED.map(id=>`<tr><th scope="row">${esc(name(id))}</th><td>${hours('data-stage-plan-default',id,'lo',s.defaultRanges[id].lo,'default low')}</td><td>${hours('data-stage-plan-default',id,'hi',s.defaultRanges[id].hi,'default high')}</td></tr>`).join('');
 const status=frozen?`Frozen by ${esc(frozen.frozenBy||'someone')} on ${esc(String(frozen.frozenAt||'').slice(0,10))}.`:'Not frozen: calculated from the data each time.';
 return `<details class="stage-plan-options"><summary>Scoring ranges</summary><div class="stage-plan-option-body">
 <p>Dependency impact, Test Time and Dev Time score 0 at Low and 1 at High, the same for every story of the PI. The planner uses the 5th and 95th percentiles of this basket’s stories when it has at least 30 values. Otherwise it uses the default ranges.</p>
 <h4>Basket ${esc(basket||'—')}</h4>${table('<th scope="col">Source</th>',ranges)}
 <p id="stage-plan-range-status">${status}</p><p class="stage-plan-caption" id="stage-plan-range-note"${Object.keys(typed).length?'':' hidden'}>Typed values are not saved yet: Freeze for this PI saves them as set by an admin.</p>
 <div class="stage-plan-action-buttons"><button type="button" id="stage-plan-freeze" data-needs="manage_access">Freeze for this PI</button><button type="button" id="stage-plan-recalculate" data-needs="manage_access">Recalculate</button></div>
 <h4>Default ranges</h4><p>Used by a PI without enough values of its own. Saved with Save settings.</p>${table('',defaults)}
 <h4>Capacity</h4><div class="form-grid stage-plan-scores"><label>Overload costs one full weight at (%)${num('data-stage-plan-overload',s.overloadFullAt,101,300,1,'Overload costs one full weight at (%)')}</label></div>
 <p>Up to 100 % of a team’s capacity costs nothing. At this load a stage costs one full Capacity weight; twice as far over costs four times as much.</p>
 <h4>Gap after predecessor</h4><p>The Stage gap score for each gap. Negative values count as penalties.</p><div class="form-grid stage-plan-scores">${STAGE_PLAN_GAPS.map(g=>score('gapScores',g)).join('')}</div></div></details>`;
}
function stagePlanSettingsPane(){
 const s=stagePlanShown(),meta=data.stagePlanSettings||{},num=(attr,value,min,max,step,label)=>`<input type="number" ${attr} min="${min}" max="${max}" step="${step}" value="${esc(value)}" aria-label="${esc(label)}">`;
 const stageSelect=([name,label])=>`<label>${label}<select data-stage-plan-stage="${name}">${Array.from({length:8},(_,i)=>`<option value="${i+1}"${name==='testFirstStage'&&i===0?' disabled':''}${s[name]===i+1?' selected':''}>${stagePlanStageNo(i+1)}</option>`).join('')}</select></label>`;
 const score=(group,[name,label])=>`<label>${label}${num(`data-stage-plan-score="${group}.${name}"`,s[group][name],-10,10,0.05,label)}</label>`;
 const changed=meta.updatedAt?`Last saved by ${esc(meta.updatedBy||'someone')} on ${esc(String(meta.updatedAt).slice(0,10))}.`:'Using the defaults: nothing has been saved yet.';
 const samplePreview=stagePlanSampleResults(s);
 return `<div id="stage-plan-form">`+settingsHead('Stage suggestions','Choose what matters most when more than one stage fits the planning rules.')
 +'<div class="stage-plan-actions"><button type="button" data-snapshot="1">Announce basket</button> <button type="button" data-snapshot="2">Freeze final stages</button> <a href="stage-review.html">Review snapshots</a></div>'
  +'<div class="stage-plan-workspace">'+stagePlanSamplePanel(s,samplePreview)
 +'<div class="stage-plan-sidebar" role="complementary" aria-label="Priorities">'
 +settingsGroup('Priorities','',
  stagePlanPrioritiesHtml(s,{impactLabel:`Sample impact vs. ${stagePlanBaselineLabel()}`,impactText:samplePreview.short,idPrefix:'stage-plan'}),true)
 +'</div></div>'
 +`<details class="stage-plan-options"><summary>Stage ranges</summary><div class="stage-plan-option-body"><p>Choose the first and last stages available for development and testing.</p><div class="form-grid stage-plan-ranges">${STAGE_PLAN_RANGES.map(stageSelect).join('')}</div></div></details>
 ${stagePlanScoringHtml(s,num,score)}
 <div class="stage-plan-scenario"><label class="settings-check"><input type="checkbox" id="stage-plan-assume-blank"${stagePlanAssumeBlank()?' checked':''}>Assume no stages are entered</label>
 <p class="stage-plan-caption">Off by default: stages entered in Jira are kept and only empty stages are suggested. Turn on for a what-if in this browser that treats existing stages as empty and their capacity as available.</p>
 <label class="settings-check"><input type="checkbox" id="stage-plan-assume-open"${stagePlanAssumeOpen()?' checked':''}>Assume all viewable stories are Open</label>
 <p class="stage-plan-caption">Off by default: Closed, Reopen and in-progress stories follow their Jira status gates. Turn on for a what-if in this browser that treats all non-Cancelled stories in this basket as Open.</p></div>
 <div class="stage-plan-actions"><div class="stage-plan-action-buttons"><button type="button" class="primary" id="stage-plan-save" data-needs="manage_access">Save settings</button><button type="button" id="stage-plan-run">Preview suggestions</button><button type="button" id="stage-plan-defaults">Restore defaults</button></div>
 <p id="stage-plan-note">${stagePlanDraft?'You have unsaved changes.':changed}</p><p class="stage-plan-caption">Saving updates priorities, stage ranges, default ranges and scores for all teams; a basket’s scoring ranges are saved with Freeze for this PI. Preview uses the values on screen for basket ${esc(basket||'—')} without saving.</p>
 <div id="stage-plan-result" class="stage-plan-result" aria-live="polite"></div></div></div>`;
}

// The values on screen. An empty or unreadable number becomes NaN, which the check then names.
function stagePlanForm(){
 const form=document.getElementById('stage-plan-form'),s=stagePlanShown(),number=el=>el.value.trim()===''?NaN:Number(el.value);
 if(!form)return s;
 form.querySelectorAll('[data-stage-plan-stage]').forEach(el=>{s[el.dataset.stagePlanStage]=Number(el.value);});
 // The slider is the only importance control. Old disabled factors show zero; a positive value enables them.
 form.querySelectorAll('[data-stage-plan-weight]').forEach(el=>{const c=s.criteria[el.dataset.stagePlanWeight];c.weight=number(el);c.enabled=c.weight>0;});
 form.querySelectorAll('[data-stage-plan-score]').forEach(el=>{const [group,name]=el.dataset.stagePlanScore.split('.');s[group][name]=number(el);});
 form.querySelectorAll('[data-stage-plan-default]').forEach(el=>{const [id,bound]=el.dataset.stagePlanDefault.split('.');s.defaultRanges[id][bound]=number(el);});
 const overload=form.querySelector('[data-stage-plan-overload]');
 if(overload)s.overloadFullAt=number(overload);
 return s;
}
// A typed Low or High: that criterion becomes the admin's, both bounds as on screen, until Freeze or Recalculate.
function stagePlanTypeRange(el){
 const form=document.getElementById('stage-plan-form'),id=el.dataset.stagePlanRange.split('.')[0];
 const read=bound=>{const v=form.querySelector(`[data-stage-plan-range="${id}.${bound}"]`).value.trim();return v===''?NaN:Number(v);};
 if(stagePlanRangeDraft?.basket!==basket)stagePlanRangeDraft={basket,values:{}};
 stagePlanRangeDraft.values[id]={lo:read('lo'),hi:read('hi')};
 form.querySelector(`[data-stage-plan-range-source="${id}"]`).textContent=stagePlanRangeSource({source:'admin'});
 document.getElementById('stage-plan-range-note').hidden=false;
}
// The default ranges or stage ranges on screen changed: the rows nobody typed are calculated again with them.
function stagePlanRefreshRanges(settings){
 const form=document.getElementById('stage-plan-form'),shown=stagePlanRangesShown(settings),typed=stagePlanRangesTyped();
 for(const id of STAGE_PLAN_RANGED){
  if(typed[id])continue;
  for(const bound of ['lo','hi'])form.querySelector(`[data-stage-plan-range="${id}.${bound}"]`).value=stagePlanRangeValue(shown[id][bound]);
  form.querySelector(`[data-stage-plan-range-source="${id}"]`).textContent=stagePlanRangeSource(shown[id]);
 }
}
const stagePlanAsk=o=>window.PIPlannerDialog?PIPlannerDialog.ask(o):Promise.resolve(confirm(`${o.title} ${o.body}`));
// Freeze or Recalculate: the server's ranges replace the page's, and Planning's suggestions are calculated again.
async function stagePlanSaveRanges(button,body){
 button.disabled=true;
 try{
  const result=await api('/api/stage-plan-ranges',body);
  data.stagePlanRanges=result.stagePlanRanges;
  if(stagePlanRangeDraft?.basket===body.basket)stagePlanRangeDraft=null;
  stagePlanCache=null;
  render();message(result.message);
 }
 catch(error){message(error.message);}
 finally{button.disabled=false;}
}
// Settings' "Preview suggestions" in progress: a newer run, or a value changed on screen, makes an older result stale.
let stagePlanPreviewRun=0;
function stagePlanSummary(result,ms){
 const count=test=>result.stories.filter(test).length,records=new Map((data.stories||[]).map(s=>[key(s),s]));
 const none=s=>s.status==='No Valid Stage',suggested=count(s=>s.status==='Suggested');
 const moved=count(s=>s.status==='Suggested'&&Object.entries(s.stages).some(([field,value])=>(value||'')!==(records.get(s.key)?.[field]||'')));
 const red=count(s=>none(s)&&s.severity==='red'),yellow=count(s=>none(s)&&s.severity==='yellow'),other=count(none)-red-yellow;
 return `<dl class="settings-facts"><dt>Stories in the basket</dt><dd>${result.stories.length}</dd>
 <dt>Suggested</dt><dd>${suggested}${suggested?`, of which ${moved} differ from the stages they have now`:''}${count(s=>s.status==='Suggested'&&s.testOnly)?`; ${count(s=>s.status==='Suggested'&&s.testOnly)} Ready to Test or Ready to Demo, which get a Test Stage only`:''}</dd>
 <dt>No valid stage</dt><dd>${count(none)}${count(none)?`: ${red} with a missing time and dependent stories (red), ${yellow} with a missing time (yellow), ${other} waiting for one of those or in conflict with a rule`:''}</dd>
 <dt>Finished</dt><dd>${count(s=>s.status==='Finished')} Closed, which keep their stages</dd>
 <dt>Reopen</dt><dd>${count(s=>s.status==='Kept')}, which keep their stages and get no new suggestion</dd>
 <dt>Cancelled</dt><dd>${count(s=>s.status==='Cancelled')}</dd>
 <dt>Work blocked</dt><dd>${count(s=>s.execution?.blocked)} with a predecessor that is not Ready to Test or later</dd>
 <dt>Final check</dt><dd>Every planning rule holds for the suggested stages (${result.validation.checks} checks${result.validation.rejected.length?`, after ${result.validation.rejected.length} rejected stages`:''})</dd>
 <dt>Search</dt><dd>${result.search.provenBest?'Every combination was compared, so this is the best plan':'Step-by-step search: the best plan found, not proven to be the best'} · ${Math.round(ms)} ms</dd></dl>`;
}

document.addEventListener('input',e=>{
 if(e.target.id==='sample-activity'){
  stagePlanSampleActivity=e.target.value;
  scheduleStagePlanSample(stagePlanShown());return;
 }
 if(e.target.id==='stage-plan-assume-blank'){
  if(!stagePlanSetAssumeBlank(e.target.checked)){e.target.checked=stagePlanAssumeBlank();message('This browser could not remember the planning assumption.');return;}
  render();return;
 }
 if(e.target.id==='stage-plan-assume-open'){
  if(!stagePlanSetAssumeOpen(e.target.checked)){e.target.checked=stagePlanAssumeOpen();message('This browser could not remember the planning assumption.');return;}
  render();return;
 }
 if(!e.target.closest?.('#stage-plan-form')||e.target.closest('#stage-plan-result'))return;
 stagePlanPreviewRun++;   // the preview on screen, or one still calculating, no longer matches the values
 // Scoring ranges are not settings: they are saved with Freeze for this PI, not with Save settings.
 if(e.target.matches('[data-stage-plan-range]')){stagePlanTypeRange(e.target);document.getElementById('stage-plan-result').replaceChildren();return;}
 if(e.target.matches('[data-stage-plan-weight]')){
  e.target.style.setProperty('--stage-plan-weight',e.target.value+'%');
  e.target.closest('.stage-plan-weight-control').querySelector('output').textContent=e.target.value;
 }
 stagePlanDraft=stagePlanForm();
 if(e.target.matches('[data-stage-plan-default],[data-stage-plan-stage]'))stagePlanRefreshRanges(stagePlanDraft);
 scheduleStagePlanSample(stagePlanDraft);
 document.getElementById('stage-plan-result').replaceChildren();
 document.getElementById('stage-plan-note').textContent='You have unsaved changes.';
});
document.addEventListener('click',async e=>{
 const mix=stagePlanMixes.find(m=>m.id===e.target.closest?.('[data-sample-mix]')?.dataset.sampleMix);
 if(mix){
  const sliders=document.querySelectorAll('#stage-plan-form [data-stage-plan-weight]');
  for(const slider of sliders){
   slider.value=mix.weight(slider.dataset.stagePlanWeight);
   slider.style.setProperty('--stage-plan-weight',slider.value+'%');
   slider.parentElement.querySelector('output').textContent=slider.value;
  }
  sliders[0].dispatchEvent(new Event('input',{bubbles:true}));return;
 }
 const button=e.target.closest?.('#stage-plan-save,#stage-plan-defaults,#stage-plan-run,#stage-plan-freeze,#stage-plan-recalculate');
 if(!button)return;
 if(button.id==='stage-plan-defaults'){stagePlanDraft=PIPlannerStagePlanInput.settings(null);render();message('Defaults restored on screen. Save to keep them.');return;}
 if(button.id==='stage-plan-recalculate'){
  if(!basket){message('Choose a basket first.');return;}
  const chosen=basket;
  if(!await stagePlanAsk({title:`Remove the saved ranges for basket ${chosen}, including typed overrides?`,body:'The ranges will be calculated again.',confirmLabel:'Recalculate',tone:'warning'}))return;
  await stagePlanSaveRanges(button,{basket:chosen,ranges:null});
  return;
 }
 const settings=stagePlanForm(),problem=PIPlannerStagePlanInput.check(settings);
 if(problem){message(problem);return;}
 if(button.id==='stage-plan-freeze'){
  if(!basket){message('Choose a basket first.');return;}
  const frozen=stagePlanFreezeRanges(settings);
  if(frozen.problem){message(frozen.problem);return;}
  await stagePlanSaveRanges(button,{basket,ranges:frozen.ranges});
  return;
 }
 if(button.id==='stage-plan-run'){
  const host=document.getElementById('stage-plan-result');
  // Typed scoring ranges are values on screen too; without them the PI's own ranges for these settings.
  const typed=!!basket&&Object.keys(stagePlanRangesTyped()).length>0,onScreen=typed?stagePlanFreezeRanges(settings):{};
  if(onScreen.problem){host.textContent=onScreen.problem;return;}
  // Calculated in a worker, so the page stays usable meanwhile. A newer click, or a value changed on screen, wins.
  const run=++stagePlanPreviewRun,same=JSON.stringify(stagePlanSaved())===JSON.stringify(settings)&&!typed;
  host.setAttribute('aria-busy','true');host.textContent='Calculating suggestions…';
  try{
   const started=performance.now();
   const [result,baseline]=await Promise.all([stagePlanRequest(settings,undefined,onScreen.ranges,{channel:'preview'}),
    same?null:stagePlanRequest(stagePlanSaved(),undefined,undefined,{channel:'preview-saved'})]);
   if(run!==stagePlanPreviewRun||!host.isConnected)return;
   const ms=result.engineMs??performance.now()-started;
   const impact=stagePlanDecisionImpact(baseline||result,result,data.stories||[],stagePlanBaselineLabel());
   host.innerHTML=`<div class="decision-impact">${impact.html}</div>`+stagePlanSummary(result,ms);
  }
  catch(error){if(run===stagePlanPreviewRun&&!error?.superseded)host.textContent=basket?error.message:'Choose a basket first.';}
  finally{if(run===stagePlanPreviewRun)host.removeAttribute('aria-busy');}
  return;
 }
 button.disabled=true;
 try{const result=await api('/api/stage-plan-settings',{settings});stagePlanDraft=null;data.stagePlanSettings=result.stagePlanSettings;render();message(result.message);}
 catch(error){message(error.message);}
 finally{button.disabled=false;}
});
// Compute an official snapshot off the UI thread. The interactive preview can still use local search.
document.addEventListener('click',async event=>{
 const button=event.target.closest('[data-snapshot]');
 if(!button||button.disabled)return;
 const chosen=basket, number=Number(button.dataset.snapshot);
 if(!chosen)return message('Choose a basket first.');
 const payload=PIPlannerStagePlanInput.workerData(stagePlanInput(stagePlanSaved(),false));
 const {input}=payload;
 const worker=new Worker('stage-snapshot-worker.js?v=20261206-preference-results');
 button.disabled=true;
 try{
  message('Finding the highest-scoring plan for basket '+chosen+'.');
  let edits={};
  if(number===2){
   const review=await api('/api/stage-plan-review',{basket:chosen});
   edits=review.snapshot?.edits||{};
   input.stories=input.stories.map(story=>{
    const manual=edits[story['Issue Key']]||{};
    for(const [field,stage] of Object.entries(manual))if(story[field]&&story[field]!==stage)throw new Error('Review edit conflicts with Jira on '+story['Issue Key']);
    return {...story,...manual};
   });
  }
  const stages=await new Promise((resolve,reject)=>{
   worker.onmessage=e=>e.data.error?reject(new Error(e.data.error)):resolve(e.data.stages);
   worker.onerror=e=>reject(new Error(e.message));
   worker.postMessage(payload);
  });
  await api('/api/stage-plan-snapshot',{basket:chosen,number,stages,edits});
  message('Snapshot '+number+' saved for basket '+chosen+'.');
 }catch(error){message(error.message);}
 finally{worker.terminate();button.disabled=false;}
});
