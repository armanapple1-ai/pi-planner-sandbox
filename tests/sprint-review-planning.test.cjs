const assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs');
const c = vm.createContext({window:{},localStorage:{getItem:()=>null}});
vm.runInContext(fs.readFileSync('app/web/sprint-view.js','utf8'),c);
const {sprintComparison:compare,futureStages} = c.window.PIPlannerSprint;
const story=(key,stage,h,status='Open')=>({'Issue Key':key,'Dev Stage':stage,'Dev Time':h,Status:status});
const rows=[story('P-1','2603-02',10),story('P-2','2603-02',''),story('P-3','2603-03',8),story('P-4','2603-02',5,'Cancelled')];
let result=compare(rows,'2603-02',null);
assert.equal(result.planned,10);assert.equal(result.missing,1);assert.equal(result.actual,null);
const payload={issues:{'S-1':{parent:'P-1'},'P-1':{statusCategory:'done'},'C-1':{parent:'C-2'},'C-2':{parent:'C-1'}},worklogs:[{issue:'P-1',hours:2},{issue:'S-1',hours:3},{issue:'P-3',hours:4},{issue:'C-1',hours:1}]};
result=compare(rows,'2603-02',payload);
assert.equal(result.actual,5);assert.equal(result.otherHours,5);assert.equal(result.done,1);assert.equal(result.rows.length,2);
assert.equal(result.rows[1].actual,0);
const schedule=[{stage:'a',gregorianStart:'2026-11-01',gregorianEnd:'2026-11-10'},{stage:'b',gregorianStart:'2026-11-11',gregorianEnd:'2026-11-20'},{stage:'c',gregorianStart:'2026-11-21',gregorianEnd:'2026-11-30'}];
assert.equal(JSON.stringify(futureStages(['a','b','c','d'],schedule,'2026-11-17')),JSON.stringify(['c']));
assert.equal(JSON.stringify(futureStages(['a','b'],schedule,'2026-12-01')),'[]');
console.log('Sprint comparison: missing actuals, missing estimates, subtask rollup, off-plan work, cyclic parents, completion, future-only dates passed.');
const app = fs.readFileSync('app/web/app.js','utf8');
const renderSource = app.slice(app.indexOf('async function renderSprint(host)'),app.indexOf('\nfunction ',app.indexOf('async function renderSprint(host)')+1));
async function checkScope() {
 let mounted, saved = 0, permission = true;
 const privateRow={'Issue Key':'P-1',Team:'Framework',Basket:'2603','Dev Stage':'2603-03','Local Dev Stage':true};
 const sharedRow={...privateRow,'Dev Stage':'2603-02','Local Dev Stage':false};
 const fixture=vm.createContext({window:{PIPlannerSprint:{mount:(host,scope)=>{mounted=scope}},PIPlannerAccess:{can:()=>permission}},
 team:'Framework',basket:'2603',stages:()=>['2603-02','2603-03'],workspaceAccount:'a',location:{search:''},isSandboxMode:()=>false,data:{stories:[privateRow],dependencies:[]},
 api:async()=>({account:'a',stories:[sharedRow],dependencies:[]}),hasTeam:(s,t)=>s.Team===t,storyBasket:s=>s.Basket,key:s=>s['Issue Key'],saveDevelopmentStage:async()=>{saved++},activeSuggestions:null});
 vm.runInContext(renderSource,fixture);
 await fixture.renderSprint({isConnected:true});
 assert.equal(mounted.stories[0]['Dev Stage'],'2603-02');assert.equal(mounted.planningStories[0]['Dev Stage'],'2603-03');
 permission=false;await mounted.onPlan('P-1','2603-03');assert.equal(saved,0);assert.equal(mounted.canPlan(),false);
 permission=true;await mounted.onPlan('P-1','2603-03');assert.equal(saved,1);
 fixture.workspaceAccount='b';await mounted.onPlan('P-1','2603-03');assert.equal(saved,1);
 console.log('Sprint scope: shared review/private planning separation, edit permission and account-switch guard passed.');
}
checkScope().catch(error=>{console.error(error);process.exitCode=1});
