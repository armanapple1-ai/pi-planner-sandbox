/* Stage suggestions in Planning: the suggested stage under the stage a story has now, and why.
 * The plan comes from stagePlanRequest() (stage-plan-settings.js) with the saved settings, calculated in a worker. It is
 * calculated once for the workspace as loaded and reused until the data, the basket or the settings change. Showing a hint saves
 * nothing, and the reasons dialog only explains: stages are set with the ordinary stage and field editors.
 * story-hierarchy.js (Dev Stage) and story-columns.js (Analysis, UX and Test Stage columns) ask stagePlanHint().
 */
const STAGE_PLAN_SWITCH='sp-stage-suggestions';
const STAGE_PLAN_FIELDS=[['analysis','Analysis Stage','Analysis'],['ux','UX Stage','UX'],['dev','Dev Stage','Dev'],['test','Test Stage','Test']];
let stagePlanCache=null;
// Lucide icons, as shadcn/ui uses them: chevron-down for the Accordion trigger, triangle-alert for the Alert.
const STAGE_PLAN_CHEVRON='<svg class="sp-acc-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg>';
const STAGE_PLAN_ALERT_ICON='<svg class="sp-alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';

// Planning's suggestion mode (planning-suggestions.js): admin only; while on, hints use the sliders' values. Entered
// stages are kept there too (Rule 3), unless this browser turned on the "Assume no stages are entered" what-if.
const stagePlanMode=()=>!!window.PIPlannerSuggestionMode?.on();
// A suggestion whose Dev Stage is not chosen: kept as entered in Jira (Rule 3) or finished (Ready to Test and later).
const stagePlanDevKept=r=>!!(r.testOnly||r.kept?.includes('Dev Stage'));
// Stage suggestions are for the admin only (access_control.SUGGESTION_USERS); /api/data sends nobody else the settings.
const stagePlanAllowed=()=>!!window.PIPlannerAccess?.suggestions;
function stagePlanOn(){if(!stagePlanAllowed())return false;if(stagePlanMode())return true;try{return localStorage.getItem(STAGE_PLAN_SWITCH)==='on';}catch{return false;}}
/* Since 6 Dec 2026 the plan is calculated in a worker (stagePlanRequest, channel 'planning'), so the page never waits
 * for it. stagePlanCache is the request for the workspace as it is now: {…its inputs, plan, error, pending, promise}.
 * While it calculates, Planning keeps showing the last plan of the same basket (stagePlanLast) and the page is marked
 * as calculating; when it arrives, Planning is drawn again (stagePlanArrived). A newer request replaces an unfinished one. */
