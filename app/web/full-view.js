/* Full view: under each Change, also show the other teams' Stories in the same basket (read-only,
 * except for the shared teams: BackOffice, WebPortal, ApiGateway and MobileApp edit each other's).
 * The server fetches them on Jira refresh while full view is on and stores them with dependency
 * records (Context: change-child); here they are added after the team's own rows.
 */
function fullViewEnabled(){return !!data?.fullView;}
function fullViewChildren(changeKey,ownRows){
    if(!fullViewEnabled()||group!=='Change'||!changeKey)return [];
    const own=new Set(planningScopeStories().map(key));
    const teams=new Set(selectedPlanningTeams());
    const q=(query||'').toLowerCase();
    // Other teams' Stories may already be planned here (imported by that team) or only fetched as context.
    const pool=new Map([...(data.dependencies||[]),...(data.stories||[])].map(d=>[key(d),d]));
    return [...pool.values()]
        .filter(d=>d.Change===changeKey&&!own.has(key(d))&&!teams.has(d.Team)&&(!d.Basket||d.Basket===basket))
        .filter(d=>!q||Object.values(d).join(' ').toLowerCase().includes(q))
        .sort((a,b)=>key(a).localeCompare(key(b),undefined,{numeric:true}));
}
function fullViewNote(changeKey,ownRows){
    const n=fullViewChildren(changeKey,ownRows).length;
    return n?`<span aria-hidden="true">·</span><span class="group-other-teams">+${n} from other teams</span>`:'';
}
function fullViewRows(changeKey,ownRows){
    // Same cell order as a story row, so column choices, order and widths apply unchanged.
    // Each row can open its own predecessors (above) and successors (below), like the team's stories.
    const hierarchy=planningHierarchy();
    return fullViewChildren(changeKey,ownRows).map(d=>dependencyTableRows(key(d),'table',[key(d)],'predecessor')+hierarchy.row(d,{
        externalTeam:d.Team||'',editable:typeof canPlanSharedStage==='function'&&canPlanSharedStage(d)
    })+dependencyTableRows(key(d),'table',[key(d)],'successor')).join('');
}
function viewSettings(){
    const on=fullViewEnabled();
    return settingsHead('Planning view','Choose what the Planning tab shows.')
      +settingsGroup('Full view','Show every team’s stories under each Change, not only your team’s.',
      `<label class="view-switch"><input type="checkbox" id="full-view-toggle" data-needs="settings" ${on?'checked':''}><span class="view-switch-track" aria-hidden="true"></span><span>Full view ${on?'on':'off'}</span></label>
      <p>Other teams’ stories are read-only and don’t count toward your capacity. ${esc((data?.sharedStageTeams||window.PIPlannerConfig?.sharedStageTeams||['BackOffice','WebPortal','ApiGateway','MobileApp']).join(', '))} can edit each other’s stories: Dev Stage and the other editable columns.</p>
      <p class="muted">After turning it on, use Refresh Jira so the other teams’ stories are loaded.</p>`);
}
document.addEventListener('change',async e=>{
    if(e.target?.id!=='full-view-toggle')return;
    const input=e.target;input.disabled=true;
    try{const result=await api('/api/view-settings',{fullView:input.checked});await refresh();render();message(result.message)}
    catch(error){input.checked=!input.checked;message(error.message)}
    finally{input.disabled=false}
});
