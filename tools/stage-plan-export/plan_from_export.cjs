/* Runs the planner's stage suggestion engine on a file written by export_stage_plan_input.py.
 * Usage: node plan_from_export.cjs <stage-plan-input-2603.json> [settings.json]
 * Writes <input>-results.json and <input>-results.csv next to the input, and prints a summary.
 * Settings: the saved Settings › Stage suggestions values ({"devLastStage":6,"criteria":{...}}); defaults otherwise.
 * Capacity is the planner's TSR calculation: team TSRCapacity × stage working days / basket working days
 * (app/resource_capacity.py), Framework split 5/7 Java and 2/7 .NET.
 */
const fs=require('node:fs');
const path=require('node:path');
const web=path.join(__dirname,'../../app/web/');
const R=require(web+'stage-plan-rules.js'),E=require(web+'stage-plan-engine.js'),I=require(web+'stage-plan-input.js');
const APP=path.join(__dirname,'../../app/');
const GROUPS={dev:'Development',analysis:'Analysis','functional test':'Test'};
const FRAMEWORK_SHARE={java:5/7,dotnet:2/7};
const short=name=>String(name||'').trim().replace(/^team-/i,'');
const byName=new Intl.Collator(undefined,{numeric:true}).compare;

/* export: the parsed file. catalog: app/resource_catalog.json rows; schedule: app/basket_schedule.json rows. */
function fromExport(exported,{catalog,schedule}={}){
 if(exported?.format!=='pi-planner-stage-plan-input/1')throw new Error('This is not a file written by export_stage_plan_input.py.');
 catalog=catalog||JSON.parse(fs.readFileSync(APP+'resource_catalog.json','utf8'));
 schedule=schedule||JSON.parse(fs.readFileSync(APP+'basket_schedule.json','utf8'));
 const basket=(/\d+/.exec(exported.basketLabel)||[''])[0];
 if(!basket)throw new Error('The file names no basket.');
 // Team kinds from the planner's catalog; a team it does not know is read by its name and reported.
 const known=new Map(catalog.map(row=>[short(row['Related Teams']).toLowerCase(),GROUPS[String(row.Type||'').trim().toLowerCase()]||'Development']));
 const teamGroups={},unknownTeams=new Set();
 const groupOf=team=>{
  if(teamGroups[team])return teamGroups[team];
  let group=known.get(team.toLowerCase());
  if(!group){unknownTeams.add(team);group=/^A-/i.test(team)?'Analysis':/-?Test$/i.test(team)?'Test':'Development';}
  return teamGroups[team]=group;
 };
 const ranks=new Map((exported.parents||[]).map(p=>[p.key,p.backlogRank??null]));
 const basketOf=label=>(/\d+/.exec(label||'')||[''])[0];
 const multipleOwners=[];
 const record=s=>{
  const teams=[...new Set((s.relatedTeams||[]).map(short).filter(Boolean))];
  const developers=teams.filter(t=>groupOf(t)==='Development');
  if(developers.length>1)multipleOwners.push(s.key);
  const keys=relation=>(s.links||[]).filter(l=>l.relation===relation).map(l=>l.key).sort(byName).join(' ');
  return {'Issue Key':s.key,Status:s.status||'',Basket:basketOf(s.basket),Team:developers[0]||'',Teams:teams,Labels:s.labels||[],
   'Dev Time':s.devTime,'Test Time':s.testTime,'Analysis Time':s.analysisTime,'UI UX Time':s.uxTime,
   'UI UX Requirement':s.uxRequirement,'Analysis Level':s.analysisLevel,Predecessor:keys('predecessor'),Successor:keys('successor'),
   'Finish Together':keys('finish-together'),Change:s.parent||'','Change BacklogRank':s.parent?ranks.get(s.parent)??null:null,
   ...(exported.includesStages?{'Dev Stage':s.devStage||'','Analysis Stage':s.analysisStage||'','Test Stage':s.testStage||'','UX Stage':s.uxStage||''}:{})};
 };
 const all=(exported.stories||[]).map(record);
 const inBasket=new Set((exported.stories||[]).filter(s=>s.inBasket).map(s=>s.key));
 const stageList=Array.from({length:8},(_,i)=>`${basket}-${String(i+1).padStart(2,'0')}`);
 const days=schedule.map(row=>row.workingDays??null),total=days.slice(0,6).reduce((a,d)=>a+(d||0),0);
 const tsr=new Map();
 for(const t of exported.teams||[])for(const name of (t.relatedTeams||[]).map(short))if(t.tsrCapacity!=null&&!tsr.has(name))tsr.set(name,t.tsrCapacity);
 const capacity=(team,technology,stage)=>{
  const testing=basket==='2603'&&groupOf(team)==='Test';
  const stageDays=testing?[0,10,10,10,9,9,9,0]:days, workDays=testing?57:total;
  const budget=tsr.get(team),d=stageDays[stageList.indexOf(stage)];
  if(budget==null||d==null||!workDays)return null;
  return budget*(team==='Framework'?FRAMEWORK_SHARE[technology]??0:1)*d/workDays;
 };
 return {basket,stageList,stories:all.filter(s=>inBasket.has(s['Issue Key'])),dependencies:all.filter(s=>!inBasket.has(s['Issue Key'])),teamGroups,capacity,
  notes:{unknownTeams:[...unknownTeams].sort(byName),multipleOwners,finishTogether:all.filter(s=>s['Finish Together']).length,
   teamsWithCapacity:[...tsr.keys()].sort(byName),exportWarnings:exported.warnings||[]}};
}

