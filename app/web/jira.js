let jiraInfo=null,jiraDraft=null,jiraPreview=null,jiraBusy=false,jiraBaskets=null,jiraBasketNote='',jiraBasketsLoading=false;
const jiraConfiguredBaseUrl=()=>((typeof window==='object'&&window.PIPlannerConfig?.jiraBaseUrl)||'https://jira.example.com').replace(/\/+$/,'');
const jiraDefaultBasket=()=>String((typeof window==='object'&&window.PIPlannerConfig?.defaultBasket)||'2603');
const jiraDefaultBasketLabel=()=>String((typeof window==='object'&&window.PIPlannerConfig?.defaultBasketLabel)||`${jiraDefaultBasket()} (ASSET-1001)`);
const jiraDefaultJql=`Basket = ${JSON.stringify(jiraDefaultBasketLabel())}`;
function jiraConnectionSettings(){return settingsHead('Jira connection','Sign in with your Jira username and password to load real Stories and to send planned stages back to Jira.')+`<div class="settings-status${jiraInfo?' is-on':''}"><i class="settings-dot${jiraInfo?' on':''}" aria-hidden="true"></i><div><strong>${jiraInfo?`Connected as ${esc(jiraInfo.displayName)}`:'Not connected'}</strong><small>${esc(jiraConfiguredBaseUrl())}</small></div><div class="settings-status-actions"><button id="jira-connect"${jiraInfo?'':' class="primary"'}>${jiraInfo?'Reconnect':'Test connection / Sign in'}</button>${jiraInfo?'<button id="jira-disconnect">Disconnect</button>':''}</div></div>`+settingsGroup('How the connection works','',`<ul class="settings-notes"><li>The current Jira connection stays in memory until you disconnect or the server stops. The local Windows sign-in page can remember credentials on this PC.</li><li>Imports and refreshes only read Jira.</li><li>Apply changes to Jira, in Planning, sends pending Analysis, Dev and Test updates after you finish planning.</li></ul>${jiraInfo?'<p><button type="button" data-settings-section="import">Review Jira import</button></p>':''}`);}
function jiraImportSettings(){const head=settingsHead('Jira import','Choose which Jira fields fill each Story column, which Stories to load, and how Jira links become dependencies.');return jiraInfo?head+jiraMapping():head+'<div class="settings-empty"><p>Connect to Jira to map fields and preview Stories.</p><button class="primary" id="jira-connect">Connect Jira</button></div>';}
function jiraMapping(){let d=jiraDraft;return settingsGroup('Story fields','Choose the Jira field for each column, or leave it blank. Changes are found through the Parent field. Dev Time, when present, must be in hours.',`<div class="form-grid">${['Parent','Related Teams','Basket','Business Service','Dev Time','Dev Stage','UI UX Requirement','UI UX Time','Analysis Level','Root Cause Description','Analysis Time','UX Stage'].map(name=>`<label>${name}<select data-jira-field="${name}" ${jiraBusy?'disabled':''}><option value="">Leave blank / not mapped</option>${jiraInfo.fields.filter(f=>name==='Parent'||f.id!=='__parent_links__').map(f=>`<option value="${esc(f.id)}" ${d.mapping[name]===f.id?'selected':''}>${esc(f.name)} (${esc(f.id)})</option>`).join('')}</select></label>`).join('')}</div>`)+settingsGroup('Story filter (JQL)','Used by Preview below. Refresh Jira uses the Team and Basket in the header instead. Only Story issues are fetched; remove any ORDER BY clause.',`<textarea id="jira-jql" rows="4" aria-label="Story filter (JQL)" dir="ltr" spellcheck="false" ${jiraBusy?'disabled':''}>${esc(d.jql)}</textarea>`)+settingsGroup('Dependency links','For each link type, choose what the linked issue is to the current Story. The inward direction is reversed automatically. Parent-Child links make the hierarchy and are not dependencies; other unknown types stay neutral.',`<div class="form-grid">${jiraInfo.linkTypes.filter(t=>t.id!=='10600'&&t.name.toLowerCase()!=='parent-child').map(t=>`<label>${esc(t.name)}<small>Outward: ${esc(t.outward)} · Inward: ${esc(t.inward)}</small><select data-jira-link="${esc(t.id)}" ${jiraBusy?'disabled':''}>${[['RELATES','Related (neutral)'],['SUCCESSOR','Linked issue is a successor'],['PREDECESSOR','Linked issue is a predecessor'],['SAME_STAGE','Finish in the same stage (Has to be finished by)'],['IGNORE','Ignore this link type']].map(([v,label])=>`<option value="${v}" ${d.linkRules[t.id]===v?'selected':''}>${label}</option>`).join('')}</select></label>`).join('')}</div>`)+settingsGroup('Preview and import','Preview checks every Story before anything is saved. Nothing changes until you import.',`<div class="jira-actions"><button class="primary" id="jira-preview" ${jiraBusy?'disabled':''}>${jiraBusy?'Loading Jira…':'Preview Jira Stories'}</button></div><div id="jira-result">${jiraPreview?jiraPreviewHtml():''}</div>`,true);}
function jiraPreviewHtml(){let p=jiraPreview;return `<div class="jira-preview"><h3>${p.matched} matched · ${p.count} valid · ${p.errorCount} errors</h3>${p.missingEstimates?`<p>${p.missingEstimates} Stories have no Dev Time; those cells will stay blank.</p>`:''}<p>${p.dependencyCount||0} linked dependency records fetched outside the main filter.</p>${p.dependencyWarnings?.length?`<details><summary>Dependency notices (${p.dependencyWarnings.length})</summary><ul>${p.dependencyWarnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></details>`:''}<p>${p.departureCount||0} stories will leave active planning after verified basket changes.</p><p>${p.changes} Changes · Baskets: ${esc(p.baskets.join(', ')||'None')}</p>${p.errorCount?`<p class="error">Nothing will be imported until these errors are resolved.</p><ul>${p.errors.map(e=>`<li><strong>${jiraLink(e.key)}</strong>: ${esc(e.error)}</li>`).join('')}</ul>${p.errorCount>p.errors.length?'<p>Only the first 100 errors are displayed.</p>':''}`:''}<div class="table-scroll"><table><thead><tr><th>Story</th><th>Parent / Change</th><th>Team</th><th>Basket</th><th>Dev Time</th><th>Dev Stage</th></tr></thead><tbody>${p.sample.map(s=>`<tr><td>${jiraLink(s['Issue Key'])}</td><td>${changeLink(s.Change,s['Change Summary'])}</td><td>${esc(s.Team)}</td><td>${esc(s.Basket)}</td><td>${hours(s['Dev Time'])}</td><td>${esc(s['Dev Stage'])}</td></tr>`).join('')}</tbody></table></div><p class="muted">Showing up to 15 sample rows. Import merges all valid rows by issue key and preserves local sprint edits. Stories with confirmed basket changes will leave active planning; descriptions and prior drafts are retained. Preview expires in 10 minutes.</p><button class="primary" id="jira-commit" ${jiraBusy||p.errorCount?'disabled':''}>Import ${p.count} Stories</button></div>`;}
function jiraLogin(returnView='Settings'){if(typeof returnView!=='string')returnView='Settings';modal('Connect to Jira',`<p>Jira: ${esc(jiraConfiguredBaseUrl())}</p><div class="form-grid"><label>Username<input name="username" autocomplete="username" placeholder="Enter your Jira username" required></label><label>Password<input name="password" type="password" autocomplete="off" required></label></div><p class="muted">The password is used only for this in-memory connection. Disconnect or stop the server to clear it. Jira must allow username/password API authentication.</p>`,async f=>{try{jiraInfo=null;jiraPreview=null;let info=await api('/api/jira/connect',{username:f.get('username'),password:f.get('password')});jiraInfo=info;jiraBaskets=null;renderBasketOptions();jiraWriteMapping={...info.writeMapping,...info.writeConfig};let config=info.config||{};jiraDraft={mapping:{...info.mapping,...config.mapping},linkRules:Object.fromEntries(info.linkTypes.map(t=>[t.id,config.linkRules?.[t.id]||(jiraDefaultRule(t))])),jql:config.jql||jiraDefaultJql};jiraPreview=null;view=returnView;if(view==='Settings')settingsSection='import';message('Jira connection successful. Review the field and dependency mappings, then preview your Stories.')}finally{const password=$('#form input[name="password"]');if(password)password.value=''}},'Test connection');}
// The Basket dropdown next to Team in the header chooses the basket for the whole planner; Refresh
// Jira loads Stories, resources and bugs for the selected teams. With Jira connected the list is
// read from Jira with each basket's full value, e.g. 2603 (ASSET-1001), so nobody types a CMDB key.
function jiraBasketLabel(jql){return (/^\s*Basket\s*=\s*"([^"]+)"\s*$/.exec(jql||'')||[])[1]||'';}
function jiraDraftBasket(){return jiraBasketLabel(jiraDraft?.jql).match(/^\d+/)?.[0]||basket;}
function basketLabelOf(b){return (jiraBaskets||[]).find(x=>x.basket===b)?.label||'';}
function basketChoices(){const known=new Map((jiraBaskets||[]).map(b=>[b.basket,b.label]));[basket,jiraDefaultBasket(),...(data.stories||[]).map(storyBasket),...Object.keys(data.resources||{})].forEach(b=>{if(/^\d+$/.test(b||'')&&!known.has(b))known.set(b,'');});return [...known].map(([basket,label])=>({basket,label})).sort((a,b)=>b.basket-a.basket);}
function renderBasketOptions(){if(jiraInfo&&jiraBaskets===null)loadJiraBaskets();const select=$('#basket');if(!select)return;select.innerHTML=basketChoices().map(b=>`<option value="${esc(b.basket)}"${b.label?` title="${esc(b.label)}"`:''}>Basket ${esc(b.basket)}</option>`).join('');select.value=basket;}
async function loadJiraBaskets(){if(jiraBasketsLoading)return;jiraBasketsLoading=true;try{const result=await api('/api/jira/baskets',{});jiraBaskets=result.baskets;jiraBasketNote=result.warning||'';if(jiraBasketNote)message(jiraBasketNote);}catch(e){jiraBaskets=[];jiraBasketNote='Baskets could not be loaded from Jira. '+e.message;message(jiraBasketNote);}finally{jiraBasketsLoading=false;renderBasketOptions();render();}}
function chooseBasket(b){const label=basketLabelOf(b);basket=b;if(jiraDraft&&label)jiraDraft.jql='Basket = '+JSON.stringify(label);invalidateJira();change=null;selected=planningScopeStories()[0]?.['Issue Key']||'';render();}
function invalidateJira(){jiraPreview=null;if($('#jira-result'))$('#jira-result').innerHTML='';}
function bindJira(){if($('#jira-refresh')){$('#jira-refresh').disabled=jiraBusy;$('#jira-refresh').textContent=jiraBusy?'Refreshing…':'↻ Refresh Jira';$('#jira-refresh').onclick=refreshJiraPlanning;} const stamp=$('#jira-refreshed');if(stamp){stamp.textContent=jiraDataLabel();stamp.title=jiraDataTime(true);} if($('#jira-open'))$('#jira-open').onclick=()=>{openSettings('jira');if(!jiraInfo)jiraLogin()};$('#jira-connect')?.addEventListener('click',jiraLogin);$('#jira-disconnect')?.addEventListener('click',async()=>{try{await api('/api/jira/disconnect',{});jiraInfo=null;jiraDraft=null;jiraPreview=null;render();message('Disconnected from Jira.')}catch(e){message(e.message)}});document.querySelectorAll('[data-jira-field]').forEach(b=>b.onchange=()=>{jiraDraft.mapping[b.dataset.jiraField]=b.value;invalidateJira()});document.querySelectorAll('[data-jira-link]').forEach(b=>b.onchange=()=>{jiraDraft.linkRules[b.dataset.jiraLink]=b.value;invalidateJira()});$('#jira-jql')?.addEventListener('input',e=>{jiraDraft.jql=e.target.value;invalidateJira()});$('#jira-preview')?.addEventListener('click',async()=>{jiraBusy=true;jiraPreview=null;render();message('Loading Stories and their dependency graph from Jira. No local stories have been changed.');try{jiraPreview=await api('/api/jira/preview',{...jiraDraft,team,basket:jiraDraftBasket()});message(jiraPreview.message)}catch(e){message(e.message)}finally{jiraBusy=false;render()}});$('#jira-commit')?.addEventListener('click',async()=>{jiraBusy=true;let previewId=jiraPreview.previewId;render();try{let result=await api('/api/jira/import',{previewId});jiraPreview=null;if(result.baskets.length===1)basket=result.baskets[0];change=null;view='Planning';await refresh();selected=teamStories()[0]?.['Issue Key']||'';message(jiraRefreshMessage(result))}catch(e){message(e.message)}finally{jiraBusy=false;render()}});}

function restoreJira(info){
    if(!info.connected){syncJiraConnection(info);return;}
    jiraInfo=info;jiraWriteMapping={...info.writeMapping,...info.writeConfig};let config=info.config||{};
    jiraDraft={mapping:{...info.mapping,...config.mapping},linkRules:Object.fromEntries(info.linkTypes.map(t=>[t.id,config.linkRules?.[t.id]||(jiraDefaultRule(t))])),jql:config.jql||jiraDefaultJql};
    renderBasketOptions();
}

function jiraDefaultRule(t){const outward=t.outward.trim().toLowerCase();if(t.id==='10600'||t.name.toLowerCase()==='parent-child')return 'IGNORE';if(outward.includes('finished by')||String(t.inward||'').toLowerCase().includes('finished by'))return 'SAME_STAGE';if(['predecessor','depends on'].includes(outward))return 'PREDECESSOR';if(['successor','blocks'].includes(outward))return 'SUCCESSOR';return 'RELATES';}

// For multiple teams the oldest refresh marks how current the entire selection is.
function jiraDataTime(full){
 if(typeof data==='undefined')return '';
 const teams=selectedPlanningTeams(),times=teams.map(t=>Date.parse(data.jiraRefreshed?.[t+'|'+basket]));
 if(!times.length||times.some(t=>!Number.isFinite(t)))return '';
 const when=new Date(Math.min(...times));
 if(full)return (teams.length>1?'Oldest successful Jira refresh among the selected teams: ':'Last successful Jira refresh for this team and basket: ')+when.toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'});
 const time=when.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});
 return when.toDateString()===new Date().toDateString()?time:when.toLocaleDateString('en-GB',{day:'numeric',month:'short'})+' '+time;
}
function jiraDataLabel(){const time=jiraDataTime();return time?'Jira data from '+time:selectedPlanningTeams().length>1?'Jira refresh pending for one or more teams':'No Jira refresh yet for this basket';}
// Refusals where nothing was sent to Jira: the saved data on screen is still what it was.
const JIRA_NOT_SENT=['REFRESH_ALREADY_RUNNING','REFRESH_JOIN_FAILED','JIRA_BUSY','JIRA_RATE_LIMITED','JIRA_CIRCUIT_OPEN','JIRA_STOPPED'];
function jiraNotSentMessage(error){const time=jiraDataTime();return error.message+(time?' Your saved Jira data from '+time+' is still shown.':'');}

