/* Bug mode (Planning → Stories | Bugs): the team's Bugs as Change → Story → Bug, following
 * bug-to-bug links; then the team's other Bugs for the basket (Defected Release) with no story
 * link, and those under other teams' Stories. Read-only. Data comes from
 * GET /api/bugs (saved) or POST /api/jira/bugs (fresh from Jira); see bug_mode.py. */
const BUG_RELATION_LABEL={'relates to':'relates to','is blocked by':'blocked by'};
// Column filters. Columns both levels have can filter Stories or Bugs; Link and Priority filter Bugs.
const BUG_BLANK='(Blanks)';
const BUG_FILTER_COLUMNS={
    key:{label:'Issue Key',both:true,story:s=>s['Issue Key'],bug:b=>b.key},
    summary:{label:'Summary',both:true,story:s=>s.Summary,bug:b=>b.summary},
    link:{label:'Link',node:n=>n?.relation?BUG_RELATION_LABEL[n.relation]||n.relation:''},
    status:{label:'Status',both:true,story:s=>s.Status,bug:b=>b.status},
    // Severity sorts by seriousness, not alphabet.
    severity:{label:'Severity',bug:b=>b.severity,rank:['blocker','critical','major','minor','trivial']},
    priority:{label:'Priority',bug:b=>b.priority},
    assignee:{label:'Assignee',both:true,story:s=>s.Assignee,bug:b=>b.assignee},
};
const bugFilters=new Map();   // column -> {target:'stories'|'bugs', values:Set}
function bugFilterValue(column,target,{story,node,bug}){
    const spec=BUG_FILTER_COLUMNS[column];
    const raw=target==='stories'?spec.story(story):spec.node?spec.node(node):spec.bug(bug||node?.bug||{});
    return String(raw??'').trim()||BUG_BLANK;
}
function bugIsOpen(bug){return !bug||!!bug.unavailable||bug.statusCategory!=='done';}
/* Story situations: checks on a Story and every bug under it. Each one is a badge beside the Story
 * and a choice in the Situation box. Add a situation by adding an entry to BUG_SITUATIONS. */
const bugWord=v=>String(v??'').trim().toLowerCase().replace(/\s+/g,' ');
const BUG_FINISHED_STATUSES=new Set(['ready to test','reject','rejected','cancelled','canceled','close','closed']);
// A serious bug (Severity Critical or Blocker, or Major with Priority Urgent) holds its Story back until
// it is finished. A bug whose Severity is not known (not loaded, or saved before Severity was read) holds it too.
function bugHoldsStory(bug){
    if(!bug||bug.unavailable||bug.severity===undefined)return true;
    const severity=bugWord(bug.severity);
    const serious=severity==='critical'||severity==='blocker'||(severity==='major'&&bugWord(bug.priority)==='urgent');
    return serious&&!BUG_FINISHED_STATUSES.has(bugWord(bug.status));
}
const BUG_SITUATIONS=[
    {id:'moveForward',label:'وضعیت استوری باید جلو برود',icon:'forward',tone:'info',
        test:(story,bugs)=>bugWord(story.Status)==='reopen'&&!bugs.some(bugHoldsStory)},
];
function storySituations(story,bugs){return BUG_SITUATIONS.filter(s=>s.test(story,bugs)).map(s=>s.id);}
function bugSituationOptions(){return [['','All situations','layers','neutral'],...BUG_SITUATIONS.map(s=>[s.id,s.label,s.icon,s.tone])];}
function bugMatches(bug,q){return !!bug&&[bug.key,bug.summary,bug.assignee].some(v=>String(v||'').toLowerCase().includes(q));}
function buildBugTree(stories,snapshot,{hideClosed=false,query='',maxRows=5000,filters=[],situation=''}={}){
    const bugs=snapshot?.bugs||{},edges=snapshot?.edges||[],q=String(query||'').trim().toLowerCase();
    const storyFilters=filters.filter(x=>x.target==='stories'),nodeFilters=filters.filter(x=>x.target==='bugs');
    const storyPasses=story=>storyFilters.every(x=>x.values.has(bugFilterValue(x.column,'stories',{story})));
    const bugPasses=node=>nodeFilters.every(x=>x.values.has(bugFilterValue(x.column,'bugs',{node,bug:node.bug})));
    const from=new Map(),storyKeys=new Set(stories.map(s=>s['Issue Key'])),storiesOf=new Map();
    for(const e of edges){
        if(!from.has(e.from))from.set(e.from,[]);
        from.get(e.from).push(e);
        if(storyKeys.has(e.from)){
            if(!storiesOf.has(e.to))storiesOf.set(e.to,[]);
            if(!storiesOf.get(e.to).includes(e.from))storiesOf.get(e.to).push(e.from);
        }
    }
    let rows=0,truncated=false;
    // Within one Story each Bug is expanded once (Bugs linked to the Story itself at the top level);
    // later appearances are leaves. Following every path instead grows exponentially in related clusters.
    const grow=(edge,trail,listed)=>{
        if(++rows>maxRows){truncated=true;return null;}
        const bug=bugs[edge.to]||{key:edge.to,unavailable:true,warning:'Not loaded from Jira.'};
        const node={key:edge.to,bug,relation:edge.relation,path:[...trail,edge.to],dimmed:false,cycle:false,repeat:false,children:[],
            alsoUnder:trail.length===1?(storiesOf.get(edge.to)||[]).filter(k=>k!==trail[0]):[]};
        if(trail.includes(edge.to))return {...node,cycle:true};
        if(listed.expanded.has(edge.to)||(trail.length>1&&listed.direct.has(edge.to)))return {...node,repeat:true};
        listed.expanded.add(edge.to);
        // "relates to" reads the same from both Bugs, so the link back to the parent is not a new branch.
        const parent=trail[trail.length-1];
        const children=(from.get(edge.to)||[]).filter(e=>!(e.to===parent&&e.relation==='relates to'))
            .map(e=>grow(e,[...trail,edge.to],listed)).filter(Boolean);
        return {...node,children};
    };
    const prune=(n,storyHit)=>{
        const children=n.children.map(c=>prune(c,storyHit)).filter(Boolean),open=bugIsOpen(n.bug),passes=bugPasses(n);
        if(hideClosed&&!open&&!children.length)return null;
        if(q&&!storyHit&&!bugMatches(n.bug,q)&&!children.length)return null;
        if(!passes&&!children.length)return null;
        // Kept only because a bug below it matches: shown dimmed, for context.
        return {...n,children,dimmed:(hideClosed&&!open)||!passes};
    };
    const collect=(nodes,set)=>{for(const n of nodes){set.add(n.key);collect(n.children,set);}return set;};
    const groups=[],byChange=new Map(),all=new Set();
    for(const story of stories){
        if(!storyPasses(story))continue;
        const k=story['Issue Key'];
        const storyHit=!!q&&[k,story.Summary].some(v=>String(v||'').toLowerCase().includes(q));
        const links=from.get(k)||[],listed={expanded:new Set(),direct:new Set(links.map(e=>e.to))};
        const grown=links.map(e=>grow(e,[k],listed)).filter(Boolean);
        // Situations look at every bug under the Story, whatever the view hides.
        const situations=storySituations(story,[...collect(grown,new Set())].map(x=>bugs[x]));
        if(situation&&!situations.includes(situation))continue;
        const nodes=grown.map(n=>prune(n,storyHit)).filter(Boolean);
        if(!nodes.length)continue;
        const keys=collect(nodes,new Set());
        keys.forEach(x=>all.add(x));
        const change=story.Change||'';
        if(!byChange.has(change)){const g={change,stories:[]};byChange.set(change,g);groups.push(g);}
        byChange.get(change).stories.push({story,nodes,situations,reopens:snapshot?.storyReopens?.[k],total:keys.size,open:[...keys].filter(x=>bugIsOpen(bugs[x])).length});
    }
    const byPriority=(a,b)=>(a.priorityId??Infinity)-(b.priorityId??Infinity)||a.key.localeCompare(b.key,undefined,{numeric:true});
    const other=(snapshot?.other||[]).map(k=>bugs[k]).filter(Boolean)
        .filter(b=>!hideClosed||bugIsOpen(b)).filter(b=>!q||bugMatches(b,q)).filter(b=>bugPasses({bug:b,relation:null}))
        .sort(byPriority);
    other.forEach(b=>all.add(b.key));
    // The team's bugs under other teams' Stories, one entry per Story. Story filters apply to the team's own Stories only.
    const underBy=new Map();
    for(const u of snapshot?.underOthers||[]){
        const bug=bugs[u.bug],story=snapshot.otherStories?.[u.story]||{key:u.story,unavailable:true};
        if(!bug||(hideClosed&&!bugIsOpen(bug))||!bugPasses({bug,relation:u.relation}))continue;
        if(q&&!bugMatches(bug,q)&&![u.story,story.summary].some(v=>String(v||'').toLowerCase().includes(q)))continue;
        if(!underBy.has(u.story))underBy.set(u.story,{story,bugs:[]});
        underBy.get(u.story).bugs.push({bug,relation:u.relation});
    }
    const underOthers=[...underBy.values()].sort((a,b)=>a.story.key.localeCompare(b.story.key,undefined,{numeric:true}));
    underOthers.forEach(g=>{g.bugs.sort((a,b)=>byPriority(a.bug,b.bug));g.bugs.forEach(x=>all.add(x.bug.key));});
    return {groups,other,underOthers,truncated,counts:{total:all.size,open:[...all].filter(x=>bugIsOpen(bugs[x])).length}};
}

