// Basket balance treemap: colours and layout (app/web/basket-balance.js). Run: node tests/basket-balance.test.cjs
const assert = require('assert');
const bb = require('../app/web/basket-balance.js');

const t = (capacityHours, devTimeHours, storyCount = 1) => ({ team: 'X', capacityHours, devTimeHours, storyCount });
assert.strictEqual(bb.tone(t(100, 0, 0)).key, 'empty', 'no basket stories is grey');
assert.strictEqual(bb.tone(t(null, 50)).key, 'unknown', 'unknown capacity is not judged');
assert.strictEqual(bb.tone(t(0, 10)).key, 'over3', 'stories with no capacity are over');
assert.strictEqual(bb.tone(t(100, 100)).key, 'under1', 'exactly balanced is green');
assert.strictEqual(bb.tone(t(100, 85)).key, 'under2');
assert.strictEqual(bb.tone(t(100, 40)).key, 'under3');
assert.strictEqual(bb.tone(t(100, 105)).key, 'over1');
assert.strictEqual(bb.tone(t(100, 125)).key, 'over2');
assert.strictEqual(bb.tone(t(100, 200)).key, 'over3');
for (const [key, tone] of Object.entries(bb.TONES)) {
  const want = key.startsWith('under') ? ['#30cc5a', '#2f9e4f', '#35764e'] : key.startsWith('over') ? ['#8b444e', '#bf4045', '#d2464b'] : ['#414554'];
  assert.ok(want.includes(tone.color), `${key} uses only the reference colours`);
}
assert.strictEqual(bb.weight(t(100, 250)), 250, 'a team over capacity is drawn at its Dev Time');

const items = [6, 6, 4, 3, 2, 2, 1].map(value => ({ value }));
const rects = bb.squarify(items, 600, 400);
assert.strictEqual(rects.length, items.length);
const area = rects.reduce((a, r) => a + r.w * r.h, 0);
assert.ok(Math.abs(area - 240000) < 1e-6, 'tiles fill the box exactly');
for (const r of rects) {
  assert.ok(r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.w <= 600 + 1e-6 && r.y + r.h <= 400 + 1e-6, 'tiles stay inside');
  assert.ok(Math.abs(r.w * r.h - r.item.value / 24 * 240000) < 1e-6, 'tile area follows its value');
}
assert.deepStrictEqual(bb.squarify([{ value: 0 }], 100, 100), []);
const teams = ['A', 'B', 'C'].map(team => ({ team }));
assert.deepStrictEqual(bb.groupTeams(teams, [{ name: 'Line 1', teams: ['B', 'A'] }]).map(g => [g.name, g.teams.map(t => t.team)]),
  [['Line 1', ['A', 'B']], ['Other teams', ['C']]], 'each line gets its own box; teams in no line share one');
assert.deepStrictEqual(bb.groupTeams(teams, []).map(g => g.name), ['All dev teams']);
console.log('basket balance tests passed');
