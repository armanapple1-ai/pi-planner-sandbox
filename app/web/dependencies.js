function isCancelledStory(story){return /^(cancelled|canceled)$/i.test(String(story?.Status||'').trim());}
const expandedDependencies=new Set(), collapsedChanges=new Set();
let dependencySidebarView='explorer';
let dependencyCache=null, dependencyData=null;
function treeIcon(kind){
    if(kind==='folder')return '<svg class="sp-tree-icon sp-tree-folder" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6.5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    return '<svg class="sp-tree-icon sp-tree-file" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}
// Issue type tag shown in front of an issue's summary (Story, Bug, …), like the Predecessor / Successor label.
function issueTypeTag(type){
    const name=String(type||'').trim();
    if(!name)return '';
    return `<small class="issue-type-tag type-${esc(name.toLowerCase().replace(/[^a-z0-9]+/g,'-'))}" dir="ltr" title="Issue type: ${esc(name)}">${esc(name)}</small>`;
}
// Planned and linked Stories: the type Jira gave; Story when saved before types were kept. A linked
// issue without details gets a tag only when Jira told its type (a Bug, Task, …).
// A plain Story gets no text tag: nearly every row is one, so the tag only repeats. The Jira appearance
// keeps it, because there it is the tree's type icon. Bugs, Changes and other types keep their tag.
function storyTypeTag(record){
    if(!record)return '';
    const type=record['Issue Type']||(record['Dependency Unavailable']?'':'Story');
    const jira=typeof document!=='undefined'&&document.documentElement?.dataset.appearance==='jira';
    if(String(type).toLowerCase()==='story'&&!jira)return '';
    return issueTypeTag(type);
}
const jiraBaseUrl = () => ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
function jiraLink(issueKey, className='issue-link', label=issueKey){
    if(!issueKey)return '';
    return `<a class="${className}" href="${jiraBaseUrl()}/browse/${encodeURIComponent(issueKey)}" target="_blank" rel="noopener noreferrer" data-issue-key="${esc(issueKey)}" title="${esc(issueKey)}" dir="auto">${esc(label)}</a>`;
}
// Business Service values carry an asset key, e.g. "Customer Accounts (ASSET-1001)"; show just the service name.
function serviceName(value){return String(value??'').replace(/\s*\([A-Za-z][A-Za-z0-9_]*-\d+\)/g,'').trim();}
// Change summaries can be very long; group headers show at most this many characters, full text on hover.
const CHANGE_TITLE_LIMIT=80;
function changeTitle(changeKey,summary=''){
    if(!changeKey)return '';
    const full=summary||[...(data.stories||[]),...(data.dependencies||[])].find(s=>s.Change===changeKey&&s['Change Summary'])?.['Change Summary']||changeKey;
    const chars=[...full],short=chars.length>CHANGE_TITLE_LIMIT?chars.slice(0,CHANGE_TITLE_LIMIT).join('').trimEnd()+'…':full;
    return `<a class="issue-link change-summary-link" href="${jiraBaseUrl()}/browse/${encodeURIComponent(changeKey)}" target="_blank" rel="noopener noreferrer" title="${esc(full)}" dir="rtl">${esc(short)}</a>`;
}
function changeLink(changeKey, summary=''){
    if(!changeKey)return '';
    const found=summary||[...(data.stories||[]),...(data.dependencies||[])].find(s=>s.Change===changeKey&&s['Change Summary'])?.['Change Summary'];
    return jiraLink(changeKey,'issue-link change-summary-link',found||changeKey);
}
function dependencyIndex(){
    if(dependencyData===data&&dependencyCache)return dependencyCache;
    dependencyData=data;
    dependencyCache=PIPlannerStoryHierarchy.graph([...(data.dependencies||[]),...(data.stories||[])]);
    return dependencyCache;
}
// Planning is the reference profile. Other screens supply records and state to this fixed view.
function storyHierarchyProfile(options={}){
    if(options.columns||options.renderers)throw new TypeError('The story hierarchy view is fixed; supply records and state, not columns or renderers.');
    const index=options.graph||PIPlannerStoryHierarchy.graph(options.records||[]);
    const profile=PIPlannerStoryHierarchy.create({...options,columns:PIPlannerStoryHierarchy.columns,graph:index,renderers:{
        link:jiraLink,type:record=>storyTypeTag(record),icon:treeIcon,service:serviceName,
        format:value=>typeof fmt==='function'?fmt(value):PIPlannerStoryHierarchy.esc(value==null||value===''?'—':value),
        technology:record=>{
            if(record?.Team!=='Framework'||typeof storyTechnology!=='function')return '';
            const tech=storyTechnology(record);
            const label=tech==='unclassified'?'Label review':tech==='java'?'Java':'.NET';
            return `<small class="technology-badge" dir="ltr" data-tech="${PIPlannerStoryHierarchy.esc(tech)}">${label}</small>`;
        },
        stageOptions:record=>typeof stageOptions==='function'?stageOptions(record?.['Dev Stage']):'',
        stageDraft:record=>typeof storyStageDraftText==='function'?storyStageDraftText(record):'',
        stageHint:record=>typeof stagePlanHint==='function'?stagePlanHint('Dev Stage',record):'',
        relationshipBadges:record=>options.scenarios!==false&&record&&typeof storyIndicatorBadges==='function'?storyIndicatorBadges(record,index):'',
        badges:record=>record?(typeof reopenCountTag==='function'?reopenCountTag(record['Reopen Count']):'')+
            (typeof storyDraftTag==='function'?storyDraftTag(record):'')+
            (record['Hierarchy Tags']||[]).map(tag=>typeof storyIndicatorBadge==='function'?storyIndicatorBadge(tag.kind||'data-tag',tag.icon,tag.tone,tag.label):'').join(''):'',
        keyBadges:record=>record&&typeof reopenCountTag==='function'?reopenCountTag(record['Reopen Count']):'',
        status:(value,category,extra)=>statusTag(value,category,extra),
        stage:record=>options.editableDependencies&&typeof sharedStageCell==='function'?sharedStageCell(record):`<span class="stage-readonly">${esc(record?.['Dev Stage']||'—')}</span>`
    }});
    const row=profile.row;
    profile.row=(record,context={})=>{
        if(context.cells||context.identitySuffix||context.summarySuffix)throw new TypeError('The story hierarchy view is fixed; supply data and action state, not cell HTML.');
        return row(record,context);
    };
    return profile;
}
let planningHierarchyGraph=null,planningHierarchyProfiles=new Map();
function planningHierarchy(scope='table'){
    const graph=dependencyIndex();
    if(planningHierarchyGraph!==graph){planningHierarchyGraph=graph;planningHierarchyProfiles.clear();}
    if(!planningHierarchyProfiles.has(scope))planningHierarchyProfiles.set(scope,
        storyHierarchyProfile({graph,expanded:expandedDependencies,scope,
            toggleAttribute:'data-dependency-toggle',editableDependencies:true}));
    return planningHierarchyProfiles.get(scope);
}
function planningStoryRow(s){
    const k=key(s);
    return planningHierarchy().row(s,{planning:{selected:selected===k,relationship:relationship(s),ready:predecessorsReady(s)}});
}
function planningStoryBranch(story){
    const issueKey=key(story);
    return dependencyTableRows(issueKey,'table',[issueKey],'predecessor')+
        planningStoryRow(story)+dependencyTableRows(issueKey,'table',[issueKey],'successor');
}
function storyHierarchyGroup({key:g,records=[],open=true,attribute='data-collapse',groupBy='Change',label='',metadata='',identity=g,pick=null,trailingHtml=''}){
    const issue=/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(g),bugs=records.length&&records.every(record=>record['Issue Type']==='Bug');
    const noun=bugs?'bug':'story',rank=typeof changeRank==='function'?changeRank(records):null;
    const summary=label||records.find(record=>record['Change Summary'])?.['Change Summary'];
    const title=issue&&groupBy==='Change'?changeTitle(g,summary):
        esc((groupBy==='Business Service'?serviceName(g):g)||'No value');
    return PIPlannerStoryHierarchy.group({key:identity,label:g||'group',open,attribute,records,
        metaHtml:`<span>${records.length} ${records.length===1?noun:bugs?'bugs':'stories'}</span>${metadata}${groupBy==='Change'?`<span aria-hidden="true">·</span><span class="change-backlog-rank" title="Jira BacklogRank">Rank ${esc(rank??'—')}</span>`:''}`,
        titleHtml:title,typeHtml:groupBy==='Change'&&issue?issueTypeTag('Change'):'',trailingHtml,dir:groupBy==='Change'?'rtl':'auto',pick});
}
function storyHierarchyRankControl(on,visible=true){
    return visible?`<div class="story-floating-actions" role="group" aria-label="Story group controls"><button id="sort-backlog-rank" aria-label="Sort by backlog rank" data-action-tooltip="Sort by backlog rank" aria-pressed="${!!on}">${spIcon('sort-rank')}</button></div>`:'';
}
function planningSearchControl(){
    return '<div class="planning-search" data-planning-search></div>';
}
function planningDependencyControls(){
    return `<div class="story-floating-actions dependency-layer-dock" role="group" aria-label="Dependency layers">
      <button type="button" data-dependency-layer="collapse" aria-label="Collapse one layer" data-action-tooltip="Collapse one layer (last step: Changes only)">${spIcon('collapse-all')}</button>
      <button type="button" data-dependency-layer="expand" aria-label="Expand one layer" data-action-tooltip="Expand one layer">${spIcon('expand-all')}</button>
    </div>`;
}
function bindPlanningDependencyControls(){
    if(typeof syncPlanningPager==='function')syncPlanningPager();
    const planningMain=document.querySelector('.planning-main');
    if(planningMain)PIPlannerStoryHierarchy.bindGroups(planningMain,{
        attribute:'data-collapse',
        change:(ids,open)=>{for(const id of ids)open?collapsed.delete(id):collapsed.add(id);},
        redraw:()=>renderPlanningHierarchy()
    });
    const dock=document.querySelector('.dependency-layer-dock');
    const table=document.querySelector('.planning-main > .story-panel .story-hierarchy-surface > table.story-hierarchy-table');
    if(!dock||!table)return;
    const H=PIPlannerStoryHierarchy;
    const visible=[...table.querySelectorAll('tbody [data-dependency-toggle]')].filter(button=>!button.closest('[hidden]')).map(button=>{
        const path=button.dataset.dependencyToggle;
        return {path,depth:H.trailOf(path).length-1};
    });
    // Change groups are the outermost layer: collapse closes them after the last dependency layer,
    // leaving only the Change headings; expand opens them before any dependency layer.
    const groupIds=open=>[...table.querySelectorAll('tbody .group-collapse[data-collapse]')]
        .filter(toggle=>(toggle.getAttribute('aria-expanded')==='true')===open).map(toggle=>toggle.dataset.collapse);
    for(const button of dock.querySelectorAll('[data-dependency-layer]')){
        const action=button.dataset.dependencyLayer, expand=action==='expand';
        const candidates=visible.filter(({path})=>expandedDependencies.has(path)!==expand);
        const groups=groupIds(!expand);
        const groupStep=expand?groups.length>0:!candidates.length&&groups.length>0;
        button.setAttribute('aria-disabled',String(!candidates.length&&!groupStep));
        button.onclick=()=>{
            if(groupStep)return H.transitionLayer(table,expand,()=>{
                for(const id of groups)expand?collapsed.delete(id):collapsed.add(id);
                renderPlanningHierarchy();
                document.querySelector(`[data-dependency-layer="${action}"]`)?.focus({preventScroll:true});
                return document.querySelector('.planning-main > .story-panel .story-hierarchy-surface > table.story-hierarchy-table');
            });
            if(!candidates.length)return;
            const depth=candidates.reduce((level,item)=>expand?Math.min(level,item.depth):Math.max(level,item.depth),candidates[0].depth);
            const paths=new Set(candidates.filter(item=>item.depth===depth).map(item=>item.path));
            const redraw=()=>{
                if(expand){
                    // An individually collapsed branch can still remember its open children.
                    for(const path of expandedDependencies){
                        if(!/^table:(predecessor|successor|child):/.test(path))continue;
                        const trail=H.trailOf(path);
                        const scope=trail.length===2?'table':path.slice(0,path.indexOf(':['));
                        if(paths.has(H.path(scope,trail.slice(0,-1))))expandedDependencies.delete(path);
                    }
                }
                for(const path of paths)expand?expandedDependencies.add(path):expandedDependencies.delete(path);
                renderPlanningHierarchy();
                document.querySelector(`[data-dependency-layer="${action}"]`)?.focus({preventScroll:true});
                return document.querySelector('.planning-main > .story-panel .story-hierarchy-surface > table.story-hierarchy-table');
            };
            return H.transitionLayer(table,expand,redraw);
        };
    }
    // The table's own Collapse/Expand buttons act exactly like these floating ones: one layer per click,
    // dependencies first and Change groups last, available whenever the floating one is.
    const tools=document.querySelector('.planning-main > .story-panel .hierarchy-group-actions');
    for(const button of tools?.querySelectorAll('[data-hierarchy-groups]')||[]){
        const twin=dock.querySelector(`[data-dependency-layer="${button.dataset.hierarchyGroups}"]`);
        if(!twin)continue;
        button.disabled=twin.getAttribute('aria-disabled')==='true';
        button.setAttribute('aria-label',twin.getAttribute('aria-label'));button.title=twin.dataset.actionTooltip;
        button.onclick=event=>{event.stopPropagation();twin.click();};  // not the all-groups handler (story-hierarchy-layout.js)
    }
}
function planningGroupRow(g,stories){
    const contextNote=typeof fullViewNote==='function'?fullViewNote(g,stories):'';
    const effort=group==='Change'
        ? `<span aria-hidden="true">·</span><span title="Sum of known ${isTestTeam()?'Test Time':'Dev Time'} for non-cancelled stories in this displayed group.">Total ${isTestTeam()?'Test Time':'Dev Time'}: <strong>${hours(workloadHours(stories))}</strong></span>`
        : '';
    return storyHierarchyGroup({key:g,records:stories,open:!collapsed.has(g),groupBy:group,
        metadata:contextNote+effort});
}
function storyRelations(issueKey){return [...(dependencyIndex().relations.get(issueKey)?.values()||[])].sort((a,b)=>a.kind.localeCompare(b.kind)||a.key.localeCompare(b.key));}
function dependencyRecord(issueKey){return dependencyIndex().records.get(issueKey);}
function dependencyPath(scope,trail){return PIPlannerStoryHierarchy.path(scope,trail);}
function visibleRelations(issueKey,trail){return storyRelations(issueKey).filter(rel=>!trail.includes(rel.key));}
function dependencyToggle(issueKey,path,trail=[issueKey]){
    const count=visibleRelations(issueKey,trail).length;
    return count?PIPlannerStoryHierarchy.toggle({path,open:expandedDependencies.has(path),count,label:`${count} dependencies of ${issueKey}`,attribute:'data-dependency-toggle'}):'<span class="dependency-toggle-space" aria-hidden="true"></span>';
}

