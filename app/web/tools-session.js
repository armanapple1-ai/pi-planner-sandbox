/* Shared account gate. Passwords use the existing PI Planner sign-in endpoint only. */
(() => {
  'use strict';
  if(window.PIPlannerDemo)return; // Fictional sandbox identities stay entirely in the browser.
  let account = null;
  const host = () => document.querySelector('#hub-content,#poll-content,#board-content,#community-content,#combiner-content');
  function gate() {
    const box=host(); if(!box)return;
    account=null;
    box.innerHTML='<section class="card tools-signin"><span class="badge">Your personal workspace</span><h2>Sign in to use Tools</h2><form id="tools-signin"><label>Company username<input name="username" autocomplete="username" required maxlength="200"></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><p class="hint">Use your PI Planner / Jira account. Shared voting and idea-board links also require sign-in.</p><p id="tools-signin-error" role="alert"></p><button type="submit" class="primary">Sign in and continue</button></form></section>';
    if(location.pathname === '/excel' || location.pathname === '/excel.html') {
      box.querySelector('h2').textContent='Sign in to use Excel';
      box.querySelector('p.muted').textContent='Your private workbook is saved to your PI Planner account and available when you sign in from another browser.';
      box.querySelector('p.hint').textContent='Use your PI Planner / Jira account.';
    }
    document.querySelectorAll('.service-tabs button,.tool-notes').forEach(button=>button.disabled=true);
    document.querySelector('#tools-account')?.remove();
    const badge=document.querySelector('#tools-connection-state');if(badge){badge.textContent='Sign-in required';badge.classList.remove('is-connected');}
    box.querySelector('form').onsubmit=async event=>{
      event.preventDefault();const form=event.currentTarget,button=form.querySelector('button'),error=form.querySelector('#tools-signin-error');
      button.disabled=true;error.textContent='';
      try{
        const response=await fetch('/api/jira/connect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:form.elements.username.value.trim(),password:form.elements.password.value})});
        const result=await response.json();
        if(!response.ok||!result.connected)throw Error(result.error||'Could not sign in.');
        location.reload();
      }catch(e){error.textContent=e.message;}finally{form.elements.password.value='';button.disabled=false;}
    };
  }
  function handle(error){
    if(error?.code==='TOOLS_AUTH_REQUIRED'||error?.code==='JIRA_AUTH_REQUIRED'){gate();return true;}
    return false;
  }
  function bindNames(){
    if(!account)return;
    host()?.querySelectorAll('input[name="name"]').forEach(input=>{
      input.value=account.displayName||account.username;input.readOnly=true;input.autocomplete='off';input.title='Uses your signed-in account name.';
    });
  }
  const ready=(async()=>{
    const response=await fetch('/api/access');const result=await response.json();
    if(!response.ok){const error=Object.assign(Error(result.error||'Sign in to use Tools.'),{status:response.status,code:response.status===401?'TOOLS_AUTH_REQUIRED':result.code});handle(error);throw error;}
    account=result;
    // Suggestions are for the admin only: other accounts don't get links to the boards (the server refuses them too).
    if(!result.suggestions)document.querySelectorAll('a[href^="/suggestions.html"],option[value="board"]').forEach(el=>el.remove());
    const top=document.querySelector('.tools-topline');
    if(top){const chip=document.createElement('span');chip.id='tools-account';chip.className='tools-account';chip.textContent='Signed in · '+(result.displayName||result.username);top.append(chip);}
    const content=host();
    if(content)new MutationObserver(bindNames).observe(content,{childList:true,subtree:true});
    bindNames();return result;
  })();
  // Consumers await ready and report errors; avoid a transient unhandled rejection on load.
  ready.catch(()=>{});
  window.ToolsSession={ready,handle,get account(){return account;}};
})();