/* ---------- View ---------- */
/* Two kinds of bug view, chosen in a menu right below the Bugs tab (26 November 2026). Alpha is the bug view
 * described above. Beta Live is reserved: it shows a placeholder and loads nothing until its own logic exists. */
const BUG_VARIANTS=[
    {id:'alpha',label:'Alpha',hint:'Bugs on the team’s basket stories',icon:'test-tube'},
    {id:'beta-live',label:'Beta Live',hint:'Coming soon',icon:'live',soon:true},
];
const bugState={on:false,variant:'alpha',hideClosed:false,hideStories:false,situation:'',collapsed:new Set(),byScope:new Map()};
window.addEventListener('planner-account-cleared',()=>{
    bugState.byScope.clear();
    bugState.currentSnapshot=null;
    bugState.lastTree=null;
    closeBugFilterMenu();
});
try{bugState.on=localStorage.getItem('sp-bug-mode')==='1';bugState.hideClosed=localStorage.getItem('sp-bug-hide-closed')==='1';bugState.hideStories=localStorage.getItem('sp-bug-hide-stories')==='1';
    const saved=localStorage.getItem('sp-bug-variant');if(BUG_VARIANTS.some(v=>v.id===saved))bugState.variant=saved;}catch{}
const bugVariant=()=>BUG_VARIANTS.find(v=>v.id===bugState.variant)||BUG_VARIANTS[0];
function bugRemember(name,on){try{localStorage.setItem(name,on?'1':'0')}catch{}}
function bugScope(forTeam=team,forBasket=basket){return `${forTeam}|${forBasket}`;}
function bugViewScope(){return `${selectedPlanningTeams().slice().sort().join(',')}:${basket}`;}
function bugTeamLabel(){const prefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';const teams=selectedPlanningTeams();return teams.length===1?`${prefix}${teams[0]}`:'selected teams';}
function bugModeActive(){return !window.PIPlannerTemporary&&bugState.on;}
function bugModeVisible(){return bugModeActive()&&view==='Planning';}
function bugAge(iso,now=Date.now()){
    const t=Date.parse(iso);if(!Number.isFinite(t))return '';
    const m=Math.max(0,Math.round((now-t)/60000));
    return m<1?'just now':m<60?`${m} min ago`:m<1440?`${Math.round(m/60)} h ago`:new Date(t).toLocaleDateString();
}
// Saved bugs first (no Jira needed); Jira when nothing is saved or on Refresh bugs. Results stay with the team and basket they were loaded for.
async function loadBugs(fresh=false,showMessage=true,teams=selectedPlanningTeams()){
    if(window.PIPlannerTemporary)return;
    const forBasket=basket,epoch=workspaceEpoch,notices=[];
    const onScreen=()=>bugModeVisible()&&basket===forBasket;
    const work=[];
    for(const forTeam of teams){
        const scope=bugScope(forTeam,forBasket),before=bugState.byScope.get(scope);
        if(before&&(!fresh||before.status==='loading'))continue;
        bugState.byScope.set(scope,{...before,status:'loading',error:'',code:''});
        work.push({forTeam,scope,before});
    }
    if(!work.length)return;
    if(onScreen())render();
    for(const {forTeam,scope,before} of work){
        try{
            let result=fresh?null:await api(`/api/bugs?team=${encodeURIComponent(forTeam)}&basket=${encodeURIComponent(forBasket)}`);
            if(epoch!==workspaceEpoch)return;
            if(!result?.snapshot)result=await api('/api/jira/bugs',{team:forTeam,basket:forBasket});
            if(epoch!==workspaceEpoch)return;
            bugState.byScope.set(scope,{status:'ready',snapshot:result.snapshot,fetchedAt:result.fetchedAt,error:'',code:''});
            if(result.message&&selectedPlanningTeams().includes(forTeam)){const prefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';notices.push(teams.length>1?`${prefix}${forTeam}: ${result.message}`:result.message);}
        }catch(error){
            if(epoch!==workspaceEpoch)return;
            bugState.byScope.set(scope,{...before,status:before?.snapshot?'ready':'error',error:error.message,code:error.code||''});
        }
        if(onScreen())render();
    }
    if(showMessage&&notices.length&&onScreen())message(notices.join(' '));
}
function mergeBugSnapshots(snapshots,stories){
    const own=new Set(stories.map(s=>s['Issue Key']));
    const bugs={},otherStories={},storyReopens={},edges=new Map(),under=new Map(),other=new Set(),warnings=new Set();
    const addEdge=e=>edges.set(JSON.stringify([e.from,e.to,e.relation]),e);
    for(const snapshot of snapshots){
        for(const [id,bug] of Object.entries(snapshot.bugs||{}))if(!bugs[id]||!bug.unavailable)bugs[id]=bug;
        Object.assign(otherStories,snapshot.otherStories);
        Object.assign(storyReopens,snapshot.storyReopens);
        for(const edge of snapshot.edges||[])addEdge(edge);
        for(const link of snapshot.underOthers||[]){
            if(own.has(link.story))addEdge({from:link.story,to:link.bug,relation:link.relation});
            else under.set(JSON.stringify([link.story,link.bug]),link);
        }
        for(const id of snapshot.other||[])other.add(id);
        for(const warning of snapshot.warnings||[])warnings.add(warning);
    }
    // Keep an unlinked result only when no selected team's snapshot has it under a story.
    for(const edge of edges.values())other.delete(edge.to);
    for(const link of under.values())other.delete(link.bug);
    const severityField=snapshots.every(s=>s.severityField!==undefined)?snapshots[0].severityField:undefined;
    return {bugs,edges:[...edges.values()],other:[...other],underOthers:[...under.values()],otherStories,storyReopens,
        severityField,basketField:snapshots[0].basketField,warnings:[...warnings]};
}
function selectedBugEntry(stories){
    const teams=selectedPlanningTeams();
    const entries=teams.map(t=>[t,bugState.byScope.get(bugScope(t))]);
    if(teams.length===1)return entries[0][1];
    const ready=entries.filter(([,entry])=>entry?.snapshot).map(([,entry])=>entry).sort((a,b)=>Date.parse(a.fetchedAt)-Date.parse(b.fetchedAt));
    const errors=entries.filter(([,entry])=>entry?.error);
    const loading=entries.some(([,entry])=>!entry||entry.status==='loading');
    const prefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';
    return {status:loading?'loading':ready.length?'ready':'error',
        snapshot:ready.length?mergeBugSnapshots(ready.map(e=>e.snapshot),stories):null,
        fetchedAt:ready.length===teams.length?ready[0]?.fetchedAt:null,
        error:errors.map(([t,e])=>`${prefix}${t}: ${e.error}`).join(' '),code:errors[0]?.[1].code};
}
// The tile icon of a bug variant: the shared icon set inside a small tinted square (styles in ui-enhancements.css).
const bugVariantIcon=v=>`<span class="bug-variant-icon" data-bug-variant-icon="${v.id}" aria-hidden="true">${typeof spIcon==='function'?spIcon(v.icon,{size:'sm'}):''}</span>`;
function bugModeSwitch(){
    if(window.PIPlannerTemporary)return '';
    const v=bugVariant(),open=!!bugVariantMenu;
    const stories=`<button type="button" data-bug-mode="stories" aria-pressed="${!bugState.on}" class="tb-tab${bugState.on?'':' is-on'}">Stories</button>`;
    // Bugs opens the Alpha / Beta Live menu; while Bugs is on it also names the kind shown.
    const chosen=bugState.on?`<span class="bug-variant-chip">${bugVariantIcon(v)}<span>${esc(v.label)}</span></span>`:'';
    const caret=typeof spIcon==='function'?spIcon('chevron',{size:'sm',className:'bug-variant-caret'}):'';
    const bugs=`<button type="button" data-bug-mode="bugs" aria-pressed="${bugState.on}" aria-haspopup="menu" aria-expanded="${open}" title="${bugState.on?`Bugs: ${esc(v.label)}. Choose Alpha or Beta Live`:'Choose Alpha or Beta Live bugs'}" class="tb-tab bug-variant-tab${bugState.on?' is-on':''}">Bugs${chosen}${caret}</button>`;
    return `<div class="bug-mode-switch tb-tabs" role="group" aria-label="Show stories or bugs">${stories}${bugs}</div>`;
}
/* ---------- Alpha / Beta Live menu, right below the Bugs tab ---------- */
let bugVariantMenu=null;
const bugsTab=()=>document.querySelector('[data-bug-mode="bugs"]');
function closeBugVariantMenu(restoreFocus=false){
    if(!bugVariantMenu)return;
    bugVariantMenu.remove();bugVariantMenu=null;
    const tab=bugsTab();
    tab?.setAttribute('aria-expanded','false');
    if(restoreFocus)tab?.focus({preventScroll:true});
}
function positionBugVariantMenu(){
    const tab=bugsTab();
    if(!bugVariantMenu||!tab)return closeBugVariantMenu();
    const r=tab.getBoundingClientRect(),w=bugVariantMenu.offsetWidth;
    bugVariantMenu.style.top=`${Math.round(r.bottom+6)}px`;
    bugVariantMenu.style.left=`${Math.round(Math.max(8,Math.min(r.left-8,innerWidth-w-8)))}px`;
}
function openBugVariantMenu(){
    closeBugVariantMenu();
    const tab=bugsTab();
    if(!tab)return;
    const menu=bugVariantMenu=document.createElement('div');
    menu.className='bug-variant-menu';menu.setAttribute('role','menu');menu.setAttribute('aria-label','Bug view');
    menu.innerHTML=BUG_VARIANTS.map(v=>{const on=bugState.on&&v.id===bugState.variant;
        return `<button type="button" role="menuitemradio" aria-checked="${on}" data-bug-variant="${v.id}" class="bug-variant-item${on?' is-on':''}">${bugVariantIcon(v)}<span class="bug-variant-text"><span>${esc(v.label)}${v.soon?' <small class="bug-variant-soon">Soon</small>':''}</span><small>${esc(v.hint)}</small></span><span class="bug-variant-check" aria-hidden="true">${on&&typeof spIcon==='function'?spIcon('check',{size:'sm'}):''}</span></button>`;}).join('');
    document.body.append(menu);
    tab.setAttribute('aria-expanded','true');
    positionBugVariantMenu();
    const items=[...menu.querySelectorAll('[data-bug-variant]')];
    (items.find(item=>item.dataset.bugVariant===bugState.variant)||items[0]).focus({preventScroll:true});
    menu.addEventListener('click',e=>{e.stopPropagation();const item=e.target.closest('[data-bug-variant]');if(item)chooseBugVariant(item.dataset.bugVariant);});
    menu.addEventListener('keydown',e=>{
        const at=items.indexOf(document.activeElement);
        const next={ArrowDown:at+1,ArrowUp:at-1,Home:0,End:items.length-1}[e.key];
        if(next!==undefined){e.preventDefault();e.stopPropagation();items[(next+items.length)%items.length].focus();}
        else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeBugVariantMenu(true);}
        else if(e.key==='Tab')closeBugVariantMenu();
    });
}
function chooseBugVariant(id){
    if(!BUG_VARIANTS.some(v=>v.id===id))return;
    closeBugVariantMenu();
    bugState.on=true;bugState.variant=id;
    bugRemember('sp-bug-mode',true);
    try{localStorage.setItem('sp-bug-variant',id)}catch{}
    render();
    bugsTab()?.focus({preventScroll:true});
}
document.addEventListener('pointerdown',e=>{if(bugVariantMenu&&!bugVariantMenu.contains(e.target)&&!e.target.closest?.('[data-bug-mode="bugs"]'))closeBugVariantMenu();},true);
document.addEventListener('keydown',e=>{
    if(e.key!=='ArrowDown'||!e.target?.matches?.('[data-bug-mode="bugs"]')||bugVariantMenu)return;
    e.preventDefault();openBugVariantMenu();
});
window.addEventListener('resize',()=>positionBugVariantMenu());
document.addEventListener('scroll',e=>{if(bugVariantMenu&&!bugVariantMenu.contains(e.target))positionBugVariantMenu();},true);
// Beta Live has no logic yet: the switch and the team's capacity cards stay, and the bug area says what is coming.
function bugBetaLivePlanning(){
    const v=bugVariant();
    const body=`<div class="bug-beta-live" role="status">${bugVariantIcon(v)}<h2>Beta Live bugs</h2><p>This view is being prepared. Use <strong>Alpha</strong> for the bugs linked to ${esc(bugTeamLabel())} stories in basket ${esc(basket)}.</p><button type="button" data-bug-variant-choose="alpha">${bugVariantIcon(BUG_VARIANTS[0])}Open Alpha bugs</button></div>`;
    // is-beta-live: story-columns.js still adds its Columns button to a bug toolbar; with no table here, CSS hides it.
    // The search slot keeps the header laid out as in Alpha (without it the header search returns to its wide home).
    return `<div class="planning-layout"><div class="planning-top"><div class="bug-toolbar is-beta-live">${bugModeSwitch()}${planningSearchControl()}</div></div><div class="planning-side-stack">${planningSidebar()}</div><section class="planning-main"><section class="panel story-panel bug-panel">${body}</section></section></div>`;
}
document.addEventListener('click',e=>{const b=e.target?.closest?.('[data-bug-variant-choose]');if(b)chooseBugVariant(b.dataset.bugVariantChoose);});
function bugPlanning(){
    if(bugState.variant==='beta-live')return bugBetaLivePlanning();
    const stories=planningScopeStories(),entry=selectedBugEntry(stories);
    bugState.currentSnapshot=entry?.snapshot;
    if(selectedPlanningTeams().some(t=>!bugState.byScope.has(bugScope(t))))setTimeout(()=>{if(bugModeVisible())loadBugs(false);},0);
    const tree=bugState.lastTree=entry?.snapshot?rankBugGroups(sortBugTree(buildBugTree(stories,entry.snapshot,{hideClosed:bugState.hideClosed,query,filters:activeBugFilters(),situation:bugState.situation}),bugSort)):null;
    return `<div class="planning-layout"><div class="planning-top"><div class="bug-toolbar">${bugModeSwitch()}${planningSearchControl()}${bugToolbar(entry,tree)}</div></div><div class="planning-side-stack">${planningSidebar()}</div><section class="planning-main">${bugModePanel(entry,tree)}</section></div>`;
}
function bugToolbar(entry,tree){
    const counts=tree?`<span class="bug-counts"><strong>${tree.counts.open}</strong> open · ${tree.counts.total} ${tree.counts.total===1?'bug':'bugs'}</span>`:'';
    const age=entry?.fetchedAt?`<span class="muted bug-fetched" title="${esc(entry.fetchedAt)}">fetched ${esc(bugAge(entry.fetchedAt))}</span>`:'';
    const busy=entry?.status==='loading';
    const filtered=bugFilters.size?`<span class="col-filter-summary bug-filter-summary">Filtered: ${esc([...bugFilters].map(([c,x])=>BUG_FILTER_COLUMNS[c].label+(BUG_FILTER_COLUMNS[c].both?` (${x.target})`:'')).join(', '))}<button type="button" class="bug-filter-clear" data-bug-filter-clear>Clear</button></span>`:'';
    return `<label class="view-switch bug-hide-closed"><input type="checkbox" data-bug-hide-closed ${bugState.hideClosed?'checked':''}><span class="view-switch-track" aria-hidden="true"></span><span>Hide closed</span></label><label class="view-switch bug-hide-closed bug-hide-stories"><input type="checkbox" data-bug-hide-stories ${bugState.hideStories?'checked':''}><span class="view-switch-track" aria-hidden="true"></span><span>Hide stories</span></label>${bugSituationControls()}${counts}${age}${filtered}<div class="bug-actions" role="group" aria-label="Bug controls"><button type="button" data-bug-refresh ${busy?'disabled':''}>${busy?'Loading…':'↻ Refresh bugs'}</button></div>${bugFloatingActions()}`;
}
// The shared rank control retains the same application setting in Stories and Bugs.
function bugFloatingActions(){
    const on=typeof backlogRankSort!=='undefined'&&backlogRankSort;
    return storyHierarchyRankControl(on);
}
// Use the same Change rank order as Planning Stories.
function rankBugGroups(tree){
    if(!tree||typeof backlogRankSort==='undefined'||!backlogRankSort||typeof changeRank!=='function')return tree;
    const rank=g=>changeRank(g.stories.map(x=>x.story));
    tree.groups.sort((a,b)=>compareChangeRanks(rank(a),rank(b)));
    return tree;
}
// The Situation box: the same icon dropdown as the Stories view's Dependency status (story-indicators.js).
function bugSituationControls(){
    const options=bugSituationOptions(),current=options.find(([value])=>value===bugState.situation)||options[0];
    return `<div class="sp-status-filter bug-situation-box"><span id="bug-situation-label">Situation</span><button type="button" id="bug-situation-filter" class="sp-status-trigger" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="bug-situation-label bug-situation-filter">${storyStatusBadge(current[2],current[3])}<span dir="auto">${esc(current[1])}</span>${spIcon('chevron',{size:'sm',className:'sp-caret'})}</button></div>`;
}
function openBugSituationMenu(trigger,fromEnd){
    openStatusMenu(trigger,bugSituationOptions(),bugState.situation,'bug-situation-label',value=>{bugState.situation=value;render();},fromEnd);
}
function bugSituationBadges(situations){
    const badges=BUG_SITUATIONS.filter(s=>situations.includes(s.id)).map(s=>storyIndicatorBadge('bug-situation',s.icon,s.tone,s.label));
    return badges.length?`<span class="story-indicators" dir="rtl">${badges.join('')}</span>`:'';
}
function bugModePanel(entry,tree){
    let body;
    if(!entry||(entry.status==='loading'&&!entry.snapshot))body='<p class="bug-state" role="status">Loading bugs from Jira…</p>';
    else if(!entry.snapshot)body=entry.code==='JIRA_AUTH_REQUIRED'
        ?'<div class="bug-state"><p>Connect Jira to load bugs.</p><button type="button" class="primary" data-bug-connect>Connect Jira</button></div>'
        :`<div class="bug-state is-warning" role="alert"><p>${esc(entry.error||'Bugs could not be loaded.')}</p><button type="button" data-bug-refresh>Try again</button></div>`;
    else body=`${entry.error?`<p class="bug-state is-warning" role="alert">${entry.fetchedAt?`Showing bugs fetched ${esc(bugAge(entry.fetchedAt))}. `:''}${esc(entry.error)}${entry.code==='JIRA_AUTH_REQUIRED'?' <button type="button" data-bug-connect>Connect Jira</button>':''}</p>`:''}${entry.snapshot.severityField===undefined?'<p class="bug-state is-warning" role="status">Refresh bugs to check story situations.</p>':''}${bugWarnings(entry.snapshot)}${tree.truncated?'<p class="bug-state is-warning" role="status">Showing the first 5,000 rows. Use search to narrow the tree.</p>':''}${bugTreeTable(tree)}`;
    // Three groups, each its own card inside the one story panel: under the team's stories, with no story, under other teams' stories.
    // Titled like the Stories view's "Story planning" card; the toolbar has the counts.
    const linked=bugGroupPanel('bug-linked-title','',`Bugs linked to ${esc(bugTeamLabel())} stories`,'','',body);
    const groups=entry?.snapshot?bugOtherSection(tree,entry.snapshot)+bugUnderOthersSection(tree,entry.snapshot):'';
    return `<section class="panel story-panel bug-panel" aria-busy="${entry?.status==='loading'}">${linked}${groups}</section>`;
}
const bugKeysUnder=nodes=>nodes.flatMap(n=>[n.key,...bugKeysUnder(n.children)]);
function bugGroupPanel(id,extraClass,title,note,count,body){
    return `<section class="bug-group${extraClass}" aria-labelledby="${id}"><div class="panel-heading bug-group-heading"><div><h2 id="${id}">${title}</h2>${note?`<p class="bug-group-note">${note}</p>`:''}</div>${count?`<span class="bug-group-count">${count}</span>`:''}</div>${body}</section>`;
}
const bugPlural=(n,word)=>`${n} ${n===1?word:word==='story'?'stories':word+'s'}`;
function bugWarnings(snapshot){
    const list=snapshot.warnings||[];
    return list.length?`<details class="bug-warnings"><summary>${list.length} ${list.length===1?'warning':'warnings'} from Jira</summary><ul>${list.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></details>`:'';
}
function bugStatusBadge(status,category=''){
    return statusTag(status,category,'','—');
}
function bugToggle(path,closed,label){
    return PIPlannerStoryHierarchy.toggle({path,open:!closed,label:`bugs under ${label}`,attribute:'data-bug-toggle'});
}
function bugHierarchyRecord(b){
    return {...b,'Issue Key':b.key,Summary:b.summary||'',Status:b.status||'Unknown','Status Category':b.statusCategory||'',
        'Issue Type':'Bug',Assignee:b.assignee||'','Dev Time':b.devTime??null,'Dev Stage':b.devStage||'',
        'Business Service':b.businessService||'',Description:b.warning||'','Reopen Count':b.reopenCount,Team:b.team||'',Environment:b.environment||'',Priority:b.priority||'',Severity:b.severity||''};
}
function bugHierarchyModel(g){
    const scope=`bugs:${bugViewScope()}`,records=[...(data.dependencies||[]),...(data.stories||[])],expanded=new Set();
    function visit(n,trail){
        const next=[...trail,n.key],record=bugHierarchyRecord({...n.bug,key:n.key});
        record['Hierarchy Children']=n.children.map(child=>({key:child.key,relation:BUG_RELATION_LABEL[child.relation]||child.relation||'Bug'}));
        records.push(record);
        if(!bugState.collapsed.has(next.join('>')))expanded.add(PIPlannerStoryHierarchy.path(scope+':child',next));
        n.children.forEach(child=>visit(child,next));
    }
    const roots=bugState.hideStories?bugsInGroup(g).map(({bug,key})=>bugHierarchyRecord({...bug,key})):g.stories.map(entry=>{
        const source=entry.story;
        const record={...source,'Issue Key':source['Issue Key'],Summary:source.Summary,Status:source.Status,'Issue Type':source['Issue Type']||'Story',
          'Business Service':source['Business Service'],'Dev Time':source['Dev Time'],'Dev Stage':source['Dev Stage'],Description:source.Description||'',
          'Reopen Count':entry.reopens??0,'Hierarchy Tags':BUG_SITUATIONS.filter(s=>entry.situations?.includes(s.id)).map(({icon,tone,label})=>({kind:'bug-situation',icon,tone,label})),'Hierarchy Children':entry.nodes.map(n=>({key:n.key,relation:BUG_RELATION_LABEL[n.relation]||n.relation||'Bug'}))};
        if(!bugState.collapsed.has(record['Issue Key']))expanded.add(PIPlannerStoryHierarchy.path(scope,[record['Issue Key']]));
        entry.nodes.forEach(n=>visit(n,[record['Issue Key']]));return record;
    });
    records.push(...roots);
    return {roots,model:storyHierarchyProfile({records,scope,expanded,toggleAttribute:'data-bug-toggle'})};
}
function bugContextDetails(tree){
    const nodes=tree.groups.flatMap(g=>g.stories.flatMap(entry=>PIPlannerStoryHierarchy.flatten(entry.nodes).map(item=>item.node)));
    const rows=nodes.map(n=>{const b=n.bug;return `<tr><td>${jiraLink(n.key)}${reopenCountTag(b.reopenCount)}</td><td dir="auto">${esc(b.summary||'')}</td><td>${esc(BUG_RELATION_LABEL[n.relation]||n.relation||'')} · Under ${jiraLink(n.path?.[0]||'')}</td><td>${bugStatusBadge(b.status,b.statusCategory)}</td><td>${severityTag(b.severity,'—')}</td><td>${priorityTag(b.priority,'—')}</td><td>${esc(b.assignee||'—')}</td></tr>`;}).join('');
    return `<details class="hierarchy-context"${bugFilters.size?' open':''}><summary>Bug details and filters</summary><div class="table-scroll"><table><thead><tr>${BUG_TABLE_COLUMNS.map(([id,column])=>bugFilterTh(column,id)).join('')}</tr></thead><tbody>${rows}</tbody></table></div></details>`;
}
function bugTreeTable(tree){
    if(!tree.groups.length)return `<p class="bug-state">No bugs are linked to ${esc(bugTeamLabel())} stories in basket ${esc(basket)}${query?' that match the search':''}${bugFilters.size?' that match the filters':''}${bugState.situation?' in the chosen situation':''}${bugState.hideClosed?' (closed bugs are hidden)':''}.</p>`;
    const rows=tree.groups.map(g=>{
        const shut=typeof collapsed!=='undefined'&&collapsed.has(g.change),{roots,model}=bugHierarchyModel(g);
        return storyHierarchyGroup({key:g.change,records:roots,open:!shut})+(shut?'':model.rows(roots));
    }).join('');
    return `${PIPlannerStoryHierarchy.table({body:rows,label:'Bug hierarchy',scope:`bugs:${bugViewScope()}`})}${bugContextDetails(tree)}`;
}
// Header column id (story-columns.js) → filter column (BUG_FILTER_COLUMNS).
const BUG_TABLE_COLUMNS=[['issue-key','key'],['summary','summary'],['link','link'],['status','status'],['severity','severity'],['priority','priority'],['assignee','assignee']];
// Hide stories: each bug under the Change's stories once, in tree order, with the stories it is under.
// Bugs kept only as context for a matching bug below them (dimmed) are left out.
function bugsInGroup(g){
    const found=new Map();
    const walk=(nodes,story)=>nodes.forEach(n=>{
        if(!n.dimmed){const item=found.get(n.key)||found.set(n.key,{bug:n.bug,key:n.key,stories:[]}).get(n.key);if(!item.stories.includes(story))item.stories.push(story);}
        walk(n.children,story);
    });
    g.stories.forEach(x=>walk(x.nodes,x.story['Issue Key']));
    return [...found.values()];
}
// One-line cell; the full value shows on hover.
const bugCell=(text,blank='—')=>`<td class="bug-cell">${text?`<span title="${esc(text)}">${esc(text)}</span>`:`<span class="muted">${blank}</span>`}</td>`;
function bugOtherSection(tree,snapshot){
    // Say why the list is empty: the search could not run or failed, or filters hid what it found.
    const hidden=(snapshot.other||[]).length&&!tree.other.length;
    const reason=(snapshot.warnings||[]).find(w=>/Defected Release|Environment Defected|Basket label|Unlinked team bugs could not be loaded/.test(w))
        ||(hidden?`No other bugs for ${bugTeamLabel()} in basket ${basket}${query?' that match the search':''}${bugState.hideClosed?' (closed bugs are hidden)':''}.`:'');
    const records=tree.other.map(bugHierarchyRecord),model=storyHierarchyProfile({scope:`bugs-unlinked:${bugViewScope()}`,records});
    const rows=records.length?PIPlannerStoryHierarchy.table({body:model.rows(records),label:'Other team bugs'}):'';
    return bugGroupPanel('bug-other-title','',`Other bugs for ${esc(bugTeamLabel())}`,`Not linked to any story · ${esc(snapshot.basketField||'Environment Defected')} ${esc(basket)}`,
        tree.other.length?bugPlural(tree.other.length,'bug'):'',
        rows?rows:`<p class="bug-state">${esc(reason||`No other bugs for ${bugTeamLabel()} in basket ${basket}.`)}</p>`);
}
// The team's bugs under other teams' Stories: each Story (with its team) followed by its bugs.
function bugUnderOthersSection(tree,snapshot){
    const listed=new Set(tree.underOthers.flatMap(g=>g.bugs.map(x=>x.bug.key))).size;
    const cells=b=>`<td>${bugStatusBadge(b.status,b.statusCategory)}</td><td>${priorityTag(b.priority,'—')}</td><td>${esc(b.assignee||'')}</td>`;
    const roots=[],records=[],expanded=new Set(),scope=`bugs-other:${bugViewScope()}`;
    for(const {story,bugs} of tree.underOthers){
      const record={'Issue Key':story.key,Summary:story.summary,Status:story.status,'Issue Type':'Story',Team:story.team,
        'Hierarchy Children':bugs.map(({bug,relation})=>({key:bug.key,relation:BUG_RELATION_LABEL[relation]||relation||'Bug'}))};
      roots.push(record);records.push(record,...bugs.map(({bug})=>bugHierarchyRecord(bug)));
      if(!bugState.collapsed.has(story.key))expanded.add(PIPlannerStoryHierarchy.path(scope,[story.key]));
    }
    const hierarchy=storyHierarchyProfile({records,scope,expanded,toggleAttribute:'data-bug-toggle'});
    const rows=roots.length?PIPlannerStoryHierarchy.table({body:hierarchy.rows(roots),label:'Other teams story hierarchy'}):'';
    const empty=!snapshot.underOthers?'Refresh bugs to see this group.'
        :`No bugs for ${bugTeamLabel()} are under other teams’ stories in basket ${basket}${query?' that match the search':''}${bugState.hideClosed?' (closed bugs are hidden)':''}.`;
    return bugGroupPanel('bug-under-others-title',' bug-under-others',`${esc(bugTeamLabel())} bugs under other teams’ stories`,`${esc(snapshot.basketField||'Environment Defected')} ${esc(basket)}`,
        listed?`${bugPlural(listed,'bug')} · ${bugPlural(tree.underOthers.length,'story')}`:'',
        rows?rows:`<p class="bug-state">${esc(empty)}</p>`);
}
/* ---------- Column filter menus ---------- */
function activeBugFilters(){return [...bugFilters].map(([column,x])=>({column,...x}));}
function bugFilterTh(column,id){
    const spec=BUG_FILTER_COLUMNS[column],on=bugFilters.has(column),sorted=bugSort?.column===column?bugSort.dir:0;
    const icon=(name,size='xs')=>typeof spIcon==='function'?spIcon(name,{size}):'';
    return `<th${id?` data-col="${id}"`:''} class="bug-filter-th${on?' is-filtered':''}"${sorted?` aria-sort="${sorted>0?'ascending':'descending'}"`:''}>${esc(spec.label)}<button type="button" class="bug-filter-btn" data-bug-filter="${column}" aria-haspopup="dialog" aria-label="Filter ${esc(spec.label)}${on?' (filtered)':''}" title="Filter ${esc(spec.label)}">${icon('filter')||'▽'}</button>${sorted?`<span class="col-sort-mark" aria-hidden="true">${icon(sorted>0?'sort-up':'sort-down')}</span>`:''}</th>`;
}
/* ---------- Sort (the Stories filter menu's Sort A to Z / Z to A) ---------- */
let bugSort=null;   // {column, dir: 1 | -1}
// Stories by their own value within each Change; bugs among their siblings. Blanks go last either way.
function sortBugTree(tree,sort){
    const spec=sort&&BUG_FILTER_COLUMNS[sort.column];
    if(!tree||!spec)return tree;
    const text=v=>String(v??'').trim();
    // A ranked column (Severity) compares by its rank; a value outside the list follows the ranked ones.
    const ranked=v=>{const i=spec.rank.indexOf(v.toLowerCase());return i<0?spec.rank.length:i;};
    const compare=(a,b)=>{a=text(a);b=text(b);if(!a||!b)return (!a)-(!b);return sort.dir*(spec.rank?ranked(a)-ranked(b)||a.localeCompare(b):a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'}));};
    if(spec.story)tree.groups.forEach(g=>g.stories.sort((a,b)=>compare(spec.story(a.story),spec.story(b.story))));
    const bugValue=n=>spec.node?spec.node(n):spec.bug(n.bug||{});
    const sortNodes=nodes=>{nodes.sort((a,b)=>compare(bugValue(a),bugValue(b)));nodes.forEach(n=>sortNodes(n.children));};
    tree.groups.forEach(g=>g.stories.forEach(s=>sortNodes(s.nodes)));
    return tree;
}
// story-columns.js reads extra columns from this: the Story for a story row, the bug's own fields for a bug row.
function bugColumnRecord(row){
    const d=row?.dataset||{};
    if(d.bugStory)return data.stories.find(s=>s['Issue Key']===d.bugStory)||null;
    if(!d.bugKey)return null;
    const b=bugState.currentSnapshot?.bugs?.[d.bugKey]||{};
    return {Environment:b.environment||'',Team:b.team||''};
}
// How many Stories (with bugs) or Bugs hold each value of a column.
function bugFilterCounts(column,target,stories,snapshot){
    const counts=new Map(),add=v=>counts.set(v,(counts.get(v)||0)+1),edges=snapshot?.edges||[];
    if(target==='stories'){const linked=new Set(edges.map(e=>e.from));stories.filter(s=>linked.has(s['Issue Key'])).forEach(story=>add(bugFilterValue(column,'stories',{story})));}
    else if(BUG_FILTER_COLUMNS[column].node){edges.forEach(node=>add(bugFilterValue(column,'bugs',{node})));(snapshot?.other||[]).forEach(()=>add(BUG_BLANK));(snapshot?.underOthers||[]).forEach(node=>add(bugFilterValue(column,'bugs',{node})));}
    else Object.values(snapshot?.bugs||{}).forEach(bug=>add(bugFilterValue(column,'bugs',{bug})));
    return counts;
}
function bugFilterMenuHtml(column,target,stories,snapshot){
    const spec=BUG_FILTER_COLUMNS[column],current=bugFilters.get(column),active=current?.target===target?current.values:null;
    const counts=bugFilterCounts(column,target,stories,snapshot);
    (active||[]).forEach(v=>{if(!counts.has(v))counts.set(v,0);});
    const values=[...counts.keys()].sort((a,b)=>a===BUG_BLANK?1:b===BUG_BLANK?-1:a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'}));
    const targets=spec.both?`<div class="bug-filter-targets" role="radiogroup" aria-label="What to filter">${[['stories','Filter stories'],['bugs','Filter bugs']].map(([v,l])=>`<label><input type="radio" name="bug-filter-target" value="${v}" ${target===v?'checked':''}> ${l}</label>`).join('')}</div><div class="col-filter-sep"></div>`:'';
    const icon=name=>typeof spIcon==='function'?spIcon(name,{size:'sm'}):'',on=dir=>bugSort?.column===column&&bugSort.dir===dir?' is-on':'';
    const sort=`<button type="button" class="col-filter-sort${on(1)}" data-bug-sort="1">${icon('sort-up')}Sort A to Z</button><button type="button" class="col-filter-sort${on(-1)}" data-bug-sort="-1">${icon('sort-down')}Sort Z to A</button>${bugSort?.column===column?'<button type="button" class="col-filter-sort" data-bug-sort="0">Remove sort</button>':''}<div class="col-filter-sep"></div>`;
    return `<div class="col-filter-head"><strong>${esc(spec.label)}</strong></div>${sort}${targets}<input type="search" class="col-filter-search" placeholder="Search values" aria-label="Search ${esc(spec.label)} values" dir="auto"><div class="col-filter-list" role="group" aria-label="${esc(spec.label)} values"><label class="col-filter-item col-filter-all"><input type="checkbox" data-all><span>(Select all)</span></label>${values.map(v=>`<label class="col-filter-item" data-value="${esc(v.toLowerCase())}"><input type="checkbox" value="${esc(v)}" ${!active||active.has(v)?'checked':''}><span dir="auto" title="${esc(v)}">${esc(v)}</span><small>${counts.get(v)}</small></label>`).join('')}</div><div class="col-filter-actions">${current?'<button type="button" data-act="clear">Clear filter</button>':''}<span></span><button type="button" data-act="cancel">Cancel</button><button type="button" class="primary" data-act="ok">OK</button></div>`;
}
let bugFilterMenu=null;
function closeBugFilterMenu(){bugFilterMenu?.remove();bugFilterMenu=null;}
function openBugFilterMenu(btn){
    closeBugFilterMenu();
    const column=btn.dataset.bugFilter,spec=BUG_FILTER_COLUMNS[column],snapshot=bugState.currentSnapshot;
    if(!spec||!snapshot)return;
    let target=bugFilters.get(column)?.target||(spec.both?'stories':'bugs');
    const menu=document.createElement('div');
    menu.className='col-filter-menu bug-filter-menu';menu.setAttribute('role','dialog');menu.setAttribute('aria-label',`Filter ${spec.label}`);menu.dataset.for=column;
    const boxes=()=>[...menu.querySelectorAll('.col-filter-item:not(.col-filter-all):not([hidden]) input')];
    const syncAll=()=>{const all=menu.querySelector('[data-all]'),b=boxes(),n=b.filter(x=>x.checked).length;all.checked=n===b.length&&n>0;all.indeterminate=n>0&&n<b.length;};
    const stories=planningScopeStories();
    const draw=()=>{menu.innerHTML=bugFilterMenuHtml(column,target,stories,snapshot);syncAll();};
    draw();document.body.append(menu);bugFilterMenu=menu;
    const r=btn.getBoundingClientRect(),w=menu.offsetWidth;
    menu.style.top=`${r.bottom+window.scrollY+6}px`;
    menu.style.left=`${Math.max(8,Math.min(r.right-w,window.innerWidth-w-8))+window.scrollX}px`;
    menu.querySelector('.col-filter-search')?.focus();
    menu.addEventListener('change',e=>{
        if(e.target.name==='bug-filter-target'){target=e.target.value;draw();return;}
        if(e.target.matches('[data-all]'))boxes().forEach(b=>b.checked=e.target.checked);
        syncAll();
    });
    menu.addEventListener('input',e=>{
        if(!e.target.matches('.col-filter-search'))return;
        const q=e.target.value.trim().toLowerCase();
        menu.querySelectorAll('.col-filter-item:not(.col-filter-all)').forEach(item=>{item.hidden=!!q&&!item.dataset.value.includes(q);});
        if(q)menu.querySelectorAll('.col-filter-item:not(.col-filter-all) input').forEach(b=>b.checked=!b.closest('[hidden]'));
        syncAll();
    });
    menu.addEventListener('click',e=>{
        e.stopPropagation();
        const sort=e.target.closest('[data-bug-sort]')?.dataset.bugSort;
        if(sort!==undefined){bugSort=sort==='0'?null:{column,dir:Number(sort)};closeBugFilterMenu();render();return;}
        const act=e.target.closest('[data-act]')?.dataset.act;
        if(act==='cancel')closeBugFilterMenu();
        if(act==='clear'){bugFilters.delete(column);closeBugFilterMenu();render();}
        if(act==='ok'){
            const every=[...menu.querySelectorAll('.col-filter-item:not(.col-filter-all) input')],chosen=every.filter(b=>b.checked).map(b=>b.value);
            if(chosen.length===every.length&&!menu.querySelector('.col-filter-search').value.trim())bugFilters.delete(column);
            else bugFilters.set(column,{target,values:new Set(chosen)});
            closeBugFilterMenu();render();
        }
    });
    menu.addEventListener('keydown',e=>{
        if(e.key==='Escape'){e.preventDefault();closeBugFilterMenu();btn.isConnected&&btn.focus();}
        if(e.key==='Enter'&&e.target.matches('.col-filter-search')){e.preventDefault();menu.querySelector('[data-act="ok"]').click();}
    });
}
document.addEventListener('click',e=>{
    const f=e.target?.closest?.('[data-bug-filter]');
    if(f){const same=bugFilterMenu?.dataset.for===f.dataset.bugFilter;closeBugFilterMenu();if(!same)openBugFilterMenu(f);return;}
    if(bugFilterMenu&&!bugFilterMenu.contains(e.target))closeBugFilterMenu();
    if(e.target?.closest?.('[data-bug-filter-clear]')){bugFilters.clear();render();return;}
});
window.addEventListener('resize',()=>closeBugFilterMenu());
document.addEventListener('click',e=>{
    const t=e.target?.closest?.('[data-bug-mode],[data-bug-toggle],[data-bug-refresh],[data-bug-connect]');
    if(!t||window.PIPlannerTemporary)return;
    // Bugs opens the Alpha / Beta Live menu below it (a second click closes it); Stories leaves Bugs at once.
    if(t.dataset.bugMode==='bugs'){if(bugVariantMenu)closeBugVariantMenu(true);else openBugVariantMenu();}
    else if(t.dataset.bugMode){closeBugVariantMenu();bugState.on=false;bugRemember('sp-bug-mode',false);render();}
    else if(t.dataset.bugToggle!==undefined){const redraw=()=>{const p=PIPlannerStoryHierarchy.trailOf(t.dataset.bugToggle)?.join('>')||t.dataset.bugToggle;bugState.collapsed.has(p)?bugState.collapsed.delete(p):bugState.collapsed.add(p);render();};if(PIPlannerStoryHierarchy.transition)PIPlannerStoryHierarchy.transition(t,redraw);else redraw();}
    else if(t.dataset.bugRefresh!==undefined)loadBugs(true);
    else if(t.dataset.bugConnect!==undefined)document.getElementById('jira-open')?.click();
});
// Collapse / Expand one level: Changes → stories → bugs → bugs under bugs. Expand stops at the bugs under each
// story; bugs under other bugs open only by their own chevron.
function bugStepLevel(dir){
    const tree=bugState.lastTree;
    if(!tree)return;
    const shut=bugState.collapsed,changes=tree.groups.map(g=>g.change);
    // With stories hidden the bugs are a flat list, so only the Changes open and close.
    const stories=bugState.hideStories?[]:tree.groups.flatMap(g=>g.stories.map(s=>s.story['Issue Key'])),branches=[];
    const walk=nodes=>nodes.forEach(n=>{if(n.children.length){branches.push(n.path.join('>'));walk(n.children);}});
    if(!bugState.hideStories)tree.groups.forEach(g=>g.stories.forEach(s=>walk(s.nodes)));
    if(dir==='down'){
        if(changes.some(c=>collapsed.has(c))){changes.forEach(c=>collapsed.delete(c));stories.forEach(k=>shut.add(k));}
        else if(stories.some(k=>shut.has(k))){stories.forEach(k=>shut.delete(k));branches.forEach(p=>shut.add(p));}
    }
    else if(branches.some(p=>!shut.has(p)))branches.forEach(p=>shut.add(p));
    else if(stories.some(k=>!shut.has(k)))stories.forEach(k=>shut.add(k));
    else changes.forEach(c=>collapsed.add(c));
}
document.addEventListener('click',e=>{
    const b=e.target?.closest?.('[data-bug-level]');
    if(b&&bugModeVisible()){bugStepLevel(b.dataset.bugLevel);render();}
});
// app.js can draw the page before this script has loaded (the sandbox answers /api/data at once); draw it again once every script is in.
document.addEventListener('DOMContentLoaded',()=>{if(document.querySelector('#content')?.childElementCount)render();});
document.addEventListener('change',e=>{
    if(!e.target?.matches?.('[data-bug-hide-closed]'))return;
    bugState.hideClosed=e.target.checked;bugRemember('sp-bug-hide-closed',bugState.hideClosed);render();
});
document.addEventListener('change',e=>{
    if(!e.target?.matches?.('[data-bug-hide-stories]'))return;
    bugState.hideStories=e.target.checked;bugRemember('sp-bug-hide-stories',bugState.hideStories);render();
});
