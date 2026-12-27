/* Poll sandbox adapter. All polls, ballots and organizer settings live in sandbox browser storage. */
(() => {
  const D=window.PIPlannerDemo;
  if(!D)return;
  const copy=value=>JSON.parse(JSON.stringify(value));
  const sample={id:'sample-poll'.padEnd(24,'0'),owner:D.owner.username,manager:'sandbox-sample-organizer',
    title:'Which day works best for our planning session?',description:'Try voting, updating your ballot, and changing what viewers can see.',
    options:['Tuesday','Wednesday','Thursday'],showResults:false,showVoters:false,closed:false,
    created:'2026-10-09 09:00:00',votes:{'alex.morgan':{name:'Alex Morgan',choice:0},'sam.taylor':{name:'Sam Taylor',choice:1},'maya.patel':{name:'Maya Patel',choice:1}}};
  let state={counter:1,polls:[copy(sample)]};
  D.keep('polls',{save:()=>copy(state),load:saved=>{state=copy(saved);}});
  function header(options,key){
    if(options.headers?.get)return options.headers.get(key)||'';
    return Object.entries(options.headers||{}).find(([name])=>name.toLowerCase()===key.toLowerCase())?.[1]||'';
  }
  function text(body,key,max,required=false){
    const value=body[key]??'';
    if(typeof value!=='string'||value.trim().length>max)throw Error(`${key} must be text of at most ${max} characters.`);
    if(required&&!value.trim())throw Error(`${key} is required.`);
    return value.trim();
  }
  function flags(body){
    const result={};
    for(const key of ['showResults','showVoters','closed']){
      const value=body[key]??false;if(typeof value!=='boolean')throw Error(`${key} must be true or false.`);result[key]=value;
    }
    return result;
  }
  function payload(poll,voter,organizer){
    const result=Object.fromEntries(['id','title','description','options','showResults','showVoters','closed','created'].map(key=>[key,copy(poll[key])]));
    result.organizer=organizer;result.myVote=copy(poll.votes[voter]||null);
    if(organizer||poll.showResults){result.counts=poll.options.map((_,i)=>Object.values(poll.votes).filter(v=>v.choice===i).length);result.total=Object.keys(poll.votes).length;}
    if(organizer||poll.showVoters)result.voters=Object.values(poll.votes).map(v=>v.name);
    return result;
  }
  D.use(({method,path,body,options})=>{
    const match=/^\/api\/polls(?:\/([A-Za-z0-9_-]{24})(?:\/(vote|settings))?)?$/.exec(path);
    if(!match)return null;
    const [,id,action]=match, me=D.identity.username;
    const viewer=header(options,'X-Sandbox-Poll-Viewer')==='1';
    const voter=viewer?'preview:'+me:me;
    const access=D.currentAccess?.();
    const allowed=!access?.applied||access.permissions.includes('screen:polls');
    if(!allowed&&(!id||action==='settings'))return D.json({error:"Your access doesn't include Polls. Ask an admin.",code:'ACCESS_DENIED'},403);
    try{
      if(method==='POST'&&(!body||typeof body!=='object'||Array.isArray(body)))throw Error('Expected a JSON object.');
      if(!id){
        if(method==='GET')return D.json({polls:state.polls.filter(p=>p.owner===me).map(p=>({id:p.id,title:p.title,closed:p.closed,created:p.created}))});
        const title=text(body,'title',200,true),description=text(body,'description',2000);
        if(!Array.isArray(body.options)||body.options.length<2||body.options.length>30)throw Error('Add between 2 and 30 options.');
        const opts=body.options.map(option=>text({option},'option',200,true));
        if(new Set(opts.map(option=>option.toLowerCase())).size!==opts.length)throw Error('Options must be different.');
        const settings=flags(body),id=('sandbox-'+Date.now().toString(36)+'-'+state.counter++).padEnd(24,'0');
        const manager='sandbox-organizer-'+id;
        state.polls.unshift({id,owner:me,manager,title,description,options:opts,...settings,created:new Date().toISOString().slice(0,19).replace('T',' '),votes:{}});
        return D.json({id,manageToken:manager},201);
      }
      const poll=state.polls.find(p=>p.id===id);
      if(!poll)return D.json({error:'Poll not found in this sandbox.'},404);
      const organizer=allowed&&!viewer&&(poll.owner===me||header(options,'X-Poll-Manage')===poll.manager);
      if(method==='GET'&&!action)return D.json(payload(poll,voter,organizer));
      if(method==='POST'&&action==='settings'){
        if(!organizer)return D.json({error:'Only the organizer can change this poll.'},403);
        Object.assign(poll,flags(body));
      }else if(method==='POST'&&action==='vote'){
        if(poll.closed)return D.json({error:'Voting is closed.'},409);
        const name=text(body,'name',100,true),choice=body.choice;
        if(!Number.isInteger(choice)||choice<0||choice>=poll.options.length)throw Error('Choose one of the poll options.');
        poll.votes[voter]={name,choice};
      }else return D.json({error:'Poll route not found.'},404);
      return D.json(payload(poll,voter,organizer));
    }catch(error){return D.json({error:error.message},400);}
  });
})();
