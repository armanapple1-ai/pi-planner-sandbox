/* Excel-style column filters for the story table.
 * Each header gets a funnel button. Its menu sorts the column and filters by a checklist of values.
 * State is in memory for this page; applyColumnFilters() is called by filteredPlanningStories().
 * Headers are found by the column ids story-columns.js puts on them.
 */
const columnFilters=new Map();   // field -> Set of allowed value strings
let columnSort=null;             // {field, dir: 1 | -1}

// column id -> field on the Story. multi: one Story can hold several values (labels, linked keys).
const FILTER_COLUMNS={
  'issue-key':{field:'Issue Key',label:'Issue Key'},
  'summary':{field:'Summary',label:'Summary'},
  'business-service':{field:'Business Service',label:'Business Service'},
  'dev-time':{field:'Dev Time',label:'Dev Time',numeric:true},
  'dev-stage':{field:'Dev Stage',label:'Dev Stage'},
  'status':{field:'Status',label:'Status'},
  'description':{field:'Description',label:'Description'},
  'Assignee':{field:'Assignee',label:'Assignee'},
  'Priority':{field:'Priority',label:'Priority'},
  'Candidate':{field:'Candidate',label:'Candidate'},
  'Labels':{field:'Labels',label:'Labels',multi:true},
  'Analysis Stage':{field:'Analysis Stage',label:'Analysis Stage'},
  'Test Stage':{field:'Test Stage',label:'Test Stage'},
  'UI UX Requirement':{field:'UI UX Requirement',label:'UI UX Requirement'},
  'UI UX Time':{field:'UI UX Time',label:'UI UX Time'},
  'Test Time':{field:'Test Time',label:'Test Time'},
  'Analysis Level':{field:'Analysis Level',label:'Analysis Level'},
  'Root Cause Description':{field:'Root Cause Description',label:'Root Cause Description'},
  'Change':{field:'Change',label:'Change'},
  'Change Summary':{field:'Change Summary',label:'Change Summary'},
  'Predecessor':{field:'Predecessor',label:'Predecessors',multi:true},
  'Successor':{field:'Successor',label:'Successors',multi:true},
  'Relates':{field:'Relates',label:'Related issues',multi:true},
  'Basket':{field:'Basket',label:'Basket'},
  'Team':{field:'Team',label:'Team'},
  'Analysis Team':{field:'Analysis Team',label:'Analysis Team',multi:true},
  'Dev Team':{field:'Dev Team',label:'Dev Team',multi:true},
  'Test Team':{field:'Test Team',label:'Test Team',multi:true},
  'Environment':{field:'Environment',label:'Environment'},
  'Severity':{field:'Severity',label:'Severity'}
};
const BLANK='(Blanks)';
const columnSpecByField=field=>Object.values(FILTER_COLUMNS).find(c=>c.field===field);

function columnValues(story,spec){
  if(typeof storyRoleTeams==='function'&&(spec.field==='Analysis Team'||spec.field==='Dev Team'||spec.field==='Test Team')){
    const vals=storyRoleTeams(story,spec.field);
    return vals.length?vals:[BLANK];
  }
  const raw=story[spec.field];
  if(spec.multi){
    const list=Array.isArray(raw)?raw:String(raw??'').split(/[;,\s]+/);
    const vals=list.map(v=>String(v).trim()).filter(Boolean);
    return vals.length?vals:[BLANK];
  }
  if(raw===null||raw===undefined||String(raw).trim()==='')return [BLANK];
  return [spec.numeric?String(Number(raw)):String(raw).trim()];
}
function passesColumnFilters(story,except){
  for(const [field,allowed] of columnFilters){
    if(field===except)continue;
    const spec=columnSpecByField(field);
    if(spec&&!columnValues(story,spec).some(v=>allowed.has(v)))return false;
  }
  return true;
}
function compareColumn(a,b,spec){
  const va=columnValues(a,spec)[0],vb=columnValues(b,spec)[0];
  if(va===BLANK||vb===BLANK)return va===vb?0:va===BLANK?1:-1; // blanks last in both directions
  if(spec.numeric)return (Number(va)-Number(vb))*columnSort.dir;
  return va.localeCompare(vb,undefined,{numeric:true,sensitivity:'base'})*columnSort.dir;
}
function applyColumnFilters(rows){
  let out=columnFilters.size?rows.filter(s=>passesColumnFilters(s)):rows;
  const spec=columnSort&&columnSpecByField(columnSort.field);
  if(spec)out=out.map((s,i)=>[s,i]).sort((x,y)=>compareColumn(x[0],y[0],spec)||x[1]-y[1]).map(x=>x[0]);
  return out;
}