let stagePlanLast=null;   // {basket, plan}: the last plan that arrived
// The worker plans all teams together. Wait for the basket read before displaying or starting a plan in suggestion mode.
const stagePlanWaiting=()=>stagePlanMode()&&!window.PIPlannerSuggestionGrid?.ready();
function stagePlanEntry(){
 const mode=stagePlanMode(),values=mode?window.PIPlannerSuggestionMode.settings():data.stagePlanSettings?.settings;
 const settings=JSON.stringify(values??null),assumeBlank=stagePlanAssumeBlank(),assumeOpen=stagePlanAssumeOpen(),c=stagePlanCache;
 if(c&&c.data===data&&c.stories===data.stories&&c.basket===basket&&c.settings===settings&&c.assumeBlank===assumeBlank&&c.assumeOpen===assumeOpen)return c;
 const entry={data,stories:data.stories,basket,settings,assumeBlank,assumeOpen,plan:null,error:'',pending:true};
 entry.promise=stagePlanRequest(mode?values:undefined,assumeBlank,undefined,{channel:'planning',assumeOpen}).then(result=>{
  entry.plan={result,byKey:new Map(result.stories.map(s=>[s.key,s]))};
  entry.pending=false;
  if(stagePlanCache===entry){stagePlanLast={data:entry.data,basket:entry.basket,plan:entry.plan};stagePlanArrived();}
  return entry.plan;
 },error=>{
  if(error?.superseded)return null;   // a newer request took its place; stagePlanReady() waits for that one
  entry.pending=false;entry.error=error?.message||String(error);
  if(stagePlanCache===entry)stagePlanArrived();
  return null;
 });
 stagePlanCache=entry;
 stagePlanBusy();
 return entry;
}
// The plan to show for the workspace as it is now: the current one, or while it calculates the last one of this
// basket; null when suggestions are off, nothing has been calculated yet, or the plan failed.
function stagePlanNow(){
 if(!stagePlanOn()||!basket||stagePlanWaiting()||typeof stagePlanRequest!=='function')return null;
 const entry=stagePlanEntry();
 return entry.plan||(entry.pending&&stagePlanLast?.data===data&&stagePlanLast.basket===basket?stagePlanLast.plan:null);
}
// Waits for the plan of the workspace as it is now (or null), following any newer request that replaced it.
async function stagePlanReady(){
 for(let i=0;i<50;i++){
  if(!stagePlanOn()||!basket||stagePlanWaiting()||typeof stagePlanRequest!=='function')return null;
  const entry=stagePlanEntry();
  await entry.promise;
  if(stagePlanCache===entry&&entry.data===data&&entry.basket===basket)return stagePlanWaiting()?null:entry.plan;
 }
 return stagePlanNow();
}
// Marks the page while the plan calculates: hints dim and the lightbulb and Suggestion mode say so.
function stagePlanBusy(){
 const busy=!!(stagePlanOn()&&stagePlanCache?.pending);
 document.body?.classList.toggle('stage-plan-calculating',busy);
 const toggle=document.getElementById('stage-plan-toggle');
 if(toggle){toggle.toggleAttribute('aria-busy',busy);toggle.dataset.actionTooltip=stagePlanToggleTip();}
 const note=document.getElementById('suggestion-calculating');
 if(note)note.hidden=!busy;
}
// A plan arrived (or failed): draw Planning again with it. Suggestion mode lets the bars and numbers flow to it.
function stagePlanArrived(){
 stagePlanBusy();
 if(view!=='Planning')return;
 if(stagePlanMode()&&window.PIPlannerSuggestionMode?.redraw)PIPlannerSuggestionMode.redraw();
 else render();
}
function stagePlanHint(field,record){
 // Planning only: Sprint, Bugs and the reports share these columns but are not where stages are planned.
 if(!record||view!=='Planning')return '';
 const result=stagePlanNow()?.byKey.get(key(record));
 if(!result)return '';
 const h=PIPlannerStagePlanInput.hint(result,record,field);
 if(!h&&field!=='Dev Stage')return '';
 const k=esc(key(record));
 if(h?.kind==='suggested')return `<button type="button" class="suggested-stage-hint" data-stage-plan-why="${k}" title="Why this stage?" aria-label="Suggested ${esc(field)} for ${k}: ${esc(h.stage)}. Show why"><span class="sg-badge" aria-hidden="true"></span><span class="stage-code">${esc(h.stage)}</span></button>`;
 const note=stagePlanDecision(result);
 const severity=result.severity?' is-'+esc(result.severity):'';
 // A short chip in the cell; the full summary and reason are in the tooltip and the reasons dialog.
 const tip=[note.summary,note.reason].filter((t,i,a)=>t&&a.indexOf(t)===i).join(' — ');
 return `<button type="button" class="stage-plan-flag${severity}" data-stage-plan-why="${k}" title="${esc(tip)}" aria-label="${esc(note.label)} for ${k}. ${esc(note.summary&&note.summary!==note.reason?note.summary+'. ':'')}${esc(note.reason)} Show why">${esc(note.chip||note.label)}</button>`;
}
function stagePlanDecision(result){
 if(result.status==='Suggested'){
  if(result.testOnly)return {label:'Test only',chip:'Test only',summary:'Ready to Test · Test only',reason:'Ready to Test or later. Only the Test stage is planned.'};
  if(stagePlanDevKept(result))return {label:'Keeps its stage',chip:'Kept',summary:'Entered in Jira · kept',reason:'The Dev Stage is entered in Jira, so it is not changed. Only stages that are empty in Jira are suggested.'};
  // With "Assume no stages are entered" on, the Jira stage was not used: the plan chose the same stage on its own.
  if(stagePlanAssumeBlank()){const s=result.stages?.['Dev Stage']||'';return {label:'Suggested stage matches Jira',chip:'Same as Jira',summary:`Assumed empty · suggests ${s}`,reason:`“Assume no stages are entered” is on, so the Dev Stage in Jira was ignored. The planner chose ${s} on its own, and that is the stage already entered in Jira.`};}
  return {label:'Current stage fits',chip:'Fits',reason:'The planner recommends the current Dev stage.'};
 }
 const reason=result.reasons.map(item=>item.text).join(' ');
 if(result.status==='Finished')return {label:'No suggestion',chip:'Closed',summary:'Closed · keeps stage',reason};
 if(result.status==='Kept')return {label:'No suggestion',chip:'Reopen',summary:'Reopen · keeps stages',reason};
 if(result.status==='Cancelled')return {label:'No suggestion',chip:'Cancelled',summary:'Cancelled · excluded',reason};
 const first=result.reasons[0];
 let summary=first?.text||'No valid stage';
 if(first?.stories?.length)summary='Missing estimate on '+first.stories.join(', ');
 if(result.reasons.length>1)summary+=' (+'+(result.reasons.length-1)+' more)';
 const chip=result.reasons.length>1?result.reasons.length+' rules':first?.stories?.length?'Missing estimate':'No valid stage';
 return {label:'No valid stage',chip,summary,reason};
}
function stagePlanToggleTip(){
 const on=stagePlanOn(),failed=on&&stagePlanCache?.error,busy=on&&stagePlanCache?.pending,mode=stagePlanMode();
 return failed?'Suggested stages could not be calculated: '+failed:busy?'Calculating suggested stages…':mode?'Suggestion mode always shows suggested stages':on?'Hide suggested stages':'Show suggested stages';
}
function stagePlanToggleControl(){
 if(!stagePlanAllowed())return '';
 const on=stagePlanOn(),mode=stagePlanMode(),busy=on&&!!stagePlanCache?.pending;
 return `<div class="story-floating-actions" role="group" aria-label="Stage suggestions"><button type="button" id="stage-plan-toggle" aria-label="Suggested stages" aria-pressed="${on}"${busy?' aria-busy="true"':''}${mode?' disabled':''} data-action-tooltip="${esc(stagePlanToggleTip())}">${spIcon('lightbulb')}</button></div>`;
}

