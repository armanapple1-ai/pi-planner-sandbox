let sidebarView='capacity';
// Use the catalog's team type; missing activity estimates never fall back to Dev Time.
function workloadFields(t=team){return teamWorkloadFields(data.teamGroups?.[t]);}
function isTestTeam(t=team){return workloadFields(t).time==='Test Time';}
function workloadHours(rows,t=team){const field=workloadFields(t).time;return rows.reduce((sum,s)=>sum+(isCancelledStory(s)?0:estimateHours(s,field)??0),0);}
function workloadMissing(rows,t=team){const field=workloadFields(t).time;return rows.filter(s=>!isCancelledStory(s)&&estimateHours(s,field)==null).length;}
function workloadStage(s,t=team){return s[workloadFields(t).stage];}
// Sprint membership comes from Jira's Sprint field, independently of Planning's stage workloads.
function sprintPlanningCapacity(stage, issues=[], sprintId=null){
 const rows=[...new Map(issues.map(s=>[s['Issue Key'],s])).values()].filter(s=>['story','bug'].includes(String(s['Issue Type']).toLowerCase())&&
  (s['Sprint IDs']||[]).some(id=>String(id)===String(sprintId)));
 const effort=s=>estimateHours(s,'Dev Time')??(String(s['Issue Type']).toLowerCase()==='bug'?4:null);
 const total=items=>({rows:items,planned:items.reduce((n,s)=>n+(effort(s)??0),0),
  missing:items.filter(s=>effort(s)===null).length,count:items.length,
  storyHours:items.filter(s=>String(s['Issue Type']).toLowerCase()==='story').reduce((n,s)=>n+(effort(s)??0),0),
  bugHours:items.filter(s=>String(s['Issue Type']).toLowerCase()==='bug').reduce((n,s)=>n+(effort(s)??0),0),
  stories:items.filter(s=>String(s['Issue Type']).toLowerCase()==='story').length,
  bugs:items.filter(s=>String(s['Issue Type']).toLowerCase()==='bug').length,
  defaults:items.filter(s=>String(s['Issue Type']).toLowerCase()==='bug'&&estimateHours(s,'Dev Time')===null).length});
 const valid=value=>value!=null&&String(value).trim()!==''&&Number.isFinite(Number(value))&&Number(value)>=0?Number(value):null;
 const pools=(team==='Framework'?['java','dotnet']:['']).map(tech=>{
  const entry=stage?capacityEntry(stage,team,tech):null,members=tech?rows.filter(s=>storyTechnology(s)===tech):rows;
  return {...total(members),id:tech||team,name:tech==='java'?'Java':tech==='dotnet'?'.NET':team,
   capacity:entry?.status==='unknown'?null:valid(entry?.hours),source:entry?.source||'Configured capacity'};
 });
 const groups=new Map(),identity=id=>String(id||'').trim().toLowerCase();
 for(const p of resourceSnapshot()?.people||[])if(p.id)groups.set(identity(p.id),{id:p.id,name:p.name,rows:[]});
 for(const s of rows){
  const id=s['Assignee ID']||'',groupKey=id?identity(id):'name:'+String(s.Assignee||'');
  const person=groups.get(groupKey)||{id,name:s.Assignee||'Unassigned',rows:[]};
  person.rows.push(s);groups.set(groupKey,person);
 }
 const people=[...groups.values()].map(p=>({...total(p.rows),id:p.id,name:p.name,
  capacity:stage&&p.id?valid(personBudget(p.id,stage)):null})).sort((a,b)=>a.name.localeCompare(b.name));
 const knownCapacity=pools.reduce((sum,p)=>sum+(p.capacity??0),0);
 return {...total(rows),team,stage,fields:{time:'Dev Time',label:'Stories + bugs'},pools,people,knownCapacity,
  capacity:pools.every(p=>p.capacity!==null)?knownCapacity:null,
  unclassified:team==='Framework'?rows.filter(s=>storyTechnology(s)==='unclassified').length:0,
  automatic:autoCapacity(),importedAt:resourceSnapshot()?.importedAt||'',warnings:resourceSnapshot()?.warnings||[]};
}
// Each Story goes to every confirmed team member with a subtask under it
// (once each, with its full Test Time, not split). Resource membership is required.
function testWorkload(groups,t){
 const members=new Set((resourceSnapshot(t)?.people||[]).map(p=>p.id));
 for(const s of teamStories(t).filter(s=>!isCancelledStory(s))){
  const assigned=new Map();
  for(const t of s['Test Subtasks']||[]){const id=t.assigneeId||'';if(id&&members.has(id)&&!assigned.has(id))assigned.set(id,t.assignee||id);}
  for(const [id,name] of assigned){const person=groups.get(id)||{id,name,rows:[]};person.rows.push(s);groups.set(id,person);}
 }
}
function peopleWorkload(t=team){
 const groups=new Map();
 if(isTestTeam(t)||autoCapacity())for(const p of resourceSnapshot(t)?.people||[])if(p.id)groups.set(p.id,{id:p.id,name:p.name,rows:[]});
 if(isTestTeam(t))testWorkload(groups,t);
 else for(const s of teamStories(t).filter(s=>!isCancelledStory(s))){
  const id=s['Assignee ID']||s.Assignee||'',person=groups.get(id)||{id,name:s.Assignee||'Unassigned',rows:[]};person.rows.push(s);groups.set(id,person);
 }
 return [...groups.values()].sort((a,b)=>a.name.localeCompare(b.name));
}
function peopleSidebar(t=team){const people=peopleWorkload(t);return `<section class="people-sidebar"><h2>People · ${workloadFields(t).time}</h2>${people.map(p=>{const groups=sidebarStages(t).map(stage=>({stage,rows:p.rows.filter(s=>workloadStage(s,t)===stage)}));groups.push({stage:'Unplanned',rows:p.rows.filter(s=>!workloadStage(s,t))});const other=p.rows.filter(s=>workloadStage(s,t)&&!stages().includes(workloadStage(s,t))&&!hiddenSidebarStage(workloadStage(s,t),t));if(other.length)groups.push({stage:'Other stage',rows:other});const max=Math.max(1,...groups.map(g=>workloadHours(g.rows,t)));return `<details class="person-card" data-capacity-key="${esc(p.id||p.name)}" open><summary><strong dir="auto">${esc(p.name)}</strong><span>${fmt(workloadHours(p.rows,t))}h</span></summary>${p.id?`<small class="muted">${esc(p.id)}</small>`:''}<p class="muted">${p.rows.length} stories${workloadMissing(p.rows,t)?' · '+workloadMissing(p.rows,t)+' missing estimates':''}</p>${groups.map(g=>{const budget=personBudget(p.id,g.stage,t),used=workloadHours(g.rows,t),unknown=autoCapacity()&&stages().includes(g.stage)&&budget==null,width=autoCapacity()?(budget?Math.min(100,used/budget*100):budget===0&&used?100:0):used/max*100;return `<div class="person-stage ${capacityOverClass(used,budget)}"><div><span>${esc(g.stage)}</span><strong>${fmt(used)}${autoCapacity()&&stages().includes(g.stage)?' / '+(budget==null?'—':fmt(budget)):''}h</strong></div><div class="capacity-mini-track" role="img" aria-label="${esc(p.name)} ${esc(g.stage)}: ${fmt(workloadHours(g.rows,t))} hours"><span style="width:${width}%"></span></div>${unknown?'<small>TSR budget unknown</small>':budget!=null&&used>budget?'<small>Over TSR budget</small>':''}${workloadMissing(g.rows,t)?`<small>${workloadMissing(g.rows,t)} missing estimates</small>`:''}</div>`;}).join('')}</details>`}).join('')||(isTestTeam(t)?'<p>No test-team members available. Use Working days &amp; resources to refresh this team’s people from Jira.</p>':'<p>No stories for this team and basket.</p>')}</section>`;}
function planningPeopleSidebar(){
 const teams=selectedPlanningTeams();
 if(teams.length<2)return peopleSidebar(teams[0]??team);
 const prefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';
 return teams.map(t=>`<section class="planning-team-result" data-capacity-key="people-${esc(t)}"><h2>${esc(prefix)}${esc(t)}</h2>${peopleSidebar(t)}</section>`).join('');
}