async function refreshJiraPlanning(){
 if(jiraBusy)return;
 if(!jiraInfo){jiraLogin(view);message('Connect to Jira, then click Refresh Jira.');return;}
 if(!jiraDraft){message('Configure Jira field mappings in Settings first.');return;}
 const teams=selectedPlanningTeams();
 if(!teams.length){message('Select a team before refreshing Jira.');return;}
 const epoch=workspaceEpoch;
 const scope={...jiraDraft,basket,basketLabel:basketLabelOf(basket),basketScoped:true};
 const refreshed=new Set(),notices=[];
 const addNotice=(forTeam,notice)=>notices.push(teams.length>1?forTeam+': '+notice:notice);
 jiraBusy=true;jiraPreview=null;render();message('');
 window.PIPlannerUI?.startRefresh();
 let refreshSucceeded=false;
 try{
  // Run each team's existing refresh in turn to keep Jira request load bounded.
  refreshSucceeded=true;
  for(const forTeam of teams){
   try{
    const result=await api('/api/jira/refresh',{...scope,team:forTeam});
    refreshed.add(forTeam);
    const succeeded=result.joined?!result.partial:result.resources?.success!==false;
    refreshSucceeded=refreshSucceeded&&succeeded;
    if(result.joined||!succeeded||result.reopens?.success===false){
     addNotice(forTeam,result.joined?result.message:jiraRefreshMessage(result));
    }
   }catch(e){
    refreshSucceeded=false;
    const sameScope=selectedPlanningTeams().includes(forTeam)&&scope.basket===basket;
    addNotice(forTeam,JIRA_NOT_SENT.includes(e.code)?(sameScope?jiraNotSentMessage(e):e.message):'Jira refresh failed. '+e.message);
   }
   if(epoch!==workspaceEpoch){refreshSucceeded=false;return;}
  }
  if(refreshed.size){
   change=null;await refresh();
   if(epoch!==workspaceEpoch){refreshSucceeded=false;return;}
   const bugTeams=selectedPlanningTeams().filter(t=>refreshed.has(t));
   if(basket===scope.basket&&bugTeams.length&&typeof loadBugs==='function')loadBugs(true,!notices.length,bugTeams);
  }
  message(notices.join(' '));
 }catch(e){refreshSucceeded=false;message([...notices,'Could not reload the workspace. '+e.message].join(' '));}finally{jiraBusy=false;render();window.PIPlannerUI?.finishRefresh(refreshSucceeded);}
}