function dependencyLabel(kind){return `<span class="relation-label ${kind}">${kind==='predecessor'?'Predecessor':'Successor'}</span>`;}
function dependencyBranch(issueKey,scope,trail=[issueKey]){
    if(!expandedDependencies.has(dependencyPath(scope,trail))||!storyRelations(issueKey).length)return '';
    return `<ul class="sp-dependency-tree" aria-label="Dependencies of ${esc(issueKey)}">${visibleRelations(issueKey,trail).map(rel=>{
        const record=dependencyRecord(rel.key),next=[...trail,rel.kind,rel.key],path=dependencyPath(scope,next),children=visibleRelations(rel.key,next).length;
        const status=record?.Status||'Unknown';
        const route=[...trail.filter((_,i)=>i%2===0),rel.key].join(' → ');
        return `<li class="sp-tree-node"><div class="sp-tree-line" title="${esc(route)}">${children?dependencyToggle(rel.key,path,next):'<span class="dependency-toggle-space" aria-hidden="true"></span>'}${treeIcon(children?'folder':'file')}<span class="sp-tree-kind ${rel.kind}" title="${rel.kind==='predecessor'?'Predecessor':'Successor'} of ${esc(issueKey)}">${rel.kind==='predecessor'?'← Before':'→ After'}</span>${jiraLink(rel.key)}<span class="sp-tree-summary story-summary" dir="rtl" lang="fa" title="${esc(record?.Summary)}">${esc(record?.Summary||'Details unavailable')}</span>${statusTag(status,'','sp-tree-status')}<span class="sp-tree-stage" title="Development stage">${esc(record?.['Dev Stage']||'—')}</span><span class="sp-tree-effort" title="Development hours">${hours(record?.['Dev Time'])||'—'}</span>${record?.['Dependency Warning']?`<span class="sp-tree-warning" tabindex="0" aria-label="${esc(record['Dependency Warning'])}" title="${esc(record['Dependency Warning'])}">⚠</span>`:''}</div>${dependencyBranch(rel.key,scope,next)}</li>`;
    }).join('')}</ul>`;
}
function treeStory(s){const k=key(s),scope='tree',path=dependencyPath(scope,[k]),children=visibleRelations(k,[k]).length;return `<div class="tree-story-wrap ${selected===k?'selected':''}"><div class="tree-story-head">${dependencyToggle(k,path)}${treeIcon(children?'folder':'file')}${storyIndicatorBadges(s)}${jiraLink(k)}<button class="select-story" data-key="${esc(k)}" aria-label="Select ${esc(k)} for planning" title="Select Story">▤</button></div><div class="tree-story-summary-line"><span class="tree-story-summary" dir="auto">${esc(s.Summary||k)}</span></div>${dependencyBranch(k,scope)}</div>`;}
const collapsedMainDependencyGroups=new Set();
function dependencyStoryFields(record){
    const fields=[['Business Service',record?.['Business Service']],['Dev Time (h)',record?.['Dev Time']],['Dev Stage',record?.['Dev Stage']]];
    return `<dl class="dependency-story-fields">${fields.map(([label,value])=>`<div><dt>${label}</dt><dd dir="auto">${esc(value==null||value===''?'—':value)}</dd></div>`).join('')}</dl>`;
}
function mainDependencyBranch(issueKey,kind,scope,trail=[issueKey]){
    const relations=storyRelations(issueKey).filter(rel=>rel.kind===kind);
    return `<ul class="sp-dependency-tree main-dependency-list" aria-label="${kind==='predecessor'?'Predecessors':'Successors'} of ${esc(issueKey)}">${relations.map(rel=>{
        const record=dependencyRecord(rel.key),cycle=trail.includes(rel.key),next=[...trail,rel.key];
        const path=dependencyPath(scope+':'+kind,next),children=!cycle&&storyRelations(rel.key).some(child=>child.kind===kind),open=expandedDependencies.has(path);
        const status=record?.Status||'Unknown';
        const label=kind==='predecessor'?'Predecessors':'Successors';
        return `<li class="main-dependency-node"><div class="main-dependency-line">${children?`<button type="button" class="dependency-toggle sp-dependency-chevron" data-dependency-toggle="${esc(path)}" aria-expanded="${open}" aria-label="${open?'Collapse':'Expand'} ${label.toLowerCase()} of ${esc(rel.key)}"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m6 3 5 5-5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`:'<span class="dependency-toggle-space" aria-hidden="true"></span>'}${treeIcon(children?'folder':'file')}<div class="main-dependency-story"><div class="main-dependency-identity">${jiraLink(rel.key)}${cycle?'<span class="main-dependency-cycle">Cycle · already in this chain</span>':''}</div><div class="main-dependency-summary" dir="auto">${esc(record?.Summary||'Details unavailable')}</div>${dependencyStoryFields(record)}${record?.['Dependency Warning']?`<div class="main-dependency-warning">${esc(record['Dependency Warning'])}</div>`:''}</div>${statusTag(status,'','sp-tree-status')}</div>${children&&open?mainDependencyBranch(rel.key,kind,scope,next):''}</li>`;
    }).join('')}</ul>`;
}
function mainDependencyTree(issueKey,scope){
    const record=dependencyRecord(issueKey),relations=storyRelations(issueKey);
    return `<section class="sp-tree-surface main-dependency-tree" aria-label="Dependency tree for ${esc(issueKey)}"><div class="main-dependency-header"><div><strong>Story dependencies</strong><p>Expand a story to follow its chain.</p></div><span class="main-dependency-count">${relations.length} direct</span></div><div class="main-dependency-root">${treeIcon('file')}<span class="main-dependency-root-label">This story</span>${jiraLink(issueKey)}<span class="main-dependency-root-summary" dir="auto">${esc(record?.Summary||'')}</span></div><div class="main-dependency-groups">${['predecessor','successor'].map(kind=>{
        const count=relations.filter(rel=>rel.kind===kind).length,path=dependencyPath(scope+':group',[issueKey,kind]),open=!collapsedMainDependencyGroups.has(path);
        const label=kind==='predecessor'?'Predecessors':'Successors';
        return `<div class="main-dependency-group ${kind}"><button type="button" class="main-dependency-group-toggle" data-main-dependency-group="${esc(path)}" aria-expanded="${open}"><svg class="main-dependency-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m6 3 5 5-5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>${treeIcon('folder')}<span><strong>${label}</strong><small>${kind==='predecessor'?'Come before this story':'Come after this story'}</small></span><b>${count}</b></button>${open?count?mainDependencyBranch(issueKey,kind,scope):`<p class="main-dependency-empty">No ${label.toLowerCase()} linked.</p>`:''}</div>`;
    }).join('')}</div></section>`;
}
function dependencyTableRows(issueKey,scope='table',trail=[issueKey],kind=null){
    if(!expandedDependencies.has(dependencyPath(scope,trail)))return '';
    const others=dependencyOtherLinks&&scope==='table'&&trail.length===1&&kind!=='predecessor'?otherLinkTableRows(issueKey):'';
    return (kind?[kind]:['predecessor','successor']).map(direction=>dependencyColumnRows(issueKey,direction,scope,trail)).join('')+others;
}
// Links to other stories that are not predecessor or successor links (relates to, blocks, clones, …), listed under an
// open story's successors. Display only: dependency ordering use predecessors and successors alone.
// The Story View lists these itself, with live Jira wording, so it turns this off.
let dependencyOtherLinks=true;
function storyOtherLinks(issueKey){return PIPlannerStoryHierarchy.otherLinks(dependencyIndex(),issueKey);}
function otherLinkTableRows(issueKey){
    const hierarchy=planningHierarchy();
    return storyOtherLinks(issueKey).map((link,i)=>hierarchy.row(dependencyRecord(link.key),{
        key:link.key,kind:'related',relation:link.relation,trail:[issueKey,link.key],
        attributes:{class:`dependency-column-row related ${isCancelledStory(dependencyRecord(link.key))?'is-cancelled':''} ${i===0?'dependency-links-first':''}`}
    })).join('');
}
function dependencyColumnRows(issueKey,kind,scope,trail=[issueKey]){
    return planningHierarchy(scope).branch(issueKey,kind,trail);
}
function dependencyTreeTabs(){return `<div class="tree-tabs" role="tablist" aria-label="Story navigation"><button type="button" role="tab" data-tree-view="explorer" aria-selected="${dependencySidebarView==='explorer'}" class="${dependencySidebarView==='explorer'?'active':''}">Explorer</button><button type="button" role="tab" data-tree-view="outline" aria-selected="${dependencySidebarView==='outline'}" class="${dependencySidebarView==='outline'?'active':''}">Outline</button></div>`;}
function dependencyOutline(){
    const s=current();
    if(!s)return '<div class="tree-empty">Select a story to inspect its dependency hierarchy.</div>';
    const k=key(s),scope='outline',path=dependencyPath(scope,[k]),children=visibleRelations(k,[k]).length;
    return `<div class="tree-outline"><div class="tree-outline-label">DEPENDENCY HIERARCHY <span>${children} direct</span></div><div class="tree-story-wrap selected"><div class="tree-story-head outline-root">${dependencyToggle(k,path)}${treeIcon(children?'folder':'file')}${storyIndicatorBadges(s)}${jiraLink(k)}<span class="tree-root-label">Current</span></div><div class="tree-root-summary story-summary" dir="rtl" lang="fa">${esc(s.Summary||'')}</div>${dependencyBranch(k,scope)}</div>${children?'':'<div class="tree-empty">This story has no dependencies.</div>'}</div>`;
}
function dependencyExplorer(){
    const visible=filteredPlanningStories();
    const teams=availableTeams().filter(t=>t===team||data.stories.some(s=>s.Team===t&&storyBasket(s)===basket));
    return `${teams.map(t=>`<div class="tree-team-group"><button class="tree-team ${team===t?'chosen':''}" data-team="${t}"><span class="tree-disclosure" aria-hidden="true">${team===t?'⌄':'›'}</span>${treeIcon('folder')}<strong>${t||'No team'}</strong><b>${data.stories.filter(s=>s.Team===t&&storyBasket(s)===basket).length}</b></button>${team===t?`<button class="all-stories ${change===null?'chosen':''}" data-change="__all__">${treeIcon('folder')}All changes</button>`+[...new Set(visible.map(s=>s.Change))].map(ch=>{const groupPath=JSON.stringify([team,basket,ch]);return `<div class="tree-change-head ${change===ch?'chosen':''}"><button class="change-toggle sp-dependency-chevron" data-change-toggle="${esc(groupPath)}" aria-expanded="${!collapsedChanges.has(groupPath)}" aria-label="Toggle Stories in ${esc(ch||'empty Change')}"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m6 3 5 5-5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></button>${treeIcon('folder')}${changeLink(ch)}<button class="change-count" data-change="${esc(ch)}" title="Filter to this Change">${visible.filter(s=>s.Change===ch).length}</button></div>${collapsedChanges.has(groupPath)?'':visible.filter(s=>s.Change===ch).map(treeStory).join('')}`}).join(''):''}</div>`).join('')}${visible.length?'':'<div class="tree-empty">No stories match the current filters.</div>'}<div class="tree-foot">Open folders to explore Changes, Stories, and nested dependencies.</div>`;
}
function changeTree(){return `<aside class="tree panel">${dependencyTreeTabs()}<div class="tree-heading"><span>${dependencySidebarView==='explorer'?'STORY TREE':'SELECTED STORY'}</span><span>${filteredPlanningStories().length} matching</span></div>${dependencySidebarView==='explorer'?dependencyExplorer():dependencyOutline()}</aside>`;}
// Opening and closing a story's dependencies in the story table. The story you clicked stays exactly where it is,
// under the pointer. The stories above and below glide apart to make room, then the dependency rows fade in out
// of the story, nearest first. Closing fades them back into the story while the neighbours glide together again.
function bindDependencies(host=document){
    bindPlanningDependencyControls();
    // Own stories and, in full view, other teams' read-only rows can both open their dependencies.
    const branches=new Map();
    for(const row of host.querySelectorAll('tr[data-flow-path]')){
        const root=JSON.parse(row.dataset.flowPath)[0];
        const rows=branches.get(root)||[];rows.push(row);branches.set(root,rows);
    }
    host.querySelectorAll('.stories .story-row, .stories .context-row').forEach(root=>{
        const rootKey=root.dataset.key||root.dataset.contextKey;
        if(!expandedDependencies.has(dependencyPath('table',[rootKey])))return;
        const body=root.closest('tbody'),rows=[root,...(branches.get(rootKey)||[]).filter(row=>row.parentElement===body)]
            .sort((a,b)=>a.rowIndex-b.rowIndex);
        rows.forEach(row=>row.classList.add('dependency-flow-group'));
        root.classList.add('dependency-flow-root');
        rows[0]?.classList.add('dependency-flow-start');
        rows.at(-1)?.classList.add('dependency-flow-end');
    });
    host.querySelectorAll('[data-main-dependency-group]').forEach(b=>b.onclick=e=>{e.stopPropagation();const p=b.dataset.mainDependencyGroup;collapsedMainDependencyGroups.has(p)?collapsedMainDependencyGroups.delete(p):collapsedMainDependencyGroups.add(p);render();[...host.querySelectorAll('[data-main-dependency-group]')].find(x=>x.dataset.mainDependencyGroup===p)?.focus({preventScroll:true})});
    host.querySelectorAll('[data-tree-view]').forEach(b=>b.onclick=()=>{dependencySidebarView=b.dataset.treeView;if(dependencySidebarView==='outline'){const s=current();if(s)expandedDependencies.add(dependencyPath('outline',[key(s)]));}render()});
    host.querySelectorAll('[data-dependency-toggle]').forEach(b=>b.onclick=e=>{
        e.stopPropagation();
        const redraw=()=>{const p=b.dataset.dependencyToggle;expandedDependencies.has(p)?expandedDependencies.delete(p):expandedDependencies.add(p);redrawDependencyRows();};
        if(PIPlannerStoryHierarchy.transition)return PIPlannerStoryHierarchy.transition(b,redraw);
        redraw();
    });
    host.querySelectorAll('.sp-dependency-tree [data-dependency-toggle],.dependency-column-row [data-dependency-toggle]').forEach(b=>b.onkeydown=e=>{
        if(e.key==='ArrowRight'&&b.getAttribute('aria-expanded')==='false'||e.key==='ArrowLeft'&&b.getAttribute('aria-expanded')==='true'){e.preventDefault();b.click();return}
        if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){const root=b.closest('.sp-tree-surface')||b.closest('.story-dependencies')||b.closest('.tree')||b.closest('.story-panel');if(!root)return;const buttons=[...root.querySelectorAll('[data-dependency-toggle]')],i=buttons.indexOf(b),next=e.key==='Home'?0:e.key==='End'?buttons.length-1:Math.max(0,Math.min(buttons.length-1,i+(e.key==='ArrowDown'?1:-1)));e.preventDefault();buttons[next]?.focus();}
    });
    host.querySelectorAll('[data-change-toggle]').forEach(b=>b.onclick=e=>{e.stopPropagation();const p=b.dataset.changeToggle;collapsedChanges.has(p)?collapsedChanges.delete(p):collapsedChanges.add(p);render();[...host.querySelectorAll('[data-change-toggle]')].find(x=>x.dataset.changeToggle===p)?.focus({preventScroll:true})});
    const jiraBrowse = jiraBaseUrl() + '/browse/';
    host.querySelectorAll('a[href]').forEach(a=>{if((a.getAttribute('href')||'').startsWith(jiraBrowse))a.addEventListener('click',stopDependencyLinkClick);});
}

function stopDependencyLinkClick(event){event.stopPropagation();}
// The story page (story.html) loads this file without app.js: it redraws with its own render().
function redrawDependencyRows(){return typeof renderPlanningHierarchy==='function'?renderPlanningHierarchy():render();}
