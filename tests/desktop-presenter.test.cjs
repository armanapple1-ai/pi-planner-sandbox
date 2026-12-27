// PI Planner Desktop pop-out and presenter windows: zoom, which windows follow live edits, display
// names and the "updated" text. Runs desktop/electron/main/presenter.js.
const assert=require('node:assert/strict'),path=require('node:path');
const p=require(path.join(__dirname,'../desktop/electron/main/presenter.js'));

assert.equal(p.zoomFactor(150),1.5);
assert.equal(p.zoomFactor(400),2.5,'at most 250%');
assert.equal(p.zoomFactor(50),1,'at least 100%');
assert.equal(p.zoomFactor('x'),1.5,'the default 150%');
assert.equal(p.stepZoom(1.5,1),1.6);
assert.equal(p.stepZoom(1.5,-1),1.4);
assert.equal(p.stepZoom(2.5,1),2.5);
assert.equal(p.stepZoom(1,-1),1);
assert.equal(p.percent(1.6),'160%');

const views=[{id:1,following:false},{id:2,following:true},{id:3,following:true}];
assert.deepEqual(p.followTargets(views,1),[2,3],'every other window that follows');
assert.deepEqual(p.followTargets(views,2),[3],'never the window that saved');
assert.deepEqual(p.followTargets(views,99),[2,3],'a write from a story window counts too');
assert.deepEqual(p.followTargets([],1),[]);

assert.equal(p.displayLabel({id:7,label:'Room TV',size:{width:3840,height:2160}},1),'Display 2 · Room TV (3840 × 2160)');
assert.equal(p.displayLabel({id:7,label:'',size:{width:1920,height:1080}},0),'Display 1 (1920 × 1080)');
assert.equal(p.shortDisplay({id:7,label:'Room TV',size:{width:3840,height:2160}},1),'Room TV');
assert.equal(p.shortDisplay({id:7,label:'',size:{width:1920,height:1080}},0),'Display 1');

// Only requests that save planning data make following windows reload (phase 2-7 review): the planner's
// own status checks, basket lists and performance samples are POSTs too, and must not.
for(const [method,route] of [['POST','/api/stage'],['POST','/api/field-edit'],['POST','/api/story'],['POST','/api/pending/discard'],
  ['POST','/api/jira/apply-stage'],['POST','/api/jira/apply-fields'],['POST','/api/jira/refresh'],['POST','/api/jira/import'],['POST','/api/import'],
  ['POST','/api/jira/cto-approval/apply'],['POST','/api/resource-config'],['PUT','/api/story']])
 assert.equal(p.savesData(method,route),true,`${method} ${route} saves`);
for(const [method,route] of [['POST','/api/jira/status'],['POST','/api/jira/baskets'],['POST','/api/perf/samples'],['POST','/api/jira/preview'],
  ['POST','/api/view-settings'],['POST','/api/export.xlsx'],['GET','/api/stage'],['POST','/api/stage/extra'],['POST','/api/jira/cto-approval/drafts'],['POST','']])
 assert.equal(p.savesData(method,route),false,`${method} ${route} does not save planning data`);

// Ctrl+= / Ctrl+- in an ordinary window: page zoom between 50% and 300%, in 10% steps.
assert.equal(p.stepPageZoom(1,1),1.1);
assert.equal(p.stepPageZoom(1,-1),0.9);
assert.equal(p.stepPageZoom(3,1),3);
assert.equal(p.stepPageZoom(0.5,-1),0.5);

const now=Date.parse('2026-11-25T10:00:00Z');
assert.equal(p.updatedText(0,now),'not updated yet');
assert.equal(p.updatedText(now-3000,now),'updated just now');
assert.equal(p.updatedText(now-8000,now),'updated 8 s ago');
assert.equal(p.updatedText(now-180000,now),'updated 3 min ago');
assert.equal(p.updatedText(now-3*3600000,now),'updated 3 h ago');
console.log('desktop-presenter: ok');
