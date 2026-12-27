(() => {
  'use strict';
  const {esc,notice,api,form,action}=window.PIPlannerCollaboration;
  const host=document.querySelector('#hub-content');
  const params=new URLSearchParams(location.search), fragment=new URLSearchParams(location.hash.slice(1));
  let tab=params.has('kind')?'publish':'connection', state={}, admin=false, spaces=[], spacesStart=0;
  let sourceKind=params.get('kind')||'note', sourceId=params.get('sourceId')||'', preview=null;
  const headers=()=>sourceKind==='poll'?{'X-Poll-Manage':fragment.get('manage')||''}:sourceKind==='board'?{'X-Suggestion-Manage':fragment.get('manage')||''}:{};
  function tabs(){document.querySelectorAll('[data-tab]').forEach(button=>{button.classList.toggle('active',button.dataset.tab===tab);button.setAttribute('aria-pressed',String(button.dataset.tab===tab));});}
  async function loadStatus(){
    state=await api('/api/confluence/status');
    const badge=document.querySelector('#tools-connection-state');
    if(badge){badge.textContent=state.connected?'Connected':'Not connected';badge.classList.toggle('is-connected',!!state.connected);badge.title=state.connected?'Connected as '+(state.displayName||'your company account'):'Connect below to find and publish Confluence pages.';}
  }
  function needConnection(){if(state.connected)return false;host.innerHTML='<section class="card"><h2>Connect to Confluence first</h2><p class="muted">Use your company account to read or publish pages.</p><button type="button" id="go-connect">Open connection</button></section>';action('#go-connect',()=>show('connection'));return true;}
  function pageList(pages){return `<div class="list">${pages.length?pages.map(page=>`<a href="#page-${esc(page.id)}" data-page="${esc(page.id)}">${esc(page.title)}<small>${esc(page.spaceKey)} · Page ${esc(page.id)}</small></a>`).join(''):'<p class="muted">No pages found.</p>'}</div>`;}
  function bindPages(){host.querySelectorAll('[data-page]').forEach(link=>link.onclick=event=>{event.preventDefault();openPage(link.dataset.page).catch(error=>notice(error.message,true));});}
  async function openPage(id){
    const page=await api('/api/confluence/page?id='+encodeURIComponent(id));
    const panel=document.querySelector('#page-reader');
    panel.innerHTML=`<h2>${esc(page.title)}</h2><p class="muted">${esc(page.spaceKey)} · Page ${esc(page.id)} · Version ${esc(page.version||'—')}</p><div class="page-actions"><a class="button" href="${esc(page.url)}" target="_blank" rel="noopener noreferrer">Open in Confluence ↗</a><button type="button" id="save-page">Save page</button><button type="button" id="remove-page">Remove from saved</button></div><div class="page-text">${esc(page.text||'No readable text. Open in Confluence for macros, tables and attachments.')}</div>`;
    action('#save-page',async()=>{await api('/api/confluence/bookmarks',{pageId:page.id});notice('Page saved to your account.');});
    action('#remove-page',async()=>{await api('/api/confluence/bookmarks',{pageId:page.id,remove:true});notice('Page removed from saved pages.');if(tab==='saved')await show('saved');});
  }
  async function connection(){
    host.innerHTML=`<div class="grid"><section class="card"><h2>Company connection</h2><div class="connection-state"><span class="dot${state.connected?' on':''}" aria-hidden="true"></span><strong>${state.connected?'Connected as '+esc(state.displayName):'Not connected'}</strong></div><p class="muted">${esc(state.baseUrl||state.suggestedUrl)}</p>${state.connected?'<button id="disconnect" type="button">Disconnect Confluence</button>':`<form id="connect"><label>Company username<input name="username" autocomplete="username" required maxlength="200"></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><p class="hint">Use the same username and password as Jira. Credentials stay in server memory until disconnect, expiry or server restart.</p><button type="submit" class="primary">Connect to Confluence</button></form><p class="muted">Already signed in to Jira in this browser?</p><button type="button" id="reuse-jira">Use my Jira sign-in</button><p class="hint">Only sends your current credentials to ${esc(state.baseUrl)} when you choose this button. Disconnecting or expiring that Jira session ends the reused connection.</p>`}</section>${admin?`<section class="card"><details><summary>Company address</summary><form id="configuration"><label>Confluence base URL<input name="baseUrl" type="url" value="${esc(state.baseUrl||state.suggestedUrl)}" required></label><p class="hint">Changing this address disconnects all Confluence sessions. Include /confluence or /wiki if your installation uses a context path.</p><button type="submit" ${state.environment?'disabled':''}>Save company address</button></form></details></section>`:''}</div>`;
    form('#connect',async element=>{try{await api('/api/confluence/connect',{username:element.elements.username.value,password:element.elements.password.value});await loadStatus();await show('search');notice('Confluence connection successful.');}finally{element.elements.password.value='';}});
    action('#reuse-jira',async()=>{await api('/api/confluence/connect',{useJira:true});await loadStatus();await show('search');notice('Connected using your Jira sign-in.');});
    action('#disconnect',async()=>{await api('/api/confluence/disconnect',{});await loadStatus();await show('connection');notice('Confluence disconnected.');});
    form('#configuration',async element=>{await api('/api/confluence/config',{baseUrl:element.elements.baseUrl.value});await loadStatus();await show('connection');notice('Company address saved; previous Confluence sessions were ended.');});
  }
  async function loadSpaces(start=0){const result=await api('/api/confluence/spaces?start='+start);spaces=start?[...spaces,...result.spaces]:result.spaces;spacesStart=result.nextStart;return result;}
  function spaceOptions(all=false){return (all?'<option value="">All spaces</option>':'<option value="">Select a space</option>')+spaces.map(space=>`<option value="${esc(space.key)}">${esc(space.name)} (${esc(space.key)})</option>`).join('');}
  async function search(){
    if(needConnection())return;
    await loadSpaces();
    host.innerHTML=`<section class="card"><h2>Find company knowledge</h2><form class="search-form" id="search-pages"><label>Search pages<input name="q" maxlength="200" placeholder="Planning decisions, release notes…"></label><label>Space<select name="space">${spaceOptions(true)}</select></label><button type="submit" class="primary">Search</button></form><button type="button" id="more-spaces" ${spacesStart===null?'hidden':''}>Load more spaces</button><details><summary>Open a page by ID</summary><form class="search-form" id="open-page"><label>Page ID<input name="pageId" inputmode="numeric" pattern="[0-9]+" required></label><button type="submit">Open page</button></form></details><div id="search-results"></div></section><section class="card" id="page-reader"><p class="muted">Choose a page to read it here.</p></section>`;
    async function results(start=0){
      const element=document.querySelector('#search-pages');
      const data=await api('/api/confluence/search?'+new URLSearchParams({q:element.elements.q.value,space:element.elements.space.value,start}));
      const box=document.querySelector('#search-results');if(!start)box.replaceChildren();
      box.querySelector('#more-results')?.remove();box.insertAdjacentHTML('beforeend',pageList(data.pages)+(data.nextStart!==null?'<p><button id="more-results" type="button">More pages</button></p>':''));bindPages();action('#more-results',()=>results(data.nextStart));
    }
    form('#search-pages',()=>results());form('#open-page',element=>openPage(element.elements.pageId.value));
    action('#more-spaces',async()=>{const selected=document.querySelector('#search-pages select').value;await loadSpaces(spacesStart);document.querySelector('#search-pages select').innerHTML=spaceOptions(true);document.querySelector('#search-pages select').value=selected;document.querySelector('#more-spaces').hidden=spacesStart===null;});
  }
  async function saved(){
    if(needConnection())return;
    const result=await api('/api/confluence/bookmarks');
    host.innerHTML=`<section class="card"><h2>Your saved pages</h2>${pageList(result.pages)}${result.unavailable?`<p class="hint">${result.unavailable} saved page(s) are unavailable.</p>`:''}</section><section id="page-reader" class="card"><p class="muted">Choose a saved page.</p></section>`;bindPages();
  }
  async function publishing(){
    if(needConnection())return;
    await loadSpaces();preview=null;
    host.innerHTML=`<div class="grid"><section class="card"><h2>Publish a new Confluence page</h2><form id="prepare-page"><label>Source<select name="kind"><option value="note">Note or decision</option><option value="poll">My poll</option><option value="board">My suggestion board</option></select></label><label id="source-field">Source ID<input name="sourceId" value="${esc(sourceId)}" maxlength="24"></label><label>Page title<input name="title" required maxlength="200" placeholder="Decision · Planning session"></label><label>Destination space<select name="spaceKey" required>${spaceOptions()}</select></label><button type="button" id="publish-more-spaces" ${spacesStart===null?'hidden':''}>Load more spaces</button><label>Parent page ID <span class="muted">(optional)</span><input name="parentId" inputmode="numeric" pattern="[0-9]+" maxlength="30"></label><label id="note-field">Note or decision<textarea name="text" maxlength="20000" rows="8" placeholder="Context, decision, actions and owners…"></textarea></label><p class="hint">Polls and suggestion boards require organizer access in this browser or their private organizer link. Copy the source ID from the poll/board address, or use its Publish in Confluence button.</p><button type="submit" class="primary">Preview page</button></form></section><section class="card publication-preview" id="publication-preview"><h2>Review before publishing</h2><p class="muted">Choose a destination and preview the exact text. Publishing creates a new page. It does not update existing pages.</p></section></div>`;
    const element=document.querySelector('#prepare-page');element.elements.kind.value=['note','poll','board'].includes(sourceKind)?sourceKind:'note';
    function fields(){sourceKind=element.elements.kind.value;document.querySelector('#source-field').hidden=sourceKind==='note';document.querySelector('#note-field').hidden=sourceKind!=='note';element.elements.text.required=sourceKind==='note';element.elements.sourceId.required=sourceKind!=='note';preview=null;document.querySelector('#confirm-publish')?.remove();}
    fields();element.elements.kind.onchange=fields;
    element.addEventListener('input',()=>{preview=null;document.querySelector('#confirm-publish')?.remove();});
    form('#prepare-page',async current=>{
      const values=Object.fromEntries(new FormData(current));sourceKind=values.kind;
      preview=await api('/api/confluence/preview',values,headers());
      document.querySelector('#publication-preview').innerHTML=`<h2>${esc(preview.title)}</h2><p class="muted">${esc(preview.baseUrl)} · Space ${esc(preview.spaceKey)}${preview.parentId?' · Parent '+esc(preview.parentId):''}</p><p class="hint">${esc(preview.summary)}</p><p class="warning">${esc(preview.warning)}</p><div class="page-text">${esc(preview.text)}</div><p><button type="button" class="primary" id="confirm-publish">Create page in Confluence</button></p>`;
      action('#confirm-publish',async()=>{if(!preview)return;const id=preview.previewId;preview=null;document.querySelector('#confirm-publish').remove();const result=await api('/api/confluence/publish',{previewId:id});document.querySelector('#publication-preview').innerHTML=`<h2>Page published</h2><a class="button" href="${esc(result.url)}" target="_blank" rel="noopener noreferrer">Open page in Confluence ↗</a>`;notice('Confluence page created.');});
    });
    action('#publish-more-spaces',async()=>{const selected=element.elements.spaceKey.value;await loadSpaces(spacesStart);element.elements.spaceKey.innerHTML=spaceOptions();element.elements.spaceKey.value=selected;document.querySelector('#publish-more-spaces').hidden=spacesStart===null;});
  }
  async function show(next){tab=next;tabs();host.innerHTML='<p>Loading…</p>';await loadStatus();if(tab==='connection')await connection();else if(tab==='search')await search();else if(tab==='saved')await saved();else await publishing();}
  document.querySelectorAll('[data-tab]').forEach(button=>button.onclick=()=>show(button.dataset.tab).catch(error=>notice(error.message,true)));
  async function start(){
    await window.ToolsSession?.ready;
    await loadStatus();
    try{const response=await fetch('/api/access');if(response.ok){const access=await response.json();admin=access.permissions?.includes('manage_access');}}catch{}
    await show(tab);
  }
  start().catch(error=>{if(window.ToolsSession?.handle(error))return;host.replaceChildren();notice(error.message,true);});
})();
