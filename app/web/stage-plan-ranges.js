/* Stage suggestions: the fixed per-PI ranges of P02 Dependency impact, P04 Test Time and P05 Dev Time.
 * A range is the 5th to 95th percentile (type 7) of the raw values of the current basket's own stories, at least
 * minSample values; else the admin default. Nothing outside the basket is considered: another basket's stories give no
 * values, and P02's dependent-work walk stays inside the basket (Rules.context basketOnly), as in the plan itself.
 * A range whose hi is not above its lo falls back to the default. Frozen entries saved earlier with source 'history'
 * (from the previous PIs, before this rule) still resolve as they were saved.
 * Ranges are shared, so they use Jira-confirmed Dev, Test and Analysis Time only (the `Jira Values` overlay), never the
 * viewer's private drafts. The raw values are the engine's own: impact() for P02, Rules.hours() for P04 and P05.
 * Pure: no page, no `data`, no server or storage access; the same input gives the same ranges.
 */
(function(root){
'use strict';
const node=typeof module!=='undefined'&&module.exports;
const Rules=node?require('./stage-plan-rules.js'):root.PIPlannerStageRules;
const Engine=node?require('./stage-plan-engine.js'):root.PIPlannerStagePlan;
const CRITERIA=Object.freeze(['P02','P04','P05']);
const TIMES=Object.freeze(['Dev Time','Test Time','Analysis Time']);
const keyOf=s=>s['Issue Key'];
const basketText=v=>String(v??'').trim();
const isBasket=v=>/^\d+$/.test(v);

// The p-th percentile (p in 0..1) with linear interpolation between order statistics ("type 7"); NaN when empty.
function percentile(values,p){
 const sorted=[...values].sort((a,b)=>a-b),n=sorted.length;
 if(!n)return NaN;
 const h=(n-1)*p,i=Math.floor(h),frac=h-i;
 return i+1<n?sorted[i]+frac*(sorted[i+1]-sorted[i]):sorted[n-1];
}

// The story with Jira's confirmed Dev, Test and Analysis Time where the viewer has drafted them; the same object when nothing differs.
function jiraRecord(story){
 const jira=story?.['Jira Values'];
 if(!jira||typeof jira!=='object')return story;
 let out=story;
 for(const field of TIMES){
  if(!Object.prototype.hasOwnProperty.call(jira,field)||Object.is(jira[field],story[field]))continue;
  if(out===story)out={...story};
  out[field]=jira[field];
 }
 return out;
}

// Raw values per criterion for the given records; a missing time is skipped, never read as 0.
function values(records,ctx,impacts){
 const out={P02:[],P04:[],P05:[]};
 for(const s of records){
  const k=keyOf(s);
  if(!impacts.has(k))impacts.set(k,Engine.impact(ctx,k).hours);
  out.P02.push(impacts.get(k));
  const test=Rules.hours(s,'test');if(test!=null)out.P04.push(test);
  const dev=Rules.hours(s,'dev');if(dev!=null)out.P05.push(dev);
 }
 return out;
}

/* input: {stories, dependencies, basket, basketOf(story), stageList, ranges (the CC/CF ranges Rules.context needs),
 * defaults:{P02:{lo,hi},P04:{lo,hi},P05:{lo,hi}}, minSample=30}
 * -> {P02, P04, P05}, each {lo, hi, source:'basket'|'default', sample, baskets}. */
function calculate(input){
 const minSample=input.minSample??30,basketOf=input.basketOf||(()=>'');
 const current=basketText(input.basket);
 const records=new Map();
 for(const s of input.dependencies||[])records.set(keyOf(s),jiraRecord(s));
 for(const s of input.stories||[])records.set(keyOf(s),jiraRecord(s));
 // Only the basket's own records, in a context of the basket alone, so impact() never walks out of it.
 const mine=isBasket(current)?[...records.values()].filter(s=>basketText(basketOf(s))===current):[];
 const ctx=Rules.context({stories:mine,dependencies:[],basketOnly:true,stageList:input.stageList,ranges:input.ranges});
 const sources=[
  {source:'basket',baskets:mine.length?[current]:[],values:values(mine.filter(s=>!Rules.isCancelled(s)),ctx,new Map())}
 ];
 const out={};
 for(const c of CRITERIA){
  out[c]=null;
  for(const src of sources){
   const list=src.values[c];
   if(list.length<minSample)continue;
   const lo=percentile(list,0.05),hi=percentile(list,0.95);
   if(!(hi>lo))continue;
   out[c]={lo,hi,source:src.source,sample:list.length,baskets:[...src.baskets]};
   break;
  }
  if(!out[c]){const d=input.defaults?.[c]||{};out[c]={lo:d.lo,hi:d.hi,source:'default',sample:0,baskets:[]};}
 }
 return out;
}

// A saved (frozen) basket entry wins whole, with its own sources; otherwise the calculated ranges.
function resolve(calculated,frozen){
 if(frozen&&typeof frozen==='object'&&CRITERIA.every(c=>frozen[c]&&typeof frozen[c]==='object'))
  return Object.fromEntries(CRITERIA.map(c=>[c,frozen[c]]));
 return calculated;
}

const api={CRITERIA,percentile,jiraRecord,calculate,resolve};
if(node){module.exports=api;return;}
root.PIPlannerStageRanges=api;
})(typeof window!=='undefined'?window:globalThis);
