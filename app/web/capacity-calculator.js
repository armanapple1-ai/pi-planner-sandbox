/* Team calculator loads actual Jira Capacity, coefficients and recorded hours.
   Edits estimate hours as Capacity × coefficient. Jira writes require a reviewed Apply action. */
(function(root){
  'use strict';
  const FIELDS=[
    {id:'tsr',label:'TSR',coefField:'BasketTsr',hoursField:'TSRCapacity'},
    {id:'basketBug',label:'BasketBug',coefField:'BasketBug',hoursField:'BasketBugCapacity'},
    {id:'bug',label:'Bug',coefField:'BugResource',hoursField:'BugCapacity'},
    {id:'buffer',label:'Buffer',coefField:'BufferResource',hoursField:'BufferCapacity'}
  ];
  const TOLERANCE=0.0005;
  const round=(value,places)=>{const f=10**places;return Math.round((Number(value)||0)*f)/f;};
  const hoursFor=(total,coef)=>(Number(total)||0)*(Number(coef)||0);
  const coefFor=(total,hours)=>Number(total)>0?(Number(hours)||0)/Number(total):0;
  const totalFrom=(hours,coef)=>Number(coef)>0?(Number(hours)||0)/Number(coef):0;
  // Preserve Jira's recorded hours, including empty or not-yet-recalculated fields, until edited.
  function fieldHours(current,id,original){
    return original&&!current.projected?.[id]&&current.total===original.total&&current.coefs[id]===original.coefs[id]
      ?original.hours[id]:hoursFor(current.total,current.coefs[id]);
  }
  function check(coefs){
    const sum=round(FIELDS.reduce((s,f)=>s+(Number(coefs[f.id])||0),0),6);
    return {sum,off:round(sum-1,6),ok:Math.abs(sum-1)<TOLERANCE};
  }
  // Puts the whole difference from 1 into one field; refuses when that field would go below 0.
  function balance(coefs,id){
    const next={...coefs,[id]:round((Number(coefs[id])||0)+1-check(coefs).sum,4)};
    return next[id]<0?null:next;
  }
  const fmt=(value,places)=>String(round(value,places));
  const signed=(value,places)=>{const v=round(value,places);return v>0?'+'+v:v<0?'−'+Math.abs(v):'0';};
  // Each person's part of the TSR hours, by Plannable (as resource_capacity.py splits TSRCapacity).
  function personShares(people,tsrHours){
    const list=(people||[]).filter(p=>p&&p.name);
    const total=list.reduce((s,p)=>s+(Number(p.plannable)||0),0);
    return {total:round(total,4),people:list.map(p=>({
      ...(p.id!==undefined?{id:p.id}:{}),
      ...(p.resourceKey!==undefined?{resourceKey:String(p.resourceKey||'')}:{}),
      name:String(p.name),plannable:Number(p.plannable)||0,hours:total?(Number(tsrHours)||0)*(Number(p.plannable)||0)/total:0
    }))};
  }
  function scaledTotal(baseTotal,basePlannable,nextPlannable){
    return Number(basePlannable)>0?round(Math.max(0,(Number(baseTotal)||0)*(Number(nextPlannable)||0)/Number(basePlannable)),2):(Number(baseTotal)||0);
  }
  const api={FIELDS,TOLERANCE,round,hoursFor,coefFor,totalFrom,fieldHours,check,balance,personShares,scaledTotal,fmt,signed};
  if(typeof module!=='undefined'&&module.exports){module.exports=api;return;}
  root.PIPlannerCapacityCalculator={...api,mount};

  const KEY='sp-capacity-calc';
  const DEFAULT={total:500,coefs:{tsr:0.7,basketBug:0.2,bug:0,buffer:0.1}};
  let state=null,jira=null,generation=0,sample=false;
  function load(){
    try{const saved=JSON.parse(localStorage.getItem(KEY)||'null');if(saved&&saved.coefs&&saved.start)return saved;}catch{}
    return {...structuredClone(DEFAULT),start:structuredClone(DEFAULT)};
  }
  function save(){if(team)return;try{localStorage.setItem(KEY,JSON.stringify(state));}catch{}}
  const $=selector=>document.querySelector(selector);
  const esc=text=>String(text).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const sourcePeople=()=>{
    if(Array.isArray(jira?.people)&&jira.people.length)return jira.people;
    const snap=team?.snapshot;
    return snap&&snap.resourceKey===jira?.key&&Array.isArray(snap.people)&&snap.people.length?snap.people:null;
  };
  function initPeople(list){
    const sorted=(list||[]).filter(p=>p&&p.name).slice().sort((a,b)=>(Number(b.plannable)||0)-(Number(a.plannable)||0)||String(a.name).localeCompare(String(b.name)));
    const items=sorted.map((p,i)=>({id:String(p.resourceKey||'idx:'+i),resourceKey:String(p.resourceKey||''),name:String(p.name),plannable:round(Number(p.plannable)||0,4)}));
    const baseTotalPlannable=round(items.reduce((s,p)=>s+p.plannable,0),4);
    return {base:items.map(p=>({...p})),current:items.map(p=>({...p})),baseTotalPlannable};
  }
  const peopleMatchBase=()=>!(state?.people||[]).some((p,i)=>round(p.plannable,4)!==round(state.basePeople?.[i]?.plannable,4));
  const changedResourcesList=()=>{
    const baseById=new Map((state?.basePeople||[]).map(p=>[p.id,p.plannable]));
    return (state?.people||[]).filter(p=>p.resourceKey&&round(p.plannable,4)!==round(baseById.get(p.id),4)).map(p=>({key:p.resourceKey,plannable:p.plannable}));
  };
  const syncApplyEnabled=()=>{
    const btn=$('#cc-apply');
    if(!btn)return;
    const bad=Boolean(state?.invalidPeople?.size);
    if(bad)btn.disabled=true;
    else if(!btn.dataset.applying)btn.disabled=!state;
  };

  // Draws the calculator into host: the Tools page card, or the planner's Capacity calculator screen.
  // ctx (planner only): {team, basket, snapshot} where snapshot is the team's saved resources for the basket.
  let team=null;
  function mount(host,ctx){
    if(!host)return;
    generation++;jira=null;
    sample=(typeof root==='object'&&root.PIPlannerConfig?.sandboxOnly!==false)||['sandbox','demo'].some(flag=>new URLSearchParams(root.location.search).get(flag)==='1');
    team=ctx&&'snapshot' in ctx?ctx:null;
    state=team?null:load();
    let card=host;
    if(team){
      host.innerHTML='<div class="cc-card"></div><aside class="cc-team" aria-label="Team members"></aside>';
      host.classList.add('cc-with-team');card=host.firstElementChild;
      const aside=host.querySelector('.cc-team');
      aside.addEventListener('input',e=>{
        const input=e.target.closest('.cc-team-plan-input');
        if(!input||!state?.people)return;
        const id=input.dataset.personId;
        const person=state.people.find(p=>p.id===id);
        if(!person)return;
        const rawStr=String(input.value??'').trim(),val=Number(rawStr);
        const valid=rawStr!==''&&Number.isFinite(val)&&val>=0&&val<=1;
        state.invalidPeople=state.invalidPeople||new Set();
        const errBox=aside.querySelector('#cc-team-error');
        if(!valid){
          state.invalidPeople.add(id);
          input.setAttribute('aria-invalid','true');
          if(errBox)errBox.textContent='Plannable must be between 0 and 1.';
          if($('#cc-jira-review'))$('#cc-jira-review').replaceChildren();
          syncApplyEnabled();
          return;
        }
        state.invalidPeople.delete(id);
        input.removeAttribute('aria-invalid');
        if(errBox)errBox.textContent=state.invalidPeople.size?'Plannable must be between 0 and 1.':'';
        person.plannable=round(val,4);
        const nextTotal=round(state.people.reduce((s,p)=>s+p.plannable,0),4);
        if(!state.manualTotal&&peopleMatchBase()){
          state.total=jira.total;
        }else if(state.hoursPerFte!=null){
          state.total=round(state.hoursPerFte*nextTotal,2);
        }else if(state.basePlannable>0){
          state.total=scaledTotal(jira.total,state.basePlannable,nextTotal);
        }
        refresh('person:'+id);
        syncApplyEnabled();
      });
    }else host.classList.add('cc-card');
    card.innerHTML=`${team?`<div class="cc-source"><p id="cc-source" role="status"></p><button type="button" id="cc-reload">${sample?'Reload sample':'Reload from Jira'}</button>${sample?`<a id="cc-live" data-sandbox-exit href="/planner.html?team=${encodeURIComponent(team.team)}&basket=${encodeURIComponent(team.basket)}&view=Capacity%20calculator">Open live Jira calculator</a>`:''}</div>`:''}
      <fieldset id="cc-inputs" aria-label="Capacity scenario" ${team?'disabled':''}><div class="cc-total"><label>Capacity <small>(IssueTeam Capacity, hours)</small><input id="cc-total" type="number" min="0" step="any" inputmode="decimal"></label>
      </div>
      <table class="cc-table"><thead><tr><th>Field</th><th>Coefficient</th><th>Hours</th><th>Change</th></tr></thead><tbody>
      ${FIELDS.map(f=>`<tr data-id="${f.id}"><th scope="row">${esc(f.label)}<small>${esc(f.coefField)} → ${esc(f.hoursField)}</small></th>
        <td><input class="cc-coef" type="number" min="0" max="1" step="any" inputmode="decimal" aria-label="${esc(f.label)} coefficient"></td>
        <td><input class="cc-hours" type="number" min="0" step="any" inputmode="decimal" aria-label="${esc(f.label)} hours"></td>
        <td class="cc-delta"></td></tr>`).join('')}
      </tbody><tfoot><tr><th scope="row">Sum</th><td id="cc-sum"></td><td id="cc-sum-hours"></td><td></td></tr></tfoot></table>
      <div id="cc-check" role="status" aria-live="polite"></div>
      ${team?`<p class="cc-note">Starting point: ${sample?'the loaded sample values':'the last values loaded from Jira'}.</p>`:''}
      <p class="cc-actions">${team?'':'<button type="button" id="cc-mark">Set as starting point</button>'}<button type="button" id="cc-reset">${team?(sample?'Reset to sample values':'Reset to Jira values'):'Back to starting point'}</button>${team?'<button type="button" id="cc-apply" data-needs="publish">Apply to Jira…</button>':''}</p></fieldset>
      ${team?'<div id="cc-jira-review"></div><p id="cc-jira-status" role="status" aria-live="polite"></p>':'<p>Open Capacity calculator in Planning to apply coefficients to the selected team and basket.</p>'}`;
    $('#cc-apply')?.addEventListener('click',()=>reviewJira());
    $('#cc-reload')?.addEventListener('click',()=>loadJira(card));
    $('#cc-total').addEventListener('input',e=>{
      state.total=Math.max(0,Number(e.target.value)||0);
      state.manualTotal=true;
      const currP=state.people?round(state.people.reduce((s,p)=>s+p.plannable,0),4):0;
      if(currP>0)state.hoursPerFte=state.total/currP;
      refresh('total');
    });
    card.querySelectorAll('tbody tr').forEach(row=>{
      const id=row.dataset.id;
      row.querySelector('.cc-coef').addEventListener('input',e=>{state.projected={...state.projected,[id]:true};state.coefs[id]=Math.max(0,Number(e.target.value)||0);refresh(id+':coef');});
      row.querySelector('.cc-hours').addEventListener('input',e=>{state.projected={...state.projected,[id]:true};state.coefs[id]=round(coefFor(state.total,Math.max(0,Number(e.target.value)||0)),4);refresh(id+':hours');});
    });
    $('#cc-mark')?.addEventListener('click',()=>{state.start=structuredClone({total:state.total,coefs:state.coefs,projected:state.projected,hours:Object.fromEntries(FIELDS.map(f=>[f.id,fieldHours(state,f.id,jira)]))});refresh();});
    $('#cc-reset').addEventListener('click',()=>{
      const start=jira||state?.start;if(!start)return;
      state.total=start.total;state.coefs={...start.coefs};state.projected={...start.projected};
      if(state.basePeople){
        state.people=state.basePeople.map(p=>({...p}));
        state.invalidPeople=new Set();
        state.manualTotal=false;
        state.hoursPerFte=state.basePlannable>0?start.total/state.basePlannable:null;
      }
      refresh();
      syncApplyEnabled();
    });
    $('#cc-check').addEventListener('click',e=>{const id=e.target.closest('[data-balance]')?.dataset.balance;if(!id)return;const next=balance(state.coefs,id);if(next){state.coefs=next;refresh();}});
    if(team){drawTeam();loadJira(card);}else refresh();
  }
  async function loadJira(card){
    const context=team,version=++generation;
    const source=$('#cc-source'),button=$('#cc-reload'),inputs=$('#cc-inputs');
    button.disabled=true;inputs.disabled=true;
    source.textContent=sample?'Loading fictional sandbox capacity…':'Reading Capacity, coefficients and hours from Jira…';
    $('#cc-jira-review').replaceChildren();$('#cc-jira-status').textContent='';
    try{
      const result=await jiraRequest('load',{team:context.team,basket:context.basket});
      if(version!==generation||context!==team||!card.isConnected)return;
      jira=result;
      const peopleData=initPeople(sourcePeople());
      // The successful Jira read is the baseline; calculator edits never replace it.
      state={total:result.total,coefs:{...result.coefs},people:peopleData.current,basePeople:peopleData.base,
        basePlannable:peopleData.baseTotalPlannable,hoursPerFte:peopleData.baseTotalPlannable>0?result.total/peopleData.baseTotalPlannable:null,
        manualTotal:false,invalidPeople:new Set()};
      refresh();
    }catch(error){
      if(version!==generation||context!==team||!card.isConnected)return;
      source.textContent=error.message+(state?' Previous values and edits are still shown.':sample?' No sample values loaded. Use Reload sample to retry.':' No Jira values loaded. Use Reload from Jira to retry.');
    }finally{
      if(version===generation&&context===team&&card.isConnected){button.disabled=false;inputs.disabled=!state;root.PIPlannerAccess?.sync(card);syncApplyEnabled();}
    }
  }
  // Rewrites every value except the input the user is typing in.
  function refresh(editing){
    if(!state)return;
    if($('#cc-jira-review'))$('#cc-jira-review').replaceChildren();
    if($('#cc-jira-status'))$('#cc-jira-status').textContent='';
    if(editing!=='total')$('#cc-total').value=String(state.total);
    const start=jira||state.start;
    document.querySelectorAll('.cc-table tbody tr').forEach(row=>{
      const id=row.dataset.id,coef=Number(state.coefs[id])||0,hours=fieldHours(state,id,jira);
      const startHours=start.hours?start.hours[id]:hoursFor(start.total,start.coefs[id]);
      if(editing!==id+':coef')row.querySelector('.cc-coef').value=String(coef);
      if(editing!==id+':hours')row.querySelector('.cc-hours').value=hours==null?'':String(round(hours,6));
      row.querySelector('.cc-hours').placeholder=hours==null?'Not set':'';
      const delta=hours==null||startHours==null?null:round(hours-startHours,1),cell=row.querySelector('.cc-delta');
      cell.textContent=delta?signed(delta,1)+' h':'–';
      cell.className='cc-delta'+(delta<0?' is-down':delta>0?' is-up':'');
      cell.title=delta?`Was ${fmt(startHours,1)} h at ${fmt(start.coefs[id]||0,4)}`:'';
    });
    const result=check(state.coefs),values=FIELDS.map(f=>fieldHours(state,f.id,jira)),sumHours=values.reduce((s,n)=>s+(n??0),0);
    $('#cc-sum').textContent=fmt(result.sum,4);
    $('#cc-sum-hours').textContent=fmt(sumHours,1)+' h'+(values.includes(null)?' (known)':'');
    if(jira){
      const edited=state.total!==jira.total||FIELDS.some(f=>state.coefs[f.id]!==jira.coefs[f.id]||state.projected?.[f.id])||!peopleMatchBase();
      $('#cc-source').textContent=sample?`Sandbox sample · ${team.team} · Basket ${team.basket}. Fictional capacity, not your Jira data.`:`${team.team} · Basket ${team.basket} · ${jira.key}. ${edited?'Edited values are estimates; Jira changes only after Apply. Reload replaces these edits.':'Capacity, coefficients and hours loaded from Jira.'}`;
    }
    const box=$('#cc-check');
    box.className=result.ok?'cc-ok':'cc-warn';
    if(result.ok)box.innerHTML='<span class="cc-check-icon" aria-hidden="true">✓</span><div class="cc-check-copy"><strong>Capacity balanced</strong><span>Coefficients total 1</span></div>';
    else{
      const over=result.off>0,diff=Math.abs(result.off);
      const fixes=['buffer','tsr'].map(id=>{const f=FIELDS.find(x=>x.id===id);return balance(state.coefs,id)?`<button type="button" class="cc-balance" data-balance="${id}" title="${over?'Subtract':'Add'} ${fmt(diff,4)} ${over?'from':'to'} ${esc(f.label)} coefficient">${over?'Reduce':'Add to'} ${esc(f.label)}</button>`:'';}).filter(Boolean).join('');
      box.innerHTML=`<span class="cc-check-icon" aria-hidden="true">!</span><div class="cc-check-copy"><strong>${fmt(hoursFor(state.total,diff),1)} h ${over?'over capacity':'unallocated'}</strong><span>${fmt(sumHours,1)} / ${fmt(state.total,1)} h · Coefficients ${fmt(result.sum,4)} / 1</span></div>${fixes?`<div class="cc-check-actions" role="group" aria-label="Balance capacity">${fixes}</div>`:''}`;
    }
    if(jira&&result.ok&&values.some((n,i)=>n==null||Math.abs(n-hoursFor(state.total,state.coefs[FIELDS[i].id]))>0.05)){
      box.className='cc-warn';
      box.innerHTML='<div class="cc-check-copy"><strong>Coefficients balanced; check Jira hours</strong><span>Some recorded Jira hours are empty or differ from Capacity × coefficient. Recorded hours are kept until edited. Jira Recalculation updates its hours.</span></div>';
    }
    drawTeam(editing);
    save();
  }
  async function jiraRequest(action,body){
    const response=await fetch('/api/jira/calculator/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await response.json();
    if(!response.ok)throw Error(result.error||'Jira request failed.');
    return result;
  }
  async function reviewJira(){
    const button=$('#cc-apply'),status=$('#cc-jira-status'),box=$('#cc-jira-review');
    if(state?.invalidPeople?.size){status.textContent='Fix Plannable values (each must be between 0 and 1) before applying to Jira.';return;}
    button.disabled=true;box.replaceChildren();status.textContent='Reading Jira coefficients and Recalculation availability…';
    const changedResources=changedResourcesList();
    const context=team,version=generation,proposed=JSON.stringify({coefs:state.coefs,resources:changedResources});
    try{
      const payload={team:context.team,basket:context.basket,coefs:{...state.coefs},...(changedResources.length?{resources:changedResources}:{})};
      const result=await jiraRequest('review',payload);
      if(!box.isConnected||version!==generation||context!==team||proposed!==JSON.stringify({coefs:state.coefs,resources:changedResourcesList()}))return;
      status.textContent='';
      const resChanges=Array.isArray(result.resourceChanges)&&result.resourceChanges.length
        ?`<h4>Resource Plannable</h4><ul>${result.resourceChanges.map(c=>`<li>${esc(c.name||c.key)} (${esc(c.key)}): ${esc(c.before??'empty')} → ${esc(c.after)}</li>`).join('')}</ul>`:'';
      box.innerHTML=`<h3>Apply to ${esc(result.key)}</h3><ul>${result.changes.map(c=>`<li>${esc(c.field)}: ${esc(c.before??'empty')} → ${esc(c.after)}</li>`).join('')}</ul>${resChanges}<p>Saves ${resChanges?'changed Resource Plannable values and ':''}these four coefficients, then runs Recalculation in Jira. Capacity and hours entered here are estimates; Jira calculates its hours from its own Capacity.</p><button type="button" data-confirm-apply data-needs="publish">Save changes and recalculate</button> <button type="button" data-cancel-apply>Cancel</button>`;
      box.querySelector('[data-cancel-apply]').onclick=()=>box.replaceChildren();
      box.querySelector('[data-confirm-apply]').onclick=async()=>{
        if(version!==generation||context!==team||proposed!==JSON.stringify({coefs:state.coefs,resources:changedResourcesList()})){box.replaceChildren();return;}
        box.replaceChildren();button.disabled=true;button.dataset.applying='1';
        const scopeEl=button.closest('.cc-with-team')||button.closest('.cc-card');
        const inputs=[...scopeEl.querySelectorAll('input,button')];
        const disabled=inputs.map(e=>e.disabled);inputs.forEach(e=>e.disabled=true);
        status.textContent='Saving changes and running Recalculation…';
        try{const applied=await jiraRequest('apply',{token:result.token});status.textContent=applied.message;}
        catch(error){status.textContent=error.message+' If the request was interrupted, check Jira before retrying.';}
        finally{delete button.dataset.applying;inputs.forEach((e,i)=>e.disabled=disabled[i]);button.disabled=false;syncApplyEnabled();}
      };
    }catch(error){status.textContent=error.message;}
    finally{button.disabled=false;syncApplyEnabled();}
  }
  function drawTeam(editing){
    const aside=document.querySelector('.cc-team');
    if(!aside||!team)return;
    const label=`${esc(team.team||'')} · ${esc(team.basket||'')}`;
    if(!state){delete aside.dataset.ccPeopleKey;aside.innerHTML=`<h3>Team members</h3><p class="cc-team-meta">${label}</p><p>Load Jira capacity to calculate member shares.</p>`;return;}
    const list=state.people||[];
    if(!list.length){delete aside.dataset.ccPeopleKey;aside.innerHTML=`<h3>Team members</h3><p class="cc-team-meta">${label}</p><p class="cc-team-empty">No matching team resources saved yet. Refresh resources from Jira in Settings › Resource capacity.</p>`;return;}
    const tsrHours=fieldHours(state,'tsr',jira);
    if(tsrHours==null){delete aside.dataset.ccPeopleKey;aside.innerHTML=`<h3>Team members</h3><p class="cc-team-meta">${label}</p><p>Jira TSRCapacity is not set. Enter an estimate to calculate member shares.</p>`;return;}
    const shares=personShares(list,tsrHours);
    const peopleKey=(jira?.key||'')+'|'+list.map(p=>p.id).join(',');
    const baseById=new Map((state.basePeople||[]).map(p=>[p.id,p.plannable]));
    const noteText=`Edit Plannable (0–1) to scale Capacity and TSR shares.${jira?.hours.tsr!=null?` Loaded ${sample?'sample':'Jira'} TSRCapacity: ${fmt(jira.hours.tsr,1)} h.`:''}`;
    if(aside.dataset.ccPeopleKey!==peopleKey){
      aside.dataset.ccPeopleKey=peopleKey;
      const rows=shares.people.map(p=>{
        const edited=round(p.plannable,4)!==round(baseById.get(p.id),4);
        return `<li data-person-row="${esc(p.id)}"${edited?' class="is-edited"':''}><span class="cc-team-name" title="${esc(p.name)}">${esc(p.name)}</span><input class="cc-team-plan-input" type="number" min="0" max="1" step="0.05" inputmode="decimal" data-person-id="${esc(p.id)}" aria-label="Plannable for ${esc(p.name)}" value="${esc(fmt(p.plannable,4))}"><span class="cc-team-hours">${fmt(p.hours,1)} h</span></li>`;
      }).join('');
      aside.innerHTML=`<h3>Team members</h3><p class="cc-team-meta">${label} · ${shares.people.length} people</p>
        <div class="cc-team-head"><span>Name</span><span>Plannable</span><span>TSR</span></div><ul>${rows}</ul>
        <div class="cc-team-foot"><span>Total</span><span id="cc-team-total-plan">${fmt(shares.total,2)}</span><span id="cc-team-total-hours">${fmt(tsrHours,1)} h</span></div>
        <p id="cc-team-error" class="cc-team-error" role="alert"></p>
        <p class="cc-team-note">${esc(noteText)}</p>`;
      return;
    }
    const editingId=typeof editing==='string'&&editing.startsWith('person:')?editing.slice(7):'';
    for(const p of shares.people){
      const row=aside.querySelector(`li[data-person-row="${CSS.escape(p.id)}"]`);
      if(!row)continue;
      const edited=round(p.plannable,4)!==round(baseById.get(p.id),4);
      row.classList.toggle('is-edited',edited);
      const input=row.querySelector('.cc-team-plan-input');
      if(input&&p.id!==editingId){input.value=fmt(p.plannable,4);input.removeAttribute('aria-invalid');}
      const hoursEl=row.querySelector('.cc-team-hours');
      if(hoursEl)hoursEl.textContent=fmt(p.hours,1)+' h';
    }
    const totalPlan=aside.querySelector('#cc-team-total-plan');
    if(totalPlan)totalPlan.textContent=fmt(shares.total,2);
    const totalHoursEl=aside.querySelector('#cc-team-total-hours');
    if(totalHoursEl)totalHoursEl.textContent=fmt(tsrHours,1)+' h';
    const errBox=aside.querySelector('#cc-team-error');
    if(errBox&&!state.invalidPeople?.size)errBox.textContent='';
    const noteEl=aside.querySelector('.cc-team-note');
    if(noteEl)noteEl.textContent=noteText;
  }
  const standalone=()=>mount(document.getElementById('capacity-calc'));
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',standalone);else standalone();
})(typeof window!=='undefined'?window:globalThis);
