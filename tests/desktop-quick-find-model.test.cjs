// PI Planner Desktop quick find: an issue key found in copied text, the Jira link, and moving through the
// results with the arrow keys. Runs app/web/desktop/quick-find-model.js.
const assert=require('node:assert/strict'),path=require('node:path');
const m=require(path.join(__dirname,'../app/web/desktop/quick-find-model.js'));

assert.equal(m.issueKeyIn('Is DEMO-102 still on track for 2603-02?'),'DEMO-102');
assert.equal(m.issueKeyIn('see https://jira.example.com/browse/PAY-77'),'PAY-77');
assert.equal(m.issueKeyIn('2603-02 only'),'','a sprint name is not a key');
assert.equal(m.issueKeyIn('demo-102'),'','keys are upper case');
assert.equal(m.issueKeyIn(''),'');
assert.equal(m.issueKeyIn(null),'');
assert.equal(m.jiraLink('DEMO-102'),'https://jira.example.com/browse/DEMO-102');
assert.equal(m.move(0,1,3),1);
assert.equal(m.move(2,1,3),0,'wraps to the first');
assert.equal(m.move(0,-1,3),2,'wraps to the last');
assert.equal(m.move(0,1,0),-1,'nothing to select');
console.log('desktop-quick-find-model: ok');
