/* Field history is read-only. The server records changes in the write transaction. */
(() => {
  'use strict';
  const columns = {'summary':'Summary','business-service':'Business Service','dev-time':'Dev Time',
    'dev-stage':'Dev Stage','status':'Status','description':'Description',
    'Dev Time (h)':'Dev Time','Type':'Issue Type','Predecessors':'Predecessor','Successors':'Successor','Related issues':'Relates'};
  const supported = new Set(['Summary','Business Service','Dev Time','Dev Stage','Status','Team','Change',
    'Predecessor','Successor','Assignee','Priority','Labels','Analysis Stage','Test Stage','Basket',
    'Basket Label','Relates','Change Summary','Change BacklogRank','Issue Type','Reopen Count',
    'UI UX Requirement','UI UX Time','Analysis Level','Root Cause Description','Planning Locked','Candidate','Customer',
    'ProductionGroup','Related Teams','Description','Basket Plan Status']);
  const sources = {planner_edit:'Planner edit', file_import:'File import', create:'Created in planner',
    cancel_pending:'Cancelled pending changes', clear_stages:'Cleared stages', jira_refresh:'Observed from Jira',
    jira_apply:'Jira apply reconciliation', basket_plan:'Basket planning', system:'System update'};
  const keyPattern = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
  const labelFor = text => columns[text] || text.replace(/:\s*$/, '').trim();
  const node = (tag, className, text) => {
    const el=document.createElement(tag); if(className)el.className=className;
    if(text!==undefined)el.textContent=text;return el;
  };
  function formatValue(value) {
    if(value===null||value===undefined||value==='')return '(blank)';
    if(Array.isArray(value))return value.length?value.map(formatValue).join(', '):'(blank)';
    if(typeof value==='object')return value.displayName
      ? `${value.displayName}${value.name?' ('+value.name+')':''}` : value.name||JSON.stringify(value);
    return typeof value==='boolean'?(value?'Yes':'No'):String(value);
  }
  function resolve(target) {
    if(!target?.closest)return null;
    const explicit=target.closest('[data-history-field]');
    if(explicit){const key=explicit.dataset.historyKey,field=labelFor(explicit.dataset.historyField);
      return keyPattern.test(key||'')&&supported.has(field)?{key,field,origin:explicit}:null;}
    const desc=target.closest('[data-description-key]');
    if(desc)return {key:desc.dataset.descriptionKey,field:'Description',origin:desc};
    const cell=target.closest('td');const row=cell?.closest('tr');
    if(!cell||!row)return null;
    let key=row.dataset.key||row.dataset.contextKey;
    if(!key&&row.dataset.flowPath){try{key=JSON.parse(row.dataset.flowPath).at(-1);}catch{}}
    if(!keyPattern.test(key||''))return null;
    let field=cell.dataset.extraCol||cell.dataset.col;
    if(!field){const header=cell.closest('table')?.tHead?.rows[0]?.cells[cell.cellIndex];
      field=header?.dataset.extraCol||header?.dataset.col||header?.textContent.trim();}
    field=labelFor(field||'');
    return supported.has(field)?{key,field,origin:cell}:null;
  }
  let menu=null,dialog=null,controller=null;
  function closeMenu(restore=false){const origin=menu?._origin;menu?.remove();menu=null;if(restore)origin?.focus();}
  function showMenu(subject,x,y){
    closeMenu();window.PIPlannerUI?.closeMenu();
    const host=subject.origin.closest('dialog')||document.body;
    menu=node('div','jira-issue-context-menu field-history-menu');menu._origin=subject.origin;
    menu.setAttribute('role','menu');menu.setAttribute('aria-label',subject.field+' actions');
    const button=node('button','','History');button.type='button';button.setAttribute('role','menuitem');
    button.onclick=e=>{e.stopPropagation();closeMenu();open(subject);};menu.append(button);host.append(menu);
    if(window.PIPlannerCanAddStoryToCtoApproval?.(subject.origin,subject.key)){
      for(const [direction,persian] of [['in','ورود'],['out','خروج']]){
        const action=node('button');action.type='button';action.setAttribute('role','menuitem');
        action.setAttribute('aria-label',`Add ${subject.key} to CTO approval — ${persian}`);
        const english=node('span','','Add to CTO approval');const fa=node('span','',persian);fa.dir='rtl';fa.lang='fa';fa.style.fontFamily='"Planner Persian", "Segoe UI", Tahoma, sans-serif';fa.style.lineHeight='1.8';fa.style.marginInlineStart='0.4em';action.append(english,fa);
        action.onclick=e=>{e.stopPropagation();closeMenu();window.PIPlannerAddStoryToCtoApproval(subject.key,direction,subject.origin).catch(error=>window.PIPlannerIssuePreview?.announce?.(error.message));};
        menu.append(action);
      }
    }
    const rect=subject.origin.getBoundingClientRect();x??=rect.left;y??=rect.bottom;
    menu.style.left=Math.max(8,Math.min(x,innerWidth-menu.offsetWidth-8))+'px';
    menu.style.top=Math.max(8,Math.min(y,innerHeight-menu.offsetHeight-8))+'px';
    menu.onkeydown=e=>{
      if(e.key==='Escape'){e.preventDefault();closeMenu(true);return;}
      if(e.key==='Tab'){closeMenu(true);return;}
      if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
      const items=[...menu.querySelectorAll('[role="menuitem"]')],at=items.indexOf(document.activeElement);
      const next=e.key==='Home'?0:e.key==='End'?items.length-1:(at+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;
      e.preventDefault();items[next]?.focus();
    };
    button.focus();
  }
  async function open(subject){
    controller?.abort();dialog?.close();dialog?.remove();
    const panel=dialog=node('dialog','field-history-dialog');
    panel.setAttribute('aria-label',`${subject.field} history for ${subject.key}`);
    const head=node('header','field-history-head');
    const title=node('div');title.append(node('h2','',subject.field+' · History'),node('p','',subject.key));
    const close=node('button','field-history-close','×');close.type='button';close.setAttribute('aria-label','Close history');
    close.onclick=()=>panel.close();head.append(title,close);
    const note=node('p','field-history-note','Changes recorded by PI Planner, newest first. Dates use your browser’s time zone.');
    const list=node('div','field-history-list');list.setAttribute('aria-live','polite');
    const footer=node('footer','field-history-footer');
    const status=node('p','field-history-status');status.setAttribute('role','status');
    const more=node('button','','Load older changes');more.type='button';more.hidden=true;
    footer.append(status,more);panel.append(head,note,list,footer);document.body.append(panel);
    panel.addEventListener('close',()=>{if(dialog===panel){controller?.abort();dialog=null;}panel.remove();subject.origin?.focus();});
    panel.addEventListener('click',e=>{if(e.target===panel){const r=panel.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)panel.close();}});
    panel.showModal();close.focus();
    let cursor=null,count=0;
    function entry(item){
      const card=node('article','field-history-entry');
      const meta=node('div','field-history-meta');
      const actor=item.actor.displayName||item.actor.username||'System';
      const by=item.source==='jira_refresh'?'Fetched by ':'Changed by ';
      meta.append(node('strong','',by+actor+(item.actor.username&&item.actor.username!==actor?' ('+item.actor.username+')':'')));
      const time=node('time');time.dateTime=item.changedAt;time.title=item.changedAt;
      time.textContent=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'long'}).format(new Date(item.changedAt));
      meta.append(time);card.append(meta,node('p','field-history-source',
        (sources[item.source]||item.source)+(item.event==='initial'?' · First recorded value':'')));
      const diff=node('div','field-history-diff');
      for(const [label,value] of [['Before',item.oldValue],['After',item.newValue]]){
        const box=node('section');const text=node('div','field-history-value',item.event==='initial'&&label==='Before'?'Not previously recorded':formatValue(value));
        text.dir='auto';box.append(node('small','',label),text);diff.append(box);
      }
      card.append(diff);return card;
    }
    async function load(){
      more.disabled=true;status.textContent='Loading history…';controller=new AbortController();
      try{
        const params=new URLSearchParams({key:subject.key,field:subject.field});if(cursor)params.set('before',cursor);
        const response=await fetch('/api/field-history?'+params,{credentials:'same-origin',signal:controller.signal});
        const data=await response.json();if(!response.ok)throw Error(data.error||'History could not be loaded.');
        if(dialog!==panel)return;
        data.entries.forEach(item=>list.append(entry(item)));count+=data.entries.length;cursor=data.nextBefore;
        more.hidden=!cursor;more.textContent='Load older changes';
        status.textContent=count?`${count} recorded ${count===1?'change':'changes'}.`:'No changes recorded for this field yet. History starts when this version is installed.';
      }catch(error){if(error.name!=='AbortError'&&dialog===panel){status.textContent=error.message;more.textContent='Retry';more.hidden=false;}}
      finally{more.disabled=false;}
    }
    more.onclick=load;load();
  }
  function contextMenu(event){
    // Jira links keep their existing menu; that menu adds History for the containing field.
    if(event.target.closest?.('a'))return;
    const subject=resolve(event.target);if(!subject)return;
    event.preventDefault();event.stopPropagation();showMenu(subject,event.clientX,event.clientY);
  }
  document.addEventListener('contextmenu',contextMenu,true);
  document.addEventListener('keydown',event=>{
    if(event.target.closest?.('a'))return;
    if(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')){
      const subject=resolve(event.target);if(subject){event.preventDefault();showMenu(subject);}}
  },true);
  document.addEventListener('pointerdown',event=>{if(menu&&!menu.contains(event.target))closeMenu();},true);
  document.addEventListener('scroll',event=>{if(menu&&!menu.contains(event.target))closeMenu();},true);
  window.addEventListener('resize',()=>closeMenu());
  window.PIPlannerFieldHistory={resolve,open,formatValue,contextMenu};
})();
