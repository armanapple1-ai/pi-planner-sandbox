const assert = require('node:assert/strict');
const H = require('../app/web/story-hierarchy.js');
const story = (key, fields = {}) => ({'Issue Key': key, ...fields});
const graph = H.graph([
  story('ROOT', {Predecessor: 'A B', Successor: 'NEXT'}),
  story('A', {Predecessor: 'C'}), story('B', {Predecessor: 'C D'}),
  story('C', {Predecessor: 'ROOT'}), story('D'), story('NEXT', {Successor: 'LAST'}), story('LAST'),
]);
const rows = H.dependencyTree(graph, 'ROOT');
const before = rows.filter(r => r.kind === 'predecessor');
assert.equal(before.filter(r => r.key === 'C').length, 1);
assert.equal(before.find(r => r.key === 'C').level, 2);
assert.equal(before.find(r => r.key === 'C').parent, 'A');
assert.ok(!rows.some(r => r.key === 'ROOT'));
assert.equal(rows.find(r => r.key === 'LAST').level, 2);
const deep = H.graph(Array.from({length: 12000}, (_, i) => story('D' + i, {Predecessor: i ? 'D' + (i - 1) : ''})));
const chain = H.dependencyTree(deep, 'D11999');
assert.equal(chain.length, 11999);
assert.equal(chain.at(-1).level, 11999);
const root = story('DEV-1', {Predecessor: 'DEV-2', Successor: 'DEV-3'});
const bugFields = {'Issue Type': 'Bug', Status: 'In Progress', 'Business Service': 'CorePortal',
  'Dev Time': 0, 'Dev Stage': '2603-03'};
const hierarchy = H.create({records: [root, story('DEV-2', {...bugFields, Summary: 'Fix posting & settlement'}),
  story('DEV-3', {...bugFields, Summary: 'Fix totals'})]});
for (const [direction, key, summary] of [
  ['predecessor', 'DEV-2', 'Fix posting &amp; settlement'],
  ['successor', 'DEV-3', 'Fix totals']
]) {
  const html = hierarchy.branch('DEV-1', direction);
  assert.ok(html.includes(key));
  assert.ok(html.includes(summary));
  assert.match(html, /data-col="status"[^>]*>.*In Progress/);
  assert.match(html, /data-col="dev-time">0</);
  assert.match(html, /data-col="dev-stage"[^>]*>.*2603-03/);
  assert.match(html, /data-col="business-service"[^>]*>CorePortal/);
  assert.doesNotMatch(html, /Details unavailable|Unknown/);
}
console.log('PASS: shared outline traversal, shortest paths, directional cycles and deep chains');
