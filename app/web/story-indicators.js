let storyIndicatorFilter='all', reopenBugStoryKeys=null, reopenRcBugsDoneDetails=null, reopenBugStoryScope='', reopenBugLookupError='', reopenBugLookupLoading=false, reopenBugLookupToken=0;
function isStoryBugScenario(value){return value==='reopenBugExclusion'||value==='reopenRcBugsDone';}
function currentStoryBugScope(){
    const teams=typeof selectedPlanningTeams==='function'?selectedPlanningTeams():[team];
    return `${team}|${[...teams].sort().join(',')}|${basket}|${workspaceAccount||''}|${workspaceEpoch||0}`;
}
function resetStaleStoryBugScenario(){
    if(!reopenBugStoryScope||reopenBugStoryScope===currentStoryBugScope())return;
    if(reopenBugStoryKeys||reopenRcBugsDoneDetails)reopenBugLookupToken++;
    if(isStoryBugScenario(storyIndicatorFilter))storyIndicatorFilter='all';
    reopenBugStoryKeys=null;reopenRcBugsDoneDetails=null;reopenBugStoryScope='';reopenBugLookupLoading=false;reopenBugLookupError='';
}
let indicatorIndex=null,indicatorCache=new Map();
// [value, label, icon, tone] — icons and tones come from the icon design system (icons.js / icons.css).
const storyIndicatorFilters=[['all','All dependency states','layers','neutral'],['hasDependencies','Has dependencies','link','info'],['stageConflict','Dev Stage conflicts','alert','danger'],['delayed','Delayed','clock','danger'],['delayed:analyse','Analyse delayed','clock','danger'],['delayed:dev','Dev delayed','clock','danger'],['delayed:test','Test delayed','clock','danger'],['delayed:design','Design delayed','clock','danger'],['reopenBugExclusion','Reopened · bug severity/priority exception','alert','waiting'],['reopenRcBugsDone','Reopened · all RC bugs done (ready to test)','forward','success']];
const reopenBugScenarioRule='Story status is Reopen and at least one linked bug has known severity other than Critical or Blocker, or known priority other than Urgent.';
const RC_BUG_LINK_WORDS=new Set(['relates to','is blocked by']);
const RC_BUG_SEVERITIES=new Set(['blocker','critical','destructive']);
const RC_BUG_DONE_STATUSES=new Set(['ready to test','closed','rejected','cancelled','canceled']);
const reopenRcBugsDoneRule='Story status is Reopen, at least one directly linked Bug via "relates to" or "is blocked by" is an RC bug (Severity Blocker, Critical, or Destructive, or Priority Urgent), and every such RC bug is Ready to Test, Closed, Rejected, or Cancelled.';
function matchesReopenBugScenario(status,bugs){
    return String(status||'').trim().toLowerCase()==='reopen'&&(bugs||[]).some(b=>{
        const severity=String(b.severity||'').trim().toLowerCase(),priority=String(b.priority||'').trim().toLowerCase();
        return (severity&&severity!=='critical'&&severity!=='blocker')||(priority&&priority!=='urgent');
    });
}
function isRcLinkedBug(bug){
    return Array.isArray(bug?.relations)&&bug.relations.some(r=>RC_BUG_LINK_WORDS.has(String(r||'').trim().toLowerCase().replace(/\s+/g,' ')));
}
function isRcBug(bug){
    const severity=String(bug?.severity||'').trim().toLowerCase(),priority=String(bug?.priority||'').trim().toLowerCase();
    return RC_BUG_SEVERITIES.has(severity)||priority==='urgent';
}
function evaluateReopenRcBugsDone(status,bugs,unverifiedLinks){
    if(String(status||'').trim().toLowerCase()!=='reopen')return null;
    if(Array.isArray(unverifiedLinks)&&unverifiedLinks.length)return null;
    const rcKeys=[];
    for(const bug of bugs||[]){
        if(!isRcLinkedBug(bug))continue;
        const severity=String(bug.severity||'').trim().toLowerCase();
        const priority=String(bug.priority||'').trim().toLowerCase();
        const done=RC_BUG_DONE_STATUSES.has(String(bug.status||'').trim().toLowerCase().replace(/\s+/g,' '));
        if(isRcBug(bug)){
            if(!done)return null;
            rcKeys.push(bug.key||'bug');
        }else if(!done&&(!severity||!priority)){
            return null;
        }
    }
    return rcKeys.length?rcKeys:null;
}
function matchesReopenRcBugsDone(status,bugs,unverifiedLinks){
    return !!evaluateReopenRcBugsDone(status,bugs,unverifiedLinks);
}
function storyRcBugsDoneKeys(story){
    if(!reopenRcBugsDoneDetails)return null;
    resetStaleStoryBugScenario();
    return reopenRcBugsDoneDetails?.get(key(story))||null;
}
function storyHasRcBugsDoneBadge(story){
    return !!storyRcBugsDoneKeys(story);
}
function dependencyStage(value){
    const match=/^(\d+)-(0[1-8])$/.exec(String(value||'').trim());
    return match?[Number(match[1]),Number(match[2])]:null;
}
function compareDependencyStages(a,b){return a[0]===b[0]?a[1]-b[1]:a[0]-b[0];}
function storyIndicators(story,index=dependencyIndex()){
    if(!index||typeof index.links!=='function')index=dependencyIndex(); // Array.map also passes a numeric index.
    if(indicatorIndex!==index){indicatorIndex=index;indicatorCache=new Map();}
    const issueKey=key(story);
    if(!indicatorCache.has(issueKey))indicatorCache.set(issueKey,PIPlannerStoryHierarchy.indicators(story,index));
    return indicatorCache.get(issueKey);
}
// Delayed is not part of the cached dependency state: it moves with the date (sprint-calendar.js).
// The Analyse / Dev / Test / Design delayed scenarios ('delayed:<phase>') narrow it to storyDelay's phase.
function storyIsDelayed(story,phase=''){
    if(typeof storyDelay!=='function')return false;
    const delay=storyDelay(story,plannerCurrentSprint());
    return delay.delayed&&(!phase||delay.phase===phase);
}
function matchesStoryIndicator(story){
    resetStaleStoryBugScenario();
    if(storyIndicatorFilter==='all')return true;
    if(storyIndicatorFilter==='reopenBugExclusion'){
        return !!reopenBugStoryKeys?.has(key(story));
    }
    if(storyIndicatorFilter==='reopenRcBugsDone'){
        return !!reopenRcBugsDoneDetails?.has(key(story));
    }
    if(storyIndicatorFilter==='delayed'||storyIndicatorFilter.startsWith('delayed:'))return storyIsDelayed(story,storyIndicatorFilter.slice(8));
    return !!storyIndicators(story)[storyIndicatorFilter];
}
function planningBaseStories(){return (typeof planningScopeStories==='function'?planningScopeStories():teamStories()).filter(matchesStorySkill).filter(matchesStoryIndicator).filter(s=>(change===null||s.Change===change)&&(!query||(typeof matchesPlanningSearch==='function'?matchesPlanningSearch(s):Object.values(s).join(' ').toLowerCase().includes(query.toLowerCase()))));}
// Column header filters and sort (column-filters.js) apply on top of the toolbar filters.
function filteredPlanningStories(){const rows=planningBaseStories();return typeof applyColumnFilters==='function'?applyColumnFilters(rows):rows;}
function storyStatusBadge(icon,tone){return `<span class="sp-badge tone-${tone}" aria-hidden="true">${spIcon(icon)}</span>`;}
function storyIndicatorControls(){
    resetStaleStoryBugScenario();
    const current=storyIndicatorFilters.find(([value])=>value===storyIndicatorFilter)||storyIndicatorFilters[0];
    return `<div class="sp-status-filter"><span id="sp-status-filter-label">Scenarios</span><button type="button" id="story-indicator-filter" class="sp-status-trigger" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="sp-status-filter-label story-indicator-filter">${storyStatusBadge(current[2],current[3])}<span>${esc(current[1])}</span>${spIcon('chevron',{size:'sm',className:'sp-caret'})}</button>${reopenBugLookupLoading||reopenBugLookupError?`<span class="sp-scenario-status" role="status" aria-live="polite">${esc(reopenBugLookupLoading?'Loading linked bug details…':reopenBugLookupError)}</span>`:''}</div>`;
}
function storyIndicatorBadge(kind,icon,tone,tooltip,text=''){return `<span class="story-indicator sp-badge tone-${tone} ${kind}" tabindex="0" role="img" aria-label="${esc(tooltip)}" data-story-indicator-tooltip="${esc(tooltip)}">${spIcon(icon)}${esc(text)}</span>`;}
// Reopen count tag, shown only in the bug view on Story and Bug rows: amber for once, red from the
// second time, nothing for never (or when the count could not be loaded). Counted from Jira's status history.
function reopenCountTag(count){
    const times=Number(count)||0;
    return times>0?storyIndicatorBadge('reopen-count','reopen',times>1?'danger':'waiting',`Reopened ${times} ${times===1?'time':'times'}`,times):'';
}
// ---- Draft state: the signed-in account's own unapplied edits, which private_drafts.py projects onto its rows.
// It is said in words as well as colour: a Draft or Conflict tag under the issue key, and Jira's value on the cell.
function draftValueText(label,value){
    const shown=String(label==='Assignee'?(value?.displayName||value?.name||''):Array.isArray(value)?value.join(', '):value??''),letters=[...shown];
    return shown===''?'(blank)':letters.length>60?letters.slice(0,60).join('')+'…':shown;
}
function storyStageDraftText(record){
    if(!record?.['Local Dev Stage'])return '';
    return `Edited, not yet in Jira. Jira has: ${Object.hasOwn(record,'Jira Dev Stage')?draftValueText('Dev Stage',record['Jira Dev Stage']):'unknown'}`;
}
function storyDraftChanges(record){
    if(!record)return [];
    const changes=[];
    if(record['Local Dev Stage'])changes.push(`Dev Stage ${Object.hasOwn(record,'Jira Dev Stage')?draftValueText('Dev Stage',record['Jira Dev Stage']):'unknown'} → ${draftValueText('Dev Stage',record['Dev Stage'])}`);
    for(const [label,was] of Object.entries(record['Jira Values']||{}))
        changes.push(`${label} ${draftValueText(label,was)} → ${draftValueText(label,label==='Assignee'?{displayName:record.Assignee,name:record['Assignee ID']}:record[label])}`);
    return changes;
}
function storyDraftTag(record){
    const changes=storyDraftChanges(record);
    if(!changes.length)return '';
    return record['Draft Conflict']
        ?storyIndicatorBadge('draft-state is-conflict','alert','danger',`Draft conflict: ${record['Draft Conflict']} Your draft: ${changes.join('; ')}`,'Conflict')
        :storyIndicatorBadge('draft-state','document','waiting',`Your draft, not yet in Jira: ${changes.join('; ')}`,'Draft');
}
function storyIndicatorBadges(story,index=dependencyIndex()){
    const state=storyIndicators(story,index),badges=[];
    const total=state.predecessorCount,plural=total===1?'predecessor':'predecessors';
    if(state.blockingPredecessors)badges.push(storyIndicatorBadge('is-waiting','hourglass','waiting',`Predecessor stage is not set (${total-state.clearedCount} of ${total} ${plural})`));
    // Each conflicting dependency by key and stage, then the team's Persian wording ("the stage conflicts with the story's dependencies").
    if(state.stageConflict)badges.push(storyIndicatorBadge('stage-conflict','alert','danger',`Dev Stage conflict: ${state.conflicts.map(c=>c.message).join('; ')}. استیج تنظیم‌شده با وابستگی‌های استوری مغایرت دارد`));
    // Delayed against the current sprint (sprint-calendar.js); not cached, since it moves with the date.
    const delay=typeof storyDelay==='function'?storyDelay(story,plannerCurrentSprint()):null;
    if(delay?.delayed)badges.push(storyIndicatorBadge('is-delayed','clock','danger',delay.reason));
    const rcDone=storyRcBugsDoneKeys(story);
    if(rcDone)badges.push(storyIndicatorBadge('reopen-rc-done','forward','success',`All related/blocking RC bugs are done (${rcDone.join(', ')}) — Ready to Test / Closed / Rejected / Cancelled. Move story to Ready to Test.`));
    return badges.length?`<span class="story-indicators" dir="rtl">${badges.join('')}</span>`:'';
}
// The icon dropdown behind a .sp-status-trigger: the Stories dependency filter and the Bugs situation filter.
// filters: [value, label, icon, tone]; onChoose runs when another value is picked. One menu is open at a time.
function openStatusMenu(trigger,filters,current,labelId,onChoose,fromEnd){
    closeStoryStatusMenu();
    const menu=document.createElement('ul');menu.className='sp-status-menu';menu.id='sp-status-menu';menu.setAttribute('role','listbox');menu.setAttribute('aria-labelledby',labelId);
    menu.innerHTML=filters.map(([value,label,icon,tone])=>{const title=value==='reopenBugExclusion'?reopenBugScenarioRule:value==='reopenRcBugsDone'?reopenRcBugsDoneRule:'';return `<li role="option" tabindex="-1" class="sp-status-option" data-value="${value}" aria-selected="${current===value}"${title?` title="${esc(title)}"`:''}>${storyStatusBadge(icon,tone)}<span dir="auto">${esc(label)}</span>${spIcon('check',{size:'sm',className:'sp-check'})}</li>`;}).join('');
    trigger.after(menu);trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls',menu.id);
    const options=[...menu.children];
    const choose=value=>{closeStoryStatusMenu();if(value!==current||isStoryBugScenario(value))onChoose(value);document.getElementById(trigger.id)?.focus();};
    options.forEach(option=>option.addEventListener('click',e=>{e.stopPropagation();choose(option.dataset.value);}));
    menu.addEventListener('keydown',e=>{
        const i=options.indexOf(document.activeElement);let next;
        if(e.key==='ArrowDown')next=(i+1)%options.length;
        if(e.key==='ArrowUp')next=(i-1+options.length)%options.length;
        if(e.key==='Home')next=0;
        if(e.key==='End')next=options.length-1;
        if(next!==undefined){e.preventDefault();options[next].focus();}
        else if(e.key==='Enter'||e.key===' '){e.preventDefault();if(i>=0)choose(options[i].dataset.value);}
        else if(e.key==='Escape'){e.preventDefault();closeStoryStatusMenu();trigger.focus();}
        else if(e.key==='Tab')closeStoryStatusMenu();
    });
    (fromEnd?options.at(-1):options.find(o=>o.getAttribute('aria-selected')==='true')||options[0]).focus({preventScroll:true});
}
function openStoryStatusMenu(trigger,fromEnd){
    openStatusMenu(trigger,storyIndicatorFilters,storyIndicatorFilter,'sp-status-filter-label',async value=>{
        reopenBugLookupError='';
        if(!isStoryBugScenario(value)){storyIndicatorFilter=value;reopenBugLookupLoading=false;reopenBugLookupToken++;render();return;}
        const scope=currentStoryBugScope(),stories=(typeof planningScopeStories==='function'?planningScopeStories():teamStories()), keys=stories.map(key).filter(Boolean);
        const token=++reopenBugLookupToken;reopenBugLookupLoading=true;render();
        try{
            const exclusionMatches=new Set(),rcDoneMatches=new Map();
            for(let i=0;i<keys.length;i+=200){
                const result=await api('/api/jira/story-bugs',{keys:keys.slice(i,i+200)});
                for(const item of result.stories||[]){
                    if(matchesReopenBugScenario(item.status,item.bugs))exclusionMatches.add(item.key);
                    const rcKeys=evaluateReopenRcBugsDone(item.status,item.bugs,item.unverifiedLinks);
                    if(rcKeys)rcDoneMatches.set(item.key,rcKeys);
                }
            }
            if(token===reopenBugLookupToken&&scope===currentStoryBugScope()){reopenBugStoryKeys=exclusionMatches;reopenRcBugsDoneDetails=rcDoneMatches;reopenBugStoryScope=scope;storyIndicatorFilter=value;}
            else if(token===reopenBugLookupToken)reopenBugLookupError='Planning scope changed; choose this scenario again.';
        }catch(e){if(token===reopenBugLookupToken)reopenBugLookupError='Linked bug details unavailable; previous scenario kept.';}
        finally{if(token===reopenBugLookupToken){reopenBugLookupLoading=false;render();}}
    },fromEnd);
}
function closeStoryStatusMenu(){
    document.getElementById('sp-status-menu')?.remove();
    document.querySelectorAll('.sp-status-trigger[aria-expanded="true"]').forEach(trigger=>trigger.setAttribute('aria-expanded','false'));
}
if(typeof document!=='undefined')document.addEventListener('click',closeStoryStatusMenu);
function hideStoryIndicatorTooltip(){document.getElementById('story-indicator-tooltip')?.remove();document.querySelectorAll('[data-story-indicator-tooltip][aria-describedby]').forEach(el=>el.removeAttribute('aria-describedby'));}
const storyIndicatorBindings=new WeakSet();
function bindStoryIndicators(host=document){
    hideStoryIndicatorTooltip();
    const bindTrigger=(id,open)=>{
        const trigger=document.getElementById(id);
        trigger?.addEventListener('click',e=>{e.stopPropagation();document.getElementById('sp-status-menu')?closeStoryStatusMenu():open(trigger);});
        trigger?.addEventListener('keydown',e=>{if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();open(trigger,e.key==='ArrowUp');}});
    };
    if(host===document){
        bindTrigger('story-indicator-filter',openStoryStatusMenu);
        if(typeof openBugSituationMenu==='function')bindTrigger('bug-situation-filter',openBugSituationMenu);
    }
    host.querySelectorAll('[data-story-indicator-tooltip]').forEach(el=>{
        if(storyIndicatorBindings.has(el))return;
        storyIndicatorBindings.add(el);
        const show=()=>{
            hideStoryIndicatorTooltip();
            const tip=document.createElement('div');tip.id='story-indicator-tooltip';tip.className='story-indicator-tooltip';tip.setAttribute('role','tooltip');tip.textContent=el.dataset.storyIndicatorTooltip;document.body.append(tip);el.setAttribute('aria-describedby',tip.id);
            const rect=el.getBoundingClientRect(),box=tip.getBoundingClientRect();
            tip.style.left=Math.max(8,Math.min(rect.left,innerWidth-box.width-8))+'px';
            tip.style.top=Math.max(8,rect.bottom+box.height+8<innerHeight?rect.bottom+6:rect.top-box.height-6)+'px';
        };
        el.addEventListener('mouseenter',show);el.addEventListener('focus',show);
        el.addEventListener('mouseleave',hideStoryIndicatorTooltip);el.addEventListener('blur',hideStoryIndicatorTooltip);
        el.addEventListener('click',e=>e.stopPropagation());
        el.addEventListener('keydown',e=>{if(e.key==='Escape')hideStoryIndicatorTooltip();});
    });
}
window.addEventListener('scroll',()=>{const tip=document.getElementById('story-indicator-tooltip'),el=document.activeElement;if(tip&&el?.matches('[data-story-indicator-tooltip]')){const rect=el.getBoundingClientRect(),box=tip.getBoundingClientRect();tip.style.left=Math.max(8,Math.min(rect.left,innerWidth-box.width-8))+'px';tip.style.top=Math.max(8,Math.min(rect.bottom+6,innerHeight-box.height-8))+'px';}else hideStoryIndicatorTooltip();},true);
window.addEventListener('resize',hideStoryIndicatorTooltip);