function technologyOf(story){
 const labels=(story.Labels||[]).map(l=>String(l).toLowerCase());
 return labels.includes('java')===labels.includes('dotnet')?'unclassified':labels.includes('java')?'java':'dotnet';
}

function run(exported,options={}){
 const w=fromExport(exported,options);
 const input=I.build({stories:w.stories,dependencies:w.dependencies,basket:w.basket,stageList:w.stageList,team:'',teamGroups:w.teamGroups,
  settings:options.settings||null,basketOf:s=>s.Basket,technologyOf,capacity:w.capacity});
 const started=Date.now(),result=E.plan(input),ms=Date.now()-started;
 const again=R.validate(R.context(input),new Map(result.stories.filter(s=>s.stages).map(s=>[s.key,s.stages])));
 return {workspace:w,result,ms,recheck:again.violations.length,recheckChecks:again.checks};
}

// One row per story of the basket: what it is, what it got, and why.
function table(run){
 const records=new Map(run.workspace.stories.map(s=>[s['Issue Key'],s]));
 return run.result.stories.map(s=>{
  const r=records.get(s.key),st=s.stages||{};
  return {Key:s.key,Status:r.Status,Team:r.Team,Result:s.status,'Error colour':s.severity||'',
   'Analysis Stage':st['Analysis Stage']||'','UX Stage':st['UX Stage']||'','Dev Stage':st['Dev Stage']||'','Test Stage':st['Test Stage']||'',
   Score:s.score?Math.round(s.score.total*10)/10:'','Dependent Dev hours':s.impact?Math.round(s.impact.hours*10)/10:'',
   Predecessors:r.Predecessor,Successors:r.Successor,'Backlog Rank':r['Change BacklogRank']??'',
   'Work blocked by':s.execution?.blocked?s.execution.unresolved.map(u=>u.key).join(' '):'',
   'Why no stage':s.status==='No Valid Stage'?(s.reasons||[]).map(q=>q.rule+': '+q.text).join(' | '):''};
 });
}

function csv(rows){
 const cell=v=>{const t=String(v??'');return /[",\n\r]/.test(t)?'"'+t.replace(/"/g,'""')+'"':t;};
 return '﻿'+[Object.keys(rows[0]||{}),...rows.map(Object.values)].map(r=>r.map(cell).join(',')).join('\r\n')+'\r\n';
}

function main(){
 const [file,settingsFile]=process.argv.slice(2);
 if(!file){console.error('Usage: node plan_from_export.cjs <stage-plan-input.json> [settings.json]');process.exitCode=2;return;}
 const exported=JSON.parse(fs.readFileSync(file,'utf8'));
 const settings=settingsFile?JSON.parse(fs.readFileSync(settingsFile,'utf8')):null;
 const r=run(exported,{settings}),s=r.result.stories,count=f=>s.filter(f).length,n=r.workspace.notes;
 const tally=(list,f)=>Object.fromEntries([...list.reduce((m,x)=>m.set(f(x),(m.get(f(x))||0)+1),new Map())].sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
 console.log(`Basket ${r.workspace.basket}: ${r.workspace.stories.length} stories, ${r.workspace.dependencies.length} linked stories outside it, ${r.ms} ms, ${r.result.search.method}${r.result.search.provenBest?' (proven best)':''}`);
 console.log('status:',tally(s,x=>x.status));
 console.log('no valid stage:',tally(s.filter(x=>x.status==='No Valid Stage'),x=>x.severity||'waiting or conflict'));
 console.log('Dev Stage:',tally(s.filter(x=>x.stages),x=>x.stages['Dev Stage']));
 console.log('stories with predecessors:',count(x=>records(r).get(x.key)?.Predecessor),'| work blocked:',count(x=>x.execution?.blocked));
 console.log('independent re-check:',r.recheck,'broken rules in',r.recheckChecks,'checks');
 console.log('teams with capacity:',n.teamsWithCapacity.join(', ')||'none','| unknown teams:',n.unknownTeams.join(', ')||'none',
  '| stories with several development teams:',n.multipleOwners.length,'| finish-together links (not used):',n.finishTogether);
 const base=file.replace(/\.json$/i,'');
 fs.writeFileSync(base+'-results.json',JSON.stringify({notes:n,search:r.result.search,validation:r.result.validation,capacity:r.result.capacity,stories:s},null,1));
 fs.writeFileSync(base+'-results.csv',csv(table(r)));
 console.log('written:',base+'-results.json and',base+'-results.csv');
}
const records=r=>new Map(r.workspace.stories.map(s=>[s['Issue Key'],s]));

module.exports={fromExport,run,table,csv};
if(require.main===module)main();