function updateHierarchyTotal(shell) {
  const total = shell?.querySelector('[data-hierarchy-total]');
  if (!total) return;
  const keys = shell.dataset.hierarchyEditable === 'true' ? window.PIPlannerFlow?.picked() : [];
  const selected = keys?.length > 0;
  let records;
  if (selected) {
    const picked = new Set(keys);
    records = data.stories.filter(story => picked.has(key(story)));
  } else {
    const rows = shell.querySelectorAll('tbody tr[data-hierarchy-key]:not([data-flow-path])');
    records = Array.from(rows).filter(row => !row.hidden).map(row => PIPlannerStoryHierarchy.recordForRow(row)).filter(Boolean);
  }
  const field = typeof workloadFields === 'function' ? workloadFields().time : 'Dev Time';
  const hours = records.reduce((sum, story) => sum + (Number(story[field]) || 0), 0);
  const missing = records.filter(story => story[field] == null || story[field] === '').length;
  const count = selected ? records.length + ' selected' : records.length + ' shown';
  const note = missing ? ' (' + missing + ' missing estimate' + (missing === 1 ? '' : 's') + ')' : '';
  const text = count + ' · Total ' + field + ': ' + (typeof fmt === 'function' ? fmt(hours) : hours.toLocaleString()) + 'h' + note;
  if (total.textContent !== text) total.textContent = text;
}