let capacityScope='basket';
function capacitySidebarView(){
 return sidebarCapacityCards();
}
// Reuse the same panel/scope controls in the classic sidebar or the top layout’s Filters menu.
function sideTabsHtml(){
 const button=(attr,value,label,on)=>`<button type="button" ${attr}="${value}" aria-pressed="${on}" class="${on?'on':''}">${label}</button>`;
 return `<div class="story-skill-filter"><span>Panel</span><div class="segmented" role="group" aria-label="Sidebar view">${button('data-sidebar-view','people','People',sidebarView==='people')}${button('data-sidebar-view','capacity','Capacity',sidebarView==='capacity')}</div></div>`
  +(sidebarView==='capacity'?`<div class="story-skill-filter"><span>Capacity view</span><div class="segmented" role="group" aria-label="Capacity view">${[['basket','Basket'],['sprint','Sprint']].map(([scope,label])=>button('data-capacity-scope',scope,label,capacityScope===scope)).join('')}</div></div>`:'');
}
function sideTabsSlot(){
 const classic=document.body.classList.contains('planning-sidebar-layout');
 const menu=classic?document.getElementById('planning-side-content'):document.querySelector('.tb-filters .tb-filter-menu');
 let slot=document.getElementById('tb-side-tabs');
 if(!menu){slot?.remove();return null;}
 if(!slot){slot=document.createElement('div');slot.id='tb-side-tabs';slot.className='tb-side-tabs';slot.setAttribute('role','group');slot.setAttribute('aria-label','People and Capacity view');}
 if(slot.parentElement!==menu){if(classic)menu.prepend(slot);else menu.append(slot);}
 return slot;
}
let sideTabsDrawn=null;
function renderSideTabs(){
 const slot=sideTabsSlot();if(!slot)return;
 const html=$('#planning-side-content')?sideTabsHtml():'';
 if(html!==sideTabsDrawn||slot.innerHTML===''&&html){slot.innerHTML=html;sideTabsDrawn=html;}
 slot.onclick=event=>{
  const button=event.target.closest('[data-sidebar-view],[data-capacity-scope]'),sidebar=$('#planning-side-content');
  if(!button||!sidebar||button.getAttribute('aria-pressed')==='true')return;
  if(button.dataset.sidebarView){
   sidebarView=button.dataset.sidebarView;
   sidebar.querySelector('.planning-side-view').innerHTML=sidebarView==='people'?planningPeopleSidebar():capacitySidebarView();
  }else{
   capacityScope=button.dataset.capacityScope;
   sidebar.querySelector('.planning-side-view').innerHTML=sidebarCapacityCards();
  }
  renderSideTabs();
 };
}
function sidebarCapacityCards(){
 // The temporary preview uses 33% more capacity in Sprint view.
 return capacitySidebar(capacityScope==='sprint'?1.33:1);
}
function planningSidebar(){const context=JSON.stringify([workspaceEpoch,workspaceAccount,basket,selectedPlanningTeams()]);return `<aside class="planning-side panel" data-planning-context="${esc(context)}"><div class="planning-side-tools"><button type="button" id="planning-side-toggle" aria-controls="planning-side-content" aria-expanded="true" aria-label="Collapse People and Capacity" title="Collapse People and Capacity"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg></button></div><div id="planning-side-content"><div class="planning-side-view">${sidebarView==='people'?planningPeopleSidebar():capacitySidebarView()}</div></div></aside>`;}
// Keep the existing capacity strip connected while a story edit redraws the table.
// Only this sidebar is reconciled; hierarchy rows retain their shared renderer/lifecycle.
function setPlannerContent(html){
 const host=$('#content'),template=document.createElement('template');template.innerHTML=html;
 const current=host.querySelector(':scope > .planning-layout'),next=template.content.querySelector('.planning-layout');
 const side=current?.querySelector('.planning-side'),nextSide=next?.querySelector('.planning-side');
 const parts=['.planning-top','.planning-side-stack','.planning-main'];
 const oldParts=parts.map(selector=>current?.querySelector(':scope > '+selector));
 const nextParts=parts.map(selector=>next?.querySelector(':scope > '+selector));
 if(!side||!nextSide||side.dataset.planningContext!==nextSide.dataset.planningContext||!oldParts.every(Boolean)||!nextParts.every(Boolean)){
  stampPlanningRows(template.content.querySelector('.planning-main'));
  host.replaceChildren(template.content);return;
 }
 const key=node=>node.nodeType===1?(node.dataset.capacityKey||node.id||''):'';
 function update(node,fresh){
  if(node.isEqualNode(fresh))return node;
  // Animated number slots own their children. Detach the entire slot even
  // when the next piece of sidebar markup is also a span.
  if(node.nodeType!==fresh.nodeType||node.nodeName!==fresh.nodeName||node.classList?.contains('count-up-slot')){const replacement=fresh.cloneNode(true);node.replaceWith(replacement);return replacement;}
  if(node.nodeType!==1){node.nodeValue=fresh.nodeValue;return node;}
  // A person's manually collapsed details should stay collapsed after a save.
  const keep=attr=>node.tagName==='DETAILS'&&attr==='open';
  for(const attr of [...node.attributes])if(!keep(attr.name)&&!fresh.hasAttribute(attr.name))node.removeAttribute(attr.name);
  for(const attr of fresh.attributes)if(!keep(attr.name)&&node.getAttribute(attr.name)!==attr.value)node.setAttribute(attr.name,attr.value);
  const keyed=new Map([...node.childNodes].filter(key).map(child=>[key(child),child]));
  let cursor=node.firstChild;
  for(const child of [...fresh.childNodes]){
   const id=key(child);
   let existing=id?keyed.get(id):cursor&&!key(cursor)?cursor:null;
   if(!existing){existing=child.cloneNode(true);node.insertBefore(existing,cursor);}
   else{if(existing!==cursor)node.insertBefore(existing,cursor);existing=update(existing,child);}
   cursor=existing.nextSibling;
  }
  while(cursor){const following=cursor.nextSibling;cursor.remove();cursor=following;}
  return node;
 }
 update(side,nextSide);
 oldParts[0].replaceWith(nextParts[0]);
 if(!updatePlanningRows(oldParts[2],nextParts[2])){stampPlanningRows(nextParts[2]);oldParts[2].replaceWith(nextParts[2]);}
}
// Row-level redraw of the story table (7 November 2026). Most clicks (selecting a story, expanding a
// dependency, editing a stage) change a handful of rows, yet replacing the whole table made every
// enhancer (columns, pinned header, scrollbars, indicators) redo its work and the page lay out several
// times. Each rendered row remembers the HTML it was drawn from; when everything around the rows is
// unchanged, rows drawn from identical HTML are kept (with their enhancements) and only the others
// are replaced. Changed shell values update around that table; a different table schema or
// workspace context still mounts a fresh hierarchy through its normal lifecycle.
const PLANNING_ROW_SOURCE=Symbol('planningRowSource'),PLANNING_SHELL=Symbol('planningShell');
function planningRowTable(main){const tables=[...(main?.querySelectorAll('table.story-hierarchy-table')||[])].filter(table=>!table.closest('.dependency-ghosts,.story-floating-header'));return tables.length===1&&tables[0].tBodies.length===1?tables[0]:null;}
// The table area without its rows: when this differs, the rows can't be swapped on their own.
function planningShell(main,table){
 const body=table.tBodies[0],rows=[...body.childNodes];
 body.replaceChildren();const shell=main.outerHTML;body.append(...rows);return shell;
}
function stampPlanningRows(main){
 const table=planningRowTable(main);
 if(!table){if(main)main[PLANNING_SHELL]=null;return;}
 for(const row of table.tBodies[0].rows)row[PLANNING_ROW_SOURCE]=row.outerHTML;
 main[PLANNING_SHELL]=planningShell(main,table);
}
// A kept row must still show what it was drawn from: a changed dropdown/field (for example a stage
// whose save failed) or an open inline editor means it is redrawn instead.
function planningRowPristine(row){
 if(row.querySelector('[contenteditable="true"]'))return false;
 for(const control of row.querySelectorAll('select,input,textarea')){
  if(control.tagName==='SELECT'){
   // Without a selected attribute, a single-choice list starts on its first option.
   const options=[...control.options],initial=Math.max(0,options.findIndex(option=>option.defaultSelected));
   if(control.multiple?options.some(option=>option.selected!==option.defaultSelected):control.options.length&&control.selectedIndex!==initial)return false;
  }
  else if(control.type==='checkbox'||control.type==='radio'){if(control.checked!==control.defaultChecked)return false;}
  else if(control.value!==control.defaultValue)return false;
 }
 return true;
}
// Reconcile the generated shell around the shared hierarchy. The hierarchy's
// table schema and row lifecycle stay authoritative; totals/notices may change
// without detaching the table, its scroll viewport, or its column controls.
function updatePlanningShell(main,nextShell){
 const parse=html=>{const t=document.createElement('template');t.innerHTML=html;return t.content.firstElementChild;};
 const before=parse(main[PLANNING_SHELL]),after=parse(nextShell);
 const oldTable=planningRowTable(before),nextTable=planningRowTable(after);
 if(!oldTable||!nextTable||oldTable.outerHTML!==nextTable.outerHTML)return false;
 const id=(node,index)=>{if(node.id)return '#'+node.id;const kind=['story-panel','capacity','hierarchy-table','table-scroll','story-hierarchy-surface'].find(c=>node.classList.contains(c));return node.tagName+':'+(kind||node.classList[0]||index);};
 const operations=[];
 function plan(live,old,fresh){
  if(old.outerHTML===fresh.outerHTML)return true;
  if(old.tagName!==fresh.tagName)return false;
  const previous=[...old.children],future=[...fresh.children];
  const oldKeys=previous.map(id),newKeys=future.map(id),lookup=new Map([...live.children].map((node,index)=>[id(node,index),node]));
  for(let i=0;i<future.length;i++){
   const child=future[i],key=newKeys[i],at=oldKeys.indexOf(key),existing=lookup.get(key);
   if(at<0){
    const following=newKeys.slice(i+1).map(k=>lookup.get(k)).find(Boolean)||null;
    operations.push(()=>live.insertBefore(child.cloneNode(true),following));continue;
   }
   if(!existing)return false;
   const prior=previous[at];
   if(prior.outerHTML===child.outerHTML)continue;
   if(child.matches('table.story-hierarchy-table')||child.querySelector('table.story-hierarchy-table')){
    if(!plan(existing,prior,child))return false;
   }else operations.push(()=>existing.replaceWith(child.cloneNode(true)));
  }
  previous.forEach((child,i)=>{if(!newKeys.includes(oldKeys[i])){const existing=lookup.get(oldKeys[i]);if(existing)operations.push(()=>existing.remove());}});
  return true;
 }
 if(!plan(main,before,after))return false;
 operations.forEach(operation=>operation());
 main[PLANNING_SHELL]=nextShell;return true;
}
function updatePlanningRows(main,fresh){
 if(window.PIPlannerFullRedraw||!main?.[PLANNING_SHELL])return false;
 const table=planningRowTable(main),nextTable=planningRowTable(fresh);
 if(!table||!nextTable)return false;
 const nextShell=planningShell(fresh,nextTable);
 if(nextShell!==main[PLANNING_SHELL]&&!updatePlanningShell(main,nextShell))return false;
 return reconcilePlanningRows(table.tBodies[0],nextTable.tBodies[0]);
}
function reconcilePlanningRows(body,nextBody){
 const old=[...body.rows];
 if(old.some(row=>!row[PLANNING_ROW_SOURCE]))return false;
 // Rows drawn from the same HTML are interchangeable; reuse them in order.
 const pool=new Map();
 for(const row of old){const list=pool.get(row[PLANNING_ROW_SOURCE]);if(list)list.push(row);else pool.set(row[PLANNING_ROW_SOURCE],[row]);}
 const wanted=[...nextBody.rows].map(row=>{
  const source=row.outerHTML,list=pool.get(source),index=list?list.findIndex(planningRowPristine):-1;
  if(index>=0)return list.splice(index,1)[0];
  row[PLANNING_ROW_SOURCE]=source;return row;
 });
 const keep=new Set(wanted);
 for(const row of old)if(!keep.has(row))row.remove();
 wanted.forEach((row,i)=>{if(body.rows[i]!==row)body.insertBefore(row,body.rows[i]||null);});
 return true;
}
function bindPeople(){
 renderSideTabs();
 // The export is the table exactly as shown (table-export.js): its filters, sort order and columns.
 if($('#excel-export'))$('#excel-export').onclick=async event=>{const button=event.currentTarget;button.disabled=true;try{await downloadVisibleTable({team,teams:selectedPlanningTeams(),basket});}catch(e){message(e.message);}finally{button.disabled=false;}};
}
