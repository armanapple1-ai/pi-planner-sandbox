const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app/web/story-indicators.js', 'utf8');
const context = { window: { addEventListener() {} }, document: { addEventListener() {} }, team: 'Framework', basket: '2603', workspaceAccount: 'tester', workspaceEpoch: 1, esc: s => s, spIcon: () => '' };
vm.createContext(context);
vm.runInContext(`${source}
globalThis.scenario=matchesReopenBugScenario; globalThis.rcDone=matchesReopenRcBugsDone; globalThis.rcDoneEval=evaluateReopenRcBugsDone; globalThis.rcDoneRule=reopenRcBugsDoneRule; globalThis.filters=storyIndicatorFilters; globalThis.rule=reopenBugScenarioRule;
globalThis.matchIndicator=matchesStoryIndicator; globalThis.selectScenario=async(val='reopenBugExclusion')=>{let choose;globalThis.openStatusMenu=(t,f,c,l,onChoose)=>{choose=onChoose};openStoryStatusMenu({},false);await choose(val)};`, context);
const matches = context.scenario;
const rcDone = context.rcDone;

assert.equal(matches('Reopen', [{ severity: 'Critical', priority: 'Urgent' }]), false);
assert.equal(matches('Reopen', [{ severity: 'Blocker', priority: 'Urgent' }]), false);
assert.equal(matches('Reopen', [{ severity: 'Minor', priority: 'Urgent' }]), true);
assert.equal(matches('Reopen', [{ severity: 'Critical', priority: 'Normal' }]), true);
assert.equal(matches('Reopen', [{ severity: null, priority: 'Urgent' }]), false);
assert.equal(matches('Reopen', [{ severity: 'Critical', priority: null }]), false);
assert.equal(matches('Reopen', [{ severity: null, priority: 'Normal' }]), true);
assert.equal(matches('Open', [{ severity: 'Minor', priority: 'Urgent' }]), false);
assert.equal(matches('Reopened', [{ severity: 'Minor', priority: 'Urgent' }]), false);

assert.deepEqual(Array.from(context.filters, f => f[0]).filter(v => /predecessorsCleared|blockingPredecessors/.test(v)), []);
assert.equal(context.filters.find(f => f[0] === 'reopenBugExclusion')[1], 'Reopened · bug severity/priority exception');
assert.equal(context.filters.find(f => f[0] === 'reopenRcBugsDone')[1], 'Reopened · all RC bugs done (ready to test)');
assert.match(context.rule, /or known priority other than Urgent/i);
assert.match(context.rcDoneRule, /destructive/i);
assert.match(context.rcDoneRule, /relates to/i);
assert.match(context.rcDoneRule, /is blocked by/i);
assert.match(source, /i\+=200/);

