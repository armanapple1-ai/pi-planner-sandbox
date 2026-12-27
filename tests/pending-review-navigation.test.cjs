const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const c=vm.createContext({console});
vm.runInContext(`
let data={stories:[]},team='Framework',basket='2603',query='no match',change='hidden',group='Change',selected='',planningTeams=[],frameworkSkillFilter='dotnet',storyIndicatorFilter='delayed',workspaceEpoch=0;
const key=s=>s['Issue Key'],hasTeam=(s,t)=>s.Team===t,storyBasket=s=>s.Basket,esc=s=>String(s??''),jiraLink=s=>s;
const columnFilters=new Map([['Priority',new Set(['High'])]]),collapsed=new Set(['CHG-1']);
let renders=0,frames=[],timers=new Map(),timerId=0,focusLog=[],columnLog=[],messages=[];
const search={value:'no match'};
const makeRow=k=>{
 const classes=new Set(),cellClasses=new Set(),attrs=new Map();
 return {dataset:{key:k},cells:[{dataset:{extraCol:'Priority'},classList:{add:n=>cellClasses.add(n),remove:n=>cellClasses.delete(n)}}],
   classList:{add:n=>classes.add(n),remove:n=>classes.delete(n)},getAttribute:n=>attrs.get(n)??null,setAttribute:(n,v)=>attrs.set(n,v),removeAttribute:n=>attrs.delete(n),
   focus:()=>focusLog.push(k),scrollIntoView:()=>{},closest:()=>null,classes,cellClasses};
};
const rows=[makeRow('P-1'),makeRow('P-2')];
const document={querySelector:()=>search,querySelectorAll:()=>rows};
const window={PIPlannerHierarchyColumns:{revealField:field=>{columnLog.push(field);return field;}},PIPlannerMotion:{light:()=>true},matchMedia:()=>({matches:false})};
const requestAnimationFrame=fn=>frames.push(fn),setTimeout=fn=>{timers.set(++timerId,fn);return timerId;},clearTimeout=id=>timers.delete(id);
const render=()=>renders++,renderBasketOptions=()=>{},availableTeams=()=>['Framework'],message=text=>messages.push(text),getComputedStyle=()=>({position:'static'});
const filteredPlanningStories=()=>data.stories.filter(s=>s.Basket===basket&&!query&&change===null&&frameworkSkillFilter==='all'&&storyIndicatorFilter==='all'&&!columnFilters.size);
const api=()=>{throw Error('Navigation must never request or publish Jira/draft data');};
const flush=()=>{while(frames.length)frames.shift()();};
globalThis.probe=()=>({selected,basket,query,change,frameworkSkillFilter,storyIndicatorFilter,filterCount:columnFilters.size,collapsed:[...collapsed],renders,focusLog:[...focusLog],columnLog:[...columnLog]});
`,c);
vm.runInContext(fs.readFileSync(path.join(__dirname,'../app/web/stage-sync.js'),'utf8'),c);
const stories=[
 {'Issue Key':'P-1',Team:'Framework',Basket:'2604',Source:'Jira',Change:'CHG-1',Priority:'Medium','Jira Values':{Priority:'Low'}},
 {'Issue Key':'P-2',Team:'Framework',Basket:'2604',Source:'Jira',Change:'CHG-2',Priority:'High','Jira Values':{Priority:'Low'}}
];
c.fixture=JSON.stringify(stories);
vm.runInContext('data.stories=JSON.parse(fixture);jumpToPendingChange("P-1","Priority");flush()',c);
let state=JSON.parse(JSON.stringify(c.probe()));
assert.equal(state.selected,'P-1');assert.equal(state.basket,'2604');assert.equal(state.query,'');assert.equal(state.change,null);
assert.equal(state.frameworkSkillFilter,'all');assert.equal(state.storyIndicatorFilter,'all');assert.equal(state.filterCount,0);
assert(!state.collapsed.includes('CHG-1'));assert.deepEqual(state.focusLog,['P-1']);assert.deepEqual(state.columnLog,['Priority']);
assert.equal(vm.runInContext('rows[0].cellClasses.has("pending-jump-field")',c),true);
assert.equal(vm.runInContext('JSON.stringify(data.stories)',c),JSON.stringify(stories),'Navigation preserves pending values and original baselines');
vm.runInContext('focusLog=[];jumpToPendingChange("P-1","Priority");jumpToPendingChange("P-2","Priority");flush()',c);
assert.deepEqual(JSON.parse(JSON.stringify(c.probe().focusLog)),['P-2'],'Only the latest fast navigation focuses a row');
vm.runInContext('focusLog=[];jumpToPendingChange("P-1","Priority");workspaceEpoch++;flush()',c);
assert.deepEqual(JSON.parse(JSON.stringify(c.probe().focusLog)),[],'Queued navigation cannot focus another account workspace');
const before=c.probe().renders;
vm.runInContext('data.stories=[];jumpToPendingChange("P-1","Priority");flush()',c);
assert.equal(c.probe().renders,before,'A stale pending link cannot retrieve another account draft');
console.log('PASS: pending navigation clears hiding filters, opens groups, switches baskets, reveals fields, preserves private baselines and guards rapid/account-switched navigation');
