const $=s=>document.querySelector(s);
let backlogRankSort=false,frameworkSkillFilter='all';
let plannerStarting=true;
// The Settings section on screen; Settings shows one section at a time.
let settingsSection='jira';
const ORG_CFG=()=>((typeof window==='object'&&window.PIPlannerConfig)||{});
const TEAM_PREFIX=()=>ORG_CFG().teamPrefix!=null?ORG_CFG().teamPrefix:'team-';
const DEFAULT_BASKET=()=>String(ORG_CFG().defaultBasket||'2603');
const SAMPLE_SERVICE=()=>ORG_CFG().sampleBusinessService||'Customer Accounts';
const isSandboxMode=()=>ORG_CFG().sandboxOnly!==false||/[?&](sandbox|demo)=1/.test(location.search);
let data={stories:[],capacities:[]},team='Framework',basket=DEFAULT_BASKET(),technology='java',view='Planning',group='Stories',selected='',change=null,query='',collapsed=new Set();
let planningTeams=[];
function selectedPlanningTeams(){return [...new Set([team,...planningTeams])].filter(t=>availableTeams().includes(t));}
function planningScopeStories(){const teams=selectedPlanningTeams();return data.stories.filter(s=>storyBasket(s)===basket&&teams.some(t=>hasTeam(s,t)));}
function matchesPlanningSearch(story){const text=Object.values(story).join(' ').normalize('NFKC').toLocaleLowerCase();const terms=query.normalize('NFKC').toLocaleLowerCase().match(/"[^"]+"|\S+/g)||[];return terms.every(term=>text.includes(term.replace(/^"|"$/g,'')));}
let workspaceEpoch=0,workspaceAccount='';
function clearPrivateWorkspace(){
 if(typeof closeDescriptionEditor==='function')closeDescriptionEditor();
 window.dispatchEvent?.(new Event('planner-account-cleared'));
 workspaceEpoch++;workspaceAccount='';data={stories:[],dependencies:[],capacities:[],resources:{},teams:data.teams||[],teamGroups:data.teamGroups||{},teamLines:data.teamLines||{},lineOrder:data.lineOrder||[]};
 selected='';change=null;
 if(typeof dependencyCache!=='undefined'){dependencyCache=null;dependencyData=null;}
 if(typeof batchResults!=='undefined')batchResults=[];
 $('#content')?.replaceChildren();$('#modal')?.close();$('#modal-body')?.replaceChildren();
}
function announceAccountChange(){try{localStorage.setItem('pi-planner-auth-change',Date.now()+':'+Math.random());}catch{}}
window.addEventListener?.('storage',event=>{if(event.key==='pi-planner-auth-change'&&!isSandboxMode()){clearPrivateWorkspace();location.reload();}});
window.addEventListener?.('pagehide',()=>{if(!isSandboxMode())clearPrivateWorkspace();});
window.addEventListener?.('pageshow',event=>{if(event.persisted&&!isSandboxMode()){clearPrivateWorkspace();location.reload();}});
const stages=()=>!basket?[]:Array.from({length:8},(_,i)=>`${basket}-${String(i+1).padStart(2,'0')}`), current=()=>data.stories.find(s=>key(s)===selected), teamStories=(t=team)=>data.stories.filter(s=>hasTeam(s,t)&&storyBasket(s)===basket), cap=(i,t=team)=>capacityHours(stages()[i],t), planned=(i,t=team)=>workloadHours(capacityStories(t).filter(s=>workloadStage(s,t)===stages()[i]),t);
const entryParams=new URLSearchParams(location.search);if(entryParams.has('team'))team=entryParams.get('team');if(/^\d+$/.test(entryParams.get('basket')||''))basket=entryParams.get('basket');if(entryParams.has('view'))view=entryParams.get('view');if(entryParams.has('section'))settingsSection=entryParams.get('section');
// A ?view= link opens that screen once. It is then dropped from the address, so a reload reopens the screen
// last used (sp-last-view) instead of jumping back to the link's screen, such as Settings, every time.
if(entryParams.has('view')||entryParams.has('section')){const u=new URL(location.href);u.searchParams.delete('view');u.searchParams.delete('section');try{history.replaceState(history.state,'',u.pathname+u.search+u.hash)}catch{}}
// The screen open last time reopens after a reload (this browser only); a ?view= link wins. It waits for
// the access read, so a screen allowed only after sign-in (Access) is not dropped by the first render.
const LAST_VIEW='sp-last-view';let restoreView=entryParams.has('view')?'':(()=>{try{return localStorage.getItem(LAST_VIEW)||''}catch{return ''}})();
function rememberView(){if(restoreView)return;try{localStorage.setItem(LAST_VIEW,view);if(!window.PIPlannerDemo&&!window.PIPlannerTemporary&&!['sandbox','demo','tutorial'].some(flag=>entryParams.has(flag))&&team&&/^\d+$/.test(basket)){localStorage.setItem('sp-last-team',team);localStorage.setItem('sp-last-basket',basket)}}catch{}}
function availableTeams(){return data.teams||['Framework'];}
function knownHours(rows){return rows.filter(s=>!isCancelledStory(s)&&!isBlank(s['Dev Time'])).reduce((a,s)=>a+Number(s['Dev Time']),0);}
function missingHours(rows){return rows.filter(s=>!isCancelledStory(s)&&isBlank(s['Dev Time'])).length;}
// A Story several planner teams share is saved once, under Team, and listed for each team in Teams.
function hasTeam(s,t){return s.Team===t||(Array.isArray(s.Teams)&&s.Teams.includes(t));}
function storyBasket(s){return Object.hasOwn(s,'Basket')?s.Basket||'':s['Dev Stage'].split('-')[0];}
async function api(url,body,headers){
 let r,j;
 const sandbox=isSandboxMode();
 if(url==='/api/jira/connect'&&!sandbox)clearPrivateWorkspace();
 const requestEpoch=workspaceEpoch;
 // Story edits carry the revision this page loaded, so the server can refuse an edit made on a stale copy.
 const storyEdit=['/api/stage','/api/field-edit','/api/description','/api/planning-lock'].includes(url);
 const loaded=storyEdit&&typeof data==='object'?data.stories||[]:[];
 const loadedStory=k=>loaded.find(s=>s['Issue Key']===k);
 if(storyEdit&&!headers&&body&&body.baseRevision===undefined&&Number.isInteger(loadedStory(body.key)?.Revision))body={...body,baseRevision:loadedStory(body.key).Revision};
 try{r=await fetch(url,body===undefined?{}:{method:'POST',headers:headers||{'Content-Type':'application/json'},body:headers?body:JSON.stringify(body)});}
 catch{const error=Error('Unable to reach the PI Planner backend. Check that the local server is running.');error.code='BACKEND_UNAVAILABLE';if(url.startsWith('/api/jira/'))window.PIPlannerJira?.syncConnection({connected:false});if(url==='/api/jira/connect'&&!sandbox)location.assign('/login.html');throw error;}
 try{j=await r.json();}catch{const error=Error('The local server returned an unexpected response. Please retry.');error.code='BACKEND_ERROR';throw error;}
 if(requestEpoch!==workspaceEpoch){const error=Error('The signed-in account changed. Reload before continuing.');error.code='SESSION_CHANGED';throw error;}
 if(!sandbox&&r.ok&&(url==='/api/jira/connect'||url==='/api/jira/disconnect')){
  announceAccountChange();clearPrivateWorkspace();if(url==='/api/jira/connect')location.reload();else location.assign('/login.html');return j;
 }
 if(url==='/api/jira/connect'&&!sandbox&&!r.ok)location.assign('/login.html');
 window.PIPlannerJira?.syncConnection(j);
 if(r.ok&&storyEdit&&Number.isInteger(j.revision)&&loadedStory(j.key))loadedStory(j.key).Revision=j.revision;
 if(r.status===409&&j.code==='STORY_CHANGED'&&typeof refresh==='function')refresh().catch(()=>{});
 if(!r.ok||j.success===false){if(r.status===401&&j.code==='JIRA_AUTH_REQUIRED')location.assign('/login.html');if(r.status===403&&j.code==='ACCESS_DENIED')window.PIPlannerAccess?.refresh();const error=Error(j.message||j.error||'Request failed');error.code=j.code;throw error;}
 return j;
}
// Status messages render as a banner whose tone (warning / success / info) is read from the text, unless the
// caller states it (tone). Routine Planning feedback floats as a toast (ui-enhancements.css). A caller that
// states the tone gets a toast that leaves by itself after a few seconds; it waits while it is pointed at or
// focused, and sticky:true keeps it (progress). Warnings, and older calls that state no tone, stay until closed.
let noticeTimer=0;
function message(t,{floating=view==='Planning',tone='',sticky=!tone}={}){
    const box=$('#notice');
    clearTimeout(noticeTimer);noticeTimer=0;
    if(!t){box.replaceChildren();box.className='';box.removeAttribute('role');return;}
    const warn=tone?tone==='warning':/failed|could not|cannot|not confirmed|error|expired|unavailable|no valid|not configured|not refreshed|mismatch|differ/i.test(t);
    const ok=tone?tone==='success':!warn&&/success|saved|applied|refreshed|ready|verified|confirmed/i.test(t);
    let title='',body=t,action='';
    const resources=/^Jira data refreshed successfully\. Resource refresh failed\.\s*(.*)$/s.exec(t);
    if(resources){title='Stories refreshed, but team resources were not';body=`${resources[1]} Capacity shows as unknown until resources load.`;action='<button type="button" class="notice-action">Set up resources</button>';}
    box.className=`notice ${warn?'is-warning':ok?'is-success':'is-info'}${floating&&!warn?' notice-toast':''}`;
    box.setAttribute('role',warn?'alert':'status');
    box.innerHTML=`<span class="notice-icon" aria-hidden="true">${typeof spIcon==='function'?spIcon(warn?'alert':ok?'check':'layers',{size:'sm'}):''}</span><div class="notice-text">${title?`<strong>${esc(title)}</strong>`:''}<span>${esc(body)}</span></div>${action}<button type="button" class="notice-close" aria-label="Dismiss message">×</button>`;
    box.querySelector('.notice-close').onclick=()=>message('');
    box.querySelector('.notice-action')?.addEventListener('click',()=>openSettings('resources'));
    if(floating&&!warn&&!sticky&&!action){
        const leave=()=>{noticeTimer=setTimeout(()=>box.matches(':hover,:focus-within')?leave():message(''),Math.min(12000,Math.max(5000,2500+60*t.length)));};
        leave();
    }
}
// Keyboard focus in the story table survives a redraw. Redrawn rows are new elements, so focus that sat in a story
// row is put back on the same control of the same cell and story. It is never taken from where the person has
// already moved on to. A full redraw does this by itself (render below), which covers a data refresh in the
// background; stage and field saves call it too, because their control is disabled while the save runs.
const STORY_FOCUS_ROWS='#content table.stories tbody tr:is([data-key],[data-context-key])';
const STORY_FOCUS_STOPS=':is(button,input,select,textarea):enabled:not([tabindex="-1"]),a[href]:not([tabindex="-1"]),[tabindex]:not([tabindex="-1"])';
function storyFocusMark(){
    const active=document.activeElement,cell=active?.closest?.(STORY_FOCUS_ROWS+' > td');
    if(!cell||cell.closest('.dependency-ghosts,.story-floating-header'))return null;
    const row=cell.parentElement;
    return {key:row.dataset.key||row.dataset.contextKey,column:cell.dataset.extraCol||cell.dataset.col||'',index:[...cell.querySelectorAll(STORY_FOCUS_STOPS)].indexOf(active)};
}
function restoreStoryFocus(mark){
    const active=document.activeElement;
    if(!mark||(active&&active!==document.body&&active.isConnected&&!active.disabled))return;
    const row=[...document.querySelectorAll(STORY_FOCUS_ROWS)].find(node=>(node.dataset.key||node.dataset.contextKey)===mark.key&&!node.closest('.dependency-ghosts,.story-floating-header'));
    const cell=row&&[...row.cells].find(node=>(node.dataset.extraCol||node.dataset.col||'')===mark.column);
    if(!cell)return;
    const stops=[...cell.querySelectorAll(STORY_FOCUS_STOPS)];
    (stops[mark.index]||(cell.matches('[tabindex]:not([tabindex="-1"])')?cell:stops[0]))?.focus({preventScroll:true});
}
async function refresh({renderNow=true}={}){const epoch=workspaceEpoch,incoming=await api('/api/data');if(epoch!==workspaceEpoch)return;const expected=(jiraInfo?.username||workspaceAccount||'').trim().toLowerCase(),sandbox=isSandboxMode();if(!sandbox&&(typeof incoming.account!=='string'||!incoming.account.trim())){clearPrivateWorkspace();throw Error('Restart the PI Planner server and reload to enable private account workspaces.');}if(!sandbox&&expected&&incoming.account.trim().toLowerCase()!==expected){clearPrivateWorkspace();location.reload();throw Error('Workspace account changed. Reloading your private view.');}workspaceAccount=(incoming.account||'').trim().toLowerCase();data=incoming;if(!availableTeams().includes(team))team=availableTeams()[0]||'';$('#team').innerHTML=availableTeams().map(t=>`<option value="${esc(t)}">${esc(TEAM_PREFIX())}${esc(t)}</option>`).join('');if(!teamStories().some(s=>key(s)===selected))selected=teamStories()[0]?.['Issue Key']||'';renderBasketOptions();if(renderNow)render();}
function relationship(s){let c=current();if(!c)return '';if(key(s)===selected)return 'current';if(ids(c.Predecessor).includes(key(s))||ids(s.Successor).includes(selected))return 'predecessor';if(ids(c.Successor).includes(key(s))||ids(s.Predecessor).includes(selected))return 'successor';return '';}
function stageOptions(value){return `<option value=""></option>`+[...new Set([...stages(),...(value?[value]:[])])].map(x=>`<option ${value===x?'selected':''}>${esc(x)}</option>`).join('');}
// Tool pages that open inside the planner in a frame; each hides its own sidebar when framed.
const EMBEDDED_PAGES={Polls:'/polls.html',Suggestions:'/suggestions.html',Community:'/community',Combiner:'/combiner',Confluence:'/confluence.html'};
const screenLabel=id=>window.PIPlannerLanguage?.label(id)||id;
const screenDescription=id=>window.PIPlannerLanguage?.description(id)||screenLabel(id);
const VIEW_ICONS={Planning:'▦','PI Plan':'⇶','AI Agents':'✦',Trending:'↗',Settings:'⚙','Basket Plan Change':'⇄','Batch Issue Creator':'⊕','CTO Approval':'✉',Mover:'⇆','Capacity calculator':'∑',Polls:'☑',Suggestions:'✧',Community:'✦',Combiner:'⊞',Confluence:'▤',Report:'▥',Sprint:'◷','Meeting notes':'✎','Basket Planner':'◫',History:'↶',Performance:'◔','Basket Balance':'◩',Access:'⚿'};
// Screens the person may open (all of them until access rules are applied), plus Access for admins.
function navViews(){if(window.PIPlannerTemporary)return ['Planning','CTO Approval','Settings'].filter(x=>window.PIPlannerAccess?.canScreen(x)!==false);const all=['Planning','PI Plan','AI Agents','Sprint','Meeting notes','History','Batch Issue Creator','CTO Approval','Mover','Capacity calculator','Report','Performance','Polls','Suggestions','Community','Combiner','Confluence','Settings'];return window.PIPlannerAccess?window.PIPlannerAccess.views(all):all;}
const BETA_SIDEBAR_VIEWS=new Set(['PI Plan','AI Agents']);
let plannerNavigationKey='';
function renderPlannerNavigation(){
 const key=JSON.stringify([view,!!window.PIPlannerTemporary,navViews().map(id=>[id,screenLabel(id),screenDescription(id)])]);
 if(key===plannerNavigationKey&&$('#nav').children.length)return;
 $('#nav').innerHTML=navViews().map(x=>`<button data-view="${x}" title="${esc(screenDescription(x))}" aria-label="${screenLabel(x)}" class="${view===x?'active':''}"><span>${VIEW_ICONS[x]}</span><span class="rail-label">${screenLabel(x)}${BETA_SIDEBAR_VIEWS.has(x)?'<span class="rail-beta">Beta</span>':''}</span></button>`).join('');{const settingsButton=$('#nav').querySelector('[data-view="Settings"]');if(settingsButton)$('#nav').append(settingsButton);}if(window.PIPlannerTemporary){$('#nav').querySelectorAll('a').forEach(a=>a.remove());$('#nav').querySelector('[data-view="Planning"] .rail-label').textContent='PI Planning';const excelLink=document.createElement('a');excelLink.href='/excel';excelLink.className='polls-nav-link';excelLink.innerHTML='<span>⊞</span><span class="rail-label">Excel</span>';$('#nav').insertBefore(excelLink,$('#nav').querySelector('[data-view="Settings"]'));}
 plannerNavigationKey=key;
}
function render(){ if(plannerStarting)return;const storyFocus=storyFocusMark();window.PIPlannerHeaderSearch?.prepare();window.PIPlannerToolbar?.clearView();window.PIPlannerBasketHistory?.unmount?.();window.PIPlannerBasketBalance?.unmount?.();window.PIPlannerReport?.unmount?.();window.PIPlannerSprint?.unmount?.();window.PIPlannerPIPlan?.unmount?.();window.PIPlannerMeetingNotes?.unmount?.();window.PIPlannerAIAgents?.unmount?.(); window.PIPlannerUI?.closeMenu(); disposeBasketChanges();window.PIPlannerTrending?.unmount?.();if(!(restoreView in VIEW_ICONS))restoreView='';if(restoreView&&navViews().includes(restoreView)){view=restoreView;restoreView='';}if(!navViews().includes(view))view='Planning';rememberView(); document.body.classList.toggle('trending-view',view==='Trending');document.body.classList.toggle('meeting-notes-view',view==='Meeting notes'); $('#team').value=team;window.PIPlannerTeamPicker?.sync();if(typeof renderCurrentSprintChip==='function')renderCurrentSprintChip();$('#title').textContent=view==='Planning'?selectedPlanningTeams().join(' + '):screenLabel(view);$('#subtitle').textContent=({Planning:'Changes and stories','AI Agents':'Watch the AI agents investigate an issue · Beta',Trending:'What needs attention today · priorities reset every day',Teams:'Ownership across your planning workspace',Reports:`Development capacity · Basket ${basket}`,Settings:'Jira, stage rules, capacity and workspace data','Basket Plan Change':`${team} · Basket ${basket} · Saved locally`,'Batch Issue Creator':'Create a Change and its child Stories in Jira','CTO Approval':`${TEAM_PREFIX()}${team} · Basket ${basket} · Entry and exit approval email`,Mover:'Move child stories from one Change to another in Jira','Capacity calculator':'Try IssueTeam coefficients, review changes and apply to Jira with Recalculation',Report:`Assignee performance · ${TEAM_PREFIX()}${team} · Basket ${basket}`,Sprint:`Sprint meeting · ${TEAM_PREFIX()}${team} · Basket ${basket}`,'PI Plan':'Candidate stories for the next PI','Meeting notes':`${TEAM_PREFIX()}${team}`,'Basket Planner':`Previous basket analysis · ${TEAM_PREFIX()}${team} · Basket ${basket}`,History:`${TEAM_PREFIX()}${team} · Basket ${basket} · Entry and exit history`,Performance:'Speed, failures and load of this planner',Community:'Share experiences, questions and fixes with other teams',Combiner:'One table, filled by every team',Polls:'Ask your team and decide together',Suggestions:'Collect, discuss and vote on ideas',Confluence:'Small tools and your company knowledge in Confluence','Basket Balance':`All dev teams · Basket ${basket} · Admins only`,Access:'Who can do what in PI Planner'})[view];renderPlannerNavigation();setPlannerContent(view==='Planning'?planning():view==='Trending'?'<div id="trending-host"></div>':view==='Basket Plan Change'?'<div id="basket-change-host"></div>':view==='Batch Issue Creator'?'<div id="batch-creator-host"></div>':view==='CTO Approval'?'<div id="cto-approval-host"></div>':view==='Mover'?'<div id="mover-host"></div>':EMBEDDED_PAGES[view]?`${view==='Combiner'?'<div class="planner-split"><aside id="combiner-explorer" class="planner-explorer" aria-label="Collections"></aside>':''}<iframe id="embedded-page" class="planner-embed" src="${EMBEDDED_PAGES[view]}${/[?&](sandbox|demo)=1/.test(location.search)?location.search:''}" title="${screenLabel(view)}"></iframe>${view==='Combiner'?'</div>':''}`:view==='Capacity calculator'?'<section id="capacity-calc-host" class="cc-embedded" aria-label="Capacity calculator"></section>':view==='Report'?'<div id="report-host"></div>':view==='Sprint'?'<div id="sprint-host"></div>':view==='PI Plan'?'<div id="pi-plan-host"></div>':view==='Meeting notes'?'<div id="meeting-notes-host"></div>':view==='AI Agents'?'<div id="ai-agents-host"></div>':view==='History'?'<div id="basket-history-host"></div>':view==='Basket Planner'?'<div id="basket-planner-host"></div>':view==='Performance'?'<div id="perf-host"></div>':view==='Basket Balance'?'<div id="basket-balance-host"></div>':view==='Access'?'<div id="access-admin-host"></div>':settings());window.PIPlannerToolbar?.sync();window.PIPlannerHeaderSearch?.sync();bind();window.PIPlannerUI?.enhanceStages();window.PIPlannerLayout?.sync();if(view==='Trending')window.PIPlannerTrending?.mount($('#trending-host'),{team,basket});if(view==='Basket Plan Change')mountBasketChanges();if(view==='Batch Issue Creator')window.PIPlannerBatch?.mount($('#batch-creator-host'));if(view==='CTO Approval')window.PIPlannerCtoApproval?.mount($('#cto-approval-host'));if(view==='Mover')window.PIPlannerMover?.mount($('#mover-host'));if(view==='Combiner')window.PIPlannerCombinerExplorer?.mount($('#combiner-explorer'),$('#embedded-page'));if(view==='Capacity calculator')window.PIPlannerCapacityCalculator?.mount($('#capacity-calc-host'),{team,basket,snapshot:data.resources?.[basket]?.teams?.[team]||null});if(view==='Report')window.PIPlannerReport?.mount($('#report-host'),{team,basket});if(view==='Sprint')renderSprint($('#sprint-host'));if(view==='PI Plan')window.PIPlannerPIPlan?.mount($('#pi-plan-host'));if(view==='AI Agents')window.PIPlannerAIAgents?.mount($('#ai-agents-host'));if(view==='Meeting notes')window.PIPlannerMeetingNotes?.mount($('#meeting-notes-host'),{team,stories:teamStories()});if(view==='History')window.PIPlannerBasketHistory?.mount($('#basket-history-host'),{team,basket,query});if(view==='Basket Planner')window.PIPlannerBasketPlanner?.mount($('#basket-planner-host'),{team,basket});if(view==='Performance')window.PIPlannerPerf?.mount($('#perf-host'));if(view==='Access')window.PIPlannerAccessAdmin?.mount($('#access-admin-host'));if(view==='Basket Balance')window.PIPlannerBasketBalance?.mount($('#basket-balance-host'),{basket,basketLabel:typeof basketLabelOf==='function'?basketLabelOf(basket):''});if($('#ai-settings-host'))window.PIPlannerAISettings?.mount($('#ai-settings-host'));window.PIPlannerDemo?.enhance();window.PIPlannerToolbar?.sync();window.PIPlannerHierarchyColumns?.sync();window.ensureTopScrollbars?.();window.PIPlannerPolish?.sync();window.PIPlannerCounts?.sync({immediate:view==='Planning'||document.documentElement.classList.contains('planner-starting'),flow:!!window.PIPlannerSuggestionMode?.flowing});window.PIPlannerSearchHighlight?.apply();restoreStoryFocus(storyFocus);window.PIPlannerSuggestionMode?.sync();}
 function planningCtoTarget(origin,issueKey){
  if(view!=='Planning'||(typeof bugModeActive==='function'&&bugModeActive())||!navViews().includes('CTO Approval'))return null;
  const row=origin?.closest?.('tr.story-row[data-key]'),table=row?.closest?.('.planning-main table.stories');
  if(!row||!table||!row.isConnected||row.dataset.key!==issueKey)return null;
  const matches=planningScopeStories().filter(story=>storyBasket(story)===basket&&key(story)===issueKey);
  if(matches.length!==1)return null;
  const story=matches[0], storyTeam=String(story.Team||'').trim();
  if(story['Issue Type']&&String(story['Issue Type']).toLowerCase()!=='story')return null;
  if(!storyTeam&&Array.isArray(story.Teams)&&story.Teams.length===1)return {team:String(story.Teams[0]),basket:String(basket),row};
  if(!storyTeam||storyTeam!==team)return null;
  return {team:storyTeam,basket:String(basket),row};
 }
 window.PIPlannerCanAddStoryToCtoApproval=(origin,issueKey)=>!!planningCtoTarget(origin,issueKey);
 window.PIPlannerAddStoryToCtoApproval=async(issueKey,direction,origin)=>{
  const target=planningCtoTarget(origin,issueKey);
  if(!target)throw Error('This action is only available for an eligible Story row in Planning. Switch to that story’s team and basket.');
  const requestedTeam=target.team,requestedBasket=target.basket,requestedAccount=workspaceAccount,requestedEpoch=workspaceEpoch,sourceView=view;
  if(!navViews().includes('CTO Approval'))throw Error('You do not have access to CTO approval.');
  if(!window.PIPlannerSandbox&&!jiraInfo)throw Error('Connect to Jira before using CTO approval.');
  const module=window.PIPlannerCtoApproval;
  if(module?.lazy)await module.load();
  if(workspaceAccount!==requestedAccount||workspaceEpoch!==requestedEpoch||view!==sourceView||!target.row.isConnected||!planningCtoTarget(origin,issueKey))throw Error('Your account, screen or story scope changed. Try again from the story.');
  if(!navViews().includes('CTO Approval'))throw Error('You do not have access to CTO approval.');
  view='CTO Approval';restoreView='';render();
  if(workspaceAccount!==requestedAccount||workspaceEpoch!==requestedEpoch||String(team)!==requestedTeam||String(basket)!==requestedBasket||view!=='CTO Approval')throw Error('Your account or story scope changed. Try again from the story.');
  const cto=window.PIPlannerCtoApproval,host=$('#cto-approval-host');
  if(!host?.isConnected||!cto?.addIssueFromContext)throw Error('CTO approval could not be opened. Please try again.');
  return cto.addIssueFromContext(issueKey,direction,requestedTeam,requestedBasket);
 };
 function changeRank(rows){return rows.find(s=>s['Change BacklogRank']!=null&&String(s['Change BacklogRank']).trim()!=='')?.['Change BacklogRank']??null;}
function compareChangeRanks(a,b){
    const x=Number(a),y=Number(b);
    const order=(rank,value)=>rank==null?3:!Number.isFinite(value)||value<0?2:value===0?1:0;
    const left=order(a,x),right=order(b,y);
    if(left!==right)return left-right;
    if(left===0)return x-y;
    if(left===2)return String(a).localeCompare(String(b),undefined,{numeric:true,sensitivity:'base'});
    return 0;
}
function rankedGroups(buckets){
    const entries=Object.entries(buckets);
    if(group!=='Change'||!backlogRankSort)return entries;
    return entries.sort((a,b)=>compareChangeRanks(changeRank(a[1]),changeRank(b[1])));
}
function predecessorsReady(story){return storyIndicators(story).predecessorsCleared;}
function matchesStorySkill(s){const teams=selectedPlanningTeams();return !teams.includes('Framework')||frameworkSkillFilter==='all'||teams.some(t=>t!=='Framework'&&hasTeam(s,t))||storyTechnology(s)===frameworkSkillFilter;}
function storySkillControls(){return selectedPlanningTeams().includes('Framework')?`<div class="story-skill-filter"><span>Story skill</span><div class="segmented" role="group" aria-label="Filter stories by skill">${[['all','All'],['java','Java'],['dotnet','.NET']].map(([value,label])=>`<button data-story-skill="${value}" aria-pressed="${frameworkSkillFilter===value}" class="${frameworkSkillFilter===value?'on':''}">${label}</button>`).join('')}</div></div>`:'';}
let storyFiltersOpen=false;
function groupByMenu(){return `<details class="tb-dropdown tb-group"><summary class="tb-chip" title="Group by" aria-label="Group by: ${esc(group)}">${spIcon('list',{size:'sm'})}<span>Group:</span><strong>${esc(group)}</strong>${spIcon('chevron',{size:'sm'})}</summary><div class="tb-dropdown-menu tb-group-menu" role="group" aria-label="Group by">${['Stories','Change','Business Service','Sprint'].map(g=>`<button type="button" data-group="${g}" aria-pressed="${g===group}" class="${g===group?'on':''}">${g}</button>`).join('')}</div></details>`;}
// Page only top-level units. A change and its full-view context stay together.
const planningPages={index:0,size:10,scope:'',target:null};
function revealPlanningPage(issueKey){planningPages.target=issueKey;}
function planningPage(items,grouped){
    const state=planningPages;
    const keys=items.map(item=>grouped?item[0]:key(item));
    const scope=JSON.stringify([selectedPlanningTeams(),basket,group,query,keys]);
    if(scope!==state.scope){state.index=0;state.scope=scope;}
    const size=state.size||items.length||1;
    if(state.target){
        const index=items.findIndex(item=>grouped?item[1].some(s=>key(s)===state.target):key(item)===state.target);
        if(index>=0){
            state.index=Math.floor(index/size);
            if(grouped)collapsed.delete(items[index][0]);
        }
        state.target=null;
    }
    state.total=items.length;
    state.start=state.index*size;
    const page=items.slice(state.start,state.start+size);
    const stories=grouped?page.flatMap(([,rows])=>rows):page;
    if(!stories.some(s=>key(s)===selected))selected=stories.length?key(stories[0]):'';
    return page;
}
function syncPlanningPager(){
    const tools=document.querySelector('.planning-main .story-panel .hierarchy-table-tools');
    if(!tools)return;
    const state=planningPages;
    let pager=tools.querySelector('.planning-pager');
    if(state.total<=10){pager?.remove();return;}
    if(!pager){
        pager=document.createElement('div');
        pager.className='planning-pager';
        pager.innerHTML='<span class="pager-range" aria-live="polite"><b></b><small></small></span><select class="pager-size" aria-label="Items per page" title="Items per page"><option value="10">10</option><option value="25">25</option><option value="50">50</option><option value="0">All</option></select><button type="button" class="pager-nav" aria-label="Previous page" title="Previous page"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg></button><button type="button" class="pager-nav" aria-label="Next page" title="Next page"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg></button>';
        tools.prepend(pager);
        const [prev,next]=pager.querySelectorAll('button');
        const move=index=>{
            state.index=index;
            renderPlanningHierarchy();
            if(!pager.contains(document.activeElement))pager.querySelector('button:enabled')?.focus({preventScroll:true});
        };
        prev.onclick=()=>move(state.index-1);
        next.onclick=()=>move(state.index+1);
        pager.querySelector('select').onchange=e=>{state.size=Number(e.target.value);move(0);};
    }
    const end=state.size?Math.min(state.total,state.start+state.size):state.total;
    const noun=group==='Stories'?'stories':'groups';
    const fullLabel=`${state.start+1}–${end} of ${state.total} ${noun}`;
    pager.querySelector('select').value=state.size;
    const range=pager.querySelector('.pager-range');
    range.firstChild.textContent=`${state.start+1}–${end}`;
    range.lastChild.textContent=`/${state.total}`;
    range.title=fullLabel;
    range.setAttribute('aria-label',fullLabel);
    const [prev,next]=pager.querySelectorAll('button');
    prev.disabled=!state.start;
    next.disabled=end>=state.total;
}
function planningTableRows(rows){
    if(group==='Stories')return planningPage(rows,false).map(planningStoryBranch).join('');
    const buckets=Object.create(null);
    for(const story of rows){
        const id=group==='Change'?story.Change:group==='Business Service'?story['Business Service']:story['Dev Stage'];
        (buckets[id]??=[]).push(story);
    }
    return planningPage(rankedGroups(buckets),true).map(([id,stories])=>planningGroupRow(id,stories)+
        (collapsed.has(id)?'':stories.map(planningStoryBranch).join(''))+
        (collapsed.has(id)||typeof fullViewRows!=='function'?'':fullViewRows(id,stories))).join('');
}
// Filters in the top bar: Story skill (Framework) and Scenarios in one menu; the chip counts the filters that are on.
function storyFilterCount(){return (selectedPlanningTeams().includes('Framework')&&frameworkSkillFilter!=='all'?1:0)+(storyIndicatorFilter!==storyIndicatorFilters[0][0]?1:0);}
function storyFiltersMenu(){const on=storyFilterCount();return `<details class="tb-dropdown tb-filters"${storyFiltersOpen?' open':''}><summary class="tb-chip${on?' tb-filter-chip':''}" title="Filters" aria-label="Filters${on?`, ${on} on`:''}">${spIcon('filter',{size:'sm'})}<span>Filters</span>${on?`<span class="tb-count">${on}</span>`:''}${spIcon('chevron',{size:'sm'})}</summary><div class="tb-filter-menu">${storySkillControls()}${storyIndicatorControls()}</div></details>${planningSearchControl()}`;}
function planning(){if(typeof bugModeActive==='function'&&bugModeActive())return bugPlanning();let rows=filteredPlanningStories();if(!rows.some(s=>key(s)===selected))selected=rows[0]?.['Issue Key']||'';const bodyHtml=planningTableRows(rows)||'<tr><td colspan="8" class="empty">No stories match. Try a different team, skill, dependency status, change, or search.</td></tr>';return `<div class="planning-layout"><div class="planning-top">${jiraSyncControl()}<div class="group-toolbar">${typeof bugModeSwitch==='function'?bugModeSwitch():''}${groupByMenu()}${storyFiltersMenu()}${storyHierarchyRankControl(backlogRankSort,group==='Change')}${typeof stagePlanToggleControl==='function'?stagePlanToggleControl():''}${window.PIPlannerSuggestionMode?.toggleControl()||''}</div></div><div class="planning-side-stack">${planningSidebar()}</div><section class="planning-main">${planningDependencyControls()}<section class="panel story-panel" data-row-offset="${group==='Stories'?planningPages.start:0}">${PIPlannerStoryHierarchy.table({editable:true,label:'Story planning',scope:'table',body:bodyHtml})}</section>${selectedPlanningTeams().map(t=>capacity(false,t)).join('')}</section></div>`;}
function storyTechnology(s){const labels=(Array.isArray(s.Labels)?s.Labels:String(s.Labels||'').split(/[;,\s]+/)).map(x=>String(x).trim().toLowerCase());return labels.includes('java')===labels.includes('dotnet')?'unclassified':labels.includes('java')?'java':'dotnet';}
// A capacity bar's filled part. Within capacity it is the share used; over capacity the whole bar is the
// planned hours, the filled part is the capacity and the rest of the track shows hatched as the overflow.
function capacityBarWidth(used,limit){
 if(limit==null)return used?100:0;
 if(!limit)return 0;   // no capacity: all of it is overflow
 return used>limit?limit/used*100:used/limit*100;
}
// The headline of a sprint card: hours over or left, ahead of the percentage.
function capacityHeadline(used,limit){
 if(limit==null)return 'Not set';
 const delta=limit-used;
 return `${fmtWholeHours(Math.abs(delta))}h ${delta<0?'over':'left'}`;   // "24h left": the unit sits on the number
}
function capacityOverClass(used,limit){
 if(limit==null||used<=limit)return '';
 const ratio=limit>0?used/limit:Infinity;
 return 'is-over '+(ratio<=1.1?'over-warning':ratio<=1.3?'over-danger':'over-critical');
}
async function renderSprint(host) {
 const sprint = window.PIPlannerSprint;
 if (!host || !sprint) return;
 const scope = {team, basket, stages: stages()};
 const account = workspaceAccount;
 const sandbox = isSandboxMode();
 host.textContent = 'Loading shared sprint stories…';
 try {
  const shared = sandbox ? data : await api('/api/data?projection=shared');
  if (!host.isConnected) return;
  if (!sandbox && (!account || shared.account?.trim().toLowerCase() !== account)) {
   throw Error('The workspace account changed. Reload PI Planner before opening Sprint.');
  }
  const stories = shared.stories.filter(story => hasTeam(story, scope.team) && storyBasket(story) === scope.basket);
  sprint.mount(host, {...scope, account, stories, records:[...(shared.dependencies || []), ...shared.stories],
   schedule:shared.resources?.[scope.basket]?.config?.schedule || [],
   planningStories: data.stories.filter(story => hasTeam(story, scope.team) && storyBasket(story) === scope.basket),
   planningRecords: [...(data.dependencies || []), ...data.stories],
   capacity: (stage,issues,sprintId) => typeof sprintPlanningCapacity === 'function' ? sprintPlanningCapacity(stage,issues,sprintId) : null,
   canPlan: () => window.PIPlannerAccess?.can('edit') !== false,
   onPlan: async (storyKey, stage) => {
    if (workspaceAccount !== account || team !== scope.team || basket !== scope.basket) return;
    const story = data.stories.find(s => key(s) === storyKey && hasTeam(s, scope.team) && storyBasket(s) === scope.basket);
    if (story && window.PIPlannerAccess?.can('edit') !== false) await saveDevelopmentStage(story, stage);
   }});
 } catch (error) {
  if (!host.isConnected) return;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Try again';
  retry.onclick = () => renderSprint(host);
  host.replaceChildren(error.message + ' ', retry);
 }
}
function capacityStories(t=team){return teamStories(t).filter(s=>!isCancelledStory(s)&&(t!=='Framework'||storyTechnology(s)===technology));}
function technologyControls(t=team){if(t!=='Framework')return '';const unassigned=teamStories(t).filter(s=>!isCancelledStory(s)&&storyTechnology(s)==='unclassified');return `<div class="technology-controls"><label>Framework capacity <select class="technology-select" aria-label="Framework capacity technology"><option value="java" ${technology==='java'?'selected':''}>Java</option><option value="dotnet" ${technology==='dotnet'?'selected':''}>.NET</option></select></label>${unassigned.length?`<details><summary>${unassigned.length} stories need label review · ${fmt(knownHours(unassigned))}h</summary><p>Missing java/dotnet label, or both labels. Excluded from technology totals. Re-import Jira to refresh labels.</p>${unassigned.map(s=>jiraLink(key(s))).join(', ')}</details>`:''}</div>`;}
// The default basket hides 07–08 for development and analysis teams; test teams keep 01–08 (their test sprints run through 07).
function hiddenSidebarStage(stage,t=team){const def=DEFAULT_BASKET();return basket===def && workloadFields(t).time!=='Test Time' && stage.startsWith(def+'-') && /^\d+$/.test(stage.slice(def.length+1)) && Number(stage.slice(def.length+1))>6;}
function sidebarStages(t=team){return stages().filter(stage=>!hiddenSidebarStage(stage,t));}
// Use a single symmetric hours axis per group, rounded up to a 1/2/5 tick.
function frameworkBalanceScale(rows){
 const peak=Math.max(1,...rows.map(({used,limit})=>limit==null?0:Math.abs(limit-used)));
 const unit=10**Math.floor(Math.log10(peak));
 const step=unit*(peak<=unit*2?0.2:peak<=unit*5?0.5:1);
 return Math.ceil(peak/step)*step;
}
function frameworkBalancePercent(used,limit){
 return limit==null?'—':limit?Math.round(used/limit*100)+'%':used?'Over':'0%';
}
function frameworkBalanceRow({stage,tech,used,limit,missing,unknown},scale){
 const prefix=stage?'capacity-mini':'basket-total',tag=stage?'span':'strong';
 const label=tech==='java'?'Java':'.NET',known=limit!=null;
 const delta=known?limit-used:0,over=delta<0?' balance-over':'';
 // Compare unrounded hours. Exactly 20% over is still within tolerance.
 const beyondTolerance=known&&used*5>limit*6?' balance-critical':'';
 const headline=!known?'Not set':!delta?'At capacity':capacityHeadline(used,limit);
 const width=Math.min(50,50*Math.abs(delta)/scale);
 const note=[missing?'Missing estimates':'',unknown&&known?`${unknown} sprint${unknown===1?'':'s'} unknown`:''].filter(Boolean).join(' · ');
 const description=`${stage||'Basket'} ${label}: ${fmtWholeHours(used)} planned hours; ${known?fmtWholeHours(limit)+' capacity hours':'capacity not set'}; ${headline}`;
 return `<div class="${prefix}-row balance-row${over}${beyondTolerance} ${capacityOverClass(used,limit)}" data-used="${used}" data-limit="${limit??''}" data-scale="${scale}">
  <div class="${prefix}-label"><${tag} data-capacity-tech="${tech}">${label}</${tag}><span>${headline}</span></div>
  <div class="${prefix}-track ${tech} balance-track${over}" role="img" aria-label="${esc(description)}"><span style="width:${width}%"></span></div>
  <div class="${prefix}-hours"><span>${fmtWholeHours(used)} / ${known?fmtWholeHours(limit):'—'}h${note?` <span role="img" title="${esc(note)}" aria-label="${esc(note)}">⚠</span>`:''}</span><span>${frameworkBalancePercent(used,limit)}</span></div>
 </div>`;
}
function frameworkSidebar(factor,totalCard){
 const t='Framework';
 const review=teamStories(t).filter(s=>!isCancelledStory(s)&&storyTechnology(s)==='unclassified');
 // Suggestion mode: hours per stage if the suggested plan were taken (suggestedHours, below).
 const sug={java:suggestedHours('java',t),dotnet:suggestedHours('dotnet',t)},suggesting=!!sug.java;
 const cards=sidebarStages(t).map(stage=>({stage,rows:['java','dotnet'].map(tech=>{
  const stories=suggesting?[]:teamStories(t).filter(s=>!isCancelledStory(s)&&workloadStage(s,t)===stage&&storyTechnology(s)===tech);
  const used=suggesting?sug[tech].planned[stages().indexOf(stage)]:workloadHours(stories,t);
  const entry=capacityEntry(stage,t,tech);
  const limit=entry?.hours==null||entry.status==='unknown'?null:entry.hours*factor;
  return {stage,tech,used,limit,missing:workloadMissing(stories,t)};
 })}));
 const scale=frameworkBalanceScale(cards.flatMap(card=>card.rows));
 return `<aside class="panel capacity-sidebar" aria-label="Framework Java and .NET sprint capacity">${window.PIPlannerSprintBugs?.allocationAllHtml?.(t,sidebarStages(t))||''}<div class="capacity-mini-bars framework-bars">${cards.map(({stage,rows})=>`
  <div class="framework-sprint" data-capacity-key="${esc(stage)}"><strong>${esc(stage)}</strong>
   ${rows.map(row=>frameworkBalanceRow(row,scale)).join('')}
   ${window.PIPlannerSprintBugs?.allocationHtml(t,stage)||''}</div>`).join('')}${totalCard}</div>${review.length?`<details class="capacity-mini-note"><summary>${review.length} stories need label review</summary><p>Neither java nor dotnet, or both. Excluded from these totals. Re-import Jira to refresh labels.</p>${review.map(s=>jiraLink(key(s))).join(', ')}</details>`:''}<p class="capacity-mini-note">Known development hours only. Java = TSR × 5/7; .NET = TSR × 2/7, distributed by sprint working days.</p></aside>`;
}
function capacitySidebar(factor=1){
  // Suggestion mode: every team sharing a story with this one, stages 01–08 and Total (suggestion-team-grid.js).
  if(window.PIPlannerSuggestionMode?.on()&&window.PIPlannerSuggestionGrid)return PIPlannerSuggestionGrid.html(factor);
  const teams=selectedPlanningTeams();
  if(teams.length<2)return teamCapacitySidebar(factor,teams[0]??team);
  return teams.map(t=>`<section class="planning-team-result" data-capacity-key="capacity-${esc(t)}"><h2>${esc(TEAM_PREFIX())}${esc(t)}</h2>${teamCapacitySidebar(factor,t)}</section>`).join('');
}
function teamCapacitySidebar(factor,t){
  const totalCard=typeof basketTotalBar==='function'?basketTotalBar(factor,t):'';
  if(t==='Framework'&&basket)return frameworkSidebar(factor,totalCard);
  if(!t||!basket)return '<aside class="panel capacity-sidebar"><h2>Sprint capacity</h2><p class="muted">Select a team and basket to view capacity.</p></aside>';
  const sug=suggestedHours('',t);   // Suggestion mode: hours per stage if the suggested plan were taken
  const rows=sidebarStages(t).map(stage=>{const i=stages().indexOf(stage);return {stage,used:sug?sug.planned[i]:planned(i,t),limit:cap(i,t)*factor,unknown:capacityEntry(stage,t)?.status==='unknown'};});
  const missing=workloadMissing(capacityStories(t),t);
  return `<aside class="panel capacity-sidebar" aria-label="Sprint capacity overview">
    ${window.PIPlannerSprintBugs?.allocationAllHtml?.(t,rows.map(r=>r.stage))||''}
    <div class="capacity-mini-bars">${rows.map(r=>{
      const over=!r.unknown&&r.used>r.limit;
      const percent=r.limit?Math.round(r.used/r.limit*100)+'%':r.used?'Over':'0%';
      const width=r.unknown?0:capacityBarWidth(r.used,r.limit);
      return `<div class="capacity-mini-row ${capacityOverClass(r.used,r.unknown?null:r.limit)}" data-capacity-key="${esc(r.stage)}">
        <div class="capacity-mini-label"><strong>${esc(r.stage)}</strong><span>${r.unknown?'Unknown':capacityHeadline(r.used,r.limit)}</span></div>
        <div class="capacity-mini-track" role="img" aria-label="${esc(r.stage)}: ${fmtWholeHours(r.used)} of ${fmtWholeHours(r.limit)} hours${over?', over capacity':''}"><span style="width:${width}%"></span></div>
        <div class="capacity-mini-hours">${fmtWholeHours(r.used)} / ${r.unknown?'—':fmtWholeHours(r.limit)}h${r.unknown?'':' · '+percent}</div>
        ${window.PIPlannerSprintBugs?.allocationHtml(t,r.stage)||''}
      </div>`;
    }).join('')}${totalCard}</div>
    <p class="capacity-mini-note">Using ${workloadFields(t).time} by ${workloadFields(t).stage}. All planned ${t==='Framework'?(technology==='java'?'Java':'.NET'):'team'} stories in this basket.${missing?` ${missing} missing estimates; known hours only.`:''}</p>
  </aside>`;
}
// Capacity vs planned line chart (8 November 2026; capacity-line.js draws it). Framework shows Java and .NET together; other teams one series. Unknown capacity is null, so the line breaks there.
/* Planning's suggestion mode (planning-suggestions.js): this team's hours per stage if the suggested plan were taken,
 * as {planned:[hours per stage], unplaced}, or null when the mode is off or there is no plan. tech: '' or java/dotnet. */
function suggestedHours(tech,t=team){if(view!=='Planning'||!window.PIPlannerSuggestionMode?.on())return null;const plan=typeof stagePlanNow==='function'?stagePlanNow():null;if(!plan)return null;const f=workloadFields(t);return PIPlannerStagePlanInput.stageLoad(plan.byKey,teamStories(t).filter(s=>!isCancelledStory(s)&&(!tech||storyTechnology(s)===tech)),stages(),f.stage,s=>estimateHours(s,f.time));}
function capacityLineChart(displayStages,t=team){const row=(tech,name,slot)=>({key:tech||'team',name,slot,planned:suggestedHours(tech,t)?.planned||displayStages.map(stage=>workloadHours(teamStories(t).filter(s=>!isCancelledStory(s)&&(!tech||storyTechnology(s)===tech)&&workloadStage(s,t)===stage),t)),capacity:displayStages.map(stage=>capacityEntry(stage,t,tech||technology)?.status==='unknown'?null:capacityHours(stage,t,tech||technology))});const series=t==='Framework'?[row('java','Java',1),row('dotnet','.NET',2)]:[row('',`${TEAM_PREFIX()}${esc(t)}`,1)];return window.PIPlannerCapacityLine?window.PIPlannerCapacityLine.html({stages:displayStages,unit:'h',series}):'';}
function capacity(full,t=team){if(!t||!basket)return '<section class="panel settings"><p>Select a team and basket to view sprint capacity. Stories with empty fields remain available in planning.</p></section>';const displayStages=stages(),sug=full?null:suggestedHours(t==='Framework'?technology:'',t),p=i=>sug?sug.planned[i]:planned(i,t);let missing=workloadMissing(full||sug?capacityStories(t):capacityStories(t).filter(s=>displayStages.includes(workloadStage(s,t))),t);let total=displayStages.reduce((a,_,i)=>a+p(i),0),totalCap=displayStages.reduce((a,_,i)=>a+cap(i,t),0),over=displayStages.filter((_,i)=>capacityEntry(stages()[i],t)?.status!=='unknown'&&p(i)>cap(i,t)).length,max=Math.max(1,...displayStages.map((_,i)=>Math.max(cap(i,t),p(i))));return `${full ? resourceNotice() : ''}${technologyControls(t)}${full?`<div class="stat-grid"><div class="panel stat"><span>Planned ${workloadFields(t).activity}</span><strong>${fmt(total)}<small> hours</small></strong></div><div class="panel stat"><span>Total capacity</span><strong>${fmt(totalCap)}<small> hours</small></strong></div><div class="panel stat"><span>Over capacity</span><strong>${over}<small> sprints</small></strong></div></div>`:''}<section class="panel capacity"><div class="panel-heading"><div><h2>${sug?'Suggested ':''}${workloadFields(t).label} Capacity vs Planned Time</h2><p>${esc(t)} · Basket ${basket} · ${t==='Framework'?(technology==='java'?'Java':'.NET'):'All planned team stories'}${sug?' · stages as suggested':''}</p></div><button data-edit-cap data-needs="settings">⚙ Resource capacity</button></div>${missing?`<p class="estimate-note">${missing} stories have no ${workloadFields(t).time}. Totals include known hours only; utilization may be incomplete.</p>`:''}${sug?.unplaced?`<p class="estimate-note">${sug.unplaced} ${sug.unplaced===1?'story has':'stories have'} no valid stage and ${sug.unplaced===1?'is':'are'} not counted.</p>`:''}${capacityLineChart(displayStages,t)}<div class="table-scroll"><table class="capacity-table"><thead><tr><th>Sprint</th>${displayStages.map((s,i)=>`<th>S${i+1}<small>${s}</small></th>`).join('')}</tr></thead><tbody><tr><th>Capacity (h)</th>${displayStages.map((s,i)=>`<td>${capacityEntry(stages()[i],t)?.status==='unknown'?'Unknown':fmt(cap(i,t))}</td>`).join('')}</tr><tr><th>Planned ${workloadFields(t).time} (h)</th>${displayStages.map((s,i)=>`<td>${fmt(p(i))}</td>`).join('')}</tr>${sug?`<tr><th>Planned now (h)</th>${displayStages.map((s,i)=>`<td>${fmt(planned(i,t))}</td>`).join('')}</tr>`:''}${missing&&!sug?`<tr><th>Missing estimates</th>${displayStages.map(stage=>`<td>${workloadMissing(capacityStories(t).filter(s=>workloadStage(s,t)===stage),t)}</td>`).join('')}</tr>`:''}<tr><th>Utilization</th>${displayStages.map((s,i)=>`<td class="${capacityOverClass(p(i),capacityEntry(stages()[i],t)?.status==='unknown'?null:cap(i,t))|| (p(i)>cap(i,t)*.8?'warning':p(i)?'healthy':'')}">${capacityEntry(stages()[i],t)?.status==='unknown'?'Unknown':cap(i,t)?Math.round(p(i)/cap(i,t)*100)+'%':p(i)?'Over capacity':'0%'}</td>`).join('')}</tr></tbody></table></div>${over?`<p class="over-note">${over} sprint${over>1?'s are':' is'} over capacity. Move development effort or adjust capacity.</p>`:''}</section>`;}
function teams(){return `<div class="team-grid">${availableTeams().map(t=>{let ss=data.stories.filter(s=>!isCancelledStory(s)&&s.Team===t&&storyBasket(s)===basket);return `<section class="panel team-card"><div class="team-icon">${t[0]||'—'}</div><h2>${t||'No team'}</h2><p>${new Set(ss.map(s=>s.Change).filter(Boolean)).size} changes · ${ss.length} stories</p><strong>${fmt(knownHours(ss))}h <small>known development effort</small>${missingHours(ss)?`<p>${missingHours(ss)} stories without Dev Time</p>`:''}</strong><div class="change-list">${[...new Set(ss.map(s=>s.Change))].map(c=>`<div>${changeLink(c)}<span>${ss.filter(s=>s.Change===c).length} stories</span></div>`).join('')}</div><button class="primary" data-open-team="${t}">Open planning →</button></section>`}).join('')}</div>`;}
// Settings: a list of sections on the left, each with where it stands, and one section on the right.
const SETTINGS_SECTIONS=[
  {id:'jira',label:'Jira connection',status:()=>jiraInfo?'Connected as '+jiraInfo.displayName:'Not connected',body:()=>jiraConnectionSettings()},
  {id:'import',label:'Jira import',status:()=>jiraInfo?'Fields, Story filter and links':'Connect Jira first',body:()=>jiraImportSettings()},
  {id:'stages',label:'Stage mappings',status:()=> 'Manual stage editing',body:()=>stageRulesSettings()},
  {id:'suggestions',label:'Stage suggestions',status:()=>stagePlanStatus(),body:()=>stagePlanSettingsPane()},
  {id:'view',label:'Planning view',status:()=>typeof fullViewEnabled==='function'&&fullViewEnabled()?'Full view on':'Full view off',body:()=>viewSettings()},
  {id:'resources',label:'Resource capacity',status:()=>`Basket ${basket}, from Jira TSRCapacity`,body:()=>resourceSettings()},
  {id:'appearance',label:'Appearance',status:()=>window.PIPlannerThemes?.statusLabel()||'Standard',body:()=>settingsHead('Appearance','Your choices apply across PI Planner in this browser. Sandbox appearance is saved separately from your live workspace.')+settingsGroup('Site theme and font size','Auto adjusts text, controls and spacing to fit the window. Choose a percentage to keep the font size fixed.','<div id="appearance-theme-host"></div>')+settingsGroup('Planning layout','Choose where People & Capacity appears. On narrow screens the sidebar moves above the table. Saved for this browser, separately for sandbox and live workspaces.','<div id="planning-layout-host"></div>')},
  {id:'workspace',label:'Workspace data',status:()=>'Import template and CSV export',body:()=>workspaceSettings()},
  {id:'ai',label:'Company AI',admin:true,status:()=>window.PIPlannerAISettings?.statusLabel()||'',body:()=>'<div id="ai-settings-host"></div>'}];
function openSettings(section){view='Settings';restoreView='';if(section)settingsSection=section;render();}
function settingsHead(title,text,actions=''){return `<div class="settings-head"><div><h2>${title}</h2>${text?`<p>${text}</p>`:''}</div>${actions?`<div class="settings-head-actions">${actions}</div>`:''}</div>`;}
function settingsGroup(title,text,body,wide){return `<div class="settings-group${wide?' wide':''}"><div class="settings-group-head"><h3>${title}</h3>${text?`<p>${text}</p>`:''}</div><div class="settings-group-body">${body}</div></div>`;}
function settings(){const list=SETTINGS_SECTIONS.filter(s=>(s.id!=='view'||typeof viewSettings==='function')&&(s.id!=='suggestions'||typeof stagePlanSettingsPane==='function'&&!!window.PIPlannerAccess?.suggestions)&&(!s.admin||window.PIPlannerAccess?.can('manage_access'))),current=list.find(s=>s.id===settingsSection)||list[0];return `<div class="settings-layout"><nav class="settings-nav" aria-label="Settings sections">${list.map(s=>`<button type="button" data-settings-section="${s.id}"${s===current?' class="active" aria-current="true"':''}><span class="settings-nav-label">${s.id==='jira'?`<i class="settings-dot${jiraInfo?' on':''}" aria-hidden="true"></i>`:''}${esc(s.label)}</span><small>${esc(s.status())}</small></button>`).join('')}</nav><section class="settings-pane" id="settings-pane" tabindex="-1" aria-label="${esc(current.label)}">${current.body()}</section></div>`;}
function workspaceSettings(){return settingsHead('Workspace data','Your stories and capacities are saved in a SQLite database on the computer running this application.')+settingsGroup('This workspace','',`<dl class="settings-facts"><dt>Data source</dt><dd>Local database, Jira REST API and Excel import</dd><dt>Planning stages</dt><dd>Development only</dd><dt>Basket length</dt><dd>8 sprints</dd><dt>Relationships</dt><dd>Read-only, updated through Jira import</dd><dt>Initial workspace</dt><dd>Contains sample stories. Import updates matching issue keys and adds new keys.</dd></dl>`)+settingsGroup('Import and export','Import supports .xlsx and UTF-8 .csv. Local-only edits are kept during import.',`<div class="settings-buttons"><button id="template">↓ Download import template</button><button id="export">↓ Export all stories (CSV)</button></div>`);}
// Ask AI from Planning: the selected story's details, which the person may choose to include.
function aiPlannerContext(){const s=view==='Planning'&&data.stories.find(x=>key(x)===selected);if(!s)return null;const change=s.Change?`${s.Change}${s['Change Summary']?' – '+s['Change Summary']:''}`:'';return {issueKey:key(s),text:window.PIPlannerAI.contextText([['Issue',`${key(s)}${s['Issue Type']?' ('+s['Issue Type']+')':''}`],['Summary',s.Summary],['Status',s.Status],['Team',s.Team?TEAM_PREFIX()+s.Team:''],['Basket',storyBasket(s)],['Dev Stage',s['Dev Stage']],['Analysis Stage',s['Analysis Stage']],['Test Stage',s['Test Stage']],['Dev Time (hours)',isBlank(s['Dev Time'])?'':String(s['Dev Time'])],['Business Service',s['Business Service']],['Change',change],['Assignee',s.Assignee],['Priority',s.Priority],['Labels',s.Labels],['Predecessors',s.Predecessor],['Successors',s.Successor],['Planner notes',s.Description]])};}
// Snapshot rendered main story rows so collapsed groups and column filters match
// the page. Do not send the workspace's unfiltered data collection.
function aiPlanningPageContext(){
 if(view!=='Planning')return null;
 const layout=document.querySelector('.planning-layout');
 if(!layout)return null;
 const visibleText=node=>{
  if(!node||!node.getClientRects().length)return '';
  const values=[...node.querySelectorAll('select,input:not([type="checkbox"]):not([type="radio"]),textarea')]
   .filter(el=>el.getClientRects().length).map(el=>`${el.getAttribute('aria-label')||el.title||'Value'}: ${el.value}`);
  return [node.innerText.trim(),...values].filter(Boolean).join('\n');
 };
 const selectedVisible=[...layout.querySelectorAll('tr.story-row')].some(row=>row.dataset.key===selected&&row.getClientRects().length);
 const selectedDetails=selectedVisible?aiPlannerContext()?.text||'':'';
 // Bug mode has a different row/schema; keep its existing visible-page context.
 if(typeof bugModeActive==='function'&&bugModeActive())return {
  text:window.PIPlannerAI.contextText([['Page','Planning · Bugs'],['Team',team],['Basket',basket],['Search',query],['Scope','Current rendered bug page only; missing or shortened details are unknown.'],['Visible planning information',visibleText(layout)]]),
  label:`${team} · Basket ${basket} · Bugs`,scopeKey:`planning:${team}:${basket}:bugs`
 };
 const visibleKeys=new Set([...layout.querySelectorAll('tr.story-row')].filter(row=>row.getClientRects().length).map(row=>row.dataset.key));
 const snapshot={stories:data.stories.filter(s=>visibleKeys.has(key(s))).map(s=>({
  key:key(s),summary:String(s.Summary||''),stage:String(workloadStage(s)||''),
  hours:estimateHours(s,workloadFields().time),
  status:String(s.Status||''),assignee:String(s.Assignee||''),change:String(s.Change||''),service:String(s['Business Service']||''),
  predecessors:Array.isArray(s.Predecessor)?s.Predecessor.join(', '):String(s.Predecessor||''),
  successors:Array.isArray(s.Successor)?s.Successor.join(', '):String(s.Successor||''),cancelled:isCancelledStory(s),
  technology:team==='Framework'?storyTechnology(s):''
 }))};
 snapshot.workload=workloadFields();
 snapshot.stageOrder=stages();
 snapshot.capacities=sidebarStages().flatMap(stage=>(team==='Framework'?['java','dotnet']:['']).map(tech=>{
  const members=teamStories().filter(s=>!isCancelledStory(s)&&workloadStage(s)===stage&&(!tech||storyTechnology(s)===tech));
  const entry=capacityEntry(stage,team,tech||technology);
  return {stage,technology:tech,plannedHours:workloadHours(members),missingEstimates:workloadMissing(members),
   capacityHours:team==='Framework'?(entry?.hours??null):entry?.status==='unknown'?null:capacityHours(stage,team,technology)};
 }));
 const text=window.PIPlannerAI.contextText([
  ['Page','Planning'],['Team',team],['Basket',basket],['Search',query],['Group by',group],
  ['Scope','Current rendered main story rows only, including rows outside the scroll viewport. Collapsed and filtered-out rows are excluded. Dependency keys are included; linked records outside these main rows have no details. Capacity totals may cover a wider scope than filtered stories. Missing or shortened details are unknown.'],
  ['Selected story',selectedDetails.slice(0,4000)+(selectedDetails.length>4000?'\n[… selected story shortened for the AI]':'')],
  ['Sprint capacity', [...layout.querySelectorAll('.capacity-sidebar,.capacity')].map(visibleText).filter(Boolean).join('\n')],
  ['Visible planning information',`${snapshot.stories.length} stories available through read-only planning lookups. Story records include current local edits.`]
 ]);
 return {text,snapshot,label:`${team} · Basket ${basket} · Planning`,scopeKey:`planning:${team}:${basket}`};
}
function openAskAI(){const planning=view==='Planning';window.PIPlannerAI?.open({
 context:planning?aiPlanningPageContext():null,contextProvider:planning?aiPlanningPageContext:null,docked:planning,
 opener:$('#ai-open'),suggestions:planning?['Summarize the visible plan and its main risks','Which sprints look overloaded, and why?','What dependencies could block these stories?','Draft a status update for this team and basket']:['How should I split a large story across sprints?']});}
// Description edits inside its own cell, like the other story fields (field-edits.js): no popup and no buttons.
// Enter or clicking away saves, Shift+Enter adds a line, Escape cancels.
let descriptionEditor=null;
function closeDescriptionEditor(){const open=descriptionEditor;descriptionEditor=null;if(!open)return;open.cell.classList.remove('cell-editing');open.el.remove();}
function editDescription(issueKey,button){
 const story=data.stories.find(s=>key(s)===issueKey),cell=button?.closest('td');if(!story||!cell)return;
 if(descriptionEditor?.cell===cell&&descriptionEditor.el.isConnected){descriptionEditor.el.querySelector('textarea').focus({preventScroll:true});return;}
 if(descriptionEditor?.busy)return;
 descriptionEditor?.commit();if(descriptionEditor)return;
 const el=document.createElement('div');
 el.className='cell-editor';el.setAttribute('role','group');el.setAttribute('aria-label','Edit description for '+issueKey);el.setAttribute('data-no-highlight','');
 el.innerHTML='<textarea class="cell-editor-input" aria-label="Description" rows="1" dir="auto" maxlength="20000" placeholder="Notes for this story"></textarea><p class="cell-editor-error" role="alert"></p>';
 const input=el.querySelector('textarea'),error=el.querySelector('.cell-editor-error'),initial=story.Description||'';
 const grow=()=>{input.style.height='auto';input.style.height=(input.scrollHeight+2)+'px';};
 const epoch=workspaceEpoch;
 const state={cell,el,busy:false,commit:()=>commit()};
 el.dataset.exportValue=initial;
 input.value=initial;
 cell.classList.add('cell-editing');cell.append(el);descriptionEditor=state;grow();
 input.focus({preventScroll:true});input.setSelectionRange(input.value.length,input.value.length);
 const cancel=()=>{if(state.busy)return;closeDescriptionEditor();if(button.isConnected)button.focus({preventScroll:true});};
 async function commit(){
   if(state.busy||descriptionEditor!==state||workspaceEpoch!==epoch||!el.isConnected)return;
  if(input.value===initial){closeDescriptionEditor();return;}
  state.busy=true;el.setAttribute('aria-busy','true');error.textContent='';input.readOnly=true;
  try{
   await api('/api/description',{key:issueKey,description:input.value});
    if(workspaceEpoch!==epoch)return;
    if(descriptionEditor===state)closeDescriptionEditor();
    await refresh();
    if(workspaceEpoch===epoch){message('Description saved for '+issueKey+'.');restoreStoryFocus({key:issueKey,column:'description',index:0});}
  }catch(x){
   if(descriptionEditor!==state)return;
   error.textContent=x.message;input.readOnly=false;el.removeAttribute('aria-busy');state.busy=false;input.focus({preventScroll:true});
  }
 }
 input.addEventListener('input',()=>{error.textContent='';grow();});
 el.addEventListener('click',e=>e.stopPropagation());
 el.addEventListener('keydown',e=>{e.stopPropagation();if(e.key==='Escape'){e.preventDefault();cancel();}else if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();commit();}});
 el.addEventListener('focusout',e=>{if(el.contains(e.relatedTarget))return;setTimeout(()=>{if(descriptionEditor===state&&!el.contains(document.activeElement)&&!error.textContent)commit();},0);});
}
// Typed searches wait for a short pause in typing before redrawing the planner.
const SEARCH_TYPING_PAUSE_MS=180;let searchRedraw=0;
// Disclosures change hierarchy visibility only. Keep capacity and the
// toolbar mounted; use the same row renderer and reconciliation as a full redraw.
function renderPlanningHierarchy(){
 const main=document.querySelector('.planning-main'),table=planningRowTable(main);
 if(window.PIPlannerFullRedraw||view!=='Planning'||!table||bugModeActive())return render();
 window.PIPlannerUI?.closeMenu();
 const body=document.createElement('tbody');
 body.innerHTML=planningTableRows(filteredPlanningStories());
 const panel=table.closest('.story-panel');if(panel)panel.dataset.rowOffset=String(group==='Stories'?planningPages.start:0);
 if(!reconcilePlanningRows(table.tBodies[0],body)){
  for(const row of body.rows)row[PLANNING_ROW_SOURCE]=row.outerHTML;
  table.tBodies[0].replaceChildren(...body.childNodes);
 }
 finishPlanningRows(table);
}
// Bindings and enhancers for rows that were just drawn into the Planning table.
function finishPlanningRows(table){
 bindPlanningStoryRows(table);bindDependencies(table);
 bindStoryIndicators(table);
 window.PIPlannerDemo?.enhance();
 if(stageSaving||batchApplying)table.querySelectorAll('.stage').forEach(control=>control.disabled=true);
 window.PIPlannerUI?.enhanceStages();
 window.PIPlannerHierarchyColumns?.sync();
 window.PIPlannerCounts?.sync({immediate:true});
 window.PIPlannerSearchHighlight?.apply();
 window.PIPlannerPolish?.refresh();
}
// Selecting a story changes only the rows that show the selection: the old and new selected story
// and their direct predecessors and successors (relationship). Redraw just those rows instead of the
// whole page; anything unexpected falls back to the table redraw, which matches a full redraw.
function selectPlanningStory(next){
 const previous=selected;selected=next;
 const main=document.querySelector('.planning-main'),table=planningRowTable(main);
 if(window.PIPlannerFullRedraw||view!=='Planning'||!table||bugModeActive())return render();
 const body=table.tBodies[0],rows=[...body.rows];
 if(rows.some(row=>!row[PLANNING_ROW_SOURCE]))return renderPlanningHierarchy();
 const byKey=new Map(data.stories.map(s=>[key(s),s]));
 const drawn=[...new Set(rows.filter(row=>row.matches('tr.story-row[data-key]')).map(row=>row.dataset.key))].map(k=>byKey.get(k)).filter(Boolean);
 const draw=(story,at)=>{selected=at;const holder=document.createElement('tbody');holder.innerHTML=planningStoryRow(story);return [...holder.rows];};
 const marks=at=>{selected=at;return new Map(drawn.map(s=>[key(s),relationship(s)]));};
 const before=marks(previous),after=marks(next);selected=next;
 const changes=[];
 for(const story of drawn){
  const k=key(story);
  if(before.get(k)===after.get(k)&&k!==previous&&k!==next)continue;
  const old=draw(story,previous),fresh=draw(story,next);selected=next;
  if(old.length!==1||fresh.length!==1)return renderPlanningHierarchy();
  const oldSource=old[0].outerHTML,newSource=fresh[0].outerHTML;
  if(oldSource===newSource)continue;
  const matches=rows.filter(row=>row[PLANNING_ROW_SOURCE]===oldSource);
  if(!matches.length)return renderPlanningHierarchy();
  matches.forEach((row,i)=>changes.push([row,i?fresh[0].cloneNode(true):fresh[0],newSource]));
 }
 if(!changes.length)return;
 window.PIPlannerUI?.closeMenu();
 for(const [row,replacement,source] of changes){replacement[PLANNING_ROW_SOURCE]=source;row.replaceWith(replacement);}
 finishPlanningRows(table);
}
function bindPlanningStoryRows(host=document){
 host.querySelectorAll('[data-description-key]').forEach(button=>button.onclick=event=>{
  event.stopPropagation();editDescription(button.dataset.descriptionKey,button);
 });
 host.querySelectorAll('[data-collapse]').forEach(button=>button.onclick=()=>{
  const redraw=()=>{
   const id=button.dataset.collapse;
   collapsed.has(id)?collapsed.delete(id):collapsed.add(id);
   renderPlanningHierarchy();
  };
  if(PIPlannerStoryHierarchy.transition)return PIPlannerStoryHierarchy.transition(button,redraw);
  redraw();
 });
 host.querySelectorAll('.story-row[data-key],.select-story[data-key]').forEach(button=>button.onclick=event=>{
  if(event.target.closest('select,a,[data-dependency-toggle]'))return;
  event.stopPropagation();
  const openStage=!!event.target.closest('.stage-readonly');
  if(selected!==button.dataset.key)selectPlanningStory(button.dataset.key);
  if(openStage)document.querySelector('tr.story-row[data-key="'+CSS.escape(selected)+'"] .sp-stage-trigger')?.click();
 });
 // Keyboard: Enter or Space on another story's Dev Stage does what a click does (select it, open its stage menu).
 host.querySelectorAll('.story-row[data-key] .stage-readonly[tabindex]').forEach(control=>control.onkeydown=event=>{
  if(event.key!=='Enter'&&event.key!==' ')return;
  event.preventDefault();event.stopPropagation();control.click();
 });
 host.querySelectorAll('.stage').forEach(control=>{
  control.onclick=event=>event.stopPropagation();
  control.onchange=async()=>{const story=current();if(story)await saveDevelopmentStage(story,control.value);};
 });
}
function bind(){
window.PIPlannerThemes?.mount();
window.PIPlannerLayout?.mount();
bindStoryIndicators();
document.querySelectorAll('[data-settings-section]').forEach(b=>b.onclick=()=>{if(settingsSection===b.dataset.settingsSection)return;settingsSection=b.dataset.settingsSection;render();$('#settings-pane')?.focus({preventScroll:true});});
{const nav=$('.settings-nav'),on=nav?.querySelector('.active');if(on&&nav.scrollWidth>nav.clientWidth)nav.scrollLeft=on.offsetLeft-nav.offsetLeft-8;}
document.querySelectorAll('[data-clear-story-indicator]').forEach(b=>b.onclick=()=>{storyIndicatorFilter='all';render()});
document.querySelectorAll('details.tb-filters').forEach(d=>d.ontoggle=()=>{storyFiltersOpen=d.open});
document.querySelectorAll('[data-story-skill]').forEach(b=>b.onclick=()=>{if(frameworkSkillFilter===b.dataset.storySkill)return;frameworkSkillFilter=b.dataset.storySkill;render()});
$('#sort-backlog-rank')?.addEventListener('click',()=>{backlogRankSort=!backlogRankSort;render()});

bindResources();bindPeople();document.querySelectorAll('.technology-select').forEach(el=>el.onchange=()=>{technology=el.value;render()});bindJira();bindDependencies();bindStageSync();document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>{if(view===b.dataset.view)return;const focused=document.activeElement===b;view=b.dataset.view;restoreView='';render();if(focused)$('#nav button.active')?.focus({preventScroll:true});});document.querySelectorAll('button[data-team],button[data-open-team]').forEach(b=>b.onclick=()=>{const t=b.dataset.team??b.dataset.openTeam;if(window.PIPlannerTeamPicker){view='Planning';window.PIPlannerTeamPicker.choose(t,false);render();}else{team=t;planningTeams=[];jiraPreview=null;selected=teamStories()[0]?.['Issue Key']||'';change=null;view='Planning';render();}});document.querySelectorAll('[data-change]').forEach(b=>b.onclick=()=>{change=b.dataset.change==='__all__'?null:b.dataset.change;render()});document.querySelectorAll('[data-group]').forEach(b=>b.onclick=()=>{if(group===b.dataset.group)return;group=b.dataset.group;collapsed.clear();render()});bindPlanningStoryRows();document.querySelectorAll('[data-edit-cap]').forEach(button=>button.onclick=editCap);$('#template')?.addEventListener('click',()=>download(true));$('#export')?.addEventListener('click',()=>download(false));}
function modal(title,html,save,label='Save'){ $('#modal-title').textContent=title;$('#modal-body').innerHTML=html;$('#form-error').textContent='';$('#submit').textContent=label;$('#form').onsubmit=async e=>{e.preventDefault();$('#submit').disabled=true;try{await save(new FormData($('#form')));$('#modal').close();await refresh()}catch(x){$('#form-error').textContent=x.message}finally{$('#submit').disabled=false}};$('#modal').showModal();window.PIPlannerUI?.enhanceStages();}
function editCap(){openSettings('resources');}
$('#add').onclick=()=>modal('Add story',`<div class="form-grid">${['Issue Key','Summary','Business Service','Change','Labels'].map(f=>`<label>${f}<input name="${f}" ${f==='Issue Key'?'required':''} placeholder="${f==='Issue Key'?'DEV-101':f==='Change'?'CHG-1001':''}" value="${f==='Change'?esc(change):''}"></label>`).join('')}<label>Team<select name="Team">${availableTeams().map(t=>`<option ${t===team?'selected':''}>${t}</option>`).join('')}</select></label><label>Dev Time (hours)<input name="Dev Time" type="number" min="0" max="1000000" step="any"></label><label>Dev Stage<select name="Dev Stage">${stageOptions('')}</select></label><label>Status<select name="Status"><option value=""></option><option>Open</option><option>Ready to Implement</option><option>In Progress</option><option>Closed</option></select></label></div>`,async f=>{let d=Object.fromEntries(f);d.Basket=basket;await api('/api/story',d);selected=d['Issue Key'];revealPlanningPage(selected);team=d.Team;change=null;view='Planning';message('Story added.')},'Add story');
const fields=['Issue Key','Summary','Business Service','Dev Time','Dev Stage','Status','Team','Change','Predecessor','Successor','Labels','Description','Assignee','Assignee ID'];
function download(template){let rows=template?[Object.fromEntries(fields.map(f=>[f,({'Issue Key':'DEV-101',Summary:'Example story','Business Service':SAMPLE_SERVICE(),'Dev Time':24,'Dev Stage':`${basket}-01`,Status:'Open',Team:team,Change:'CHG-1001'})[f]||'']))]:data.stories;let csv=[fields,...rows.map(s=>fields.map(f=>s[f]))].map(r=>r.map(x=>'"'+String(x??'').replace(/^[=+@-]/,"'$&").replace(/"/g,'""')+'"').join(',')).join('\r\n');let a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8'}));a.download=template?'jira-import-template.csv':'pi-planner-export.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
async function initializePlanner(){
 const overlay=$('#planner-startup'),status=$('#planner-startup-status'),retry=$('#planner-startup-retry'),epoch=workspaceEpoch;
 plannerStarting=true;document.documentElement.classList.add('planner-starting');overlay.hidden=false;overlay.dataset.state='loading';retry.hidden=true;
 status.textContent='Loading your complete workspace…';
 const startup=window.PIPlannerStartup;startup?.begin(team,basket);startup?.step(1,'Checking your Jira connection…');
 try{
  const info=await api('/api/jira/status',{});
  const entry=window.PIPlannerWorkspaceEntry?.take(team,basket);
  startup?.step(2,'Loading your basket list…');
  if(info.connected){
   if(entry)jiraBaskets=entry.baskets;
   else if(info.access&&!info.access.permissions.includes('refresh'))jiraBaskets=[];
   else{const choices=await api('/api/jira/baskets',{});jiraBaskets=choices.baskets;jiraBasketNote=choices.warning||'';}
  }
  restoreJira(info);
  startup?.step(3,'Loading stories, dependencies and capacity…');
  const [,access]=await Promise.all([refresh(),api('/api/access')]);
  if(!Array.isArray(access?.permissions))throw Error('Access settings did not finish loading. Please retry.');
  if(epoch!==workspaceEpoch)throw Error('Your signed-in account changed. Reload before continuing.');
  window.PIPlannerAccess?.load(access);
  startup?.step(4,'Laying out your board…');
  plannerStarting=false;render();window.PIPlannerHierarchyColumns?.sync();window.PIPlannerAccess?.sync();
  await document.fonts?.ready;
  // Background tabs pause animation frames; data readiness must not wait for focus.
  await new Promise(resolve=>{let finished=false;const done=()=>{if(finished)return;finished=true;clearTimeout(timer);resolve();};const timer=setTimeout(done,100);requestAnimationFrame(()=>requestAnimationFrame(done));});
  if(epoch!==workspaceEpoch)throw Error('Your signed-in account changed. Reload before continuing.');
  overlay.dataset.state='ready';status.textContent='Your workspace is ready.';startup?.done('Your workspace is ready.');
  document.documentElement.classList.remove('planner-starting');overlay.hidden=true;
  return true;
 }catch(error){
  plannerStarting=true;document.documentElement.classList.add('planner-starting');overlay.dataset.state='error';
  status.textContent='Your workspace is not ready. '+error.message;retry.hidden=false;startup?.fail();
  retry.onclick=()=>{window.PIPlannerReady=initializePlanner();};
  return false;
 }
}
$('#close').onclick=$('#cancel').onclick=()=>$('#modal').close();$('#team').onchange=e=>{team=e.target.value;planningTeams=[];jiraPreview=null;selected=teamStories()[0]?.['Issue Key']||'';change=null;render()};$('#basket').onchange=e=>chooseBasket(e.target.value);$('#search').oninput=e=>{query=e.target.value;clearTimeout(searchRedraw);if(view==='PI Plan'){window.PIPlannerPIPlan?.search?.();return;}const draw=()=>{searchRedraw=0;view='Planning';render()};if(e.isTrusted&&query&&view==='Planning')searchRedraw=setTimeout(draw,SEARCH_TYPING_PAUSE_MS);else draw()};window.PIPlannerReady=new Promise(resolve=>{const start=()=>initializePlanner().then(resolve);if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();});

api('/api/version').then(release=>{document.title=window.PIPlannerDemo?'PI Planner · Sandbox mode':`PI Planner v${release.version} · Port ${release.port}`;}).catch(()=>{});
window.addEventListener('piplanner:access',()=>render());
$('#ai-open')?.addEventListener('click',openAskAI);
window.addEventListener('piplanner:ai',()=>{const small=document.querySelector('[data-settings-section="ai"] small');if(small)small.textContent=window.PIPlannerAISettings?.statusLabel()||'';});

// Shared server: when anyone refreshes a selected team and basket, reload the saved workspace.
// It asks the server's database only (/api/teams), never Jira, once a minute while the page is visible and idle.
const SAVED_DATA_CHECK_MS=60000;
async function checkOthersRefresh(){
 if(plannerStarting)return;
 const keys=selectedPlanningTeams().map(t=>t+'|'+basket),busy=typeof jiraBusy!=='undefined'&&jiraBusy;
 const editing=document.querySelector('dialog[open]')||document.activeElement?.matches?.('input,select,textarea,[contenteditable="true"]');
 if(document.hidden||busy||editing||typeof data==='undefined'||!data||!keys.length||!basket)return;
 try{
  const saved=await api('/api/teams');
  if(keys.some(k=>saved?.refreshed?.[k]&&saved.refreshed[k]!==data.jiraRefreshed?.[k]))await refresh();
 }catch{}
}
setInterval(checkOthersRefresh,SAVED_DATA_CHECK_MS);
