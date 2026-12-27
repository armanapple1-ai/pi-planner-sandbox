const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../app/web/cto-approval.js'), 'utf8');
const ready = { key: 'DEV-1', status: 'ready', reason: 'Requested scope', issue: { change: 'CHG-1' } };
const context = vm.createContext({ window: {}, team: 'Framework', basket: '2603', document: { activeElement: null } });
vm.runInContext(source, context);
const { approvalStatus, mount, parseKeys } = context.window.PIPlannerCtoApproval;
const extract = (text, existing) => JSON.parse(JSON.stringify(parseKeys(text, existing)));
assert.deepEqual(extract('Please check (https://jira.example/browse/dev-123), [DEV-456] و DEV-789DEV-900.'),
  { keys: ['DEV-123', 'DEV-456', 'DEV-789', 'DEV-900'], invalid: [], duplicates: [] });
assert.deepEqual(extract('beforedev-123afterDEV-456'),
  { keys: ['DEV-123', 'DEV-456'], invalid: [], duplicates: [] });
assert.deepEqual(extract('DEV–۱۲۳DEV‑٤٥٦'),
  { keys: ['DEV-123', 'DEV-456'], invalid: [], duplicates: [] });
assert.deepEqual(extract('DEV-1dev-1 / DEV-2DEV-2', ['dev-2']),
  { keys: ['DEV-1'], invalid: [], duplicates: ['DEV-1', 'DEV-2'] });
assert.deepEqual(extract('DEMO-101DEMO-102; CHG-99 ABC_1-23'),
  { keys: ['DEMO-101', 'DEMO-102', 'CHG-99', 'ABC_1-23'], invalid: [], duplicates: [] });
assert.deepEqual(extract('An ordinary message without a complete DEV- key.'),
  { keys: [], invalid: [], duplicates: [] });
