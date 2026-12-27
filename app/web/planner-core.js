/* Helpers shared by the planner (app.js and the modules it loads) and the story page (story.html).
 * Loaded first; the node tests define their own copies. */
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const key=s=>s['Issue Key'], ids=s=>String(s||'').split(/[;,\s]+/).filter(Boolean);
const fmt=n=>isBlank(n)?'':Number(n).toLocaleString(undefined,{maximumFractionDigits:1});
function isBlank(v){return v==null||String(v).trim()==='';}
function hours(v){return isBlank(v)?'':fmt(v)+'h';}
function fmtWholeHours(value){return isBlank(value)?'':Number(value).toLocaleString(undefined,{maximumFractionDigits:0});}
// Team catalog groups select both the estimate and the stage that consumes capacity.
function teamWorkloadFields(group){
 const type=String(group||'').trim().toLowerCase();
 if(type==='test'||type==='functional test')return {time:'Test Time',stage:'Test Stage',label:'Test',activity:'testing'};
 if(type==='analysis')return {time:'Analysis Time',stage:'Analysis Stage',label:'Analysis',activity:'analysis'};
 return {time:'Dev Time',stage:'Dev Stage',label:'Development',activity:'development'};
}
function estimateHours(record,field){
 const raw=String(record?.[field]??'').trim(),value=Number(raw);
 return raw!==''&&Number.isFinite(value)&&value>=0?value:null;
}
// Split a story's Jira Related Teams (falling back to Teams/Team) into Analysis, Development, and Test names
// with the configured leading team prefix (e.g. `team-`) removed. Never splits on whitespace because team names can include spaces.
const ROLE_TEAM_FIELDS=Object.freeze({'Analysis Team':'Analysis','Dev Team':'Development','Test Team':'Test'});
function relatedTeamsByRole(record,teamGroups,knownTeams){
 const out={Analysis:[],Development:[],Test:[]};
 if(!record||typeof record!=='object')return out;
 const groups=teamGroups||((typeof data==='object'&&data&&data.teamGroups)||{});
 const teams=knownTeams||((typeof data==='object'&&data&&data.teams)||[]);
 const canonicalByLower=new Map(),groupByLower=new Map();
 for(const name of teams){
  const text=String(name||'').trim();
  if(text&&!canonicalByLower.has(text.toLowerCase()))canonicalByLower.set(text.toLowerCase(),text);
 }
 for(const [name,group] of Object.entries(groups)){
  const text=String(name||'').trim();
  if(!text)continue;
  const low=text.toLowerCase();
  if(!canonicalByLower.has(low))canonicalByLower.set(low,text);
  groupByLower.set(low,String(group||'').trim().toLowerCase());
 }
 const candidates=[];
 const push=(raw,fromCatalog)=>{
  const text=String(raw??'').trim();
  if(text)candidates.push({raw:text,fromCatalog});
 };
 const rawRelated=record['Related Teams'];
 if(Array.isArray(rawRelated))rawRelated.forEach(item=>push(item,false));
 else if(typeof rawRelated==='string'&&rawRelated.trim())rawRelated.split(/[;,]+/).forEach(item=>push(item,false));
 if(Array.isArray(record.Teams))record.Teams.forEach(item=>push(item,true));
 if(typeof record.Team==='string'&&record.Team.trim())push(record.Team,true);
 const ext=record['External Team Label'];
 if(typeof ext==='string'&&ext.trim())ext.split(/[;,]+/).forEach(item=>push(item,false));
 const prefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';
 const prefixRe=prefix?new RegExp('^'+String(prefix).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i'):null;
 const seen={Analysis:new Set(),Development:new Set(),Test:new Set()};
 for(const {raw,fromCatalog} of candidates){
  const hasPrefix=!!(prefixRe&&prefixRe.test(raw));
  const stripped=(prefixRe?raw.replace(prefixRe,''):raw).trim();
  if(!stripped)continue;
  const low=stripped.toLowerCase();
  let role='';
  if(groupByLower.has(low)){
   const g=groupByLower.get(low);
   role=g==='analysis'?'Analysis':(g==='test'||g==='functional test')?'Test':'Development';
  }else if(/^a-/i.test(stripped))role='Analysis';
  else if(/test$/i.test(stripped))role='Test';
  else if(hasPrefix||fromCatalog||canonicalByLower.has(low))role='Development';
  else continue;
  if(seen[role].has(low))continue;
  seen[role].add(low);
  out[role].push(canonicalByLower.get(low)||stripped);
 }
 return out;
}
function storyRoleTeams(record,columnId,teamGroups,knownTeams){
 const role=ROLE_TEAM_FIELDS[columnId];
 return role?relatedTeamsByRole(record,teamGroups,knownTeams)[role]:[];
}
