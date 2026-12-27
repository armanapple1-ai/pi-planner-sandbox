const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const config = {basket:'2603', enabled:true, devWorkDays:56, testWorkDays:57,
  stageDays:[8,10,10,10,9,9,null,null], testStageDays:[0,10,10,10,9,9,9,0],
  resourceKeys:{Testing:'RES-1', Development:'RES-2'}};
const snapshot = (resourceKey,basketHours) => ({resourceKey, tsrCapacity:basketHours,
  people:[{id:'person', name:'Person', basketHours, plannable:1, skill:[]}], warnings:[]});
const context = vm.createContext({console, team:'Testing', basket:'2603', technology:'java', jiraInfo:null,
  data:{resources:{'2603':{config, teams:{Testing:snapshot('RES-1',570), Development:snapshot('RES-2',560)}}}, capacities:[]},
  workloadFields:(team) => ({time:team==='Testing'?'Test Time':'Dev Time'}),
  stages:() => Array.from({length:8}, (_,i)=>`2603-0${i+1}`),
  settingsHead:()=>'', settingsGroup:(_title,_description,html)=>html,
  esc:String, fmt:String, jiraLink:String});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../app/web/resources.js'),'utf8'),context);
const run = code => vm.runInContext(code, context);

assert.equal(run('resourceWorkDays()'),57);
assert.equal(run('personBudget("person","2603-01")'),0);
assert.equal(run('personBudget("person","2603-07")'),90);
assert.equal(run('personBudget("person","2603-08")'),0);
assert.equal(run('stages().reduce((sum,stage)=>sum+personBudget("person",stage),0)'),570);
assert.match(run('resourceNotice()'),/57 \/ 57 days/);
assert.match(run('resourceSettings()'),/Daily TSR budget[\s\S]*<td>10h<\/td>/);

context.team='Development';
assert.equal(run('resourceWorkDays()'),56);
assert.equal(run('personBudget("person","2603-01")'),80);
assert.equal(run('personBudget("person","2603-07")'),null);
let html = run('resourceSettings()');
assert.match(html,/data-resource-days="0"[^>]*value="8"/);
assert.match(html,/data-resource-test-days="0"[^>]*value="0"/);
assert.match(html,/data-resource-test-days="6"[^>]*value="9"/);

// A workspace cached before the new fields were introduced still uses the corrected defaults.
delete config.testStageDays;
delete config.testWorkDays;
context.team='Testing';
assert.equal(run('personBudget("person","2603-01")'),0);
assert.equal(run('personBudget("person","2603-07")'),90);
context.team='Development';
html=run('resourceSettings()');
assert.match(html,/data-resource-test-days="6"[^>]*value="9"/);
assert.match(html,/id="resource-test-total-days"[^>]*value="57"/);
console.log('Resource capacity: team totals, people budgets, settings and legacy defaults passed.');