(() => {
  'use strict';
  const escHtml=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const icon=(name,size='sm')=>typeof spIcon==='function'?spIcon(name,{size}):'';

  const tableStates=new Map(),originalRows=new WeakMap();
  function contextFor(table){
    const shell=table?.closest('.hierarchy-table');
    if(!shell||shell.dataset.hierarchyEditable==='true')return {
      filters:columnFilters,get sort(){return columnSort;},set sort(value){columnSort=value;},
      pool:()=>typeof planningBaseStories==='function'?planningBaseStories():[],apply:()=>render()
    };
    const scope=shell.dataset.hierarchyScope;
    if(!tableStates.has(scope))tableStates.set(scope,{filters:new Map(),sort:null});
    const state=tableStates.get(scope);
    return {filters:state.filters,get sort(){return state.sort;},set sort(value){state.sort=value;},
      pool:()=>[...new Map([...table.querySelectorAll('tbody tr[data-hierarchy-key]')].map(row=>[row.dataset.hierarchyKey,PIPlannerStoryHierarchy.recordForRow(row)])).values()].filter(Boolean),
      apply:()=>{
        applyTable(table,state);
        decorate();
        shell.dispatchEvent(new CustomEvent('hierarchy-filters-changed',{bubbles:true}));
        PIPlannerStoryHierarchy.syncLayouts?.();
      }
    };
  }
  function passes(record,filters,except){
    return [...filters].every(([field,values])=>field===except||!columnSpecByField(field)||columnValues(record||{},columnSpecByField(field)).some(value=>values.has(value)));
  }
  // Bulk actions also cover collapsed rows, which have no DOM cells to inspect.
  window.PIPlannerHierarchyFilters = {
    // The host redraws its table after resetting its own search at the same time.
    reset(scope) {
      const state = tableStates.get(scope);
      if (state) { state.filters.clear(); state.sort = null; }
    },
    matches(scope,record) {
      const filters = tableStates.get(scope)?.filters;
      return !filters?.size || passes(record,filters);
    }
  };
  function applyTable(table,state){
    if(!table?.isConnected)return;
    const body=table.tBodies[0];if(!body)return;
    if(!originalRows.has(table))originalRows.set(table,[...body.rows]);
    const rows=originalRows.get(table),visiblePaths=[];
    const pathOf=row=>{try{return JSON.parse(row.dataset.flowPath||'null')||[row.dataset.hierarchyKey];}catch{return [row.dataset.hierarchyKey];}};
    rows.forEach(row=>{if(row.dataset.hierarchyKey&&passes(PIPlannerStoryHierarchy.recordForRow(row),state.filters))visiblePaths.push(pathOf(row));});
    const matched=new Set(visiblePaths.map(trail=>JSON.stringify(trail))),ancestors=new Set(visiblePaths.flatMap(trail=>trail.map((_,i)=>JSON.stringify(trail.slice(0,i+1)))));
    let groupRow=null,groupHasRows=false;
    for(const row of rows){
      if(row.classList.contains('group-row')){if(groupRow)groupRow.hidden=state.filters.size>0&&!groupHasRows&&groupRow.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')!=='false';groupRow=row;groupHasRows=false;continue;}
      if(!row.dataset.hierarchyKey)continue;
      const trail=pathOf(row);
      const visible=!state.filters.size||ancestors.has(JSON.stringify(trail))||trail.some((_,i)=>matched.has(JSON.stringify(trail.slice(0,i+1))));
      row.hidden=!visible;if(visible)groupHasRows=true;
    }
    if(groupRow)groupRow.hidden=state.filters.size>0&&!groupHasRows&&groupRow.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')!=='false';
    const spec=state.sort&&columnSpecByField(state.sort.field);
    // Move whole root branches together; sorting never detaches a child from its parent.
    let groups=[],current={heading:null,blocks:new Map()};groups.push(current);
    for(const row of rows){
      if(row.classList.contains('group-row')){current={heading:row,blocks:new Map()};groups.push(current);continue;}
      const root=pathOf(row)[0]||'',block=current.blocks.get(root)||{rows:[],record:null};
      block.rows.push(row);if(!row.dataset.flowPath)block.record=PIPlannerStoryHierarchy.recordForRow(row);
      current.blocks.set(root,block);
    }
    const compare=(a,b)=>{
      const x=columnValues(a.record||{},spec)[0],y=columnValues(b.record||{},spec)[0];
      if(x===BLANK||y===BLANK)return (x===BLANK)-(y===BLANK);
      return state.sort.dir*(spec.numeric?Number(x)-Number(y):x.localeCompare(y,undefined,{numeric:true,sensitivity:'base'}));
    };
    const desired=groups.flatMap(group=>[...(group.heading?[group.heading]:[]),...[...group.blocks.values()].sort(spec?compare:()=>0).flatMap(block=>block.rows)]);
    desired.forEach((row,i)=>{if(body.rows[i]!==row)body.insertBefore(row,body.rows[i]||null);});
  }
  function decorate(){
    // Every hierarchy uses this same header/menu; each screen supplies its records and state.
    document.querySelectorAll(':is(table.stories,table.story-hierarchy-table) thead th').forEach(th=>{
      if(th.closest('.story-floating-header,.dependency-ghosts'))return;
      const ctx=contextFor(th.closest('table')),columnFilters=ctx.filters,columnSort=ctx.sort;
      const spec=FILTER_COLUMNS[th.dataset.extraCol||th.dataset.col];
      if(!spec)return;
      const active=columnFilters.has(spec.field),sorted=columnSort?.field===spec.field?columnSort.dir:0;
      const state=`${active}|${sorted}`;
      if(th.dataset.filterState===state&&th.querySelector('.col-filter-btn'))return;
      th.dataset.filterState=state;
      th.querySelector('.col-filter-btn')?.remove();th.querySelector('.col-sort-mark')?.remove();
      th.classList.add('filterable-th');
      th.classList.toggle('is-filtered',active);
      if(sorted)th.insertAdjacentHTML('beforeend',`<span class="col-sort-mark" aria-hidden="true">${icon(sorted>0?'sort-up':'sort-down','xs')}</span>`);
      th.setAttribute('aria-sort',sorted>0?'ascending':sorted<0?'descending':'none');
      const btn=document.createElement('button');
      btn.type='button';btn.className='col-filter-btn';btn.dataset.filterField=spec.field;
      btn.setAttribute('aria-haspopup','dialog');
      btn.setAttribute('aria-label',`Filter or sort ${spec.label}${active?' (filtered)':''}`);
      btn.title=active?`${spec.label} is filtered`:`Filter or sort ${spec.label}`;
      btn.innerHTML=icon('filter','xs');
      th.append(btn);
    });
    // A small summary chip in the toolbar so an active filter is never invisible.
    document.querySelectorAll('.hierarchy-table').forEach(shell=>{
      const table=shell.querySelector('table'),ctx=contextFor(table);
      if(shell.dataset.hierarchyEditable!=='true'&&tableStates.has(shell.dataset.hierarchyScope))applyTable(table,tableStates.get(shell.dataset.hierarchyScope));
      updateHierarchyTotal(shell);
      const toolbar=shell.querySelector('.hierarchy-table-tools'),columnFilters=ctx.filters,columnSort=ctx.sort;
    if(!toolbar)return;
    const want=columnFilters.size||columnSort?[...columnFilters.keys(),...(columnSort?['sorted by '+columnSpecByField(columnSort.field)?.label]:[])].join(', '):'';
    const reset=toolbar.querySelector('[data-hierarchy-clear]');
    if(reset)reset.disabled=!want&&!reset.hasAttribute('data-search-active');
    const chip=toolbar.querySelector('.col-filter-summary');
    if(chip?.dataset.text===want)return;
    chip?.remove();
    if(!want)return;
    const el=document.createElement('span');el.className='col-filter-summary';el.dataset.text=want;
    el.innerHTML=`${icon('filter','xs')}<span>${escHtml(columnFilters.size?`Filtered: ${[...columnFilters.keys()].map(f=>columnSpecByField(f)?.label||f).join(', ')}`:'')}${columnFilters.size&&columnSort?' · ':''}${columnSort?`Sorted: ${escHtml(columnSpecByField(columnSort.field)?.label)}`:''}</span><button type="button" class="col-filter-clear">Clear</button>`;
    if(reset)el.querySelector('.col-filter-clear').remove();
    const anchor=reset||toolbar.querySelector('.column-chooser-btn')||toolbar.querySelector('.story-bulk-actions');
    anchor?toolbar.insertBefore(el,anchor):toolbar.append(el);
    });
  }

  let menu=null;
  function closeMenu(){menu?.remove();menu=null;}
  function openMenu(btn){
    closeMenu();
    const field=btn.dataset.filterField,spec=columnSpecByField(field);if(!spec)return;
    const table=btn.closest('table');
    const ctx=contextFor(window.PIPlannerPolish?.sourceTable(table)||table),columnFilters=ctx.filters,columnSort=ctx.sort;
    // Values offered are those left by every other filter, like Excel.
    const pool=ctx.pool().filter(s=>passes(s,columnFilters,field));
    const counts=new Map();
    pool.forEach(s=>new Set(columnValues(s,spec)).forEach(v=>counts.set(v,(counts.get(v)||0)+1)));
    const current=columnFilters.get(field);
    (current||[]).forEach(v=>{if(!counts.has(v))counts.set(v,0);});
    const values=[...counts.keys()].sort((a,b)=>a===BLANK?1:b===BLANK?-1:spec.numeric?Number(a)-Number(b):a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'}));
    const sortLabels=spec.numeric?['Sort smallest to largest','Sort largest to smallest']:['Sort A to Z','Sort Z to A'];
    menu=document.createElement('div');
    menu.className='col-filter-menu';menu.setAttribute('role','dialog');menu.setAttribute('aria-label',`Filter ${spec.label}`);
    menu.innerHTML=`<div class="col-filter-head"><strong>${escHtml(spec.label)}</strong></div>
      <button type="button" class="col-filter-sort ${columnSort?.field===field&&columnSort.dir>0?'is-on':''}" data-sort="1">${icon('sort-up')}${sortLabels[0]}</button>
      <button type="button" class="col-filter-sort ${columnSort?.field===field&&columnSort.dir<0?'is-on':''}" data-sort="-1">${icon('sort-down')}${sortLabels[1]}</button>
      ${columnSort?.field===field?'<button type="button" class="col-filter-sort" data-sort="0">Remove sort</button>':''}
      <div class="col-filter-sep"></div>
      <input type="search" class="col-filter-search" placeholder="Search values" aria-label="Search ${escHtml(spec.label)} values" dir="auto">
      <div class="col-filter-list" role="group" aria-label="${escHtml(spec.label)} values">
        <label class="col-filter-item col-filter-all"><input type="checkbox" data-all><span>(Select all)</span></label>
        ${values.map(v=>`<label class="col-filter-item" data-value="${escHtml(v.toLowerCase())}"><input type="checkbox" value="${escHtml(v)}" ${!current||current.has(v)?'checked':''}><span dir="auto" title="${escHtml(v)}">${escHtml(field==='Business Service'&&typeof serviceName==='function'?serviceName(v)||v:v)}</span><small>${counts.get(v)}</small></label>`).join('')||'<p class="col-filter-empty">No values in the current view.</p>'}
      </div>
      <div class="col-filter-actions">${current?'<button type="button" data-act="clear">Clear filter</button>':''}<span></span><button type="button" data-act="cancel">Cancel</button><button type="button" class="primary" data-act="ok">OK</button></div>`;
    menu.dataset.menuMeasuring='true';
    document.body.append(menu);
    const r=btn.getBoundingClientRect(),w=menu.offsetWidth;
    menu.style.top=`${r.bottom+window.scrollY+6}px`;
    menu.style.left=`${Math.max(8,Math.min(r.right-w,window.innerWidth-w-8))+window.scrollX}px`;
    const boxes=()=>[...menu.querySelectorAll('.col-filter-item:not(.col-filter-all):not([hidden]) input')];
    const all=menu.querySelector('[data-all]');
    const syncAll=()=>{const b=boxes(),n=b.filter(x=>x.checked).length;all.checked=n===b.length&&n>0;all.indeterminate=n>0&&n<b.length;};
    syncAll();
    all.addEventListener('change',()=>boxes().forEach(b=>b.checked=all.checked));
    menu.querySelector('.col-filter-list').addEventListener('change',e=>{if(!e.target.matches('[data-all]'))syncAll();});
    const search=menu.querySelector('.col-filter-search');
    search.addEventListener('input',()=>{
      const q=search.value.trim().toLowerCase();
      menu.querySelectorAll('.col-filter-item:not(.col-filter-all)').forEach(item=>{item.hidden=!!q&&!item.dataset.value.includes(q);});
      // Like Excel: searching narrows the choice to the matching values.
      if(q)menu.querySelectorAll('.col-filter-item:not(.col-filter-all) input').forEach(b=>b.checked=!b.closest('[hidden]'));
      syncAll();
    });
    search.focus({preventScroll:true});
    delete menu.dataset.menuMeasuring;
    menu.addEventListener('click',e=>{
      e.stopPropagation();
      const sort=e.target.closest('[data-sort]')?.dataset.sort;
      if(sort!==undefined){ctx.sort=sort==='0'?null:{field,dir:Number(sort)};closeMenu();ctx.apply();return;}
      const act=e.target.closest('[data-act]')?.dataset.act;
      if(act==='cancel')closeMenu();
      if(act==='clear'){columnFilters.delete(field);closeMenu();ctx.apply();}
      if(act==='ok'){
        const every=[...menu.querySelectorAll('.col-filter-item:not(.col-filter-all) input')];
        const chosen=every.filter(b=>b.checked).map(b=>b.value);
        if(chosen.length===every.length&&!search.value.trim())columnFilters.delete(field);
        else columnFilters.set(field,new Set(chosen));
        closeMenu();ctx.apply();
      }
    });
    menu.addEventListener('keydown',e=>{
      if(e.key==='Escape'){e.preventDefault();closeMenu();btn.isConnected&&btn.focus();}
      if(e.key==='Enter'&&e.target.matches('.col-filter-search')){e.preventDefault();menu.querySelector('[data-act="ok"]').click();}
    });
  }

  document.addEventListener('click',e=>{
    const btn=e.target.closest?.('.col-filter-btn[data-filter-field]');
    if(btn){e.stopPropagation();e.preventDefault();menu&&menu.dataset.for===btn.dataset.filterField?closeMenu():(openMenu(btn),menu&&(menu.dataset.for=btn.dataset.filterField));return;}
    if(e.target.closest?.('.col-filter-clear')){const ctx=contextFor(e.target.closest('.hierarchy-table')?.querySelector('table'));ctx.filters.clear();ctx.sort=null;ctx.apply();return;}
    if(menu&&!menu.contains(e.target))closeMenu();
  },true);
  window.addEventListener('resize',closeMenu);
  const start=()=>{decorate();new MutationObserver(records=>{if(records.some(PIPlannerStoryHierarchy.affectsTable))decorate();}).observe(document.body,{childList:true,subtree:true});};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();
})();