// Capacity difference: before the change (the basket now) and after the requested entries/exits.
{
  const { summarize, email } = context.window.PIPlannerCtoApproval;
  const story = (key, direction, devTime) => ({ key, direction, status: 'ready', reason: 'r', issue: { devTime, change: 'CHG-1', summary: key } });
  const totals = summarize([story('DEV-10', 'in', 100), story('DEV-11', 'out', 20)], { currentDevTime: 376, tsr: 560 });
  assert.equal(totals.beforeDifference, -184);assert.equal(Math.round(totals.beforePercent), -33);
  assert.equal(totals.difference, -104);assert.equal(Math.round(totals.percent), -19);
  const { text, html } = email([story('DEV-10', 'in', 100), story('DEV-11', 'out', 20)], totals);
  assert.match(text, /اختلاف نفر ساعت ورود\/خروج با ظرفیت\r\nقبل از تغییرات: Under 184h \(33%\)\r\nبعد از تغییرات: Under 104h \(19%\)/);
  assert.match(html, /قبل از تغییرات:&nbsp; <b>.*Under 184h \(33%\)/);
  assert.match(html, /بعد از تغییرات:&nbsp; <b>.*Under 104h \(19%\)/);
  // Entered (ورود) hours are green and exited (خروج) hours red, label and value; the other lines stay black.
  assert.match(html, /color:#15803D;[^>]*>مجموع زمان وارد شده:&nbsp; <b><span[^>]*color:#15803D;[^>]*>‎100h‎/);
  assert.match(html, /color:#B42318;[^>]*>مجموع زمان خارج شده:&nbsp; <b><span[^>]*color:#B42318;[^>]*>‎20h‎/);
  assert.match(html, /color:#000000;[^>]*>بعد از تغییرات:/);
  // The request sentence follows the rows: one way or both, one story or several.
  const { requestText } = context.window.PIPlannerCtoApproval;
  const dir = (...ways) => ways.map((direction, i) => ({ key: 'DEV-' + i, direction }));
  assert.equal(requestText(dir('in')), 'لطفا در خصوص تایید ورود به سبد استوری زیر اعلام نظر بفرمایید.');
  assert.equal(requestText(dir('in', 'in')), 'لطفا در خصوص تایید ورود به سبد استوری‌های زیر اعلام نظر بفرمایید.');
  assert.equal(requestText(dir('out')), 'لطفا در خصوص تایید خروج از سبد استوری زیر اعلام نظر بفرمایید.');
  assert.equal(requestText(dir('out', 'out', 'out')), 'لطفا در خصوص تایید خروج از سبد استوری‌های زیر اعلام نظر بفرمایید.');
  assert.equal(requestText(dir('in', 'out')), 'لطفا در خصوص تایید ورود / خروج از سبد استوری‌های زیر اعلام نظر بفرمایید.', 'both ways: the general sentence, plural');
  assert.equal(requestText([]), 'لطفا در خصوص تایید ورود / خروج از سبد استوری زیر اعلام نظر بفرمایید.', 'no stories yet');
  assert.match(text, /\r\nلطفا در خصوص تایید ورود \/ خروج از سبد استوری‌های زیر/, 'the copied email uses it too');
  // Widths keep the pasted email inside the page: the story table 745 px with set column widths,
  // the summary box 340 px like the preview, never the whole message width.
  assert.doesNotMatch(html, /width="100%"|width:100%/);
  assert.match(html, /<table [^>]*dir="ltr" width="745" style="[^"]*width:559pt;table-layout:fixed;/);
  assert.equal((html.match(/<th width="\d+" style="[^"]*width:\d+pt;/g) || []).length, 9);
  assert.match(html, /<table [^>]*dir="rtl" width="340" style="[^"]*width:255pt;/);
  assert.doesNotMatch(text, /در صورت وجود اختلاف/);
  const unknown = summarize([story('DEV-10', 'in', 8)], { currentDevTime: 40, tsr: null });
  assert.equal(unknown.beforeDifference, null);assert.equal(unknown.difference, null);
}
const draft = { id: 'one', title: 'First request', status: 'draft', revision: 1, rows: [ready] };
assert.equal(approvalStatus(draft).label, 'Waiting for CTO');
for (const rows of [[], [{ ...ready, status: 'error' }], [{ ...ready, status: 'loading' }], [{ ...ready, issue: null }]]) {
  assert.equal(approvalStatus({ ...draft, rows }).label, 'Not completed');
}
for (const reason of ['', ' ', undefined]) {
  const row = { ...ready, reason };
  assert.equal(context.window.PIPlannerCtoApproval.readiness([row]).ok, true, 'Reason is optional for copying');
  assert.equal(approvalStatus({ ...draft, rows: [row] }).label, 'Waiting for CTO');
}
for (const rows of [[], [{ ...ready, reason: '', status: 'loading' }], [{ ...ready, reason: '', status: 'error' }]]) {
  assert.equal(context.window.PIPlannerCtoApproval.readiness(rows).ok, false, 'Empty/loading/failed rows still block copying');
}
assert.equal(approvalStatus({ ...draft, id: '' }).label, 'Not completed');
for (const status of ['approved', 'applying', 'partial', 'applied']) {
  assert.equal(approvalStatus({ ...draft, status }).label, 'Approved');
  assert.equal(approvalStatus({ ...draft, status, dirty: true }).label, 'Not completed');
}
const handlers = {};
const host = { dataset: {}, isConnected: true, innerHTML: '', addEventListener(name, fn) { handlers[name] = fn; }, querySelector() { return null; } };
mount(host);
assert.match(host.innerHTML, /aria-label="CTO approval drafts"/);
assert.match(host.innerHTML, /data-draft-search/);
assert.match(host.innerHTML, /Not completed/);
assert.doesNotMatch(host.innerHTML, /data-draft-list/);
// Exercise actual sidebar events and private scope re-mounts with server list replies.
context.window.PIPlannerSandbox = true;
context.jiraInfo = { username: 'alice' };
context.api = async () => ({ drafts: [draft, { ...draft, id: 'two', title: '<Approved request>', status: 'approved' }] });
host.contains = () => true;
let confirmResult = true, confirmations = 0;
context.confirm = () => { confirmations++; return confirmResult; };
const click = (act, id) => handlers.click({ target: { closest: () => ({ dataset: { act, id } }) } });
(async () => {
  mount(host);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(host.innerHTML, /Waiting for CTO/);
  assert.match(host.innerHTML, /&lt;Approved request&gt;/);
  click('open-draft', 'one');
  assert.match(host.innerHTML, /value="First request"/);
  handlers.input({ target: { matches: selector => selector.includes('[data-draft-title]'), hasAttribute: name => name === 'data-draft-title', value: 'Edited', dataset: {} } });
  confirmResult = false;
  click('open-draft', 'two');
  assert.equal(confirmations, 1);
  confirmResult = true;
  click('open-draft', 'two');
  assert.match(host.innerHTML, /value="&lt;Approved request&gt;"/);
  assert.doesNotMatch(host.innerHTML, /Unsaved changes/);
  handlers.input({ target: { matches: selector => selector === '[data-draft-search]', value: 'no-match' } });
  mount(host);
  assert.match(host.innerHTML, /No matching drafts/);
  click('new-draft');
  assert.match(host.innerHTML, /Not saved yet/);
  assert.match(host.innerHTML, /data-draft-search[^>]*value=""/);
  context.jiraInfo = { username: 'bob' };
  const reads = [];
  context.api = async (path, body) => {
    if (path.endsWith('/issues')) { reads.push(body); return { issues: body.keys.map(key => ({ key, summary: key })) }; }
    return { drafts: [] };
  };
  mount(host);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(host.innerHTML, /First request|Approved request/);
  const cto = context.window.PIPlannerCtoApproval;
  assert.equal(cto.addIssueFromContext('DEV-101', 'in', 'Framework', '2603'), true, 'entry action queues matching story');
  assert.equal(cto.addIssueFromContext('DEV-102', 'out', 'Framework', '2603'), true, 'exit action queues matching story');
  assert.equal(cto.addIssueFromContext('DEV-101', 'out', 'Framework', '2603'), false, 'duplicate does not replace existing direction');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(reads.map(read => read.keys))), [['DEV-101'], ['DEV-102']]);
  assert.equal(reads[0].team, 'Framework');
  assert.match(host.innerHTML, /DEV-101/); assert.match(host.innerHTML, /DEV-102/);
  assert.throws(() => cto.addIssueFromContext('DEV-103', 'in', 'Other', '2603'), /scope changed/);
  const disconnectedContext = vm.createContext({ window: {}, team: 'Framework', basket: '2603', document: { activeElement: null } });
  vm.runInContext(source, disconnectedContext);
  const disconnectedHost = { dataset: {}, isConnected: true, innerHTML: '', addEventListener() {}, querySelector() { return null; } };
  disconnectedContext.window.PIPlannerCtoApproval.mount(disconnectedHost);
  assert.throws(() => disconnectedContext.window.PIPlannerCtoApproval.addIssueFromContext('DEV-103', 'in', 'Framework', '2603'), /Connect to Jira/);
  const app = fs.readFileSync(require('node:path').join(__dirname, '../app/web/app.js'), 'utf8');
  assert.match(app, /PIPlannerAddStoryToCtoApproval=async/);
  assert.match(app, /navViews\(\)\.includes\('CTO Approval'\)/);
  assert.match(app, /if\(module\?\.lazy\)await module\.load\(\)/);
  assert.match(app, /view='CTO Approval';restoreView='';render\(\)/);
  assert.match(app, /addIssueFromContext\(issueKey,direction,requestedTeam,requestedBasket\)/);
  assert.match(app, /workspaceEpoch!==requestedEpoch/);
  assert.match(app, /planningCtoTarget/);
  assert.match(app, /tr\.story-row\[data-key\]/);
  assert.match(app, /story\['Issue Type'\].*!==['"]story['"]/);
  assert.match(app, /storyTeam!==team/);
  assert.match(app, /storyBasket\(story\)===basket/);
  for (const file of ['issue-preview.js', 'field-history.js']) {
    const source = fs.readFileSync(require('node:path').join(__dirname, '../app/web', file), 'utf8');
    assert.match(source, /PIPlannerAddStoryToCtoApproval/);
    assert.match(source, /lang = 'fa'|\.lang='fa'/);
    assert.match(source, /dir = 'rtl'|\.dir='rtl'/);
  }
  // Resolve a delayed request after switching to a draft containing the same key.
  const raceContext = vm.createContext({ window: { PIPlannerSandbox: true, PIPlannerDialog: { ask: async () => true } }, team: 'Framework', basket: '2603', document: { activeElement: null } });
  vm.runInContext(source, raceContext);
  const raceHandlers = {};
  const raceHost = { dataset: {}, isConnected: true, innerHTML: '', addEventListener(name, fn) { raceHandlers[name] = fn; }, querySelector() { return null; } };
  raceHost.contains = () => true;
  let finishRead;
  const waitingDraft = { id: 'a', title: 'A', status: 'draft', revision: 1, rows: [] };
  const replacementDraft = { id: 'b', title: 'B', status: 'draft', revision: 1, rows: [{ key: 'DEV-303', direction: 'out', reason: '', status: 'error', issue: null, error: 'keep this row' }] };
  raceContext.api = async (path, body) => {
    if (path.endsWith('/issues')) return new Promise(resolve => { finishRead = () => resolve({ issues: [{ key: 'DEV-303', summary: 'late result' }] }); });
    return { drafts: [waitingDraft, replacementDraft] };
  };
  raceContext.window.PIPlannerCtoApproval.mount(raceHost);
  await new Promise(resolve => setImmediate(resolve));
  const raceClick = (act, id) => raceHandlers.click({ target: { closest: () => ({ dataset: { act, id } }) } });
  raceClick('open-draft', 'a');
  raceContext.window.PIPlannerCtoApproval.addIssueFromContext('DEV-303', 'in', 'Framework', '2603');
  await new Promise(resolve => setImmediate(resolve));
  raceClick('open-draft', 'b');
  await new Promise(resolve => setImmediate(resolve));
  finishRead();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(raceHost.innerHTML, /keep this row/, 'late response must not mutate same-key row in switched draft');
  assert.match(raceHost.innerHTML, /keep this row/, 'replacement draft error state remains intact');
  const historyMenu = fs.readFileSync(require('node:path').join(__dirname, '../app/web/field-history.js'), 'utf8');
  assert.match(historyMenu, /ArrowDown.*ArrowUp.*Home.*End/);
  assert.match(historyMenu, /Escape.*closeMenu\(true\)/);
  console.log('CTO approval: entry/exit enqueue, duplicate preservation, private scope, connection and both context-menu bridges passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
