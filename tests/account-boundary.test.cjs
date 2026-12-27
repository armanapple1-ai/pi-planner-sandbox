// Execute the actual browser boundary functions without booting the full page/DOM.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const app=fs.readFileSync(path.join(__dirname,'../app/web/app.js'),'utf8');
const jira=fs.readFileSync(path.join(__dirname,'../app/web/jira.js'),'utf8');
const slice=(source,start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));
const source=slice(app,'function clearPrivateWorkspace(){','\nconst stages=')+
 slice(app,'async function api(','// Status messages')+
 app.match(/^async function refresh\(.*\).*$/m)[0]+
 slice(jira,'function syncJiraConnection(result){','\nfunction jiraRefreshMessage');
function fixture(){
 const events=[],handlers={};
 const c=vm.createContext({window:{PIPlannerConfig:{sandboxOnly:false},addEventListener:(name,fn)=>{handlers[name]=fn}},location:{search:'',reload:()=>events.push('reload'),assign:url=>events.push(url)},fetch:async()=>{throw Error('No response configured')}});
 vm.runInContext(`let data={stories:[{'Issue Key':'P-1',Summary:'A private data',Revision:1}],capacities:[]},selected='P-1',change='C-1',team='Framework';
 const ORG_CFG=()=>window.PIPlannerConfig||{sandboxOnly:true},TEAM_PREFIX=()=>ORG_CFG().teamPrefix!=null?ORG_CFG().teamPrefix:'team-',isSandboxMode=()=>ORG_CFG().sandboxOnly!==false||/[?&](sandbox|demo)=1/.test(location.search);
 let workspaceEpoch=0,workspaceAccount='a',dependencyCache={},dependencyData={},batchResults=[{}];
 let jiraInfo={username:'a'},jiraPreview={},jiraDraft={},domCleared=0,renders=0;
 const $=selector=>({replaceChildren(){domCleared++},close(){},set innerHTML(value){},set value(value){}});
 const availableTeams=()=>['Framework'],teamStories=()=>data.stories,key=s=>s['Issue Key'],esc=String,renderBasketOptions=()=>{},render=()=>{renders++};
 globalThis.snapshot=()=>JSON.parse(JSON.stringify({data,epoch:workspaceEpoch,account:workspaceAccount,domCleared,renders}));`,c);
 vm.runInContext(source,c);vm.runInContext('window.PIPlannerJira={syncConnection:syncJiraConnection}',c);
 return {c,events,handlers};
}
const reply=(body,status=200)=>({ok:status<400,status,json:async()=>body});
(async()=>{
 let {c,events}=fixture();
 let complete;c.fetch=()=>new Promise(resolve=>{complete=resolve});
 const late=c.api('/api/data');
 c.clearPrivateWorkspace();vm.runInContext("data={stories:[{'Issue Key':'B-1',Summary:'B private data'}],capacities:[]};workspaceAccount='b'",c);
 complete(reply({account:'a',stories:[{Summary:'A private data'}]}));
 await assert.rejects(late,/account changed/);assert.equal(c.snapshot().data.stories[0].Summary,'B private data');

 ({c,events}=fixture());c.fetch=async()=>reply({account:'b',stories:[{Summary:'B data'}]});
 await assert.rejects(c.refresh(),/Workspace account changed/);assert.equal(c.snapshot().data.stories.length,0);assert(events.includes('reload'));

 ({c,events}=fixture());c.fetch=async()=>reply({stories:[{Summary:'Old shared-server data'}]});
 await assert.rejects(c.refresh(),/Restart the PI Planner server/);assert.equal(c.snapshot().data.stories.length,0);assert(!events.includes('reload'),'An old server must fail closed without an endless reload loop');

 ({c,events}=fixture());c.fetch=async()=>reply({connected:true,username:'b'});
 await c.api('/api/jira/connect',{username:'b',password:'fixture'});
 assert.equal(c.snapshot().data.stories.length,0);assert(c.snapshot().domCleared>0);assert(events.includes('reload'));

 ({c,events}=fixture());c.fetch=async()=>reply({connected:false});
 await c.api('/api/jira/disconnect',{});assert.equal(c.snapshot().data.stories.length,0);assert(events.includes('/login.html'));

 ({c,events}=fixture());c.fetch=async()=>reply({code:'JIRA_AUTH_REQUIRED',error:'Sign in'},401);
 await assert.rejects(c.api('/api/data'),/Sign in/);assert.equal(c.snapshot().data.stories.length,0);assert(events.includes('/login.html'));

 ({c,events}=fixture());c.syncJiraConnection({connected:true,username:'b'});
 assert.equal(c.snapshot().data.stories.length,0);assert(events.includes('reload'));

 ({c,events}=fixture());c.location.search='?sandbox=1';c.fetch=async()=>reply({stories:[{'Issue Key':'DEMO-1'}],capacities:[]});
 await c.refresh();assert.equal(c.snapshot().data.stories[0]['Issue Key'],'DEMO-1');assert.equal(events.length,0);

 ({c,events}=fixture());vm.runInContext("jiraInfo={username:'Groß'};workspaceAccount='groß'",c);
 c.fetch=async()=>reply({account:'Groß',stories:[{'Issue Key':'P-1'}],capacities:[]});await c.refresh();
 assert.equal(c.snapshot().data.stories.length,1);assert.equal(events.length,0);

 let page=fixture();page.handlers.storage({key:'pi-planner-auth-change'});
 assert.equal(page.c.snapshot().data.stories.length,0);assert(page.events.includes('reload'));
 page=fixture();page.handlers.pagehide();assert.equal(page.c.snapshot().data.stories.length,0);
 page.handlers.pageshow({persisted:true});assert(page.events.includes('reload'));

 const signals=[];
 const entry=vm.createContext({window:{PIPlannerConfig:{sandboxOnly:false},location:{replace:()=>{}}},document:{currentScript:{dataset:{}}},
  localStorage:{getItem:()=>null,setItem:(key,value)=>signals.push(key)},fetch:async()=>reply({connected:false})});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../app/web/login-session.js'),'utf8'),entry);
 assert.equal(await entry.window.PIPlannerLoginReady,true);
 await entry.window.PIPlannerEntry.destination();await entry.window.PIPlannerEntry.destination();
 assert.deepEqual(signals,['pi-planner-auth-change'],'A fresh sign-in announces once, without storing identity or draft values');
 entry.localStorage.getItem=()=> 'Framework';
 assert.equal(await entry.window.PIPlannerEntry.destination(),'choose-team.html','saved workspaces still pass through team selection and its refresh gate');
 console.log('PASS: late responses/account switches/expiry, cross-tab auth signal, cleared navigation snapshots, old-server guard, sandbox and Unicode identity tags');
})().catch(error=>{console.error(error);process.exitCode=1});