/* "Why these stages": a timeline of where the story fits (its stages today and suggested, its predecessors and
 * successors, its Dev team's capacity and the score it would get with Dev in each stage), then how the score of the
 * selected Dev stage adds up. The what-if scores come from plan.result.alternatives() (stage-plan-engine.js): this
 * story moved, every other story where the plan put it. Choosing another stage's score only changes the view. */
let stagePlanFit=null;   // the open dialog's what-if data and selected Dev stage
function stagePlanFitHtml(){
 const F=stagePlanFit,{alt,record,points}=F,list=alt.stageList,short=s=>String(s).slice(-2);
 const options=new Map(alt.options.map(o=>[o.stage,o])),chosen=alt.options.find(o=>o.chosen),sel=options.get(F.selected)||chosen;
 const inDev=s=>s>=alt.ranges.dev[0]&&s<=alt.ranges.dev[1];
 const n=v=>fmt(Math.round(v*10)/10),hrs=v=>v==null?'':n(v)+' h';
 const at=(o,field)=>o.stages?.[field];

 // ---- timeline ----
 const cells=(render,hatch)=>list.map(s=>`<div class="spf-cell${hatch&&!inDev(s)?' is-out':''}">${render(s)||''}</div>`).join('');
 const name=(title,sub,cls='')=>`<div class="spf-name ${cls}"><strong>${title}</strong>${sub?`<small>${sub}</small>`:''}</div>`;
 const block=(symbol,cls,title)=>`<span class="spf-blk ${cls}" role="img" aria-label="${esc(title)}" title="${esc(title)}">${symbol}</span>`;
 let rows='';
 for(const [id,field,title] of STAGE_PLAN_FIELDS){
  const now=record[field]||null,next=at(sel,field);
  if(!now&&!next)continue;
  const tag=sel.chosen?(next===now?'is-same':'is-new'):'is-alt';
  rows+=name(esc(title),hrs(alt.hours[id]),'own')+cells(s=>
   s===next?block(sel.chosen?'✓':'◇',tag,`${title} · ${sel.chosen?'Suggested':'Preview'} · ${s}`):s===now?block('○','is-now',`${title} today: ${s}`):'',id==='dev');
 }
 const links=[...alt.preds.map(p=>({...p,symbol:'←'})),...alt.succs.map(p=>({...p,symbol:'→'}))];
 if(links.length)rows+=name('Dependencies','','links')+cells(stage=>{
  const here=links.filter(p=>p.dev===stage);
  return ['←','→'].map(symbol=>{
   const group=here.filter(p=>p.symbol===symbol);
   return group.length?block(symbol+group.length,symbol==='←'?'is-pred':'is-succ',group.map(p=>p.key).join(', ')):'';
  }).join('');
 });
 const pool=alt.pools.dev,cap=sel.capacity;
 if(pool!=null&&cap)rows+=name(esc(pool),'Used / capacity (h)','cap')+cells((s,i=list.indexOf(s))=>{
  const c=cap[i];if(!c||c.capacity==null||!inDev(s)&&!c.load)return '';
  const over=c.load>c.capacity+1e-9,fill=c.capacity>0?Math.min(100,c.load/c.capacity*100):c.load>0?100:0;
  return `<span class="spf-cap${over?' is-over':''}" title="${esc(`${n(c.load)} of ${n(c.capacity)} h used in ${s}`)}"><span class="spf-fill" style="height:${fill.toFixed(0)}%"></span><b>${Math.round(c.load)}/${Math.round(c.capacity)}</b></span>`;
 });
 const reasonText=o=>o.reason==='before'?`Before ${o.key}’s Dev Stage`:o.reason==='after'?`After ${o.key}, which depends on this story`:'Not allowed by the planning rules';
 const allowed=alt.options.filter(o=>o.allowed);
 const highest=Math.max(...allowed.map(o=>o.score.total));
 const isHighest=o=>Math.abs(o.score.total-highest)<1e-9;
 const stageHead=allowed.map(o=>`<th scope="col">Dev ${esc(short(o.stage))}</th>`).join('');
 const peak=Math.max(1,...allowed.flatMap(o=>o.score.rows.map(row=>Math.abs(row.points))));
 const factorsHtml=STAGE_PLAN_CRITERIA.map(metric=>{
  const values=allowed.map(option=>{
   const factors=option.score.rows.filter(row=>row.id===metric.id);
   const value=factors.reduce((sum,row)=>sum+row.points,0);
   // One line per row behind the cell (P06 has one per activity with capacity): its calculation, or why it is 0.
   const lines=factors.length?factors.map(row=>row.points?stagePlanRowText(row):stagePlanZeroReason(row)):['No Test stage to score'];
   if(!value)return `<td>${stagePlanTip(metric.id+'-'+option.stage,'0',lines)}</td>`;
   const fill=Math.min(100,100*Math.abs(value)/peak);
   // <data>, not <span>: the trigger styles its direct <span> children as the "i" mark.
   return `<td>${stagePlanTip(metric.id+'-'+option.stage,`<data class="spf-value ${value<0?'negative':'positive'}" value="${Math.round(value*10)/10}" style="--fill:${fill}%">${points(value)}</data>`,lines)}</td>`;
  }).join('');
  return `<tr><th scope="row">${esc(metric.name)}</th>${values}</tr>`;
 }).join('');
 const totals=allowed.map(o=>`<td><button type="button" class="spf-score${isHighest(o)?' is-highest':''}${o.chosen?' is-chosen':''}${o===sel?' is-selected':''}" data-stage-plan-fit="${esc(o.stage)}" aria-pressed="${o===sel}" aria-label="Dev ${esc(short(o.stage))}, ${n(o.score.total)} points${isHighest(o)?', highest story score':''}${o.chosen?', suggested':''}. Preview this stage">${isHighest(o)?'★ ':''}${n(o.score.total)}</button></td>`).join('');
 const excluded=new Map();
 for(const stage of list){
  const option=options.get(stage);
  if(option?.allowed)continue;
  const reason=option?reasonText(option):'Outside Dev range';
  if(!excluded.has(reason))excluded.set(reason,[]);
  excluded.get(reason).push(short(stage));
 }
 const exclusions=[...excluded].map(([reason,stages])=>`<li><strong>${esc(stages.join(', '))}</strong> ${esc(reason)}</li>`).join('');
 const head=`<div class="spf-name"></div>`+list.map(s=>`<div class="spf-head${inDev(s)?'':' is-out'}" title="${esc(s)}">${esc(short(s))}</div>`).join('');
 const legend=`<div class="spf-legend"><span><b>✓</b>Suggested</span><span><b>○</b>Today</span>${sel.chosen?'':'<span><b>◇</b>Preview</span>'}${alt.preds.length?'<span><b>←</b>Predecessor</span>':''}${alt.succs.length?'<span><b>→</b>Successor</span>':''}${list.some(s=>!inDev(s))?'<span><i class="is-out"></i>Outside Dev range</span>':''}</div>`;

 // ---- capacity that no stage can fix ----
 const capRow=o=>o.score.rows.find(x=>x.id==='P06'&&x.activity==='dev');
 let warning='';
 if(pool!=null&&allowed.length>1&&allowed.every(o=>(capRow(o)?.points||0)<0)){
  const most=Math.max(...allowed.map(o=>{const i=list.indexOf(o.stage),c=o.capacity?.[i];return c?.capacity??0;})),h=alt.hours.dev;
  warning=`<div class="spf-warn" role="note"><strong>${esc(pool)} · Over capacity in every allowed stage</strong>${h!=null&&h>most?`<p>${n(h)} h needed · ${n(most)} h max available</p>`:''}</div>`;
 }

 return `${warning}<div class="spf-summary"><strong>Suggested Dev ${esc(short(chosen.stage))}</strong><span>★ Highest score</span></div>
  <div class="spf-points-scroll"><table class="spf-points" aria-label="Story points by eligible Dev stage"><thead><tr><th scope="col">Factor</th>${stageHead}</tr></thead><tbody><tr class="spf-totals"><th scope="row">Total</th>${totals}</tr>${factorsHtml}</tbody></table></div>
  <details class="spf-context"><summary>Stage timeline &amp; constraints</summary>
  <div class="spf-scroll"><div class="spf-grid" style="--spf-stages:${list.length}">${head}${rows}</div></div>${legend}
  ${exclusions?`<ul class="spf-exclusions">${exclusions}</ul>`:''}</details>`;

}
// alt: plan.result.alternatives(r.key), which the worker calculates on request (stagePlanWhy awaits it).
function stagePlanReasonsHtml(alt,r,record,points){
 if(!alt||!alt.options.some(o=>o.chosen))return '<p class="muted">The score details for this story are not available.</p>';
 stagePlanFit={key:r.key,alt,record,points,selected:alt.options.find(o=>o.chosen).stage};
 return `<div class="spf" data-stage-plan-fit-for="${esc(r.key)}">${stagePlanFitHtml()}</div>`;
}
function stagePlanZeroReason(row){
 if(!row.enabled)return 'Disabled in settings';
 if(row.weight===0)return 'Metric weight is zero';
 if(!row.applicable)return row.status;
 if(row.id==='P01')return row.status+' · gap score is zero';
 if(row.id==='P06')return row.status+(row.normalized===0?' · within capacity':'');
 if(row.normalized===0)return row.status+(row.raw>0?' · at or below the low end of the range'+(row.range?' '+stagePlanRangeText(row.range):''):'');
 if(row.stagesAhead===0)return 'At the end of the '+row.activity+' stage range · no earlier-stage bonus';
 return row.status;
}
// A PI's fixed hour range, for example "0–120 h".
function stagePlanRangeText(range){const h=v=>fmt(Math.round(v*10)/10);return `${h(range.lo)}–${h(range.hi)} h`;}
/* How a row's points add up, from the row itself (stage-plan-engine.js describe()): the raw value, the PI's fixed range
 * or the rank's position, the 0–1 value, the stages ahead, the weight and the points. For example
 * "Dependent work 54 h · range 0–120 h · 0.45 × 4 stages × 60 = 108". Capacity (P06) has no stages ahead: its overload
 * score × weight × the story's share of the suggested hours in that pool and stage. */
