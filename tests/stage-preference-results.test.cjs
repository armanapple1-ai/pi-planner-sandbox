const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const engine = require('../app/web/stage-plan-engine.js');
const plannerInput = require('../app/web/stage-plan-input.js');

const priority = (id, normalized, stagesAhead, applicable = true) => ({ id, normalized, stagesAhead, applicable });
const storyScore = (...rows) => ({ score: { rows } });
const sample = {
  profile: engine.profile({ criteria: { P01: { weight: 0 } } }),
  stories: [
    storyScore({ id: 'P01', applicable: true, raw: [{ key: 'A', gap: 1 }, { key: 'B', gap: 0 }] },
      priority('P02', 0.9, 3), priority('P03', 1, 2), priority('P04', 1, 3), priority('P05', 1, 3)),
    storyScore(priority('P02', 0.5, 2), priority('P03', 0.5, 2), priority('P04', 1, 2), priority('P05', 0.5, 0)),
    storyScore(priority('P02', 0.1, 2), priority('P05', 0.3, 1, false)),
    { status: 'No Valid Stage' }
  ],
  capacity: [{ load: 10, capacity: 10 }, { load: 11, capacity: 10 }, { load: 0.5, capacity: 0 }]
};
const stats = engine.preferenceResults(sample);
assert.deepEqual(stats.rows.map(({ met, unmet, percent }) => [met, unmet, percent]), [
  [1, 1, 50], [2, 1, 67], [0, 1, 0], [0, 0, null], [1, 0, 100], [1, 2, 33]
]);
assert.equal(stats.average, 50);
assert.equal(engine.preferenceResults({ ...sample, stories: [], capacity: [] }).average, null);
for (const [gapScores, expected] of [
  [{ same: 2, one: 2, more: 0 }, 100],
  [{ same: 1, one: 1, more: 1 }, null]
]) {
  const result = engine.preferenceResults({ ...sample, profile: engine.profile({ gapScores }) });
  assert.equal(result.rows[0].percent, expected, 'configured gap scores define the preferred gap');
}

const stages = ['2603-01', '2603-02', '2603-03', '2603-04'];
const story = (key, hours, rank) => ({
  'Issue Key': key, Status: 'Open', 'Analysis Level': 'No Need', 'Dev Time': 10, 'Test Time': hours, 'Change BacklogRank': rank
});
const input = {
  stories: [story('A', 1, 3), story('B', 10, 2), story('C', 20, 1)],
  dependencies: [], stageList: stages,
  ranges: { dev: { first: stages[0], last: stages[2] }, test: { first: stages[1], last: stages[3] } },
  profile: { criteria: Object.fromEntries(engine.CRITERIA.map(({ id }) => [id, { enabled: false, weight: 0 }])) },
  pool: (_, activity) => activity === 'dev' ? 'Team' : null,
  capacity: () => 10
};
const baseline = engine.plan(input);
const recommendation = engine.recommendWeights(input);
assert.ok(recommendation.weights, 'an alternative improves on the zero-weight starting plan');
const criteria = Object.fromEntries(Object.entries(recommendation.weights).map(([id, weight]) => [id, { weight, enabled: weight > 0 }]));
const candidate = engine.plan({ ...input, profile: { criteria } });
assert.deepEqual(candidate.stories.filter(s => s.status === 'Suggested').map(s => s.key),
  baseline.stories.filter(s => s.status === 'Suggested').map(s => s.key));
assert.ok(engine.preferenceResults(candidate).rate > engine.preferenceResults(baseline).rate);
assert.deepEqual(engine.recommendWeights(input, () => true), { weights: null, tested: 1 });
assert.deepEqual(engine.recommendWeights({ ...input, profile: { criteria } }).weights, null, 'a maximum keeps the current weights');

const payload = structuredClone(plannerInput.workerData(input));
assert.equal(payload.pools.A.dev, 'Team');
assert.equal(payload.capacities[JSON.stringify(['Team', 'dev', stages[0]])], 10);
assert.equal('pool' in payload.input, false);
const responses = [];
const worker = vm.createContext({
  importScripts() {},
  PIPlannerStagePlan: engine,
  performance: { now: () => 0 },
  postMessage: result => responses.push(result)
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/web/stage-snapshot-worker.js'), 'utf8'), worker);
worker.onmessage({ data: { ...structuredClone(payload), recommend: true } });
assert.deepEqual(responses.pop(), recommendation, 'the worker recommends using the live planner input');
worker.onmessage({ data: structuredClone(payload) });
assert.deepEqual(Object.keys(responses.pop().stages), ['A', 'B', 'C'], 'the worker still produces snapshot stages');

const bug = {'Issue Key': 'DEV-2', 'Issue Type': 'Bug', Summary: 'Fix totals',
  Status: 'Closed', 'Dev Stage': '2603-03', 'Dev Time': 8};
const planner = vm.createContext({document: {addEventListener() {}}, data: {dependencies: [bug]}});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/web/stage-plan-settings.js'), 'utf8'), planner);
assert.deepEqual(JSON.parse(JSON.stringify(planner.stagePlanDependencies())), [{'Issue Key': 'DEV-2', Basket: ''}]);
assert.equal(planner.data.dependencies[0]['Dev Stage'], '2603-03', 'the dependency row still has its Jira stage');
console.log('Preference results and weight recommendation tests passed.');
