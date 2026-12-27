/* Shared Dev Stage planning for teams that plan together (BackOffice, WebPortal, ApiGateway, MobileApp).
 * While one of them is selected, Dev Stage cells of the others' Stories become editable wherever they
 * appear: as dependencies or in full view. The first edit copies the Story into the planned Stories
 * (see team_scope.adopt_shared_story); after that it is a normal queued edit sent by Apply to Jira.
 */
function sharesStages(actingTeam,storyTeam){
    if(!actingTeam||!storyTeam)return false;
    if(actingTeam===storyTeam)return true;
    const group=new Set(data?.sharedStageTeams||[]);
    return group.has(actingTeam)&&group.has(storyTeam);
}
function planningRecord(issueKey){
    return (data.stories||[]).find(s=>key(s)===issueKey)||(data.dependencies||[]).find(s=>key(s)===issueKey);
}
function planningEditTeam(record){
    const teams=typeof selectedPlanningTeams==='function'?selectedPlanningTeams():[team];
    if(teams.includes(record.Team))return record.Team;
    return teams.find(t=>hasTeam(record,t))||teams.find(t=>sharesStages(t,record.Team));
}
function canPlanSharedStage(record){
    const teams=typeof selectedPlanningTeams==='function'?selectedPlanningTeams():[team];
    return !!record&&teams.some(t=>t!==record.Team&&sharesStages(t,record.Team))&&record.Source==='Jira'
        &&!record['Dependency Unavailable']&&!record['Dependency Warning']&&!isCancelledStory(record);
}
// Dev Stage cell for dependency and full-view rows: a picker when this team may plan the Story.
function sharedStageCell(record){
    const planned=record&&(data.stories||[]).find(s=>key(s)===key(record));
    const current=planned||record;
    const stage=current?.['Dev Stage']||'';
    if(!canPlanSharedStage(current))return esc(stage||'—');
    const pending=!!planned?.['Local Dev Stage'];
    const teamPrefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';
    return `<button type="button" class="shared-stage ${pending?'is-pending':''}" data-shared-stage="${esc(key(current))}" aria-haspopup="listbox" title="${pending?'Edited, not yet in Jira. ':''}Set the Dev Stage for ${esc(key(current))} (${esc(teamPrefix)}${esc(current.Team)})">${esc(stage||'No stage')}<span aria-hidden="true">▾</span></button>`;
}
(() => {
    let menu=null;
    const close=()=>{menu?.remove();menu=null;};
    async function choose(issueKey,stage,button){
        close();
        button.disabled=true;
        try{
            // Only Dev Stage, like every Dev Stage save in this copy: Analysis, UX and Test are edited separately.
            const record=planningRecord(issueKey);
            if(!record||!canPlanSharedStage(record))return;
            await api('/api/stage',{key:issueKey,stage,actingTeam:planningEditTeam(record)});
            await refresh();render();
            const saved=(data.stories||[]).find(s=>key(s)===issueKey);
            const teamPrefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';
            message(saved&&!saved['Local Dev Stage']?`${issueKey}: back to the Jira value. Nothing to apply.`:`${issueKey}: Dev Stage ${stage||'cleared'} saved locally for ${teamPrefix}${saved?.Team||''}. Use Apply to Jira to send it.`);
        }catch(e){message(e.message);button.disabled=false;}
    }
    document.addEventListener('click',e=>{
        const button=e.target.closest?.('[data-shared-stage]');
        if(!button){if(menu&&!menu.contains(e.target))close();return;}
        e.stopPropagation();
        if(menu){close();return;}
        const issueKey=button.dataset.sharedStage,record=planningRecord(issueKey);
        const own=record?.Basket||String(record?.['Dev Stage']||'').split('-')[0]||basket;
        const options=['',...Array.from({length:8},(_,i)=>`${own}-0${i+1}`)];
        menu=document.createElement('ul');
        menu.className='shared-stage-menu';menu.setAttribute('role','listbox');menu.setAttribute('aria-label',`Dev Stage for ${issueKey}`);
        menu.innerHTML=options.map(o=>`<li role="option" tabindex="-1" data-value="${esc(o)}" aria-selected="${o===(record?.['Dev Stage']||'')}">${esc(o||'No stage')}</li>`).join('');
        menu.dataset.menuMeasuring='true';
        document.body.append(menu);
        const r=button.getBoundingClientRect();
        menu.style.top=`${r.bottom+window.scrollY+4}px`;menu.style.left=`${Math.max(8,Math.min(r.left,innerWidth-menu.offsetWidth-8))+window.scrollX}px`;
        const items=[...menu.children];
        (items.find(i=>i.getAttribute('aria-selected')==='true')||items[0]).focus({preventScroll:true});
        delete menu.dataset.menuMeasuring;
        menu.addEventListener('click',ev=>{const li=ev.target.closest('li');if(li){ev.stopPropagation();choose(issueKey,li.dataset.value,button);}});
        menu.addEventListener('keydown',ev=>{
            const i=items.indexOf(document.activeElement);
            if(ev.key==='ArrowDown'){ev.preventDefault();items[Math.min(items.length-1,i+1)].focus();}
            else if(ev.key==='ArrowUp'){ev.preventDefault();items[Math.max(0,i-1)].focus();}
            else if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();document.activeElement?.click();}
            else if(ev.key==='Escape'){ev.preventDefault();close();button.focus();}
        });
    },true);
    window.addEventListener('resize',close);
})();
