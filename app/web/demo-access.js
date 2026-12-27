/* Sandbox Access screen: GET /api/access and every /api/access/admin route answered in this tab, ported from
 * access_control.py (catalog, evaluate), access_admin.py (validation, safety rules, changes) and access_store.py
 * (revisions, history). Rules are saved with the rest of the sandbox (demo.js keep) until Reset sandbox.
 * tests/demo-access.test.cjs replays the same requests against the Python code, so keep the two in step.
 */
(() => {
  if(!window.PIPlannerDemo)return;
  // The sandbox user owns the sandbox; whoever is signed in now (demo.identity) may be a sample teammate.
  const demo=window.PIPlannerDemo,json=demo.json,me=demo.owner,owners=[me.username];

  // ---- access_control.py ----
  const SCREEN_DESCRIPTIONS={polls:'Create and manage polls; organizer results and Confluence snapshots. Shared viewing and voting require sign-in.',community:'Read and share experiences, comment and react in Community.',combiner:"Open Combiner collections and fill any participating team's part.",trending:'See daily line priorities, propose attention items, track progress and run read-only Jira queries.'};
  const CATALOG=[
    ['view','View','Read saved planning data, stories, bugs, story pages, issue previews, field history; Jira lookups'],
    ['edit','Edit','Change stages, fields, descriptions, planning locks; add stories; discard drafts; parse and close batches; save basket plan changes'],
    ['refresh','Refresh','Fetch and import Jira snapshots, resources and bugs; Jira preview'],
    ['import','Import','Import CSV/XLSX story records'],
    ['export','Export','Download the Excel export'],
    ['publish','Publish','Write to Jira: apply stages and fields, create and resolve batches, move stories'],
    ['settings','Settings','Change capacities, stage rules, full view, resource configuration, Jira field mappings; reset performance data'],
    ['mail','Mail','Desktop Outlook search, read, open, attachments, related mail, pending import'],
    ['manage_access','Manage access','Open the Access screen and use the admin API'],
    ['manage_community','Manage community','Manage Community areas and hide or unhide posts and comments.'],
    ['manage_combiner','Manage combiner','Create Combiner collections; change, combine, export, draft emails for and finish your own.']].map(([id,label,description])=>({id,label,group:'action',description}))
    .concat([['settings','Settings'],['basket_plan_change','Basket Plan Change'],['batch_creator','Batch Issue Creator'],
      ['cto_approval','CTO Approval'],['mover','Mover'],['performance','Performance'],['polls','Polls'],['community','Community'],['combiner','Combiner'],['trending','Trending']]
      .map(([name,label])=>({id:'screen:'+name,label,group:'screen',description:SCREEN_DESCRIPTIONS[name]||`The ${label} screen`})));
  const ADMIN_ACTIONS=['manage_access','manage_community'];
  const ALL_IDS=CATALOG.map(e=>e.id),LABELS=Object.fromEntries(CATALOG.map(e=>[e.id,e.label]));
  const fold=s=>String(s).toLowerCase();  // Python casefold, for the logins used here
  const isOwner=username=>owners.some(o=>fold(o)===fold(username));
  const ordered=list=>ALL_IDS.filter(p=>list.includes(p));
  const has=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
  const field=(o,k,fallback)=>has(o,k)?o[k]:fallback;  // dict.get(k, fallback): a JSON null is still a value
  const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
  const truthy=v=>Array.isArray(v)?v.length>0:isObject(v)?Object.keys(v).length>0:!!v;
  const clone=v=>JSON.parse(JSON.stringify(v));
  const cmp=(a,b)=>a<b?-1:a>b?1:0;
  const now=()=>new Date().toISOString().replace(/\.\d{3}Z$/,'Z');
  // Python str.strip: JavaScript's trim() also removes U+FEFF and keeps \x1c-\x1f and \x85.
  const strip=s=>s.replace(/^[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g,'');
  const pyText=v=>v==null?'None':v===true?'True':v===false?'False':typeof v==='string'?v:JSON.stringify(v);

  function evaluate(username,state){
    const owner=isOwner(username),person=state.people.get(fold(username))||{};
    const roles=(person.roles||[]).filter(r=>state.roles.has(r));
    const source=roles.length?roles:[state.defaultRole],prefix=roles.length?'role:':'default:',grantedBy={};
    for(const id of source){const role=state.roles.get(id);if(!role)continue;
      for(const p of role.locked?ALL_IDS:role.permissions)if(!has(grantedBy,p))grantedBy[p]=prefix+id;}
    const allow=new Set(person.allow||[]),block=new Set(person.block||[]),reasons={};
    for(const p of ALL_IDS)reasons[p]=owner?'owner':block.has(p)?'block':grantedBy[p]||(allow.has(p)?'allow':'not granted');
    let planned=ALL_IDS.filter(p=>reasons[p]!=='block'&&reasons[p]!=='not granted');
    // Publishing always needs an explicitly assigned role or personal grant, never the default role.
    const explicit=owner||(!block.has('publish')&&(allow.has('publish')||roles.some(r=>state.roles.get(r).permissions.includes('publish')||state.roles.get(r).locked)));
    if(explicit&&!owner&&!roles.length)reasons.publish='allow';
    if(!explicit){planned=planned.filter(p=>p!=='publish');if(reasons.publish.startsWith('default:'))reasons.publish='explicit publisher approval required';}
    const permissions=owner?[...ALL_IDS]:!state.applied?ALL_IDS.filter(p=>![...ADMIN_ACTIONS,'publish'].includes(p)||planned.includes(p)):planned;
    return {owner,roles,permissions,planned,reasons};
  }

  // ---- access_store.py: the "database" is this object; every save works on a copy and replaces it on success ----
  let db={roles:new Map(),people:new Map(),settings:{},audit:[]};
  const copyStore=s=>({roles:new Map([...s.roles].map(([k,v])=>[k,clone(v)])),people:new Map([...s.people].map(([k,v])=>[k,clone(v)])),
    settings:{...s.settings},audit:[...s.audit]});
  const cloneState=s=>({...s,roles:new Map([...s.roles].map(([k,v])=>[k,clone(v)])),people:new Map([...s.people].map(([k,v])=>[k,clone(v)]))});
  function loadState(store=db){
    const nocase=s=>s.replace(/[A-Z]/g,c=>c.toLowerCase());  // SQLite COLLATE NOCASE folds ASCII only
    const roles=[...store.roles.values()].sort((a,b)=>(b.locked-a.locked)||cmp(nocase(a.name),nocase(b.name)));
    const people=[...store.people].sort(([a],[b])=>cmp(a,b));
    return {revision:parseInt(store.settings.revision||'0',10),revisionBy:store.settings.revision_by||'',revisionAt:store.settings.revision_at||'',
      applied:store.settings.applied==='1',defaultRole:store.settings.default_role||'',
      roles:new Map(roles.map(r=>[r.id,clone(r)])),people:new Map(people.map(([k,p])=>[k,clone(p)]))};
  }
  function signIn(username,displayName,first,last){
    const key=fold(username),old=db.people.get(key);
    db.people.set(key,{username,displayName:displayName||old?.displayName||'',roles:old?.roles||[],allow:old?.allow||[],block:old?.block||[],
      managed:!!old?.managed,firstSeen:old?.firstSeen||first,lastSeen:last});
  }
  const putRole=(store,role)=>store.roles.set(role.id,{id:role.id,name:role.name,description:role.description||'',permissions:[...role.permissions],locked:!!role.locked});
  function dropRole(store,id){
    if(!store.roles.get(id)?.locked)store.roles.delete(id);
    const affected=[];
    for(const person of store.people.values())if(person.roles.includes(id)){person.roles=person.roles.filter(r=>r!==id);affected.push(person.username);}
    return affected;
  }
  function putPerson(store,person){
    const key=fold(person.username),old=store.people.get(key);
    store.people.set(key,{username:person.username,displayName:person.displayName||old?.displayName||'',roles:[...person.roles],allow:[...person.allow],
      block:[...person.block],managed:true,firstSeen:old?old.firstSeen:null,lastSeen:old?old.lastSeen:null});
  }
  const unmanage=person=>Object.assign(person,{roles:[],allow:[],block:[],managed:false});
  const unmanagePerson=(store,username)=>{const person=store.people.get(fold(username));if(person)unmanage(person);};
  const putSetting=(store,key,value)=>{store.settings[key]=value;};
  function replaceAll(store,roles,people,defaultRole,applied){
    for(const [id,role] of store.roles)if(!role.locked)store.roles.delete(id);
    store.people.forEach(unmanage);
    roles.forEach(role=>{if(!role.locked)putRole(store,role);});
    people.forEach(person=>putPerson(store,person));
    putSetting(store,'default_role',defaultRole);putSetting(store,'applied',applied?'1':'0');
  }
  const audit=(store,at,actor,action,target,before,after)=>store.audit.push({id:(store.audit.at(-1)?.id||0)+1,at,actor,action,target,
    before:before==null?null:clone(before),after:after==null?null:clone(after)});
  function commitRevision(store,actor,expected,entries,stamp=now()){
    const current=parseInt(store.settings.revision||'0',10);
    if(expected!==current)throw conflict(store.settings.revision_by||'',store.settings.revision_at||'');
    for(const [action,target,before,after] of entries)audit(store,stamp,actor,action,target,before,after);
    Object.assign(store.settings,{revision:String(current+1),revision_by:actor,revision_at:stamp});
  }
  function history(before,limit=50){
    const rows=db.audit.filter(e=>e.id<(before??2**62)).reverse().slice(0,limit+1),entries=rows.slice(0,limit).map(clone);
    return {entries,next:rows.length>limit?entries.at(-1).id:null};
  }

  // ---- access_admin.py ----
  class AccessError extends Error{constructor(message,code='ACCESS_RULE',status=400,extra={}){super(message);Object.assign(this,{code,status,extra});}}
  const refuse=message=>{throw new AccessError(message);};
  const conflict=(by,at)=>new AccessError(`Access was changed by ${by} at ${at}. Reload to see their changes.`,'ACCESS_CONFLICT',409,{changedBy:by,changedAt:at});
  const ruleView=r=>({id:r.id,name:r.name,description:r.description,permissions:ordered(r.permissions)});
  const personRules=p=>({roles:p.roles,allow:p.allow,block:p.block});

  function adminState(access){
    const state=loadState(),people=new Map(state.people);
    for(const o of owners)if(!people.has(fold(o)))people.set(fold(o),{username:o,displayName:'',roles:[],allow:[],block:[],managed:false,firstSeen:null,lastSeen:null});
    const listed=[...people.values()].map(p=>{const r=evaluate(p.username,state);return {...p,owner:r.owner,permissions:r.permissions,planned:r.planned,reasons:r.reasons};})
      .sort((a,b)=>cmp(fold(a.displayName||a.username),fold(b.displayName||b.username))||cmp(fold(a.username),fold(b.username)));
    const roles=[...state.roles.values()].map(role=>({...role,permissions:ordered(role.locked?ALL_IDS:role.permissions),
      people:[...state.people.values()].filter(p=>p.managed&&p.roles.includes(role.id)).length}));
    const mine=evaluate(access.username,state);
    return {revision:state.revision,applied:state.applied,appliedByServer:false,defaultRole:state.defaultRole,catalog:clone(CATALOG),roles,people:listed,owners:[...owners],
      me:{username:access.username,displayName:access.displayName??access.username,owner:mine.owner,permissions:mine.permissions,planned:mine.planned}};
  }
  const rulesSnapshot=state=>({applied:state.applied,defaultRole:state.defaultRole,
    roles:[...state.roles.values()].filter(r=>!r.locked).map(ruleView).sort((a,b)=>cmp(fold(a.name),fold(b.name))),
    people:[...state.people.values()].filter(p=>p.managed&&!isOwner(p.username)).map(p=>({username:p.username,displayName:p.displayName,...personRules(p)}))
      .sort((a,b)=>cmp(fold(a.username),fold(b.username)))});
  const exportPayload=()=>({format:'pi-planner-access',version:1,exportedAt:now(),...rulesSnapshot(loadState())});

  function text(value,label,limit,required=false){
    if(typeof value!=='string')refuse(`${label} must be text.`);
    value=strip(value);
    if(required&&!value)refuse(`${label} is required.`);
    if([...value].length>limit)refuse(`${label} can be at most ${limit} characters.`);
    return value;
  }
  function permissionList(value,where){
    if(!Array.isArray(value)||!value.every(p=>typeof p==='string'))refuse(`${where}: permissions must be a list.`);
    const unknown=[...new Set(value.filter(p=>!ALL_IDS.includes(p)))].sort();
    if(unknown.length)refuse(`Unknown permission in ${where}: ${unknown.join(', ')}.`);
    return ordered(value);
  }
  function checkedRole(body,roles,id){
    const name=text(body.name,'Role name',60,true),description=text(field(body,'description',''),'Description',200);
    for(const other of roles.values())if(other.id!==id&&fold(other.name)===fold(name))refuse(`Two roles have the same name: ${name}.`);
    return {id,name,description,locked:false,permissions:permissionList(body.permissions,`role ${name}`)};
  }
  function checkedPerson(body,roles){
    const username=text(body.username,'Username',255,true);
    if(isOwner(username))refuse(`${username} is an owner. Owners always have every permission.`);
    const assigned=body.roles;
    if(!Array.isArray(assigned)||!assigned.every(r=>typeof r==='string'))refuse('Roles must be a list.');
    const missing=assigned.filter(r=>!roles.has(r));
    if(missing.length)refuse(`Unknown role: ${missing.join(', ')}.`);
    const allow=permissionList(field(body,'allow',[]),`allowed items for ${username}`),block=permissionList(field(body,'block',[]),`blocked items for ${username}`);
    const both=allow.filter(p=>block.includes(p)).map(p=>LABELS[p]);
    if(both.length)refuse(`${both.join(', ')} cannot be both allowed and blocked.`);
    return {username,displayName:text(field(body,'displayName',''),'Display name',200),roles:[...new Set(assigned)],allow,block,managed:true};
  }
  function checkSafety(state,actor){
    const fallback=state.roles.get(state.defaultRole);
    if(!fallback)refuse('The default role must exist.');
    if(fallback.locked||fallback.permissions.includes('manage_access'))refuse("The default role can't include Manage access; anyone who signs in would become an admin.");
    if(!isOwner(actor)&&!evaluate(actor,state).planned.includes('manage_access'))refuse('This change would remove your own Manage access.');
  }
  function parseImport(data){
    if(!isObject(data)||!['pi-planner-access','story-planner-access'].includes(data.format)||data.version!==1)refuse('This file is not a PI Planner access export.');
    if(!Array.isArray(data.roles)||!Array.isArray(data.people))refuse('The export file is incomplete.');
    const roles=new Map();
    for(const entry of data.roles){
      if(!isObject(entry))refuse('The export file has an invalid role.');
      const id=entry.id;
      if(id==='admin'||truthy(entry.locked))continue;
      if(typeof id!=='string'||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)||id.length>60||roles.has(id))refuse(`The export file has an invalid or repeated role id: ${pyText(id)}.`);
      roles.set(id,checkedRole(entry,roles,id));
    }
    const known=new Map([...roles,['admin',{id:'admin'}]]),people=new Map();
    for(const entry of data.people){
      if(!isObject(entry))refuse('The export file has an invalid person.');
      if(typeof entry.username==='string'&&isOwner(strip(entry.username)))continue;
      const person=checkedPerson(entry,known),key=fold(person.username);
      if(people.has(key))refuse(`${person.username} appears twice in the export file.`);
      people.set(key,person);
    }
    if(!roles.has(data.defaultRole))refuse('The default role in the export file is not one of its roles.');
    if(typeof data.applied!=='boolean')refuse('The export file does not say whether rules are applied.');
    return {roles,people,defaultRole:data.defaultRole,applied:data.applied};
  }
  function importDiff(current,incoming){
    const same=(view,a,b)=>JSON.stringify(view(a))===JSON.stringify(view(b));
    const compare=(old,next,view,label)=>({added:[...next].filter(([k])=>!old.has(k)).map(([,v])=>label(v)).sort(),
      changed:[...next].filter(([k,v])=>old.has(k)&&!same(view,old.get(k),v)).map(([,v])=>label(v)).sort(),
      removed:[...old].filter(([k])=>!next.has(k)).map(([,v])=>label(v)).sort()});
    const setting=key=>current[key]!==incoming[key]?[current[key],incoming[key]]:null;
    return {roles:compare(new Map([...current.roles].filter(([,r])=>!r.locked)),incoming.roles,ruleView,r=>r.name),
      people:compare(new Map([...current.people].filter(([,p])=>p.managed)),incoming.people,personRules,p=>p.username),
      settings:{defaultRole:setting('defaultRole'),applied:setting('applied')}};
  }
  function incomingState(state,incoming){
    const after=cloneState(state);
    after.roles=new Map([...[...after.roles].filter(([,r])=>r.locked),...incoming.roles]);
    after.people.forEach(unmanage);
    for(const [key,person] of incoming.people)after.people.set(key,{...(after.people.get(key)||{}),...person});
    return Object.assign(after,{defaultRole:incoming.defaultRole,applied:incoming.applied});
  }

  // Each change checks the rules on a copy, writes, and returns its history entries as [action, target, before, after].
  const CHANGES={
    role(store,state,body,actor){
      let id=body.id,before=null;
      if(id==null)id=slug(text(body.name,'Role name',60,true),state.roles);
      else{
        const old=state.roles.get(id);
        if(!old)refuse('That role no longer exists.');
        if(old.locked)refuse('The Admin role always has every permission and cannot be changed.');
        before=ruleView(old);
      }
      const role=checkedRole(body,state.roles,id),after=cloneState(state);
      after.roles.set(id,role);checkSafety(after,actor);putRole(store,role);
      return [[before?'role.update':'role.create',id,before,ruleView(role)]];
    },
    'role/delete'(store,state,body,actor){
      const role=state.roles.get(body.id);
      if(!role)refuse('That role no longer exists.');
      if(role.locked)refuse('The Admin role cannot be deleted.');
      if(role.id===state.defaultRole)refuse('This role is the default role. Choose another default first.');
      const after=cloneState(state);after.roles.delete(role.id);
      for(const person of after.people.values())person.roles=person.roles.filter(r=>r!==role.id);
      checkSafety(after,actor);
      return [['role.delete',role.id,ruleView(role),{removedFrom:dropRole(store,role.id)}]];
    },
    person(store,state,body,actor){
      const person=checkedPerson(body,state.roles),key=fold(person.username),old=state.people.get(key),after=cloneState(state);
      after.people.set(key,{...(old||{}),...person});checkSafety(after,actor);putPerson(store,person);
      const managed=!!old?.managed;
      return [[managed?'person.update':'person.add',person.username,managed?personRules(old):null,{displayName:person.displayName,...personRules(person)}]];
    },
    'person/remove'(store,state,body,actor){
      const username=text(body.username,'Username',255,true);
      if(isOwner(username))refuse(`${username} is an owner and cannot be removed here.`);
      const old=state.people.get(fold(username));
      if(!old?.managed)refuse(`${username} has no access set up.`);
      const after=cloneState(state);unmanage(after.people.get(fold(username)));
      checkSafety(after,actor);unmanagePerson(store,username);
      return [['person.remove',old.username,personRules(old),null]];
    },
    settings(store,state,body,actor){
      const changes={};
      if(has(body,'defaultRole')){if(!state.roles.has(body.defaultRole))refuse('Choose an existing role as the default.');changes.defaultRole=body.defaultRole;}
      if(has(body,'applied')){if(typeof body.applied!=='boolean')refuse('Applied must be true or false.');changes.applied=body.applied;}
      if(!Object.keys(changes).length)refuse('Nothing to change.');
      checkSafety({...cloneState(state),...changes},actor);
      if('defaultRole' in changes)putSetting(store,'default_role',changes.defaultRole);
      if('applied' in changes)putSetting(store,'applied',changes.applied?'1':'0');
      return [['settings.update','',Object.fromEntries(Object.keys(changes).map(k=>[k,state[k]])),changes]];
    },
    import(store,state,body,actor){
      const incoming=parseImport(body.data);
      checkSafety(incomingState(state,incoming),actor);
      replaceAll(store,[...incoming.roles.values()],[...incoming.people.values()],incoming.defaultRole,incoming.applied);
      return [['import','',rulesSnapshot(state),importDiff(state,incoming)]];
    },
  };
  function slug(name,taken){
    const trim=s=>s.replace(/^-+|-+$/g,''),base=trim(trim(name.toLowerCase().replace(/[^a-z0-9]+/g,'-')).slice(0,40))||'role';
    let candidate=base,n=2;
    while(taken.has(candidate))candidate=`${base}-${n++}`;
    return candidate;
  }
  function post(name,body,access,stamp){
    if(!isObject(body))refuse('The request is invalid.');
    const actor=access.username,store=copyStore(db),state=loadState(store),revision=body.revision;
    if(!Number.isInteger(revision)||revision!==state.revision)throw conflict(state.revisionBy,state.revisionAt);
    if(name==='import/preview'){
      const incoming=parseImport(body.data);
      checkSafety(incomingState(state,incoming),actor);
      return {diff:importDiff(state,incoming)};
    }
    commitRevision(store,actor,revision,CHANGES[name](store,state,body,actor),stamp);
    db=store;
    return adminState(access);
  }

  // GET /api/access (access_control.access_for). Like the desktop server: only a shared server takes Mail away.
  function currentAccess(){
    const who=demo.identity,state=loadState(),r=evaluate(who.username,state);
    // The sandbox owner stands in for the admin, the only account with suggestions (access_control.SUGGESTION_USERS).
    return {username:who.username,displayName:who.displayName??who.username,owner:r.owner,suggestions:r.owner,applied:state.applied,roles:r.roles,
      permissions:r.permissions,planned:r.planned,labels:{...LABELS}};
  }
  // The sandbox chip's "Signed in as" list: each person's roles, and anything allowed or blocked for them alone.
  function describeAccess(username){
    if(isOwner(username))return 'Owner';
    const state=loadState(),person=state.people.get(fold(username))||{roles:[],allow:[],block:[]};
    const roles=person.roles.filter(id=>state.roles.has(id)).map(id=>state.roles.get(id).name);
    return [roles.length?roles.join(', '):`${state.roles.get(state.defaultRole)?.name||'No role'} (default role)`,
      ...person.allow.map(p=>'+ '+LABELS[p]),...person.block.map(p=>'− '+LABELS[p])].join(' ');
  }

  // ---- Sample rules: first start (owners-only access-policy.json), then a few weeks of changes by the sample people ----
  const ago=days=>new Date(Date.now()-days*864e5).toISOString().replace(/\.\d{3}Z$/,'Z');
  const [alex,jordan,sam,maya,liam,nina]=['alex','jordan','sam','maya','liam','nina'].map(k=>demo.people[k]);
  putRole(db,{id:'admin',name:'Admin',description:'Every permission. Cannot be changed.',permissions:ALL_IDS,locked:true});
  putRole(db,{id:'everyone',name:'Everyone',description:'Every feature except Manage access and Manage community.',permissions:ALL_IDS.filter(p=>!ADMIN_ACTIONS.includes(p))});
  Object.assign(db.settings,{default_role:'everyone',applied:'0',revision_by:'system',revision_at:ago(42),revision:'1'});
  audit(db,ago(42),'system','migrate','access-policy.json',null,{roles:['admin','everyone'],people:[],defaultRole:'everyone',applied:false});
  signIn(me.username,me.displayName,ago(42),now());
  for(const [[username,name],first,last] of [[nina,41,.2],[alex,40,1],[jordan,38,2],[sam,33,.5],[liam,9,3]])signIn(username,name,ago(first),ago(last));
  const person=([username,displayName],roles,allow=[],block=[])=>({username,displayName,roles,allow,block});
  for(const [actor,days,name,body] of [
    [me.username,39,'person',person(nina,['admin'])],
    [nina[0],38,'role',{name:'Planner',description:'Plans stages and edits stories; no Jira writes.',
      permissions:['view','edit','refresh','import','export','mail','screen:basket_plan_change','screen:batch_creator','screen:cto_approval']}],
    [nina[0],37.9,'role',{name:'Publisher',description:'Writes planning changes to Jira.',permissions:['view','refresh','publish','screen:batch_creator','screen:mover']}],
    [nina[0],37.8,'role',{name:'Viewer',description:'Reads the plan and downloads the Excel export.',permissions:['view','export']}],
    [nina[0],37,'person',person(alex,['planner','publisher'])],
    [nina[0],36.9,'person',person(jordan,['planner'])],
    [nina[0],33,'person',person(sam,['planner'],['publish'])],
    [nina[0],20,'person',person(maya,['viewer'],['refresh'])],  // set up before Maya's first sign-in
    [nina[0],14,'role',{id:'planner',name:'Planner',description:'Plans stages and edits stories; no Jira writes.',
      permissions:['view','edit','refresh','import','export','mail','screen:basket_plan_change','screen:batch_creator','screen:cto_approval','screen:performance']}],
    [me.username,6,'person',person(jordan,['planner'],[],['import'])]])
    post(name,{...body,revision:loadState().revision},{username:actor},ago(days));

  const ADMIN=['role','role/delete','person','person/remove','settings','import/preview','import'];
  // (method path) -> what it needs, as access_control.ROUTES; anything else under /api/access is not offered.
  const ROUTES={'GET /api/access':null,'GET /api/access/admin':'manage_access','GET /api/access/admin/export':'manage_access',
    'GET /api/access/admin/history':'manage_access',...Object.fromEntries(ADMIN.map(name=>['POST /api/access/admin/'+name,'manage_access']))};
  const reply=error=>json({success:false,error:error.message,code:error.code,...error.extra},error.status);
  function migrateTrending(){
    if(db.settings.trending_screen_migrated)return;
    db.settings.trending_screen_migrated='1';const changed=[];
    for(const role of db.roles.values())if(!role.locked&&role.permissions.includes('view')&&!role.permissions.includes('screen:trending')){role.permissions.push('screen:trending');changed.push(role.id);}
    if(changed.length)audit(db,now(),'system','migrate','screen:trending',null,{roles:changed});
  }
  migrateTrending();
  demo.currentAccess=currentAccess;demo.describeAccess=describeAccess;
  demo.keep?.('access',{save:()=>({roles:[...db.roles],people:[...db.people],settings:db.settings,audit:db.audit}),
    load:data=>{db={roles:new Map(data.roles),people:new Map(data.people),settings:data.settings,audit:data.audit};migrateTrending();}});
  demo.use(async({method,url,path,body})=>{
    // The Access screen's "Add person" search: the sample people stand in for Jira's user directory.
    if(path!=='/api/access'&&!path.startsWith('/api/access/'))return null;
    const route=`${method} ${path}`;
    if(!has(ROUTES,route))return json({success:false,error:'Unknown or unsupported API operation.',code:'API_NOT_FOUND'},404);
    const access=currentAccess(),needs=ROUTES[route];
    if(needs&&!access.permissions.includes(needs))return json({success:false,error:`Your access doesn't include ${LABELS[needs]}.`,code:'ACCESS_DENIED'},403);
    try{
      if(path==='/api/access')return json(access);
      if(path==='/api/access/admin')return json(adminState(access));
      if(path==='/api/access/admin/export')return new Response(JSON.stringify(exportPayload(),null,2),{status:200,headers:{
        'Content-Type':'application/json; charset=utf-8','Content-Disposition':'attachment; filename="pi-planner-access.json"'}});
      if(path==='/api/access/admin/history'){
        const before=url.searchParams.get('before')||'';
        if(before&&!/^\d+$/.test(before))refuse('The history page is invalid.');
        return json(history(before?parseInt(before,10):null));
      }
      return json(post(path.slice('/api/access/admin/'.length),body,access));
    }catch(error){if(error instanceof AccessError)return reply(error);throw error;}
  });
})();
