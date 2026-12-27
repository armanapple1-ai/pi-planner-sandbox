(()=>{
 const q=s=>document.querySelector(s);let info,basketOptions=[],busy=false;
 const cfg=()=>window.PIPlannerConfig||{};
 const JIRA_BASE=()=>(cfg().jiraBaseUrl||'https://jira.example.com').replace(/\/+$/,'');
 const DEFAULT_BASKET=()=>String(cfg().defaultBasket||'2603');
 const TEAM_PREFIX=()=>cfg().teamPrefix??'team-';
 const isSandbox=()=>cfg().sandboxOnly!==false||/[?&](sandbox|demo)=1/.test(location.search);
 async function api(path,body){const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok||d.success===false)throw Error(d.error||d.message||'Could not load Jira data.');return d}
 function step(id,state){q('#'+id).dataset.state=state}
 const escHtml=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
 // Known Jira data problems, each with the fix the user has to make in Jira.
 const ADVICE=[
  [/Dev Stage .*different Basket/i,'Dev Stage from another basket','In Jira, set the Dev Stage to a sprint of the story’s own basket, or clear it. Then load the team again.'],
  [/Related Teams/i,'Related Teams needs attention','In Jira, check the Related Teams field on these stories so it names this team clearly.'],
  [/Basket must/i,'Basket value not recognised','The Basket field must hold a basket number. Check the value in Jira, or the Basket field mapping in Settings.'],
  [/Dev Time/i,'Dev Time is not a number','In Jira, enter Dev Time as a number of hours.'],
  [/multiple values/i,'A field has several values','Each planning field must hold one value. Remove the extra values in Jira.']
 ];
 function hideAlert(){const box=q('#team-alert');box.hidden=true;box.replaceChildren();}
 function showAlert(error){
  const box=q('#team-alert');
  if(!error.items){box.innerHTML='<div class="team-alert-head"><strong>Couldn’t load this team</strong><span>'+escHtml(error.message)+'</span></div><div class="team-alert-actions"><button type="button" id="retry-load">Try again</button></div>';box.hidden=false;q('#retry-load').onclick=()=>q('#team-form').requestSubmit();return;}
  const groups=new Map();
  error.items.forEach(item=>{const rule=ADVICE.find(([re])=>re.test(item.error));const k=rule?rule[1]:item.error;if(!groups.has(k))groups.set(k,{fix:rule?.[2]||'',items:[]});groups.get(k).items.push(item);});
  const link=k=>'<a href="'+JIRA_BASE()+'/browse/'+encodeURIComponent(k)+'" target="_blank" rel="noopener noreferrer">'+escHtml(k)+'</a>';
  box.innerHTML='<div class="team-alert-head"><strong>'+error.total+' '+(error.total===1?'story is':'stories are')+' blocking this team from loading</strong><span>Fix '+(error.total===1?'it':'them')+' in Jira, then load again. Nothing was imported.</span></div>'
   +[...groups].map(([title,g])=>'<section><h3>'+escHtml(title)+' <small>'+g.items.length+'</small></h3>'+(g.fix?'<p>'+escHtml(g.fix)+'</p>':'')+'<ul>'+g.items.slice(0,8).map(i=>'<li>'+link(i.key)+'<span>'+escHtml(i.error)+'</span></li>').join('')+(g.items.length>8?'<li class="more">and '+(g.items.length-8)+' more</li>':'')+'</ul></section>').join('')
   +(error.total>error.items.length?'<p class="more">Only the first '+error.items.length+' are listed.</p>':'')
   +'<div class="team-alert-actions"><button type="button" id="retry-load">Try again</button></div>';
  box.hidden=false;
  q('#retry-load').onclick=()=>q('#team-form').requestSubmit();
  box.scrollIntoView({block:'nearest',behavior:'smooth'});
 }
 // Baskets are read from Jira with their full Basket value, e.g. 2603 (ASSET-1001), so nobody types a CMDB key.
 // The default basket is chosen first, else the last basket loaded (the saved Story filter), else the newest.
 async function loadBaskets(){const select=q('#planning-basket'),note=q('#basket-note'),saved=(/^\s*Basket\s*=\s*"([^"]+)"\s*$/.exec(info.config?.jql||'')||[])[1]||'';let baskets=[];
  try{const result=await api('/api/jira/baskets',{});baskets=result.baskets;note.textContent=result.warning||'';}
  catch(e){if(/expired|sign in|authentication|disconnected/i.test(e.message))throw e;note.textContent='Baskets could not be loaded from Jira. '+e.message;}
  if(saved&&!baskets.some(b=>b.label===saved))baskets.push({basket:saved.match(/^\d+/)?.[0]||saved,label:saved});
  select.replaceChildren(...baskets.map(b=>Object.assign(new Option('Basket '+b.basket,b.label),{title:b.label})));
  select.value=(baskets.find(b=>b.basket===DEFAULT_BASKET())||baskets.find(b=>b.label===saved)||baskets[0])?.label||'';select.disabled=!baskets.length;basketOptions=baskets;}
 // The team loaded last time is chosen again (this browser only), until another team is loaded.
 const LAST_TEAM='sp-last-team';
 function lastTeam(){try{return localStorage.getItem(LAST_TEAM)||''}catch{return ''}}
 function rememberTeam(team){try{localStorage.setItem(LAST_TEAM,team)}catch{}}
 function defaultRule(t){const outward=t.outward.trim().toLowerCase();if(t.id==='10600'||t.name.toLowerCase()==='parent-child')return 'IGNORE';if(outward.includes('finished by')||String(t.inward||'').toLowerCase().includes('finished by'))return 'SAME_STAGE';return ['predecessor','depends on'].includes(outward)?'PREDECESSOR':['successor','blocks'].includes(outward)?'SUCCESSOR':'RELATES'}
 // Teams come from local data only (/api/teams), so the choices appear before the Jira basket list arrives.
 // A server (or sandbox script) from before that route answers it as unknown: read the full workspace instead.
 function localTeams(){return api('/api/teams').catch(e=>/unknown or unsupported api/i.test(e.message)?api('/api/data').then(w=>({teams:w.teams,groups:w.teamGroups||{},lines:w.teamLines||{},lineOrder:w.lineOrder||[],saved:[...Object.keys(w.jiraRefreshed||{}),...(w.stories||[]).map(s=>s.Team+'|'+s.Basket)]})):Promise.reject(e))}
 async function init(){try{const teamList=localTeams().catch(e=>e);info=await api('/api/jira/status',{});if(!info.connected){q('#setup-link').hidden=false;throw Error('Your Jira session has expired. Sign in again to load fresh data.')}const local=await teamList;if(local instanceof Error)throw local;await loadBaskets();const select=q('#planning-team'),groups=local.groups||{},lines=local.lines||{},lineOrder=local.lineOrder||[],hasLines=Object.keys(lines).length>0&&!!window.PITeamLines;select.dataset.groups=JSON.stringify(groups);select.dataset.lines=JSON.stringify(lines);select.dataset.lineOrder=JSON.stringify(lineOrder);let ordered;if(hasLines){ordered=window.PITeamLines.groupTeams(local.teams,lines,lineOrder).flatMap(g=>g.teams);}else{const order=['Analysis','Development','Test'],rank=t=>order.indexOf(groups[t]||'Development');ordered=[...local.teams].sort((a,b)=>rank(a)-rank(b));}select.replaceChildren(new Option('Select a team…',''),...ordered.map(t=>new Option(TEAM_PREFIX()+t,t)));if(local.teams.includes(lastTeam()))select.value=lastTeam();select.disabled=false;q('#start-planning').disabled=false;const savedOnly=info.access&&!info.access.permissions.includes('refresh');q('#start-planning').textContent=savedOnly?'Open saved planner':'Start planning';q('#team-status').textContent=''}catch(e){q('#team-status').textContent=e.message}}
 q('#team-form').addEventListener('submit',async e=>{
 e.preventDefault();if(busy)return;
 const team=q('#planning-team').value,basketLabel=q('#planning-basket').value;
 if(!team){q('#team-search-status').textContent='Choose a team first.';q('#team-combo').focus();return;}
 if(!basketLabel){q('#basket-note').textContent=q('#planning-basket').disabled?'Baskets are still loading.':'Choose a basket first.';return;}
 rememberTeam(team);busy=true;let entering=false;
 q('#team-form').setAttribute('aria-busy','true');
 for(const id of ['planning-team','planning-basket','start-planning'])q('#'+id).disabled=true;
 q('#setup-link').hidden=true;q('#load-steps').hidden=false;
 for(const id of ['stories-step','resources-step','import-step','workspace-step'])step(id,'');
 hideAlert();const basket=basketLabel.match(/^\d+/)?.[0]||DEFAULT_BASKET();
 try{
  const savedOnly=info.access&&!info.access.permissions.includes('refresh');
  if(savedOnly){
   q('#team-status').textContent='Loading your saved workspace…';
   for(const id of ['stories-step','resources-step','import-step'])step(id,'skipped');
  }else{
   const config=info.config||{};
   const draft={team,basket,basketScoped:true,basketLabel,mapping:{...info.mapping,...config.mapping},linkRules:Object.fromEntries(info.linkTypes.map(t=>[t.id,config.linkRules?.[t.id]||defaultRule(t)])),jql:'Basket = '+JSON.stringify(basketLabel)};
   // A transient incomplete read gets one fresh attempt, just like Try again, without opening partial data.
   for(let attempt=0;attempt<2;attempt++){
    step('stories-step','loading');q('#team-status').textContent=attempt?'Retrying the incomplete Jira refresh…':'Reading fresh stories and dependencies from Jira…';
    const preview=await api('/api/jira/preview',draft);
    if(preview.errorCount){const blocked=Error(preview.errorCount+' stories could not be read from Jira.');blocked.items=preview.errors;blocked.total=preview.errorCount;throw blocked;}
    step('stories-step','done');step('resources-step','loading');step('import-step','loading');
    q('#team-status').textContent='Saving stories and refreshing team capacity and people…';
    const result=await api('/api/jira/import',{previewId:preview.previewId});
    if(result.connected===false)throw Error('Your Jira session ended while refreshing. Sign in again, then retry.');
    const stages=['stories','dependencies','changes','reconciliation'];
    const resourcesFailed=result.resources?.success!==true;
    const failed=stages.filter(name=>result[name]?.success===false);
    if(!resourcesFailed&&!result.partial&&!failed.length){step('resources-step','done');step('import-step','done');break;}
    step('resources-step',resourcesFailed?'error':'done');step('import-step','error');
    if(!attempt)continue;
    const details=[...new Set([...(result.warnings||[]),...stages.flatMap(name=>result[name]?.warnings||[]),...(preview.dependencyWarnings||[]),...(resourcesFailed&&result.resources?.error?[result.resources.error]:[])])];
    const fallback=failed.length?failed.join(', ')+' did not finish.':resourcesFailed?'Team resources did not finish refreshing.':'Some Jira data did not finish refreshing.';
    throw Error('The Jira refresh is still incomplete after retrying. '+(details.join(' ')||fallback)+' Try again after checking the reported problem.');
   }
  }
  step('workspace-step','loading');q('#team-status').textContent='Preparing your complete workspace…';
  const workspace=await api('/api/data');
  const sandbox=isSandbox(),account=String(workspace.account||'').trim().toLowerCase();
  if(!sandbox&&(!account||account!==String(info.username||'').trim().toLowerCase()))throw Error('Your signed-in account changed. Sign in again before opening Planning.');
  if(!Array.isArray(workspace.stories)||!Array.isArray(workspace.capacities))throw Error('The workspace is incomplete. Retry before opening Planning.');
  step('workspace-step','done');q('#team-status').textContent=savedOnly?'Your saved workspace is ready.':'Your team is ready.';
  window.PIPlannerWorkspaceEntry?.save(team,basket,basketOptions);
  const target='planner.html?'+new URLSearchParams({team,basket,view:'Planning'});
  entering=true;if(window.PIPlannerNavigation)window.PIPlannerNavigation.go(target);else location.assign(target);
 }catch(error){
  for(const node of document.querySelectorAll('#load-steps [data-state="loading"]'))node.dataset.state='error';
  entering=false;showAlert(error);q('#team-status').textContent=error.message+' Your existing drafts are kept.';
  const signIn=/session ended|account changed|sign in|authentication/i.test(error.message);
  q('#setup-link').textContent=signIn?'Sign in again':'Review settings';q('#setup-link').href=signIn?'login.html':'planner.html?'+new URLSearchParams({team,basket,view:'Settings'});q('#setup-link').hidden=false;
 }finally{
  if(!entering){busy=false;q('#team-form').setAttribute('aria-busy','false');for(const id of ['planning-team','planning-basket','start-planning'])q('#'+id).disabled=false;}
 }
 });
 init();
})();
/* Team field: one box to pick a team and to search the list (type to filter). The hidden
 * #planning-team select holds the value the form uses. Arrows move, Enter picks (or loads the
 * chosen team when the list is closed), Escape closes. */