// RC bugs done scenario unit matrix (both relates to and is blocked by)
const rel = ['relates to'];
const blk = ['is blocked by'];
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Blocker', priority: 'Normal', status: 'Ready to Test', relations: rel }]), true);
assert.equal(rcDone('reopen', [{ key: 'B-2', severity: 'Critical', priority: null, status: 'Closed', relations: ['Relates To'] }]), true);
assert.equal(rcDone('Reopen', [{ key: 'B-3', severity: 'Destructive', priority: 'Low', status: 'Rejected', relations: blk }]), true);
assert.equal(rcDone('Reopen', [{ key: 'B-4', severity: 'Minor', priority: 'Urgent', status: 'Cancelled', relations: rel }]), true);
assert.equal(rcDone('Reopen', [{ key: 'B-5', severity: null, priority: 'Urgent', status: 'Canceled', relations: blk }]), true);
assert.equal(rcDone('Reopen', [
  { key: 'B-1', severity: 'Critical', priority: 'High', status: 'Closed', relations: rel },
  { key: 'B-2', severity: 'Destructive', priority: 'Low', status: 'Ready to Test', relations: blk },
  { key: 'B-3', severity: 'Minor', priority: 'Normal', status: 'Open', relations: rel },
  { key: 'B-4', severity: 'Blocker', priority: 'Urgent', status: 'Open', relations: ['blocks'] },
]), true, 'counts relates to and is blocked by; ignores non-RC bugs and other link wordings like blocks');
assert.deepEqual(Array.from(context.rcDoneEval('Reopen', [
  { key: 'B-1', severity: 'Critical', priority: 'High', status: 'Closed', relations: rel },
  { key: 'B-2', severity: 'Blocker', priority: 'Low', status: 'Rejected', relations: blk },
])), ['B-1', 'B-2']);
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Critical', priority: 'High', status: 'Open', relations: rel }]), false);
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Destructive', priority: 'Low', status: 'In Progress', relations: blk }]), false);
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Minor', priority: 'Urgent', status: 'Resolved', relations: rel }]), false);
assert.equal(rcDone('Reopen', [
  { key: 'B-1', severity: 'Critical', priority: 'High', status: 'Closed', relations: rel },
  { key: 'B-2', severity: 'Blocker', priority: 'High', status: 'Open', relations: blk },
]), false, 'open is blocked by RC bug holds story back');
assert.equal(rcDone('Reopen', [
  { key: 'B-1', severity: 'Blocker', priority: 'High', status: 'Closed', relations: blk },
  { key: 'B-2', severity: 'Critical', priority: null, status: 'Open', relations: rel },
]), false, 'open relates to RC bug holds story back even when is blocked by bug is done');
assert.equal(rcDone('Reopen', []), false, 'zero RC bugs does not trigger alarm');
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Minor', priority: 'Normal', status: 'Open', relations: rel }]), false, 'only non-RC bugs does not trigger alarm');
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Blocker', priority: 'Urgent', status: 'Closed', relations: ['blocks'] }]), false, 'blocks link does not count');
assert.equal(rcDone('Open', [{ key: 'B-1', severity: 'Blocker', priority: 'Urgent', status: 'Closed', relations: rel }]), false);
assert.equal(rcDone('Reopened', [{ key: 'B-1', severity: 'Blocker', priority: 'Urgent', status: 'Closed', relations: blk }]), false);
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: null, priority: 'Normal', status: 'Open', relations: rel }]), false, 'unknown severity on open relates-to bug blocks false alarm');
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Major', priority: null, status: 'Open', relations: blk }]), false, 'unknown priority on open is-blocked-by bug blocks false alarm');
assert.equal(rcDone('Reopen', [
  { key: 'B-1', severity: 'Critical', priority: 'High', status: 'Closed', relations: rel },
  { key: 'B-2', severity: null, priority: 'Normal', status: 'Closed', relations: blk },
]), true, 'unknown severity on already-done bug cannot be an open RC bug');
assert.equal(rcDone('Reopen', [{ key: 'B-1', severity: 'Critical', priority: 'High', status: 'Closed', relations: rel }], ['B-999']), false, 'unverified link blocks false alarm');
context.key = s => s['Issue Key'];
const clearedCases = [
  { predecessorCount: 1, clearedCount: 1, predecessorsCleared: true, blockingPredecessors: false, stageConflict: false, conflicts: [] },
  { predecessorCount: 2, clearedCount: 2, predecessorsCleared: true, blockingPredecessors: false, stageConflict: false, conflicts: [] },
];
for (const [idx, state] of clearedCases.entries()) {
  const story = { 'Issue Key': `DEMO-C${idx}` };
  context.PIPlannerStoryHierarchy = { indicators: () => state };
  assert.equal(context.storyIndicatorBadges(story, { links: () => [] }), '', 'predecessorsCleared no longer renders a green check badge');
}
context.PIPlannerStoryHierarchy = { indicators: () => ({ predecessorCount: 2, clearedCount: 1, predecessorsCleared: false, blockingPredecessors: true, stageConflict: false, conflicts: [] }) };
const waitingBadge = context.storyIndicatorBadges({ 'Issue Key': 'DEMO-W1' }, { links: () => [] });
assert.match(waitingBadge, /is-waiting/);
assert.match(waitingBadge, /Predecessor stage is not set \(1 of 2 predecessors\)/);
context.PIPlannerStoryHierarchy = { indicators: () => ({ predecessorCount: 1, clearedCount: 1, predecessorsCleared: true, blockingPredecessors: false, stageConflict: true, conflicts: [{ message: 'Predecessor P-1 is in 2603-03, after this story’s 2603-02' }] }) };
const conflictBadge = context.storyIndicatorBadges({ 'Issue Key': 'DEMO-K1' }, { links: () => [] });
assert.doesNotMatch(conflictBadge, /is-cleared|Predecessor stage is set|predecessor stages are set/);
assert.match(conflictBadge, /stage-conflict/);
const H = require('../app/web/story-hierarchy.js');
const tableHtml = H.table({ label: 'Stories', body: '' });
assert.doesNotMatch(tableHtml, /All predecessor stages set|ready-predecessors-key/);
const sandbox = fs.readFileSync('app/web/demo.js', 'utf8');
assert.match(sandbox, /path==='\/api\/jira\/story-bugs'/);
assert.match(sandbox, /severity:'Minor',priority:'Urgent'/);
assert.match(sandbox, /severity:'Critical',priority:null/);