function stagePlanRowText(row){
 // Three decimals for the 0–1 values and the share, so the product of the shown numbers matches the points.
 const one=v=>fmt(Math.round(v*10)/10),dec=v=>Number(v).toLocaleString(undefined,{maximumFractionDigits:3});
 const signed=(v,f)=>(v<0?'−':'')+f(Math.abs(v)),pts=signed(row.points,one);
 const stages=row.stagesAhead==null?'':` × ${row.stagesAhead} ${row.stagesAhead===1?'stage':'stages'}`;
 const sum=`${signed(row.normalized,dec)}${stages} × ${row.weight} = ${pts}`;
 const hoursLabel={P02:'Dependent work',P04:'Test Time',P05:'Dev Time'}[row.id];
 if(hoursLabel&&row.range)return `${hoursLabel} ${one(row.raw)} h · range ${stagePlanRangeText(row.range)} · ${sum}`;
 if(row.id==='P03')return `Parent Backlog Rank ${row.raw} · position ${row.position} of ${row.of} · ${sum}`;
 if(row.id==='P01')return `${row.status} · gap score ${sum}`;
 if(row.id==='P06'){
  // A stage without capacity counts its load against 1 hour (stage-plan-engine.js utilizationOf), so test the capacity.
  const none=!(row.raw?.capacity>0)?` · ${one(row.raw?.load||0)} h planned, counted against 1 h`:'';
  return `${row.status}${none} · ${signed(row.normalized,dec)} × ${row.weight} × share ${dec(row.share)} = ${pts}`;
 }
 return `${row.status} · ${sum}`;
}
// reason: one line of text, or several (one per row behind a cell), each shown on its own line.
function stagePlanTip(suffix,labelHtml,reason){
 const id=esc('spf-reason-'+suffix),text=(Array.isArray(reason)?reason:[reason]).map(esc).join('<br>');
 return `<span class="spf-reason"><button type="button" class="spf-reason-trigger" aria-describedby="${id}">${labelHtml}<span aria-hidden="true">i</span></button><span id="${id}" role="tooltip">${text}</span></span>`;
}
function stagePlanFactorRows(score,testOnly){
 return STAGE_PLAN_CRITERIA.flatMap(metric=>{
  const rows=score.rows.filter(row=>row.id===metric.id);
  if(rows.length)return rows;
  const status=testOnly?'Ready to Test or later · only testing is planned':'No Test stage to score';
  return [{id:metric.id,name:metric.name,points:0,applicable:false,enabled:true,status}];
 });
}
// One link left out of the plan: {key, relation:'predecessor'|'successor', basket: its basket, '' for none, null when not loaded}.
function stagePlanIgnoredText(x){
 const where=x.basket==null?'not loaded, basket unknown':x.basket?'basket '+esc(x.basket):'no basket';
 return `${x.relation==='predecessor'?'Predecessor':'Successor'} ${esc(x.key)} · ${where}`;
}
function stagePlanWhyHtml(plan,r,record,alt){
 const names=Object.fromEntries(STAGE_PLAN_CRITERIA.map(c=>[c.id,c.name]));
 const hours=n=>fmt(Math.round(n*10)/10)+' h',points=n=>(n>0?'+':n<0?'−':'')+fmt(Math.abs(Math.round(n*10)/10));
 const section=(title,body)=>`<section><h3>${title}</h3>${body}</section>`;
 // Collapsible sections, styled after shadcn/ui's Accordion (stage-plan.css): a title, an optional count and a chevron.
 const details=(title,body,count)=>`<details class="stage-plan-detail"><summary><span class="sp-acc-title">${title}</span>${count?`<span class="sp-acc-count" aria-label="${count} ${count===1?'story':'stories'}">${count}</span>`:''}${STAGE_PLAN_CHEVRON}</summary><div class="sp-acc-content">${body}</div></details>`;
 const parts=[],secondary=[],calculation=[];
 const mode=stagePlanMode();
 if(stagePlanAssumeBlank())calculation.push(`<p class="stage-plan-warning">What-if: calculated as though no Analysis, UX, Dev or Test stages are entered, including linked stories; ${stagePlanAssumeOpen()?'with “Assume all viewable stories are Open” on, no status gates keep stages. ':'a story keeps the stages its status leaves unsuggested (Ready to Test and later: Analysis and Dev; Ready to Implement and later: Analysis). '}Without this what-if, stages entered in Jira are kept. The comparison shows your actual values; saved stages, Jira and drafts are unchanged. Turn it off in the Suggestion mode sidebar or in Settings › Stage suggestions.</p>`);
 if(stagePlanAssumeOpen())calculation.push(`<p class="stage-plan-warning">What-if: calculated as though all non-Cancelled stories in this basket (and linked basket dependencies) have status Open, removing Closed, Reopen and in-progress status gates. Saved statuses and Jira are unchanged. Turn it off in the Suggestion mode sidebar or in Settings › Stage suggestions.</p>`);
 const unsaved=mode&&window.PIPlannerSuggestionMode.unsaved();
 if(r.status==='Suggested'){
  const devKept=stagePlanDevKept(r),kept=new Set(r.kept||[]);
  if(!devKept&&record['Dev Stage']===r.stages['Dev Stage'])parts.push(`<p>${esc(stagePlanDecision(r).reason)}</p>`);
  if(devKept)parts.push(section('Stage comparison',`<table><thead><tr><th scope="col">Activity</th><th scope="col">Now</th><th scope="col">Suggested</th></tr></thead><tbody>${STAGE_PLAN_FIELDS.map(([,field,name])=>{
   const now=record[field]||'',next=r.stages[field];
   // Kept at Jira's value: the same as now, or the Jira value under your unapplied draft (Rule 3 fixes only Jira's).
   if(kept.has(field))return (next||'')===now?`<tr><th scope="row">${name}</th><td>${esc(now||'—')}</td><td><span class="muted">Keeps its stage</span></td></tr>`
    :`<tr class="is-changed"><th scope="row">${name}</th><td>${esc(now||'—')}</td><td>${esc(next||'—')} <span class="muted">· Jira value, your draft is not kept</span></td></tr>`;
   return `<tr${next&&next!==now?' class="is-changed"':''}><th scope="row">${name}</th><td>${esc(now||'—')}</td><td>${next?esc(next):'<span class="muted">Not needed</span>'}</td></tr>`;}).join('')}</tbody></table>
   <p class="stage-plan-ok">${spIcon('check-circle',{size:'sm'})} Every planning rule holds.</p>${r.testOnly?'<p>It is Ready to Test or later, so Analysis and Dev keep their stages. UX may be suggested when required. Testing is scheduled: inside the Test range and not before its Dev Stage. A Test Stage entered in Jira is kept.</p>':'<p>Its Dev Stage is entered in Jira, so it is kept. Only the stages that are empty in Jira are suggested, around the kept ones. Your unapplied drafts are not kept.</p>'}${unsaved?'<p class="stage-plan-warning">Based on unsaved priorities from Suggestion mode.</p>':''}`));
  if(devKept){
   const rows=stagePlanFactorRows(r.score,r.testOnly).map((row,i)=>`<tr><th scope="row">${stagePlanTip(row.id+'-'+i,esc(names[row.id]),row.points?stagePlanRowText(row):stagePlanZeroReason(row))}</th><td>${points(row.points)}</td></tr>`);
   secondary.push(details('Story score',`<table><thead><tr><th>Scoring item</th><th>Points</th></tr></thead><tbody>${rows.join('')}</tbody><tfoot><tr><th>Total</th><td>${points(r.score.total)}</td></tr></tfoot></table>`));
  }else{
   parts.push(stagePlanReasonsHtml(alt,r,record,points));
   calculation.push('<p>Every planning rule holds.</p>');
   if(unsaved)parts.push('<p class="stage-plan-warning">Based on unsaved priorities from Suggestion mode.</p>');
  }
 }else{
  // A story it waits for with a missing time (R03): its key opens that row in the story table.
  parts.push(section(stagePlanDecision(r).label,`<div class="stage-plan-callout${r.severity?' is-'+r.severity:''}"><ul>${r.reasons.map(x=>`<li><span class="stage-plan-rule">${esc(x.rule==='plan'?'Final check':x.rule==='status'?'Status':x.rule)}</span> ${stagePlanKeyLinks(x.text,x.stories,'predecessor')}</li>`).join('')}</ul></div>`));
 }
 const im=r.impact;
 if(im?.count)secondary.push(details('Dependent stories',`<p>${hours(im.hours)} of Dev work in ${im.count} ${im.count===1?'story':'stories'}, directly or through other stories.</p>
  <ul>${im.levels.map(l=>`<li>${l.level===1?'Directly':'Level '+l.level}: ${hours(l.hours)} · ${l.stories.map(esc).join(', ')}</li>`).join('')}</ul>
  ${im.incomplete?`<p class="stage-plan-warning">${stagePlanKeyLinks(`Dev Time is missing for ${im.missing.join(', ')}, so the total is incomplete.`,im.missing,'successor')}</p>`:''}`,im.count));
 // Styled after shadcn/ui's Alert: icon, title, description; each unfinished predecessor is a key and status chip.
 if(r.execution?.blocked)parts.push(`<section class="sp-alert-section"><div class="sp-alert is-warning">${STAGE_PLAN_ALERT_ICON}<h3 class="sp-alert-title">Work is blocked</h3><div class="sp-alert-desc">${r.execution.unresolved.map(u=>esc(u.key)+' · '+esc(u.status||'Status unknown')).join(', ')}</div></div></section>`);
 // Strictly one basket (stage-plan-input.js build): links to stories outside it were left out of the plan; say which.
 if(r.ignored?.length)parts.push(`<section class="sp-alert-section"><div class="sp-alert is-warning">${STAGE_PLAN_ALERT_ICON}<h3 class="sp-alert-title">Links outside basket ${esc(basket)} are not considered</h3><div class="sp-alert-desc"><p>Only stories of basket ${esc(basket)} count, so these limit no stage, block nothing and add no dependent work.</p><ul>${r.ignored.map(x=>`<li>${stagePlanIgnoredText(x)}</li>`).join('')}</ul></div></div></section>`);
 if(r.notes?.length)secondary.push(details('Notes',`<ul>${r.notes.map(n=>`<li>${esc(n.text)}</li>`).join('')}</ul>`));
 const search=plan.result.search.provenBest?'Every combination of stages was compared, so this is the best plan.':'The plan was found by a step-by-step search; it is the best plan found, not proven to be the best.';
 return `<header class="stage-plan-dialog-head"><div><h2 id="stage-plan-dialog-title">${r.status==='Suggested'?'Suggested stages':stagePlanDecision(r).label} · ${esc(r.key)}</h2><p dir="auto">${esc(record.Summary||'')}</p></div><button type="button" class="stage-plan-close" data-stage-plan-close aria-label="Close">×</button></header>
 <div class="stage-plan-dialog-body">${parts.join('')}<div class="sp-accordion">${secondary.join('')}${details('Calculation details',calculation.join('')+`<p class="muted stage-plan-foot">${search} Stage ranges, the PI’s scoring ranges and the weights are in Settings › Stage suggestions.</p>`)}</div></div>`;
}
/* A line of the reasons dialog with each of `keys` as a button that shows that story's row under this story in the
 * story table (stagePlanReveal). kind: how the key is linked to this story, 'predecessor' or 'successor'. */
