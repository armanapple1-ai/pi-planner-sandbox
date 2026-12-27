/* Daily focus sandbox. Lines, work and JQL results are fictional and stay in this browser. */
(() => {
  const D=window.PIPlannerDemo;if(!D)return;
  const copy=value=>JSON.parse(JSON.stringify(value)),fold=value=>String(value||'').toLowerCase();
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tehran',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const stamp=()=>new Date().toISOString(),me=()=>D.identity.username;
  const teams=[...D.sample.teams];
  let state={counter:3,lines:[
    {id:'platform',name:'Platform line',teams:teams.filter(t=>['Framework','Payments'].includes(t)),supervisors:['alex.morgan'],authors:['jordan.lee'],rules:'A: an urgent customer impact or a hard deadline today. B: important today. C: needs a supervisor review.',jql:'statusCategory != Done AND updated >= startOfDay() ORDER BY priority DESC, updated DESC'},
    {id:'channels',name:'Channels line',teams:teams.filter(t=>!['Framework','Payments'].includes(t)),supervisors:['sam.taylor'],authors:[],rules:'Keep customer journeys moving. Explain why the work matters today.',jql:'statusCategory != Done AND due <= endOfDay() ORDER BY priority DESC, updated DESC'}
  ],items:[
    {id:'sample-trend-1',day:today(),deadline:today(),lineId:'platform',targetLineId:'',team:'Framework',title:'Verify the account API before today’s demo',whyToday:'The sample customer demo starts this afternoon.',grade:'A',status:'doing',owner:'jordan.lee',issueKey:'DEMO-101',createdBy:'alex.morgan',createdAt:stamp(),updatedAt:stamp()},
    {id:'sample-trend-2',day:today(),deadline:today(),lineId:'platform',targetLineId:'channels',team:'Payments',title:'Check the payment confirmation journey',whyToday:'A sample release needs both lines to review the result today.',grade:'B',status:'blocked',owner:'maya.patel',issueKey:'PAY-103',createdBy:'alex.morgan',createdAt:stamp(),updatedAt:stamp()}
  ],posts:[
    {id:'sample-post-1',lineId:'platform',teams:[],title:'Release window moved to Sunday 18:00',body:'The sample release train leaves two hours later this week. Finish code review before Sunday noon.',createdBy:'alex.morgan',authorName:'Alex Morgan',createdAt:stamp(),updatedAt:stamp(),version:1},
    {id:'sample-post-2',lineId:'platform',teams:['Payments'],title:'New payment sandbox is ready',body:'Use the shared sample sandbox for the confirmation journey tests.',createdBy:'jordan.lee',authorName:'Jordan Lee',createdAt:stamp(),updatedAt:stamp(),version:1}
  ]};
  state.lines.forEach(value=>Object.assign(value,{version:1,createdAt:stamp(),updatedAt:stamp()}));
  state.items.forEach(value=>Object.assign(value,{version:1,adopted:false}));
  D.keep('trending',{save:()=>copy(state),load:saved=>{state=copy(saved);state.posts=state.posts||[];state.lines.forEach(value=>{value.authors=value.authors||[];});state.items.forEach(value=>{value.deadline=value.deadline||'';});}});
  const admin=()=>{const a=D.currentAccess?.();return fold(me())===fold(D.owner.username)||!!a?.owner||!!a?.permissions.includes('manage_access');};
  const manages=line=>!!line&&(admin()||line.supervisors.some(name=>fold(name)===fold(me())));
  const writes=line=>!!line&&(manages(line)||(line.authors||[]).some(name=>fold(name)===fold(me())));
  const postView=post=>({...copy(post),canEdit:manages(line(post.lineId))||fold(post.createdBy)===fold(me())&&writes(line(post.lineId))});
  const line=id=>state.lines.find(value=>value.id===id);
  function fail(message,status=400,code='TRENDING_INVALID'){throw Object.assign(Error(message),{status,code});}
  function text(body,key,max,required=false){const value=body[key]??'';if(typeof value!=='string'||value.trim().length>max)fail(`${key} must be text of at most ${max} characters.`);if(required&&!value.trim())fail(`${key} is required.`);return value.trim();}
  function day(value){const result=value||today();if(typeof result!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(result)||!Number.isFinite(Date.parse(result+'T00:00:00Z'))||new Date(result+'T00:00:00Z').toISOString().slice(0,10)!==result)fail('Choose a valid day.');return result;}
  function deadline(value){if(value==null||value==='')return '';if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.slice(0,4)==='0000'||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)fail('Choose a valid deadline in YYYY-MM-DD format.');return value;}
  function checkVersion(body,old){if(old&&body.version!==old.version)fail('This was changed by someone else. Reload before saving.',409,'TRENDING_CONFLICT');}
  function itemView(item){const manager=manages(line(item.lineId)),current=item.day===today(),own=fold(item.createdBy)===fold(me()),assigned=fold(item.owner)===fold(me());return {...copy(item),deadline:item.deadline||'',date:item.day,incoming:!!item.targetLineId,canGrade:current&&manager,canEdit:current&&(manager||own),canTrack:current&&(manager||own||assigned),canRenew:!current&&(manager||own||assigned),canAdopt:current&&!!item.targetLineId&&manages(line(item.targetLineId))&&!item.adopted};}
  function board(date=today()){date=day(date);return {day:date,date,today:today(),timezone:'Asia/Tehran',viewer:{...D.identity,admin:admin()},teams,lines:state.lines.map(value=>({...copy(value),authors:value.authors||[],canManage:manages(value),canSubmit:true,canWrite:writes(value)})),items:state.items.filter(value=>value.day===date).map(itemView),posts:[...state.posts].reverse().sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,60).map(postView),canManageLines:admin(),sandbox:true};}
  function saveLine(body){
    const id=text(body,'id',100),old=id?line(id):null;
    if(id&&!old)fail('Line not found.',404);
    checkVersion(body,old);
    if(!admin()&&(!old||!manages(old)))fail('Only an admin or this line’s supervisor can change its rules.',403,'ACCESS_DENIED');
    const result={...(old||{}),name:body.name===undefined&&old?old.name:text(body,'name',80,true),rules:body.rules===undefined&&old?old.rules:text(body,'rules',4000),jql:body.jql===undefined&&old?old.jql:text(body,'jql',8000)};
    for(const key of ['teams','supervisors','authors']){
      if(!admin()&&body[key]!==undefined&&JSON.stringify(body[key])!==JSON.stringify(old[key]||[]))fail('Only an admin can change line teams, supervisors or authors.',403,'ACCESS_DENIED');
      const values=body[key]===undefined?(old?.[key]||[]):body[key];
      if(!Array.isArray(values)||!values.every(v=>typeof v==='string'&&v.trim()))fail(`${key} must be a list of names.`);
      if(key!=='teams'&&(values.length>50||values.some(value=>value.trim().length>100)))fail('Choose at most 50 supervisor usernames of at most 100 characters.');
      result[key]=[...new Set(values.map(v=>key!=='teams'?v.trim().toLowerCase():v.trim()))].sort();
    }
    if(!result.teams.length||result.teams.some(value=>!teams.includes(value)))fail('Choose teams from the workspace.');
    if(state.lines.some(other=>other.id!==id&&other.teams.some(value=>result.teams.includes(value))))fail('A team can belong to only one line.');
    if(state.lines.some(other=>other.id!==id&&fold(other.name)===fold(result.name)))fail('Use a different line name.');
    Object.assign(result,{id:old?.id||'sandbox-line-'+state.counter++,version:(old?.version||0)+1,createdAt:old?.createdAt||stamp(),updatedAt:stamp()});if(old)Object.assign(old,result);else state.lines.push(result);return {...board(),savedId:result.id};
  }
  function saveItem(body){
    const id=text(body,'id',100),old=id?state.items.find(value=>value.id===id):null;
    if(id&&!old)fail('Focus item not found.',404);
    checkVersion(body,old);
    const action=body.action||'save';
    if(action==='renew'||action==='adopt'){
      if(!old)fail('Choose an item first.');
      const target=action==='adopt'?line(old.targetLineId):line(old.lineId);
      if(action==='adopt'&&!manages(target)||action==='renew'&&!itemView(old).canRenew)fail('Only the owner, author or appropriate line supervisor can do this.',403,'ACCESS_DENIED');
      if(action==='adopt'&&(!itemView(old).canAdopt))fail('This request is no longer available.',409);
      if(action==='renew'&&old.day===today())fail('This item already belongs to today.');
      if(action==='renew'&&state.items.some(value=>value.day===today()&&value.renewedFrom===old.id))fail('This priority was already renewed for today.',409,'TRENDING_CONFLICT');
      const grade=action==='adopt'?(body.grade??'C'):(manages(target)?old.grade:'C');if(!['A','B','C'].includes(grade))fail('Choose grade A, B or C.');
      const whyToday=action==='renew'?text({whyToday:body.whyToday===undefined?old.whyToday:body.whyToday},'whyToday',2000,true):old.whyToday;
      if(action==='renew'&&body.deadline!==undefined&&body.deadline!==(old.deadline||'')&&!manages(target)&&fold(old.createdBy)!==fold(me()))fail('Only the author or this line’s supervisor can change the deadline.',403,'ACCESS_DENIED');
      const due=action==='renew'&&body.deadline!==undefined?deadline(body.deadline):(old.deadline||'');
      const result={...copy(old),id:'sandbox-trend-'+state.counter++,day:today(),deadline:due,lineId:target.id,grade,whyToday,team:target.teams.includes(old.team)?old.team:'',status:'todo',createdBy:me(),createdAt:stamp(),updatedAt:stamp(),adopted:false,version:1};
      if(action==='adopt'){Object.assign(old,{adopted:true,version:old.version+1,updatedAt:stamp()});Object.assign(result,{team:target.teams.includes(old.team)?old.team:'',targetLineId:'',sourceItemId:old.id});}else result.renewedFrom=old.id;
      state.items.push(result);return {...board(),savedId:result.id};
    }
    if(!['save','status'].includes(action))fail('Unknown focus action.');
    const source=line(body.lineId??old?.lineId);if(!source)fail('Choose a line.');
    const manager=manages(source),own=old&&fold(old.createdBy)===fold(me());
    if(old&&(!itemView(old).canTrack||source.id!==old.lineId))fail('You cannot change this focus item.',403,'ACCESS_DENIED');
    if(old&&!manager&&(!own||action==='status')&&Object.keys(body).some(key=>!['id','version','action','status'].includes(key)&&body[key]!==old[key]))fail('This action can change progress only.',403,'ACCESS_DENIED');
    if(day(body.day||body.date||old?.day)!==today())fail('Past priorities are history. Renew explicitly for today.');
    const result={...(old||{}),lineId:source.id,day:old?.day||today(),deadline:body.deadline===undefined?(old?.deadline||''):deadline(body.deadline)};
    for(const [key,max] of [['title',180],['whyToday',2000],['owner',100],['issueKey',50],['team',120],['targetLineId',40]])result[key]=body[key]===undefined?(old?.[key]||''):text(body,key,max,['title','whyToday'].includes(key));
    if(!result.title)fail('title is required.');
    if(!result.whyToday)fail('Explain why this matters today.');
    result.owner=fold(result.owner);result.issueKey=result.issueKey.toUpperCase();
    if(result.issueKey&&!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(result.issueKey))fail('Enter a Jira issue key such as DEV-101.');
    if(result.team&&!source.teams.includes(result.team)&&(!old||result.team!==old.team))fail('Choose a team from this line.');
    if(result.targetLineId&&(!line(result.targetLineId)||result.targetLineId===source.id))fail('Choose another line for a request.');
    if(old?.adopted&&result.targetLineId!==old.targetLineId)fail('An adopted request keeps its receiving line.');
    const grade=body.grade??old?.grade??'C';if(!['A','B','C'].includes(grade))fail('Choose grade A, B or C.');
    if(!manager&&grade!==(old?.grade||'C'))fail('Only this line’s supervisor can grade its work.',403,'ACCESS_DENIED');
    const status=body.status??old?.status??'todo';if(!['todo','doing','blocked','done'].includes(status))fail('Choose a valid status.');
    Object.assign(result,{grade,status,version:(old?.version||0)+1,updatedAt:stamp()});
    if(old)Object.assign(old,result);else {Object.assign(result,{id:'sandbox-trend-'+state.counter++,createdBy:me(),createdAt:stamp()});state.items.push(result);}
    return {...board(),savedId:result.id};
  }
  function savePost(body){
    const id=text(body,'id',100),old=id?state.posts.find(value=>value.id===id):null;
    if(id&&!old)fail('Post not found.',404);
    checkVersion(body,old);
    const action=body.action||'save';if(!['save','delete'].includes(action))fail('Unknown post action.');
    const source=line(old?old.lineId:body.lineId);if(!source)fail('Choose an existing line.');
    if(old&&body.lineId!==undefined&&body.lineId!==old.lineId)fail('A post cannot be moved to another line.');
    if(old?!postView(old).canEdit:!writes(source))fail(old?'Only its author or this line’s supervisor can change this post.':'Only this line’s authors and supervisors can write What’s new.',403,'ACCESS_DENIED');
    if(old&&action==='delete'){state.posts=state.posts.filter(value=>value.id!==old.id);return {...board(),savedId:old.id};}
    if(!old&&action!=='save')fail('Choose a post first.');
    const picked=body.teams===undefined?(old?.teams||[]):body.teams;
    if(!Array.isArray(picked)||!picked.every(v=>typeof v==='string'))fail('Teams must be a list of team names.');
    const chosen=[...new Set(picked.map(v=>v.trim()))].sort();
    if(chosen.some(v=>!source.teams.includes(v)&&!(old?.teams||[]).includes(v)))fail('Choose teams in this line, or none for the whole line.');
    const result={...(old||{}),lineId:source.id,teams:chosen,title:body.title===undefined&&old?old.title:text(body,'title',180,true),body:body.body===undefined&&old?old.body:text(body,'body',4000),version:(old?.version||0)+1,updatedAt:stamp()};
    if(old)Object.assign(old,result);else{Object.assign(result,{id:'sandbox-post-'+state.counter++,createdBy:me(),authorName:D.identity.displayName||me(),createdAt:stamp()});state.posts.push(result);}
    return {...board(),savedId:result.id};
  }
  D.use(({method,path,body,url})=>{
    if(!/^\/api\/trending(?:\/|$)/.test(path))return null;
    try{
      const access=D.currentAccess?.();
      if(access&&(!access.permissions.includes('view')||!access.permissions.includes('screen:trending')))fail('Your access does not include Trending.',403,'ACCESS_DENIED');
      if(method==='GET'&&path==='/api/trending')return D.json(board(url.searchParams.get('day')||url.searchParams.get('date')));
      // JQL typing suggestions: the built-in field list, and values from the fictional stories.
      if(method==='GET'&&path==='/api/trending/jql/autocomplete')fail('Jira fields are not read in the sandbox.',404,'API_NOT_FOUND');
      if(method==='GET'&&path==='/api/trending/jql/suggestions'){
        const column={status:'Status',priority:'Priority',assignee:'Assignee ID',reporter:'Assignee ID',key:'Issue Key',issuekey:'Issue Key'}[(url.searchParams.get('field')||'').toLowerCase()];
        const typed=(url.searchParams.get('value')||'').toLowerCase();
        const results=[...new Set(D.sample.stories.map(value=>value[column]).filter(Boolean))].filter(value=>String(value).toLowerCase().startsWith(typed)).slice(0,15).map(value=>({value:String(value),label:String(value)}));
        return D.json({results});
      }
      if(method!=='POST')fail('Trending route not found.',404,'API_NOT_FOUND');
      if(!body||typeof body!=='object'||Array.isArray(body))fail('Expected a JSON object.');
      if(path==='/api/trending/lines')return D.json(saveLine(body));
      if(path==='/api/trending/items')return D.json(saveItem(body));
      if(path==='/api/trending/posts')return D.json(savePost(body));
      if(path==='/api/trending/jql'){
        const selected=body.scope==='all'?{teams:D.sample.stories.map(value=>value.Team)}:line(text(body,'lineId',100,true));if(!selected)fail('Choose a line.');const jql=text(body,'jql',8000,true);
        const startAt=body.startAt??0;if(!Number.isInteger(startAt)||startAt<0||startAt>10000)fail('Choose a valid result offset.');
        const rows=D.sample.stories.filter(value=>selected.teams.includes(value.Team)).slice(0,7).map(value=>({key:value['Issue Key'],summary:value.Summary,status:value.Status,priority:value.Priority||'Medium',assignee:value.Assignee||'',assigneeUsername:value['Assignee ID']||'',deadline:'',url:'/story/'+encodeURIComponent(value['Issue Key'])+'?sandbox=1'}));
        return D.json({issues:rows.slice(startAt,startAt+50),total:rows.length,startAt,maxResults:50,hasMore:startAt+50<rows.length,jql,effectiveJql:jql,fetchedAt:stamp(),sandbox:true,message:'Fictional sandbox results only. JQL is not executed against Jira in the sandbox.'});
      }
      fail('Trending route not found.',404,'API_NOT_FOUND');
    }catch(error){return D.json({error:error.message,code:error.code||'TRENDING_INVALID'},error.status||400);}
  });
})();