async function asyncTests() {
  const story = { 'Issue Key': 'DEMO-202' };
  context.planningScopeStories = () => [story];
  context.key = s => s['Issue Key'];
  context.render = () => context.matchIndicator(story);
  context.api = async (_path, body) => ({ stories: body.keys.map(key => ({ key, status: 'Reopen', bugs: [{ severity: 'Minor', priority: 'Urgent' }] })) });
  await context.selectScenario();
  assert.equal(context.matchIndicator(story), true, 'initial selection succeeds despite render during loading');
  context.selectedPlanningTeams = () => ['Framework', 'Payments'];
  await context.selectScenario();
  assert.equal(context.matchIndicator(story), true, 'selection with secondary team succeeds');
  context.selectedPlanningTeams = () => ['Framework', 'Payments', 'Mobile'];
  assert.equal(context.matchIndicator(story), true, 'secondary-team scope drift resets filter before row filtering');
  assert.match(context.storyIndicatorControls(), /All dependency states/, 'scope drift updates the visible trigger');
  assert.doesNotMatch(context.storyIndicatorControls(), /Reopened · bug severity/);
  context.selectedPlanningTeams = () => ['Framework'];
  await context.selectScenario();
  context.team = 'Payments';
  assert.equal(context.matchIndicator(story), true, 'primary-team switch does not leave stale scenario active');
  assert.match(context.storyIndicatorControls(), /All dependency states/);
  context.team = 'Framework';
  await context.selectScenario();
  context.basket = '2604';
  assert.equal(context.matchIndicator(story), true, 'basket switch does not leave stale scenario active');
  assert.match(context.storyIndicatorControls(), /All dependency states/);
  context.basket = '2603';
  await context.selectScenario();
  context.api = async () => { throw new Error('offline'); };
  await context.selectScenario();
  assert.equal(context.matchIndicator(story), true, 'failed refresh keeps previously successful result');

  let release;
  context.api = () => new Promise(resolve => { release = resolve; });
  const pending = context.selectScenario();
  context.workspaceEpoch++;
  release({ stories: [{ key: 'DEMO-202', status: 'Reopen', bugs: [{ severity: 'Minor', priority: 'Urgent' }] }] });
  await pending;
  assert.equal(context.matchIndicator(story), true, 'scope drift does not accept stale result or deadlock loading');
  assert.match(context.storyIndicatorControls(), /All dependency states/, 'scope drift leaves the visible filter and rows consistent');

  // RC bugs done scenario async + badge + scope drift
  const sDone = { 'Issue Key': 'DEMO-202' };
  const sOpen = { 'Issue Key': 'DEMO-203' };
  context.planningScopeStories = () => [sDone, sOpen];
  context.PIPlannerStoryHierarchy = { indicators: () => ({ predecessorCount: 0, clearedCount: 0, predecessorsCleared: false, blockingPredecessors: false, stageConflict: false, conflicts: [] }) };
  context.api = async (_path, body) => ({
    stories: body.keys.map(k => k === 'DEMO-202'
      ? { key: k, status: 'Reopen', bugs: [{ key: 'DEMO-902', severity: 'Minor', priority: 'Urgent', status: 'Ready to Test', relations: ['relates to'] }] }
      : { key: k, status: 'Reopen', bugs: [{ key: 'DEMO-903', severity: 'Critical', priority: null, status: 'Open', relations: ['relates to'] }] }),
  });
  await context.selectScenario('reopenRcBugsDone');
  assert.equal(context.matchIndicator(sDone), true, 'DEMO-202 matches reopenRcBugsDone');
  assert.equal(context.matchIndicator(sOpen), false, 'DEMO-203 does not match reopenRcBugsDone');
  const rcBadge = context.storyIndicatorBadges(sDone, { links: () => [] });
  assert.match(rcBadge, /reopen-rc-done/);
  assert.match(rcBadge, /DEMO-902/);
  assert.equal(context.storyIndicatorBadges(sOpen, { links: () => [] }), '');
  context.basket = '2604';
  assert.equal(context.storyIndicatorBadges(sDone, { links: () => [] }), '', 'scope drift clears RC-done badge');
  assert.match(context.storyIndicatorControls(), /All dependency states/);
  context.basket = '2603';
}
asyncTests().then(() => console.log('story bug scenario regression tests passed')).catch(error => { console.error(error); process.exitCode = 1; });
