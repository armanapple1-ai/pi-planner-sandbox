/* Shared story hierarchy. No planner globals, network requests or editing permissions.
 * The app profile fixes the view. Screens supply normalized records and expansion state.
 * See docs/story-hierarchy.md before adding another story table. */
var PIPlannerStoryHierarchy = (() => {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const key = record => String(record?.['Issue Key'] || '');
  const ids = value => [...new Set(String(value || '').split(/[,;\s]+/).filter(Boolean))];
  const cancelled = record => /^(cancelled|canceled)$/i.test(String(record?.Status || '').trim());
  const path = (scope, trail) => scope + ':' + JSON.stringify(trail);
  const space = '<span class="dependency-toggle-space" aria-hidden="true"></span>';
  const chevron = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m6 3 5 5-5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const COLUMNS = [
    ['relationship', '', 'Relationship'], ['issue-key', 'Issue Key'], ['summary', 'Summary'],
    ['business-service', 'Business Service'], ['dev-time', 'Dev Time'], ['dev-stage', 'Dev Stage'],
    ['status', 'Status'], ['description', 'Description']
  ].map(([id, label, aria]) => Object.freeze({ id, label, aria }));
  Object.freeze(COLUMNS);
  const models = new Map();
  let modelSequence = 0;
  // Presentation is shared; the optional editable class is only an application permission hook.
  function table({body = '', label = 'Stories', editable = false, scope: tableScope} = {}) {
    const modelId=/data-hierarchy-model="([^"]+)"/.exec(body)?.[1],scope=tableScope||models.get(modelId)?.scope||label;
    return `<div class="hierarchy-table" data-hierarchy-scope="${esc(scope)}" data-hierarchy-editable="${editable}"><div class="hierarchy-table-tools" role="group" aria-label="Story table controls">${legend()}<div class="hierarchy-group-actions"><button type="button" data-hierarchy-groups="collapse" aria-label="Collapse all story groups" ${body.includes('class="group-row"')?'':'disabled'} title="Collapse all story groups">${typeof spIcon==='function'?spIcon('collapse-all'):'−'}</button><button type="button" data-hierarchy-groups="expand" aria-label="Expand all story groups" ${body.includes('class="group-row"')?'':'disabled'} title="Expand all story groups">${typeof spIcon==='function'?spIcon('expand-all'):'+'}</button></div></div><div class="table-scroll"><div class="stories story-hierarchy-surface"><table class="story-hierarchy-table${editable?' stories':''}" aria-label="${esc(label)}">${head()}<tbody>${body}</tbody></table></div></div><div class="story-time-total" data-hierarchy-total role="status"></div></div>`;
  }
  function legend(){return '<div class="legend"><span><i class="predecessor"></i>Predecessor</span><span><i class="current"></i>Current</span><span><i class="successor"></i>Successor</span></div>';}
  function recordForRow(row) { return models.get(row?.dataset.hierarchyModel)?.records.get(row?.dataset.hierarchyKey); }
  function releaseModels() {
    if(typeof document==='undefined')return;
    const live=new Set([...document.querySelectorAll('[data-hierarchy-model]')].map(row=>row.dataset.hierarchyModel));
    for(const id of models.keys())if(!live.has(id))models.delete(id);
    const shown=new Set([...document.querySelectorAll('[data-hierarchy-group]')].map(row=>row.dataset.hierarchyGroup));
    for(const id of groupMembers.keys())if(!shown.has(id))groupMembers.delete(id);
  }
  // Group rows remember their member records, so a collapsed group still counts towards the table's column widths.
  // Keyed by the group and its members, not by a counter, so the same group renders the same HTML every time
  // (Planning's row-level redraw must produce exactly what a full redraw does).
  const groupMembers = new Map();
  const groupRef = text => { let h = 2166136261; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
  // Every row a table can show by opening its disclosures (story-columns.js fits its widths to all of them, so
  // expanding or collapsing never re-fits the columns): the table's own rows, the members of its collapsed groups,
  // and each root's dependency branches at every level. The same rules as rows(): predecessors and successors nest
  // by their own kind, children nest as children, other links stay at level 1, and a repeated key ends its branch.
  // Levels past REVEAL_LEVELS are drawn alike (the key indent stops growing), so they are not walked again.
  // `fallback` ({index, related}) stands in for the model when no row of the table carries one (all groups collapsed).
  const REVEAL_LEVELS = 4;
  function revealable(table, fallback = null) {
    const roots = new Map(), linked = new Map();
    let model = null;
    for (const row of table?.tBodies?.[0]?.rows || []) {
      const own = models.get(row.dataset.hierarchyModel);
      if (own?.index) model = own;
      if (row.classList.contains('group-row')) {
        const members = groupMembers.get(row.dataset.hierarchyGroup);
        if (members && row.querySelector('.group-collapse')?.getAttribute('aria-expanded') !== 'true')
          for (const record of members) if (key(record)) roots.set(key(record), record);
        continue;
      }
      const id = row.dataset.hierarchyKey;
      if (id && !row.dataset.flowPath && !roots.has(id)) roots.set(id, own?.records.get(id) || null);
    }
    model = model || fallback;
    const index = model?.index, expandable = new Set();
    if (index) {
      const relationsOf = id => index.links ? index.links(id) : [...(index.relations?.get(id)?.values() || [])];
      const add = (id, level, record) => {
        const at = Math.min(level, REVEAL_LEVELS), known = linked.get(id);
        if (!known || known.level < at) linked.set(id, {key: id, record: index.records.get(id) || record || known?.record || null, level: at});
      };
      const walked = new Set();
      const walk = (id, kind, trail) => {
        const next = kind === 'child' ? index.children?.get(id) || [] : relationsOf(id).filter(rel => rel.kind === kind);
        for (const rel of next) {
          add(rel.key, trail.length);
          const mark = kind + ':' + rel.key + ':' + Math.min(trail.length, REVEAL_LEVELS);
          if (trail.includes(rel.key) || walked.has(mark)) continue;
          walked.add(mark);
          walk(rel.key, kind, [...trail, rel.key]);
        }
      };
      for (const [id, record] of roots) {
        const root = record || index.records.get(id);
        // Same test as the disclosure: a root with links or children has one, and opening it indents its key.
        if (relationsOf(id).length || index.children?.get(id)?.length) expandable.add(id);
        for (const kind of ['predecessor', 'successor', 'child']) walk(id, kind, [id]);
        const related = model.related === false ? [] : typeof model.related === 'function' ? (root ? model.related(root) : []) : otherLinks(index, id);
        for (const rel of related) add(rel.key, 1, rel.record);
      }
    }
    return {
      roots: [...roots].map(([id, record]) => ({key: id, record: record || index?.records.get(id) || null, expandable: expandable.has(id)})),
      linked: [...linked.values()],
      scenarios: model?.scenarios !== false,
      pickLinked: Boolean(model?.pickLinked),
      model: index ? {index, related: model.related, scenarios: model.scenarios, pickLinked: Boolean(model.pickLinked)} : null
    };
  }

  function graph(records = []) {
    const byKey = new Map(records.filter(record => key(record)).map(record => [key(record), record]));
    const relations = new Map();
    function add(from, to, kind) {
      if (!from || !to) return;
      if (!relations.has(from)) relations.set(from, new Map());
      relations.get(from).set(kind + ':' + to, { key: to, kind });
    }
    for (const record of byKey.values()) {
      for (const other of ids(record.Predecessor)) { add(key(record), other, 'predecessor'); add(other, key(record), 'successor'); }
      for (const other of ids(record.Successor)) { add(key(record), other, 'successor'); add(other, key(record), 'predecessor'); }
    }
    const children=new Map([...byKey].map(([id,record])=>[id,(record['Hierarchy Children']||[]).map(child=>typeof child==='string'?{key:child,relation:'Child'}:child)]));
    return { records: byKey, relations, children, get: id => byKey.get(id),
      links: id => [...(relations.get(id)?.values() || [])].sort((a,b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key)) };
  }
  // Outline export shares the hierarchy graph and directional/cycle rules. A breadth-first discovery
  // chooses the shallowest occurrence, followed by iterative preorder for parent-above-child groups.
  function dependencyTree(index, rootKey, {includeChildren = false} = {}) {
    const out = [];
    const kinds = ['predecessor', 'successor'];
    if (includeChildren && index.children?.get(rootKey)?.length) kinds.push('child');
    for (const kind of kinds) {
      const levels = new Map([[rootKey, 0]]), children = new Map(), queue = [rootKey];
      for (let at = 0; at < queue.length; at++) {
        const parent = queue[at];
        const links = kind === 'child' ? index.children.get(parent) || [] : index.links(parent);
        for (const rel of links) {
          if ((kind !== 'child' && rel.kind !== kind) || levels.has(rel.key)) continue;
          levels.set(rel.key, levels.get(parent) + 1);
          if (!children.has(parent)) children.set(parent, []);
          children.get(parent).push(rel.key);
          queue.push(rel.key);
        }
      }
      const stack = (children.get(rootKey) || []).slice().reverse().map(key => ({key, parent: rootKey}));
      while (stack.length) {
        const entry = stack.pop();
        out.push({...entry, kind, level: levels.get(entry.key)});
        for (const key of (children.get(entry.key) || []).slice().reverse()) stack.push({key, parent: entry.key});
      }
    }
    return out;
  }
  function trailOf(value) {
    const start=String(value).indexOf(':[');if(start<0)return null;
    try {const trail=JSON.parse(String(value).slice(start+1));return Array.isArray(trail)&&trail.every(id=>typeof id==='string')?trail:null;} catch {return null;}
  }
  function stage(value) {
    const match=/^(\d+)-(0[1-8])$/.exec(String(value||'').trim());
    return match?[Number(match[1]),Number(match[2])]:null;
  }
  function indicators(record, index) {
    const links=index.links(key(record)), predecessors=links.filter(rel=>rel.kind==='predecessor');
    const clearedCount=predecessors.filter(rel=>{const other=index.records.get(rel.key);return other&&!other['Dependency Unavailable']&&String(other['Dev Stage']||'').trim()!=='';}).length;
    const ownStage=stage(record?.['Dev Stage']),conflicts=[];
    if(ownStage&&!cancelled(record)) for(const rel of links) {
      const other=index.records.get(rel.key),otherStage=stage(other?.['Dev Stage']);
      if(!otherStage||cancelled(other)||other?.['Dependency Unavailable'])continue;
      const order=ownStage[0]===otherStage[0]?ownStage[1]-otherStage[1]:ownStage[0]-otherStage[0];
      // Names the other story and both stages, so the badge says what to fix.
      if(rel.kind==='predecessor'&&order<0||rel.kind==='successor'&&order>0)
        conflicts.push({key:rel.key,kind:rel.kind,stage:other['Dev Stage'],message:rel.kind==='predecessor'
          ?`Predecessor ${rel.key} is in ${other['Dev Stage']}, after this story’s ${record['Dev Stage']}`
          :`Successor ${rel.key} is in ${other['Dev Stage']}, before this story’s ${record['Dev Stage']}`});
    }
    const hasDependencies=predecessors.length>0,predecessorsCleared=hasDependencies&&clearedCount===predecessors.length;
    return {hasDependencies,predecessorsCleared,predecessorCount:predecessors.length,clearedCount,blockingPredecessors:hasDependencies&&!predecessorsCleared,stageConflict:conflicts.length>0,conflicts};
  }
  function otherLinks(index,id) {
    const record=index.records.get(id); if(!record)return [];
    const ordered=new Set(index.links(id).map(rel=>rel.key)),names=new Map();
    for(const part of String(record['Relates Links']||'').split(';')) {
      const at=part.indexOf('=');if(at>0)names.set(part.slice(0,at).trim(),part.slice(at+1).trim());
    }
    return ids(record.Relates).filter(other=>other!==id&&!ordered.has(other)).map(other=>({key:other,relation:names.get(other)||'linked'}));
  }
  function toggle({ path: value, open = false, label = '', count = 0, attribute = 'data-hierarchy-toggle', scope = '', className = 'dependency-toggle sp-dependency-chevron' }) {
    if (!/^data-[a-z-]+$/.test(attribute)) throw new TypeError('Invalid toggle attribute');
    return `<button type="button" class="${esc(className)}" ${attribute}="${esc(value)}"${scope ? ` data-hierarchy-scope="${esc(scope)}"` : ''} aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(label)}">${chevron}${count ? `<span class="dependency-toggle-count" aria-hidden="true">${count}</span>` : ''}</button>`;
  }
  function attributes(values = {}) {
    return Object.entries(values).map(([name, value]) => {
      if (!/^(?:class|style|title|dir|lang|role|aria-[a-z-]+|data-[a-z-]+)$/.test(name)) throw new TypeError('Invalid row attribute: ' + name);
      return value == null ? '' : ` ${name}="${esc(value)}"`;
    }).join('');
  }
  // Trusted cell HTML belongs to the caller. All attribute values and default text are escaped here.
  function row(cells, attrs = {}) { return `<tr${attributes(attrs)}>${Array.isArray(cells) ? cells.map(cell => typeof cell === 'string' ? cell : `<td${attributes(cell.attrs)}>${cell.html ?? ''}</td>`).join('') : cells}</tr>`; }
  // Data-only adapters can flatten domain records; table columns and rendering stay fixed.
  // Cycle detection is branch-local: a shared child is visible under each parent.
  function flatten(nodes, {children = node => node.children || [], key: identify = node => node.key, depth = 0, trail = []} = {}) {
    return nodes.flatMap(node => {
      const id = identify(node), cycle = trail.includes(id), next = [...trail,id];
      return [{node,depth,trail:next,cycle},...(!cycle ? flatten(children(node),{children,key:identify,depth:depth+1,trail:next}) : [])];
    });
  }
  const headingPaths = {
    relationship:'M9 3h6v5H9z M12 8v5M5 16v-3h14v3 M2 16h6v5H2z M16 16h6v5h-6z',
    'issue-key':'M10 3 6 21M18 3l-4 18M4 9h17M3 15h17',
    summary:'M4 5h16M4 10h12M4 15h16M4 20h8',
    'business-service':'M3 7h18v13H3z M8 7V4h8v3 M3 12l9 2 9-2 M12 12v4',
    'dev-time':'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l4 2',
    'dev-stage':'M3 20h18M5 16h4v-5h5V6h5M16 3l3 3-3 3',
    status:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
    description:'M5 3h9l5 5v13H5z M14 3v6h5M9 13h6M9 17h4',
    person:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
    calendar:'M3 5h18v16H3zM3 10h18M8 3v4M16 3v4',
    Candidate:'M5 21V4m0 1c5-5 9 4 15-1v10c-6 5-10-4-15 1',
    priority:'M5 12l7-7 7 7M5 19l7-7 7 7',
    tag:'M3 3h9l10 10-9 9L3 12zM8 7a1 1 0 1 0 0 2 1 1 0 1 0 0-2',
    field:'M4 4h16v16H4zM4 10h16M10 10v10'
  };
  function heading({id, label}) {
    const kind = Object.prototype.hasOwnProperty.call(headingPaths,id) ? id
      : /assignee|reporter|owner|creator|user/i.test(id) ? 'person'
      : /date|created|updated|due|sprint/i.test(id) ? 'calendar'
      : /priority|severity/i.test(id) ? 'priority'
      : /time|estimate|hours/i.test(id) ? 'dev-time'
      : /stage|phase/i.test(id) ? 'dev-stage'
      : /label|type|component/i.test(id) ? 'tag'
      : /description|comment/i.test(id) ? 'description' : 'field';
    const visibleLabel = id === 'issue-key' ? '' : label;
    const html = `<span class="story-heading-icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${headingPaths[kind]}"/></svg></span>${esc(visibleLabel)}`;
    return {kind, html};
  }
  function head(columns = COLUMNS) {
    return `<thead><tr>${columns.map(col => {
      const {kind, html} = heading(col);
      const keyAttrs = col.id === 'issue-key'
        ? ` aria-label="${esc(col.label)}" data-col-label="${esc(col.label)}" title="Issue Key — click any number to open Jira; hover to view or copy the key"`
        : (col.aria ? ` aria-label="${esc(col.aria)}"` : '');
      return `<th data-col="${esc(col.id)}" data-heading-kind="${kind}"${keyAttrs}>${html}</th>`;
    }).join('')}</tr></thead>`;
  }
  // records (optional): the group's member stories, kept for revealable() while the group is collapsed.
  function group({key: id, label = id || 'group', titleHtml, metaHtml = '', typeHtml = '', trailingHtml = '', open = true,
    columnCount = COLUMNS.length, attribute = 'data-collapse', dir = 'rtl', records = null, pick = null}) {
    if (!/^data-[a-z-]+$/.test(attribute)) throw new TypeError('Invalid toggle attribute');
    let members = '';
    const list = Array.isArray(records) ? records.filter(Boolean) : [];
    if (list.length) { const ref = groupRef(attribute + '|' + id + '|' + list.map(key).join(',')); groupMembers.set(ref, list); members = ` data-hierarchy-group="${esc(ref)}"`; }
    return `<tr class="group-row"${members}><td colspan="${Number(columnCount)}"><div class="change-heading">${pick?`<input type="checkbox" class="hierarchy-pick-group" data-pick-group="${esc(id)}" aria-label="${esc(pick.label)}"${pick.state==='all'?' checked':''}${pick.state==='some'?' data-indeterminate="true"':''}>`:''}<button class="group-collapse" aria-expanded="${open}" ${attribute}="${esc(id)}" aria-label="${open?'Collapse':'Expand'} ${esc(label)}">${chevron}</button><span class="group-title"><span class="group-meta" dir="ltr">${metaHtml}</span><span class="group-title-text" dir="${esc(dir)}">${titleHtml ?? esc(label)}</span></span>${typeHtml}${trailingHtml}</div></td></tr>`;
  }

  function create(options = {}) {
    const index = options.graph || graph(options.records), expanded = options.expanded || new Set();
    const modelId=String(++modelSequence),modelEntry={records:index.records,index,related:options.related,scenarios:options.scenarios!==false,pickLinked:Boolean(options.pick?.includeLinked),scope:String(options.scope||'hierarchy')};models.set(modelId,modelEntry);
    const scope = String(options.scope || 'hierarchy'), columns = options.columns || COLUMNS;
    const jiraBase = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
    const teamPrefix = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
    const teamPrefixRe = new RegExp('^' + String(teamPrefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const render = options.renderers || {}, link = render.link || (id => `<a class="issue-link" href="${jiraBase}/browse/${encodeURIComponent(id)}" target="_blank" rel="noopener noreferrer">${esc(id)}</a>`);
    const type = render.type || (record => `<small class="issue-type-tag" dir="ltr">${esc(record?.['Issue Type'] || (record?.['Dependency Unavailable'] ? '' : 'Story'))}</small>`);
    const icon = render.icon || (() => ''), badges = render.badges || (() => '');
    const status = render.status || (value => `<span class="status-tag">${esc(value || 'Unknown')}</span>`);
    const service = render.service || (value => String(value || '').replace(/\s*\([A-Za-z][A-Za-z0-9_]*-\d+\)/g, '').trim());
    const format = render.format || (value => esc(value == null || value === '' ? '—' : value));
    const recordFor = id => index.records.get(id);
    const relations = id => index.links ? index.links(id) : [...(index.relations.get(id)?.values() || [])].sort((a,b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
    function disclosure(id, trail = [id], kind = '') {
      const children = kind==='child' ? index.children?.get(id)||[] : relations(id).filter(rel => kind ? rel.kind === kind : !trail.includes(rel.key));
      const count=children.length+(!kind?(index.children?.get(id)||[]).length:0);
      if (!count) return space;
      const value = path(kind ? scope + ':' + kind : scope, trail);
      return toggle({ path: value, open: expanded.has(value), count: kind ? 0 : count,
        label: kind ? `${kind === 'child'?'children':kind === 'predecessor' ? 'predecessors' : 'successors'} of ${id}` : `${count} dependencies of ${id}`,
        attribute: options.toggleAttribute, scope });
    }
    function storyRow(record, context = {}) {
      models.set(modelId,modelEntry);
      if(context.externalTeam!==undefined){
        const teamLabel=context.externalTeam?(teamPrefixRe.test(context.externalTeam)?context.externalTeam:teamPrefix+context.externalTeam):'Other team';
        const pickExt=Boolean(options.pick?.includeExternal&&(!options.pick.canPick||options.pick.canPick(key(record),record,context)));
        context={...context,
          identitySuffix:`<span class="context-team">${esc(teamLabel)}</span>`,
          attributes:{class:'context-row','data-key':null,'data-context-key':key(record),'aria-label':`${key(record)}, ${teamLabel}${context.editable?', editable':pickExt?', selectable':', read-only'}`}};
      }
      const planning=context.planning;
      if(planning)context={...context,selectedLabel:planning.selected?'Selected':'',
        identitySuffix:`<button class="select-story" data-key="${esc(key(record))}" aria-label="Select ${esc(key(record))} for planning" title="Select Story">▤</button>`,
        attributes:{class:`story-row ${cancelled(record)?'is-cancelled':''} ${planning.relationship||''} ${planning.ready?'predecessors-ready':''}`}};
      const id = context.key || key(record), kind = context.kind || '', linked = !!kind;
      const trail = context.trail || [id], cycle = !!context.cycle, level = trail.length - 1, depth = Math.max(0, level - 1);
      const relation = kind === 'predecessor' ? '↑ Predecessor' : kind === 'successor' ? '↓ Successor' : kind==='child'?`↳ ${context.relation||'Child'}`:`↔ ${context.relation || 'linked'}`;
      const children = !cycle && (kind==='child'?(index.children?.get(id)||[]).length>0:kind !== 'related' && relations(id).some(rel => rel.kind === kind));
      const summary = record?.Summary || (linked ? 'Details unavailable' : '');
      const persian = linked && (String(summary).match(/[؀-ۿ]/g) || []).length > (String(summary).match(/[A-Za-z]/g) || []).length;
      const summaryText = persian
        ? String(summary).split(/([A-Za-z][A-Za-z0-9]*(?:[-_./][A-Za-z0-9]+)*)/g)
            .map((part, i) => i % 2 ? `<bdi dir="ltr" style="white-space:nowrap">${esc(part)}</bdi>` : esc(part)).join('')
        : esc(summary);
      const typeTag=linked&&!record?.['Dependency Unavailable']&&String(record?.['Issue Type']||'Story').toLowerCase()==='story'
        ? '<small class="issue-type-tag type-dependent-story" dir="ltr">DP Story</small>' : type(record);
      const relationshipToggle = linked ? (children ? disclosure(id, trail, kind) : space) : disclosure(id);
      const relationshipMark = linked
        ? `<span class="hierarchy-level" title="Dependency level ${level}" aria-label="Dependency level ${level}">L${level}</span>`
        : render.relationshipBadges?.(record) || '';
      // Jira appearance (themes.js): the disclosure sits in the Summary cell beside the type icon, indented
      // by level (story-hierarchy.css); the Relationship column keeps the level and the story indicators.
      // Other themes keep the disclosure in the Relationship column. A div, not a span: many summary
      // rules style every direct span child as the text.
      const jiraTree = typeof document !== 'undefined' && document.documentElement?.dataset.appearance === 'jira';
      const treeToggle = jiraTree ? `<div class="hierarchy-tree-toggle">${relationshipToggle}</div>` : '';
      // Opt-in checkbox (PI Plan, Epic cleaner): root story rows by default; linked/external rows only when opted in.
      const pickAllowed = options.pick
        && (!linked || options.pick.includeLinked)
        && (context.externalTeam === undefined || options.pick.includeExternal)
        && (!options.pick.canPick || options.pick.canPick(id, record, context));
      const pickBox = pickAllowed
        ? `<input type="checkbox" class="hierarchy-pick" data-pick-key="${esc(id)}" aria-label="${esc(options.pick.label(id, record, context))}"${options.pick.isPicked(id) ? ' checked' : ''}>` : '';
      const techTag = render.technology?.(record) || '';
      const defaultCells = {
        relationship: { html: `<span class="hierarchy-relationship-controls">${pickBox}${jiraTree ? '' : relationshipToggle}${relationshipMark}</span>` },
        'issue-key': { attrs: linked ? {class:'dependency-key-cell'} : {}, html: linked
          ? `<span class="dependency-key-rails" aria-hidden="true">${trail.slice(2).map((_,i) => `<i style="left:${i*18}px"></i>`).join('')}</span><span class="dependency-column-key" title="${esc(trail.join(' → '))}">${icon(children ? 'folder' : 'file')}${link(id)}${render.keyBadges?.(record)||''}</span>`
          : `<span class="story-issue-identity" dir="ltr">${badges(record)}${link(id)}${context.selectedLabel ? `<span class="selected-tag">${esc(context.selectedLabel)}</span>` : ''}</span>${context.identitySuffix || ''}` },
        summary: { attrs:{class: linked ? 'summary dependency-tree-summary' : 'summary story-summary', dir:'rtl', ...(!linked || persian ? {lang:'fa'} : {})},
          html: treeToggle + (linked ? `<span class="dependency-relation-label" dir="ltr">${jiraTree ? `${typeTag}<strong>${esc(relation)}</strong>${techTag}` : `<strong>${esc(relation)}</strong>${typeTag}${techTag}`}</span>` : typeTag) + `<span dir="auto">${summaryText}</span>${linked ? '' : techTag}${context.summarySuffix || ''}${cycle ? '<small class="main-dependency-cycle">Cycle · already in this chain</small>' : ''}` },
        'business-service': {attrs:{title:record?.['Business Service'] || ''},html:esc(service(record?.['Business Service']) || '—')},
        'dev-time': {html:format(record?.['Dev Time'])},
        'dev-stage': {html:render.stage ? render.stage(record, context) : `<span class="stage-readonly">${esc(record?.['Dev Stage'] || '—')}</span>`},
        status: {html:status(record?.Status || 'Unknown', record?.['Status Category'] || '', linked ? 'sp-tree-status' : '')},
        description: {html:linked ? '' : esc(record?.Description || '')}
      };
      // The signed-in account's unapplied Dev Stage, in words. The profile reads it from the account-projected row.
      const stageDraft=record&&!record['Dependency Unavailable']&&render.stageDraft?.(record)||'';
      if(planning){
        defaultCells.relationship.html+=`<i class="${esc(planning.relationship||'')}" title="${esc(planning.relationship||'No direct relationship')}"></i>`;
        // Another story's Dev Stage is a keyboard stop: Enter or Space selects the story and opens its stage menu.
        const draftWords=stageDraft?'. '+esc(stageDraft):'';
        defaultCells['dev-stage'].html=planning.selected?`<select class="stage" aria-label="Dev Stage for ${esc(key(record))}${draftWords}">${render.stageOptions?.(record)||''}</select>`:`<span class="stage-readonly" tabindex="0" role="button" aria-haspopup="menu" aria-label="Dev Stage for ${esc(key(record))}: ${esc(record?.['Dev Stage']||'not set')}${draftWords}" title="${stageDraft?esc(stageDraft)+' ':''}Select this story to plan its development">${esc(record?.['Dev Stage'])}</span>`;
        defaultCells.description={attrs:{class:'description-cell'},html:`<button class="edit-description" dir="auto" data-description-key="${esc(key(record))}" aria-label="Edit description for ${esc(key(record))}">${record?.Description?esc(record.Description):'<span class="muted">＋ Add description</span>'}</button>`};
      }
      // Planning's own advice under the Dev Stage (the suggested stage, or "No valid stage"); state from the profile.
      if(planning&&render.stageHint)defaultCells['dev-stage'].html+=render.stageHint(record)||'';
      // A drafted Dev Stage carries the same edited mark as a drafted field, with Jira's value as its tooltip.
      if(stageDraft)defaultCells['dev-stage'].attrs={...defaultCells['dev-stage'].attrs,class:'is-edited',title:stageDraft};
      const cells = columns.map(col => {
        const cell=context.cells && Object.hasOwn(context.cells, col.id) ? context.cells[col.id]
          : col.render ? {html:col.render(record, context)} : defaultCells[col.id] || {html:esc(record?.[col.field || col.label] ?? '—')};
        return typeof cell==='string'?cell:{...cell,attrs:{'data-col':col.id,...cell.attrs}};
      });
      const attrs = linked ? {class:`dependency-column-row ${kind==='child'?'successor':kind} ${cancelled(record) ? 'is-cancelled' : ''}`,style:`--dependency-depth:${depth}`,
        'data-flow-path':JSON.stringify(trail),'data-flow-parent':kind==='related'?null:JSON.stringify(trail.slice(0,-1)),
        'aria-label':kind === 'related' ? `${context.relation || 'linked'} ${id}` : `${kind === 'child'?context.relation||'Child':kind === 'predecessor' ? 'Predecessor' : 'Successor'} ${id} of ${context.parent || trail.at(-2)}`}
        : {class:`story-row ${cancelled(record) ? 'is-cancelled' : ''}`,'data-key':options.editableDependencies?id:null};
      const finalAttrs = {...attrs,...context.attributes};
      finalAttrs['data-hierarchy-key']=id;
      finalAttrs['data-hierarchy-model']=modelId;
      if (context.flow) finalAttrs.class += ` dependency-flow-group${linked ? '' : ' dependency-flow-root'}${context.flowStart ? ' dependency-flow-start' : ''}${context.flowEnd ? ' dependency-flow-end' : ''}`;
      return row(cells, finalAttrs);
    }
    function branchEntries(id, kind, trail = [id]) {
      return relations(id).filter(rel => rel.kind === kind).flatMap(rel => {
        const next = [...trail, rel.key], cycle = trail.includes(rel.key);
        const nested = !cycle && expanded.has(path(scope + ':' + kind, next)) ? branchEntries(rel.key, kind, next) : [];
        const entry = {record:recordFor(rel.key),context:{key:rel.key,kind,trail:next,parent:id,cycle}};
        return kind === 'predecessor' ? [...nested,entry] : [entry,...nested];
      });
    }
    function branch(id, kind, trail = [id]) { return branchEntries(id,kind,trail).map(entry=>storyRow(entry.record,entry.context)).join(''); }
    function childEntries(id,trail=[id]) {
      return (index.children?.get(id)||[]).flatMap(child=>{
        const next=[...trail,child.key],cycle=trail.includes(child.key);
        const entry={record:recordFor(child.key),context:{key:child.key,kind:'child',relation:child.relation,trail:next,parent:id,cycle}};
        return [entry,...(!cycle&&expanded.has(path(scope+':child',next))?childEntries(child.key,next):[])];
      });
    }
    function dependencies(id, kind = null, trail = [id]) {
      if (!expanded.has(path(scope, trail))) return '';
      return (kind ? [kind] : ['predecessor','successor']).map(direction => branch(id, direction, trail)).join('');
    }
    function rows(records, context = () => ({})) {
      return records.map(record => {
        const id=key(record), open=expanded.has(path(scope,[id]));
        const before=open?branchEntries(id,'predecessor'):[],after=open?branchEntries(id,'successor'):[];
        const relatedLinks=options.related===false?[]:typeof options.related==='function'?options.related(record):otherLinks(index,id);
        const related=open?relatedLinks.map(rel=>({record:recordFor(rel.key)||rel.record,context:{key:rel.key,kind:'related',relation:rel.relation,trail:[id,rel.key]}})):[];
        const entries=[...before,{record,context:context(record)},...after,...(open?childEntries(id):[]),...related];
        return entries.map((entry,i)=>storyRow(entry.record,{...entry.context,flow:open&&entries.length>1,flowStart:i===0,flowEnd:i===entries.length-1})).join('');
      }).join('');
    }
    /* How to show `target` under the root row of `id`: the shortest chain of `kind` links between them, no story twice,
     * and the disclosures to open for its row to be drawn (the root's own, then each linked story's on the way). Reads
     * only; the screen adds `open` to its expanded state and redraws. -> {trail:[id, ..., target], open:[paths]} or null */
    function reveal(id, target, kind = 'predecessor') {
      if (id === target) return null;
      const back = new Map([[id, null]]);
      for (let frontier = [id]; frontier.length && !back.has(target);) {
        const next = [];
        for (const k of frontier) for (const rel of relations(k)) if (rel.kind === kind && !back.has(rel.key)) { back.set(rel.key, k); next.push(rel.key); }
        frontier = next;
      }
      if (!back.has(target)) return null;
      const trail = [];
      for (let k = target; k !== null; k = back.get(k)) trail.unshift(k);
      return {trail, open:[path(scope, [id]), ...trail.slice(2).map((_, i) => path(scope + ':' + kind, trail.slice(0, i + 2)))]};
    }
    return {scope,expanded,graph:index,columns,head:()=>head(columns),row:storyRow,rows,branch,dependencies,reveal,toggle:disclosure,path:trail=>path(scope,trail)};
  }
  // Bind once to a screen host; getInstance resolves independently scoped tables after redraws.
  function bind(host, {getInstance, redraw}) {
    async function click(event) {
      const button = event.target.closest('[data-hierarchy-toggle]');
      if (!button || !host.contains(button)) return;
      const instance = getInstance(button.dataset.hierarchyScope); if (!instance) return;
      event.preventDefault(); event.stopPropagation();
      if(PIPlannerStoryHierarchy.transition)return PIPlannerStoryHierarchy.transition(button,()=>{
        const value=button.dataset.hierarchyToggle;
        instance.expanded.has(value)?instance.expanded.delete(value):instance.expanded.add(value);
        return redraw();
      });
      const value = button.dataset.hierarchyToggle, top = button.getBoundingClientRect().top;
      instance.expanded.has(value) ? instance.expanded.delete(value) : instance.expanded.add(value);
      await redraw();
      const next = [...host.querySelectorAll('[data-hierarchy-toggle]')].find(el => el.dataset.hierarchyToggle === value);
      if (next) { next.focus({preventScroll:true}); host.ownerDocument.defaultView.scrollBy(0,next.getBoundingClientRect().top-top); }
    }
    function keydown(event) {
      const button = event.target.closest('[data-hierarchy-toggle]'); if (!button) return;
      const open = button.getAttribute('aria-expanded') === 'true';
      if (event.key === 'ArrowRight' && !open || event.key === 'ArrowLeft' && open) { event.preventDefault(); button.click(); }
      else if (['ArrowUp','ArrowDown','Home','End'].includes(event.key)) {
        const buttons = [...button.closest('table').querySelectorAll('[data-hierarchy-toggle]')], index = buttons.indexOf(button);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length-1 : Math.max(0,Math.min(buttons.length-1,index+(event.key==='ArrowUp'?-1:1)));
        event.preventDefault(); buttons[next]?.focus();
      }
    }
    host.addEventListener('click',click); host.addEventListener('keydown',keydown);
    return () => {host.removeEventListener('click',click);host.removeEventListener('keydown',keydown);};
  }
  function affectsTable(record) {
    const selector='table.stories,table.story-hierarchy-table,.hierarchy-table-tools,.group-toolbar,.bug-toolbar';
    // Toolbar extras marked data-table-neutral (Planning's Views button) never change the table, so adding or
    // removing them does not re-fit columns or redecorate headers.
    const nodes=[...record.addedNodes,...record.removedNodes];
    if(nodes.length&&nodes.every(node=>node.nodeType===1&&node.hasAttribute?.('data-table-neutral')))return false;
    if(record.target.closest?.(selector))return true;
    return [...record.addedNodes,...record.removedNodes].some(node=>node.matches?.(selector)||node.querySelector?.(selector));
  }
  return {affectsTable,create,graph,dependencyTree,stage,indicators,otherLinks,toggle,row,head,heading,table,legend,recordForRow,releaseModels,revealable,path,trailOf,flatten,group,bind,columns:COLUMNS,esc};
})();
if (typeof window !== 'undefined') window.PIPlannerStoryHierarchy = PIPlannerStoryHierarchy;
if (typeof module !== 'undefined' && module.exports) module.exports = PIPlannerStoryHierarchy;