(()=>{
 const q=s=>document.querySelector(s),input=q('#team-combo'),list=q('#team-options'),select=q('#planning-team'),status=q('#team-search-status');
 if(!input||!list||!select)return;
 const prefix=window.PIPlannerConfig?.teamPrefix??'team-';
 const prefixRe=new RegExp('^'+String(prefix).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i');
 const norm=s=>String(s||'').toLowerCase().replace(prefixRe,'').replace(/[^a-z0-9]/g,'');
 const name=t=>t?prefix+t:'';
 const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
 const teams=()=>[...select.options].map(o=>o.value).filter(Boolean);
 // Teams are listed under their delivery Line headings (with compact Analysis/Development/Test badges).
 const groups=()=>{try{return JSON.parse(select.dataset.groups||'{}')}catch{return {}}};
 const lines=()=>{try{return JSON.parse(select.dataset.lines||'{}')}catch{return {}}};
 const items=()=>[...list.querySelectorAll('[data-team]')];
 const isOpen=()=>!list.hidden;
 let shown=[],active=-1;
 // Enabled with the team list; shows the chosen team (e.g. the one loaded last time).
 function sync(){const ready=teams().length>0;input.disabled=select.disabled||!ready;input.placeholder=ready?'Select a team or search line…':'Loading teams…';if(!isOpen())input.value=name(select.value);}
 new MutationObserver(sync).observe(select,{attributes:true,childList:true});
 function highlight(i){
  active=i;
  items().forEach((li,j)=>li.classList.toggle('is-active',j===i));
  const li=items()[i];
  if(li?.dataset.team){input.setAttribute('aria-activedescendant',li.id);li.scrollIntoView({block:'nearest'});}else input.removeAttribute('aria-activedescendant');
 }
 function open(term=''){
  const g=groups(),l=lines(),byLine=Object.keys(l).length>0&&!!window.PITeamLines,grouped=byLine||Object.keys(g).length>0;let last=null;
  // Matches team name, line name (2+ chars) or role group ("ana", "dev", "test").
  shown=teams().filter(t=>!term||norm(t).includes(term)||(byLine&&term.length>=2&&norm(window.PITeamLines.lineOf(t,l)).startsWith(term))||(Object.keys(g).length>0&&term.length>=3&&norm(g[t]||'Development').startsWith(term)));
  const counts=byLine?shown.reduce((m,t)=>{const k=window.PITeamLines.lineOf(t,l);m.set(k,(m.get(k)||0)+1);return m;},new Map()):null;
  list.innerHTML=shown.length?shown.map((t,i)=>{
   const role=g[t]||'Development',heading=byLine?window.PITeamLines.lineOf(t,l):role;
   const head=grouped&&heading!==last?(byLine
    ?`<li class="team-combo-group is-line-heading" role="presentation">${window.PITeamLines.dotMarkup(heading)}<span>${esc(heading)}</span><span class="team-combo-count">${counts.get(heading)}</span></li>`
    :`<li class="team-combo-group" role="presentation">${window.PITeamGroupIcons?.markup(heading)||''}${esc(heading)}</li>`):'';
   last=heading;
   const roleIcon=byLine&&window.PITeamGroupIcons?window.PITeamGroupIcons.markup(role,{compact:true}):'';
   return head+`<li role="option" id="team-option-${i}" data-team="${esc(t)}" aria-selected="${t===select.value}"><span class="team-combo-name">${esc(name(t))}</span>${roleIcon}</li>`;
  }).join(''):'<li class="team-combo-empty" role="presentation">No team matches. Try another name or line.</li>';
  list.hidden=false;input.setAttribute('aria-expanded','true');
  highlight(!shown.length?-1:term?0:Math.max(0,shown.indexOf(select.value)));
  status.textContent=term&&shown.length?`${shown.length} ${shown.length===1?'team matches':'teams match'}`:'';
 }
 function close(){list.hidden=true;input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');input.value=name(select.value);}
 function choose(t){select.value=t;status.textContent='';close();}
 input.addEventListener('focus',()=>input.select());
 input.addEventListener('click',()=>{if(!isOpen())open();});
 input.addEventListener('input',()=>open(norm(input.value)));
 input.addEventListener('keydown',e=>{
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();if(!isOpen())open();else if(shown.length)highlight((active+(e.key==='ArrowDown'?1:shown.length-1))%shown.length);}
  else if(e.key==='Enter'){e.preventDefault();if(isOpen()&&shown[active])choose(shown[active]);else if(!isOpen()&&select.value)q('#team-form').requestSubmit();}
  else if(e.key==='Escape'&&isOpen()){e.preventDefault();close();}
 });
 list.addEventListener('mousedown',e=>e.preventDefault()); // keep focus in the field while picking
 list.addEventListener('click',e=>{const li=e.target.closest('[data-team]');if(li)choose(li.dataset.team);});
 input.addEventListener('blur',()=>{if(isOpen())close();});
 sync();
})();
