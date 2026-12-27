let jiraWriteMapping={},stageSaving=false,batchApplying=false,batchResults=[],batchStopRequested=false;
function managedStages(){return ['Dev Stage'];}
function draftStagePlan(story){
    const dev=story?.['Dev Stage']??'';
    if(dev!==''&&!/^\d+-0[1-8]$/.test(dev))return null;
    const plan={'Dev Stage':dev},reasons={},baseline=story['Jira Stage Values']||{};
    for(const label of ['Analysis Stage','UX Stage','Test Stage']){
        if(Object.hasOwn(baseline,label)&&(story[label]??'')!==baseline[label])plan[label]=story[label]??'';
        else reasons[label]='Edited separately.';
    }
    return {plan,reasons};
}
function plannedStageText(plan,label,reason){return plan&&!(label in plan)?`<span class="muted"${reason?` title="${esc(reason)}"`:''}>Not updated</span>`:esc(plan?.[label]||'');}
function stageRulesSettings(){return settingsHead('Stage mappings','Each stage is edited separately. Saving or clearing Dev Stage changes only Dev Stage.')+(jiraInfo?jiraWriteSettings():settingsGroup('Jira stage fields','Connect to Jira to choose stage field mappings.',''));}
function stageRuleShort(){return 'Manual stage editing';}
// Review the account's own projected drafts for all the selected teams and their shared-stage teams.
function pendingTeams(){return typeof selectedPlanningTeams==='function'?selectedPlanningTeams():[team];}
function onTeam(s){return pendingTeams().some(t=>typeof hasTeam==='function'?hasTeam(s,t):s.Team===t);}
function inPendingScope(s,teams){return teams.some(t=>(typeof hasTeam==='function'?hasTeam(s,t):s.Team===t)||(typeof sharesStages==='function'&&sharesStages(t,s.Team)));}
function pendingStageRows(){const teams=pendingTeams();return (data.stories||[]).filter(s=>s.Source==='Jira'&&s['Local Dev Stage']&&inPendingScope(s,teams));}
function jiraWriteSettings(){return settingsGroup('Jira stage fields','Dev Stage edits are private to your signed-in account, including when another person selects the same team. Apply changes to Jira publishes your reviewed edits.',`<div class="form-grid">${['Analysis Stage','UX Stage','Dev Stage','Test Stage'].map(label=>`<label>${label}${managedStages().includes(label)?"":" <small class=\"muted\">(not updated)</small>"}<select data-write-field="${label}"><option value="">Select stage field…</option>${jiraInfo.fields.filter(f=>({'Analysis Stage':['analysis stage','analyses stage'],'UX Stage':['ux stage'],'Dev Stage':['dev stage'],'Test Stage':['test stage']})[label].includes(f.name.trim().toLowerCase())).map(f=>`<option value="${esc(f.id)}" ${jiraWriteMapping[label]===f.id?'selected':''}>${esc(f.name)} (${esc(f.id)})</option>`).join('')}</select></label>`).join('')}</div><p class="muted">Blank Dev clears only Dev Stage. Analysis and Test are edited separately through their fields. UX Stage remains as read from Jira.</p><button class="primary" id="save-write-config" data-needs="settings">Save stage mappings</button>`);}
function pendingChangeLink(story,label,before,after,known=true){
    const oldValue=known?(String(fieldEditText(label,before))||'(blank)'):'Unknown',newValue=String(fieldEditText(label,after))||'(blank)';
    return `<button type="button" class="pending-jump pending-change-values" data-pending-jump="${esc(key(story))}" data-pending-field="${esc(label)}" aria-label="${esc(key(story)+': '+label+': '+oldValue+' → '+newValue+'. Show this field in the story row')}"><span class="pending-before"><small>From</small><span>${esc(oldValue)}</span></span><span class="pending-change-arrow" aria-hidden="true">→</span><span class="pending-after"><small>To</small><strong>${esc(newValue)}</strong></span></button>`;
}
function pendingStoryLink(story,field){return `<button type="button" class="pending-jump pending-story-link" data-pending-jump="${esc(key(story))}" data-pending-field="${esc(field)}" title="Show this change in the story row">${esc(key(story))}</button>`;}
// A draft the server refuses to apply as it stands (private_drafts.py), named in words beside the change.
function pendingConflictNote(story){return story['Draft Conflict']?`<small class="pending-conflict"><strong>Conflict:</strong> ${esc(story['Draft Conflict'])}</small>`:'';}
function pendingStageTable(rows){return `<div class="table-scroll"><table class="pending-review-table pending-stage-table"><thead><tr><th>Story</th><th>Team / Basket</th><th>Analysis</th><th>UX</th><th>Dev</th><th>Test</th><th>Action</th><th><span class="sr-only">Cancel</span></th></tr></thead><tbody>${rows.map(story=>{
    const placed=draftStagePlan(story),plan=placed?.plan,saved=story['Jira Stage Values']||{};
    const stageChange=label=>label==='Dev Stage'?pendingChangeLink(story,label,story['Jira Dev Stage'],story[label],Object.hasOwn(story,'Jira Dev Stage')):!plan?'<span class="muted">Not available</span>':!Object.hasOwn(plan,label)?plannedStageText(plan,label,placed.reasons[label]):pendingChangeLink(story,label,saved[label],plan[label],Object.hasOwn(saved,label));
    return `<tr class="pending-change-row" data-pending-key="${esc(key(story))}" data-pending-field="Dev Stage"><td>${pendingStoryLink(story,'Dev Stage')}</td><td>${esc(story.Team)} / ${esc(story.Basket)}</td><td>${stageChange('Analysis Stage')}</td><td>${stageChange('UX Stage')}</td><td>${stageChange('Dev Stage')}</td><td>${stageChange('Test Stage')}</td><td>${!plan?'Dev Stage must use basket-01 through basket-08.':(story['Dev Stage']===''?'Clear ':'Set ')+Object.keys(plan).map(label=>label.split(' ')[0]).join(', ')}</td><td>${pendingCancelButton(`data-discard-stage="${esc(key(story))}"`,`Cancel the stage draft of ${key(story)}`)}</td></tr>${story['Draft Conflict']?`<tr class="pending-conflict-row"><td colspan="8">${pendingConflictNote(story)}</td></tr>`:''}`;
}).join('')}</tbody></table></div>`;}
function pendingCancelButton(attrs,label){return `<button type="button" class="danger-link" ${attrs} aria-label="${esc(label)}" ${stageSaving||batchApplying?'disabled':''}>Cancel</button>`;}
// Stories with queued edits of other fields (Summary, Assignee, Priority, …); see jira_fields.py.
// Like Dev Stages, this includes edits to the other shared teams' Stories.
function pendingFieldRows(){const teams=pendingTeams();return (data.stories||[]).filter(s=>s.Source==='Jira'&&Object.keys(s['Jira Values']||{}).length&&inPendingScope(s,teams));}
function fieldEditText(label,value){if(label==='Assignee')return value?.displayName||value?.name||'';if(Array.isArray(value))return value.join(', ');return value??'';}
function pendingFieldTable(rows){return `<div class="table-scroll"><table class="pending-review-table"><thead><tr><th>Story</th><th>Field</th><th>Change</th><th><span class="sr-only">Cancel</span></th></tr></thead><tbody>${rows.flatMap(story=>Object.entries(story['Jira Values']).map(([label,was])=>`<tr class="pending-change-row" data-pending-key="${esc(key(story))}" data-pending-field="${esc(label)}"><td>${pendingStoryLink(story,label)}</td><td>${esc(label)}</td><td>${pendingChangeLink(story,label,was,label==='Assignee'?{displayName:story.Assignee,name:story['Assignee ID']}:story[label])}${pendingConflictNote(story)}</td><td>${pendingCancelButton(`data-undo-field="${esc(key(story))}" data-field="${esc(label)}"`,`Cancel the ${label} edit of ${key(story)}`)}</td></tr>`)).join('')}</tbody></table></div>`;}
let pendingJumpCleanup=null,pendingJumpSequence=0;
// Navigation uses only the signed-in account's existing projected pending rows.
// It changes presentation state, never draft values, baselines or Jira.
function jumpToPendingChange(storyKey,label){
    const story=[...pendingStageRows(),...pendingFieldRows()].find(record=>key(record)===storyKey);
    if(!story)return;
    const navigation=++pendingJumpSequence,accountEpoch=typeof workspaceEpoch==='undefined'?0:workspaceEpoch;
    pendingJumpCleanup?.();
    const targetBasket=typeof storyBasket==='function'?storyBasket(story):story.Basket;
    if(targetBasket&&targetBasket!==basket){basket=targetBasket;if(typeof renderBasketOptions==='function')renderBasketOptions();}
    if(!onTeam(story)&&typeof planningTeams!=='undefined'&&typeof availableTeams==='function'&&availableTeams().includes(story.Team))planningTeams=[...new Set([...planningTeams,story.Team])];
    let cleared=false;
    if(typeof filteredPlanningStories==='function'&&!filteredPlanningStories().some(record=>key(record)===storyKey)){
        query='';change=null;
        if(typeof frameworkSkillFilter!=='undefined')frameworkSkillFilter='all';
        if(typeof storyIndicatorFilter!=='undefined')storyIndicatorFilter='all';
        if(typeof columnFilters!=='undefined')columnFilters.clear();
        const search=document.querySelector('#search');if(search)search.value='';
        cleared=true;
    }
    if(typeof bugState!=='undefined')bugState.on=false;
    const groupKey=group==='Change'?story.Change:group==='Business Service'?story['Business Service']:story['Dev Stage'];
    collapsed.delete(groupKey);collapsed.delete(String(groupKey));
    window.revealPlanningPage?.(storyKey);
    selected=storyKey;pendingReviewOpen=true;render();
    const column=window.PIPlannerHierarchyColumns?.revealField(label);
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
        if(navigation!==pendingJumpSequence||accountEpoch!==(typeof workspaceEpoch==='undefined'?0:workspaceEpoch))return;
        const row=[...document.querySelectorAll('table.stories:not(.story-floating-clone) tbody tr[data-key]')].find(node=>node.dataset.key===storyKey);
        if(!row){message('This pending story is not available in the current planning view.',{tone:'warning'});return;}
        const cell=[...row.cells].find(node=>(node.dataset.extraCol||node.dataset.col)===column);
        const reduce=window.PIPlannerMotion?.light?.()||window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,behavior=reduce?'auto':'smooth';
        row.classList.add('pending-jump-row');cell?.classList.add('pending-jump-field');
        const previousTabIndex=row.getAttribute('tabindex');row.tabIndex=-1;row.focus({preventScroll:true});
        row.scrollIntoView({block:'center',inline:'nearest',behavior});
        const scroller=row.closest('.table-scroll');
        if(cell&&scroller&&getComputedStyle(cell).position!=='sticky'){
            const bounds=scroller.getBoundingClientRect(),box=cell.getBoundingClientRect();
            const pinned=[...row.cells].filter(node=>getComputedStyle(node).position==='sticky');
            const pinnedWidth=Math.max(0,...pinned.map(node=>node.getBoundingClientRect().right-bounds.left));
            const available=Math.max(0,scroller.clientWidth-pinnedWidth);
            const left=scroller.scrollLeft+box.left-bounds.left-pinnedWidth-Math.max(0,(available-box.width)/2);
            // The mirrored top scrollbars synchronise with immediate scrollLeft
            // updates; smooth horizontal scrolling would cancel itself on each sync.
            scroller.scrollTo({left:Math.max(0,left),behavior:'instant'});
        }
        if(cleared)message(storyKey+': planning filters cleared to show this change.',{tone:'info'});
        const timer=setTimeout(()=>pendingJumpCleanup?.(),6000);
        pendingJumpCleanup=()=>{clearTimeout(timer);row.classList.remove('pending-jump-row');cell?.classList.remove('pending-jump-field');if(previousTabIndex===null)row.removeAttribute('tabindex');else row.setAttribute('tabindex',previousTabIndex);pendingJumpCleanup=null;};
    }));
}
// Dialog text for Discard pending changes: what would be discarded.
function pendingSummary(){
    const rows=pendingStageRows(),fieldRows=pendingFieldRows(),stories=new Set([...rows,...fieldRows].map(key)).size;
    const edits=fieldRows.reduce((n,s)=>n+Object.keys(s['Jira Values']).length,0);
    const parts=[rows.length?`${rows.length} stage ${rows.length===1?'draft':'drafts'}`:'',edits?`${edits} field ${edits===1?'edit':'edits'}`:''].filter(Boolean);
    return `Discard your pending changes for ${stories} ${stories===1?'story':'stories'} (${parts.join(', ')})?`;
}
let pendingReviewOpen=false;
function jiraSyncControl(){const rows=pendingStageRows(),fieldRows=pendingFieldRows(),total=new Set([...rows,...fieldRows].map(key)).size;return `<section class="batch-panel"><div class="jira-sync-control" data-pending="${total}" data-applying="${batchApplying?1:0}"><div class="sp-noise-frame"><button type="button" data-needs="publish" class="sp-noise-button" id="apply-jira-batch" title="Apply ${total} pending ${total===1?'change':'changes'} to Jira" aria-label="${batchApplying?'Applying to Jira':`Apply ${total} pending ${total===1?'change':'changes'} to Jira`}" ${stageSaving||batchApplying||!total?'disabled':''}>${spIcon('check-circle',{size:'md'})}<span>${batchApplying?'Applying…':'Apply'} (${total})</span></button></div>${batchApplying?'<button type="button" id="stop-jira-batch">Stop after current issue</button>':''}<button type="button" data-needs="edit" class="danger-button" id="discard-pending" aria-label="Discard your pending changes" title="Discard your pending changes" ${stageSaving||batchApplying||!total?'disabled':''}>${spIcon('reopen',{size:'md'})}<span>Discard</span></button>${!jiraInfo?'<button id="sync-connect">Connect Jira</button>':''}</div>${total?`<details id="pending-review"${pendingReviewOpen?' open':''}><summary class="pending-review-trigger" aria-label="Review ${total} ${total===1?'story':'stories'} with pending changes" title="Review ${total} ${total===1?'story':'stories'} with pending changes">${spIcon('document',{size:'sm'})}<span>Pending</span><span class="pending-review-count">${total}</span>${spIcon('chevron',{size:'xs',className:'pending-review-chevron'})}</summary>${rows.length?`<h3 class="pending-heading">Stages</h3>${pendingStageTable(rows)}`:''}${fieldRows.length?`<h3 class="pending-heading">Field edits</h3>${pendingFieldTable(fieldRows)}`:''}</details>`:''}${applyResultsPanel()}</section>`;}
function stageScheduleInfo(s){const pending=!!s['Local Dev Stage'],placed=pending?draftStagePlan(s):null,plan=pending?placed?.plan:s,shown=l=>pending?plannedStageText(plan,l,placed?.reasons?.[l]):esc(plan?.[l]||'');return `<div class="stage-schedule"><span>Analysis: ${shown('Analysis Stage')}</span><span>UX: ${shown('UX Stage')}</span><span>Dev: ${esc(s['Dev Stage']||'')}</span><span>Test: ${shown('Test Stage')}</span><strong>${pending?'Your private draft':'Shared saved values'}</strong><button data-needs="edit" id="queue-clear-stages" ${stageSaving||batchApplying?'disabled':''}>Queue clear Dev Stage</button>${jiraInfo&&s.Source==='Jira'?'<button id="stage-check">Check Jira save status</button>':''}${pending?`<small>${!plan?'Dev Stage must use basket-01 through basket-08.':s['Dev Stage']===''?`Apply changes to Jira will clear ${Object.keys(plan).map(l=>l.split(' ')[0]).join(', ')} for this Story.`:'Use Apply changes to Jira when all your Dev Stages are ready.'}</small>`:''}</div>`;}
function bindStageSync(){
    document.querySelectorAll('[data-write-field]').forEach(el=>el.onchange=()=>{jiraWriteMapping[el.dataset.writeField]=el.value});
    $('#save-write-config')?.addEventListener('click',async()=>{try{await api('/api/jira/write-config',{mapping:jiraWriteMapping});message('Stage mappings saved. Use Apply changes to Jira in Planning when your drafts are ready.')}catch(e){message(e.message)}});
    $('#sync-connect')?.addEventListener('click',()=>{openSettings('jira');jiraLogin()});
    $('#apply-jira-batch')?.addEventListener('click',applyStageBatch);
    $('#stop-jira-batch')?.addEventListener('click',()=>{batchStopRequested=true;message('Stopping after the current issue finishes verification.',{tone:'info',sticky:true});});
    $('#discard-pending')?.addEventListener('click',discardPendingChanges);
    $('#pending-review')?.addEventListener('toggle',e=>{pendingReviewOpen=e.target.open});
    $('#pending-review')?.addEventListener('click',event=>{
        if(event.target.closest('[data-discard-stage],[data-undo-field]'))return;
        const button=event.target.closest('[data-pending-jump]');
        if(button){event.preventDefault();pendingReviewOpen=false;event.currentTarget.open=false;jumpToPendingChange(button.dataset.pendingJump,button.dataset.pendingField);return;}
        const row=event.target.closest('[data-pending-key]');
        if(row&&!event.target.closest('a,button,input,select,textarea')&&!window.getSelection?.()?.toString()){pendingReviewOpen=false;event.currentTarget.open=false;jumpToPendingChange(row.dataset.pendingKey,row.dataset.pendingField);}
    });
    document.querySelectorAll('[data-discard-stage]').forEach(b=>b.onclick=()=>cancelStageDraft(b.dataset.discardStage));
    document.querySelectorAll('[data-undo-field]').forEach(b=>b.onclick=()=>cancelFieldEdit(b.dataset.undoField,b.dataset.field));
    document.querySelectorAll('[data-check-save]').forEach(b=>b.onclick=()=>checkJiraSaveStatus(b.dataset.checkSave));
    $('#queue-clear-stages')?.addEventListener('click',async()=>{const s=current();if(s)await saveDevelopmentStage(s,'')});
    $('#stage-check')?.addEventListener('click',async()=>{const s=current();if(!s)return;try{const result=await api('/api/jira/stage-status',{key:key(s)});await refresh();message(result.message)}catch(e){message(e.message)}});
    if(stageSaving||batchApplying)document.querySelectorAll('.stage').forEach(x=>x.disabled=true);
}
// A redraw replaces the control the keyboard was on. A stage chosen from a Story's Dev Stage cell returns the
// keyboard to that cell (storyFocusMark and restoreStoryFocus in app.js); cancelling a change from the Pending list
// returns it to the Pending button. Neither takes the keyboard from where the person has already moved on to.
function focusPendingReview(){const active=document.activeElement;if(!active||active===document.body||!active.isConnected||active.disabled)document.querySelector('#pending-review > summary')?.focus({preventScroll:true});}
async function saveDevelopmentStage(story,stage){
    if(stageSaving||batchApplying)return;
    const storyKey=key(story),focus=typeof storyFocusMark==='function'?storyFocusMark():null,fromStageCell=focus?.key===storyKey&&focus.column==='dev-stage';
    stageSaving=true;document.querySelectorAll('.stage').forEach(x=>x.disabled=true);
    // planning-flow.js marks the cell while it saves and flashes it once the private draft is stored.
    let stored=false;window.PIPlannerFlow?.saving(storyKey,'dev-stage');
    try{
        await api('/api/stage',{key:storyKey,stage});stored=true;await refresh({renderNow:false});
        const saved=(data.stories||[]).find(x=>key(x)===storyKey);
        if(story.Source==='Jira'&&saved&&!saved['Local Dev Stage'])message(`${storyKey}: back to the Jira value. Nothing to apply.`,{tone:'info'});
        else message(story.Source!=='Jira'?`${storyKey}: saved locally. Only imported Jira Stories can be applied.`:stage===''?`${storyKey}: clearing ${managedStages().map(l=>l.split(' ')[0]).join(', ')} is queued. Click Apply changes to Jira when ready.`:`${storyKey}: local draft saved. Jira has not been changed.`,{tone:'success'});
    }
    catch(error){message(error.message,{tone:'warning'})}finally{stageSaving=false;render();if(fromStageCell)restoreStoryFocus(focus);if(stored)window.PIPlannerFlow?.flash([storyKey],'dev-stage');}
}
// Discard pending changes: everything Apply to Jira would send goes back to the Jira values. Jira is not changed.
function discardPendingChanges(){
    if(stageSaving||batchApplying)return;
    const keys=[...new Set([...pendingStageRows(),...pendingFieldRows()].map(key))];
    if(!keys.length)return;
    // The dialog's own Cancel would read as "cancel the changes" here, so both buttons say what they do.
    modal('Discard your pending changes?',`<p><strong>${esc(pendingSummary())}</strong></p><p>Only your drafts are discarded. The shared saved values are shown again; Jira is not changed.</p>`,async()=>{
        const result=await api('/api/pending/discard',{keys});batchResults=[];message(result.message,{tone:'info'});
    },'Discard drafts');
    const submit=$('#submit'),keep=$('#cancel');submit.classList.add('danger-button');keep.textContent='Keep drafts';
    $('#modal').addEventListener('close',()=>{submit.classList.remove('danger-button');keep.textContent='Cancel';},{once:true});
}
async function cancelStageDraft(storyKey){
    if(stageSaving||batchApplying)return;
    try{const result=await api('/api/pending/discard',{keys:[storyKey],only:'stage'});await refresh();message(result.count?`${storyKey}: your stage draft cancelled. Jira has not been changed.`:`${storyKey}: nothing to cancel.`,{tone:'info'});focusPendingReview();}
    catch(error){message(error.message,{tone:'warning'})}
}
async function cancelFieldEdit(storyKey,field){
    if(stageSaving||batchApplying)return;
    try{await api('/api/field-edit',{key:storyKey,field,value:null});await refresh();message(`${storyKey}: ${field} edit cancelled. Jira has not been changed.`,{tone:'info'});focusPendingReview();}
    catch(error){message(error.message,{tone:'warning'})}
}
// ---- Reviewed Apply: what will be sent, and what happened to each issue, in words ----
const APPLY_REVIEW_LIMIT=50; // jira_apply.MAX_ISSUES
// A reviewed value as the Pending list shows it: a person's name, labels in a row, "(blank)" for nothing.
function reviewValueText(label,value){
    const shown=value&&typeof value==='object'&&!Array.isArray(value)&&label!=='Assignee'?JSON.stringify(value):fieldEditText(label,value);
    return String(shown??'')===''?'(blank)':String(shown);
}
// The Review Jira updates dialog: the changes first, one row per field under its story's key and title, then
// how a batch behaves. Jira's request estimate (jira_apply.estimated_calls) stays on screen underneath for operators.
function applyReviewHtml(review){
    const items=review.items||[],changes=items.reduce((n,item)=>n+item.changes.length,0),count=(n,one,many)=>`${n} ${n===1?one:many}`;
    const summaryOf=k=>(data.stories||[]).find(s=>key(s)===k)?.Summary||'';
    const groups=items.map(item=>`<tbody><tr class="apply-review-story"><th scope="rowgroup" colspan="3"><span class="apply-review-key">${esc(item.key)}</span>${summaryOf(item.key)?`<span class="apply-review-summary" dir="auto">${esc(summaryOf(item.key))}</span>`:''}</th></tr>${item.changes.map(c=>`<tr><td>${esc(c.field)}</td><td class="apply-review-from">${esc(reviewValueText(c.field,c.before))}</td><td class="apply-review-to"><strong>${esc(reviewValueText(c.field,c.after))}</strong></td></tr>`).join('')}</tbody>`).join('');
    if(!items.length)return `<div class="apply-review"><p class="apply-review-lead"><strong>Nothing to send.</strong> Your pending drafts do not change a Jira field that Apply writes.</p></div>`;
    return `<div class="apply-review"><p class="apply-review-lead"><strong>${count(items.length,'story','stories')} · ${count(changes,'change','changes')}</strong> will be sent to Jira from your private drafts.</p>${review.remaining>0?`<p class="apply-review-more">${count(review.remaining,'more story waits','more stories wait')} for a separate review (${APPLY_REVIEW_LIMIT} at a time).</p>`:''}<div class="table-scroll apply-review-scroll" tabindex="0" role="group" aria-label="Changes to send to Jira"><table class="apply-review-table"><thead><tr><th scope="col">Field</th><th scope="col">From</th><th scope="col">To</th></tr></thead>${groups}</table></div><p class="apply-review-note">Each story is checked against Jira just before it is sent. If one cannot be applied, the batch stops there: stories already applied stay saved and the rest stay pending. Values that already match Jira are skipped.</p><p class="apply-review-load">Jira load: up to ${count(review.writeOperations,'write','writes')}, about ${count(review.estimatedCalls,'request','requests')} (at most ${review.maxCallsWithReadRetries} with read retries). For the same change on many issues, consider Jira’s native bulk edit, then Refresh Jira and reconcile your drafts.</p></div>`;
}
// One issue's result. jira_apply.py reports every failure after a write was attempted as JIRA_UNCONFIRMED; its
// other JIRA_* and APPLY_* errors, an access refusal and an issue the account cannot see are raised before
// anything is sent. No usable answer (server unreachable, unexpected reply) counts as unconfirmed, because the
// write may have gone out. Each state has its own words; colour only repeats them.
const APPLY_STATUS={applied:'Applied',unchanged:'Already in Jira',conflict:'Conflict, not sent','not-sent':'Not sent',unconfirmed:'Unconfirmed',checked:'Checked'};
function applyOutcome(result,error){
    if(!error){
        const state=result?.noOp?'unchanged':'applied',newerDraft=!!result?.newerDraft;
        return {state,ok:true,newerDraft,status:APPLY_STATUS[state]+(newerDraft?'; newer draft pending':''),message:result?.message||''};
    }
    const code=String(error.code||'');
    const state=code==='JIRA_CONFLICT'?'conflict':code!=='JIRA_UNCONFIRMED'&&(/^(JIRA|APPLY)_/.test(code)||code==='ACCESS_DENIED'||code==='NOT_VISIBLE')?'not-sent':'unconfirmed';
    return {state,ok:false,newerDraft:false,status:APPLY_STATUS[state],message:error.message||'No details were returned.'};
}
// The message when a reviewed batch ends: what reached Jira, what stopped it and what is still pending.
function applyBatchSummary(results,total,{stopped=false,remaining=0}={}){
    const stories=n=>`${n} ${n===1?'story':'stories'}`,sentence=text=>/[.!?]$/.test(text)?text:text+'.';
    const failed=results.find(r=>!r.ok),done=results.filter(r=>r.ok),left=Math.max(0,total-results.length);
    const written=done.filter(r=>r.state==='applied').length,same=done.length-written;
    const reached=[written?`${stories(written)} applied to Jira`:'',same?`${stories(same)} already matched Jira, nothing sent`:''].filter(Boolean).join('; ');
    const waiting=left?` ${stories(left)} not attempted.`:'';
    // The server's own words for an unconfirmed save usually name the check already; then only say where it is.
    const next=failed?.state!=='unconfirmed'?'Unapplied drafts are kept.':/check jira save status/i.test(failed.message)?'The button is beside it under Last apply results.':'Use Check Jira save status under Last apply results before applying it again.';
    if(failed)return {tone:'warning',text:`Stopped at ${failed.key}: ${failed.status}. ${sentence(failed.message)}${reached?` Before it, ${reached}.`:''}${waiting} ${next}`};
    if(stopped&&left)return {tone:'info',text:`Stopped as you asked.${reached?` ${reached}.`:''}${waiting} Unapplied drafts are kept.`};
    if(!done.length)return {tone:'info',text:'Nothing was sent to Jira.'};
    const newer=done.filter(r=>r.newerDraft).length;
    return {tone:'success',text:`${reached}.${newer?` ${stories(newer)} edited meanwhile ${newer===1?'keeps':'keep'} a newer draft pending.`:''}${remaining>0?` ${stories(remaining)} more still pending: use Apply again to review ${remaining===1?'it':'them'}.`:''}`};
}
function applyResultsPanel(){
    if(!batchResults.length)return '';
    return `<details open class="apply-results"><summary>Last apply results</summary><ul class="batch-results">${batchResults.map(r=>`<li class="apply-result is-${esc(r.state)}">${jiraLink(r.key)} <strong class="apply-status">${esc(r.status)}</strong> — ${esc(r.message)}${r.state==='unconfirmed'?` <button type="button" class="apply-check" data-check-save="${esc(r.key)}" ${stageSaving||batchApplying?'disabled':''}>Check Jira save status</button>`:''}</li>`).join('')}</ul></details>`;
}
// Reads Jira for the signed-in account's unconfirmed save of one issue; it never writes. A match clears the draft.
async function checkJiraSaveStatus(storyKey){
    if(stageSaving||batchApplying)return;
    try{
        const result=await api('/api/jira/stage-status',{key:storyKey}),entry=batchResults.find(r=>r.key===storyKey);
        if(entry)Object.assign(entry,{state:'checked',status:APPLY_STATUS.checked,message:result.message});
        await refresh();
        message(`${storyKey}: ${result.message}`,{tone:/differ/i.test(result.message)?'warning':/confirmed|verified/i.test(result.message)?'success':'info'});
    }catch(error){message(`${storyKey}: ${error.message}`,{tone:'warning'})}
}
async function applyStageBatch(){
    if(stageSaving||batchApplying)return;
    if(!jiraInfo){openSettings('jira');jiraLogin();return}
    const keys=[...new Set([...pendingStageRows(),...pendingFieldRows()].map(key))];
    if(!keys.length)return;
    try{
        const review=await api('/api/jira/apply-review',{keys:keys.slice(0,APPLY_REVIEW_LIMIT)});
        review.remaining=keys.length-review.uniqueIssues;
        modal('Review Jira updates',applyReviewHtml(review),()=>{$('#modal').close();return runReviewedBatch(review)},'Apply reviewed changes');
    }catch(error){message(error.message,{tone:'warning'})}
}
async function runReviewedBatch(review){
    if(stageSaving||batchApplying)return;
    const items=review.items;batchApplying=true;batchStopRequested=false;batchResults=[];render();
    try{
        for(let i=0;i<items.length;i++){
            if(batchStopRequested)break;
            const item=items[i];message(`Applying ${i+1} of ${items.length}: ${item.key}…`,{tone:'info',sticky:true});
            let outcome;
            try{outcome=applyOutcome(await api('/api/jira/apply-issue',{key:item.key,token:review.token,apply:true}));}
            catch(error){outcome=applyOutcome(null,error);}
            batchResults.push({key:item.key,...outcome});
            // Stop on every failure, including structured cooldown, conflict and uncertain outcomes.
            if(!outcome.ok)break;
            render();
        }
        await refresh();
        const summary=applyBatchSummary(batchResults,items.length,{stopped:batchStopRequested,remaining:review.remaining});
        message(summary.text,{tone:summary.tone});
    }catch(error){message(error.message,{tone:'warning'})}finally{batchApplying=false;render()}
}