// Every Jira-facing API surface reports the same backend connection state.
function syncJiraConnection(result){
 if((typeof window==='object'&&window.PIPlannerConfig?.sandboxOnly!==false)||/[?&](sandbox|demo)=1/.test(location.search))return;
 if(result.connected===true&&result.username){
  const previous=(jiraInfo?.username||(typeof workspaceAccount!=='undefined'?workspaceAccount:'')||'').trim().toLowerCase();
  if(previous&&previous!==result.username.trim().toLowerCase()){if(typeof clearPrivateWorkspace==='function')clearPrivateWorkspace();jiraInfo=null;location.reload();}
  return;
 }
 if(result.code!=='JIRA_AUTH_REQUIRED'&&result.connected!==false)return;
 const changed=!!jiraInfo;
 if(typeof clearPrivateWorkspace==='function')clearPrivateWorkspace();
 jiraInfo=null;jiraPreview=null;jiraDraft=null;
 location.assign('/login.html');
 if(changed)render();
}
function jiraRefreshMessage(result){
 // Reopen counts are optional: the refresh succeeds without them, and the story tags stay hidden.
 const reopens=result.reopens?.success===false?' '+result.reopens.warnings.join(' '):'';
 if(result.resources?.success===false){
  const retained=result.resources.using_previous_snapshot?'The previous resource data was retained.':'No valid resource snapshot is available for this scope.';
  return 'Jira data refreshed successfully. Resource refresh failed. '+retained+' '+(result.resources.error||'Please retry resource refresh.')+reopens;
 }
 return 'Jira refresh successful.'+reopens;
}
window.PIPlannerJira={syncConnection:syncJiraConnection,get username(){return jiraInfo?.username||'';}};
let jiraStatusBusy=false;
async function syncJiraStatus(){
 if(typeof plannerStarting!=='undefined'&&plannerStarting)return;
 if(jiraStatusBusy||jiraBusy||document.visibilityState==='hidden')return;
 jiraStatusBusy=true;
 try{const info=await api('/api/jira/status',{});if(info.connected&&!jiraInfo){restoreJira(info);await refresh();}else syncJiraConnection(info);}
 catch(error){if(error.code==='BACKEND_UNAVAILABLE')syncJiraConnection({connected:false});}
 finally{jiraStatusBusy=false;}
}
window.addEventListener?.('focus',syncJiraStatus);
window.addEventListener?.('pageshow',syncJiraStatus);
window.setInterval?.(syncJiraStatus,60000);