function stagePlanKeyLinks(text,keys,kind){
 const list=[...new Set((keys||[]).map(String).filter(Boolean))];
 if(!list.length)return esc(text);
 const byHtml=new Map(list.map(k=>[esc(k),k])),pattern=[...byHtml.keys()].sort((a,b)=>b.length-a.length).map(k=>k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
 return esc(text).replace(new RegExp(`(?<![\\w-])(${pattern})(?![\\w-])`,'g'),html=>{const k=byHtml.get(html);
  return `<button type="button" class="stage-plan-key-link" data-stage-plan-reveal="${esc(k)}" data-stage-plan-reveal-kind="${kind}" title="Show ${esc(k)} in the story table" aria-label="Show ${esc(k)} in the story table">${html}</button>`;});
}
/* Show `targetKey` in Planning's story table: open the dependency rows of `rootKey` down to it and highlight its row
 * for 20 seconds. Only what is on screen changes (expanded rows, the highlight); nothing is saved. The highlight comes
 * back if the table is redrawn meanwhile, and a second reveal replaces the first. */
const STAGE_PLAN_REVEAL_MS=20000;
let stagePlanRevealState=null;
function stagePlanRevealRow(s){
 return [...document.querySelectorAll('table.stories:not(.story-floating-clone) tbody tr[data-hierarchy-key]')]
  .find(row=>row.dataset.hierarchyKey===s.key&&row.dataset.flowPath===s.flowPath)||null;
}
function stagePlanPaintReveal(){
 const s=stagePlanRevealState,row=s&&stagePlanRevealRow(s);
 if(row&&!row.classList.contains('stage-plan-reveal-row'))row.classList.add('stage-plan-reveal-row');
}
function stagePlanClearReveal(){
 const s=stagePlanRevealState;
 stagePlanRevealState=null;
 if(s){clearTimeout(s.timer);s.observer?.disconnect();}
 document.querySelectorAll('.stage-plan-reveal-row').forEach(row=>row.classList.remove('stage-plan-reveal-row'));
}
function stagePlanReveal(rootKey,targetKey,kind){
 stagePlanClearReveal();
 if(view!=='Planning'||typeof planningHierarchy!=='function')return;
 const found=planningHierarchy().reveal?.(rootKey,targetKey,kind==='successor'?'successor':'predecessor');
 if(!found){message(`${targetKey} is not linked to ${rootKey} in the story table.`,{tone:'warning'});return;}
 window.revealPlanningPage?.(rootKey);
 for(const path of found.open)expandedDependencies.add(path);
 const state={key:targetKey,flowPath:JSON.stringify(found.trail),timer:0,observer:null};
 stagePlanRevealState=state;
 redrawDependencyRows();
 requestAnimationFrame(()=>requestAnimationFrame(()=>{
  if(stagePlanRevealState!==state)return;
  const row=stagePlanRevealRow(state);
  if(!row){stagePlanClearReveal();message(`${targetKey} is not shown in the current planning view.`,{tone:'warning'});return;}
  stagePlanPaintReveal();
  const reduce=window.PIPlannerMotion?.light?.()||window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  row.scrollIntoView({block:'center',inline:'nearest',behavior:reduce?'auto':'smooth'});
  row.querySelector('a.issue-link')?.focus({preventScroll:true});
  state.observer=new MutationObserver(stagePlanPaintReveal);
  state.observer.observe(document.getElementById('content')||document.body,{childList:true,subtree:true});
  state.timer=setTimeout(()=>{if(stagePlanRevealState===state)stagePlanClearReveal();},STAGE_PLAN_REVEAL_MS);
 }));
}
/* Opens at once, saying it is calculating, then fills in from the current plan (stagePlanReady: a plan still being
 * calculated is waited for, so the dialog never explains an older one) and the what-if scores the worker calculates
 * on request. -> a promise that settles once the dialog is filled in (or closed). */
let stagePlanWhyRun=0;
async function stagePlanWhy(issueKey,origin){
 const run=++stagePlanWhyRun,findRecord=()=>(data.stories||[]).find(s=>key(s)===issueKey);
 // Nothing to explain in a plan that is already settled: open nothing, as before.
 const shown=stagePlanNow();
 if(!findRecord()||stagePlanCache&&!stagePlanCache.pending&&!shown?.byKey.get(issueKey))return;
 document.querySelector('.stage-plan-dialog')?.remove();
 const dialog=document.createElement('dialog');
 dialog.className='stage-plan-dialog';dialog.setAttribute('aria-labelledby','stage-plan-dialog-title');
 dialog.innerHTML=`<header class="stage-plan-dialog-head"><div><h2 id="stage-plan-dialog-title">Suggested stages · ${esc(issueKey)}</h2></div><button type="button" class="stage-plan-close" data-stage-plan-close aria-label="Close">×</button></header>
  <div class="stage-plan-dialog-body"><p class="muted stage-plan-loading" role="status">Calculating the suggestion…</p></div>`;
 document.body.append(dialog);
 window.PIPlannerAccess?.sync(dialog);
 let revealing=false;   // closed to show a story in the table, which takes the focus instead
 dialog.addEventListener('close',()=>{dialog.remove();stagePlanFit=null;if(!revealing)(origin?.isConnected?origin:document.querySelector(`[data-stage-plan-why="${CSS.escape(issueKey)}"]`))?.focus();});
 for(const eventName of ['pointerover','focusin','click']){
  dialog.addEventListener(eventName,e=>e.target.closest('.spf-reason-trigger')?.parentElement.removeAttribute('data-dismissed'));
 }
 dialog.addEventListener('keydown',e=>{
  if(e.key!=='Escape')return;
  const visible=dialog.querySelectorAll('.spf-reason:not([data-dismissed]):is(:hover,:focus-within)');
  if(!visible.length)return;
  e.preventDefault();
  e.stopPropagation();
  visible.forEach(el=>el.setAttribute('data-dismissed',''));
 });
 dialog.addEventListener('click',e=>{
  if(e.target.closest('[data-stage-plan-close]'))return dialog.close();
  // A story with a missing time: close and show its row in the story table.
  const reveal=e.target.closest('[data-stage-plan-reveal]');
  if(reveal){revealing=true;dialog.close();stagePlanReveal(issueKey,reveal.dataset.stagePlanReveal,reveal.dataset.stagePlanRevealKind);return;}
  // A score in "Where it fits": redraw the section for that Dev stage. Nothing is saved.
  const fit=e.target.closest('[data-stage-plan-fit]'),host=dialog.querySelector('.spf');
  if(fit&&host&&stagePlanFit?.key===issueKey){
   stagePlanFit.selected=fit.dataset.stagePlanFit;
   const timelineOpen=host.querySelector('.spf-context')?.open;
   host.innerHTML=stagePlanFitHtml();
   host.querySelector('.spf-context').open=timelineOpen;   // values escaped in stagePlanFitHtml
   host.querySelector(`.spf-score[data-stage-plan-fit="${CSS.escape(stagePlanFit.selected)}"]`)?.focus();
   return;
  }
  const box=dialog.getBoundingClientRect();   // a click on the backdrop
  if(e.target===dialog&&(e.clientX<box.left||e.clientX>box.right||e.clientY<box.top||e.clientY>box.bottom))dialog.close();
 });
 dialog.showModal();
 dialog.querySelector('[data-stage-plan-close]').focus();
 const plan=await stagePlanReady(),r=plan?.byKey.get(issueKey),record=findRecord();
 if(run!==stagePlanWhyRun||!dialog.open)return;
 if(!r||!record){dialog.close();return;}
 // The what-if scores of the other Dev stages: only a story whose Dev Stage is planned has them.
 let alt=null;
 if(r.status==='Suggested'&&!stagePlanDevKept(r)){
  try{alt=await plan.result.alternatives?.(r.key)??null;}catch{alt=null;}
  if(run!==stagePlanWhyRun||!dialog.open)return;
 }
 dialog.innerHTML=stagePlanWhyHtml(plan,r,record,alt);   // every value from the workspace is escaped in stagePlanWhyHtml
 window.PIPlannerAccess?.sync(dialog);
 dialog.querySelector('[data-stage-plan-close]').focus();
}

// Capture phase: a story row selects its story on any click inside it and stops the event there.
document.addEventListener('click',e=>{
 const why=e.target.closest?.('[data-stage-plan-why]');
 if(why){e.preventDefault();e.stopPropagation();stagePlanWhy(why.dataset.stagePlanWhy,why);return;}
 if(!e.target.closest?.('#stage-plan-toggle'))return;
 e.stopPropagation();
 if(stagePlanMode())return;   // the mode forces hints on; don't store a choice the person can't see
 try{localStorage.setItem(STAGE_PLAN_SWITCH,stagePlanOn()?'off':'on');}catch{}
 stagePlanCache=null;render();
},true);
// Enter and Space on a hint open the reasons; they must not reach the row's own stage shortcut.
document.addEventListener('keydown',e=>{if((e.key==='Enter'||e.key===' ')&&e.target.closest?.('[data-stage-plan-why]'))e.stopPropagation();},true);
