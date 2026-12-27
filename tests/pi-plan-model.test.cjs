const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const M = require('../app/web/pi-plan-model.js');

const appSrc = fs.readFileSync(path.join(__dirname, '../app/web/app.js'), 'utf8');
const start = appSrc.indexOf('function compareChangeRanks(a,b){');
assert.ok(start >= 0, 'compareChangeRanks not found in app.js');
let depth = 0, end = -1;
for (let i = appSrc.indexOf('{', start); i < appSrc.length; i++) {
  if (appSrc[i] === '{') depth++;
  else if (appSrc[i] === '}' && --depth === 0) { end = i + 1; break; }
}
const compareRanks = vm.runInNewContext(`(${appSrc.slice(start, end)})`);

// groupsByRank
{
  const stories = [3, null, 1, 0, 2].map((r, i) => ({'Issue Key': `S-${i}`, Change: r == null ? '' : `C${r}`, 'Change BacklogRank': r}));
  const g = M.groupsByRank(stories, compareRanks);
  assert.deepEqual(g.map(x => x.rank), [1, 2, 3, 0, null]);
  assert.equal(g[4].change, '');
  const k = M.groupsByRank([{'Issue Key': 'A-10', Change: 'X'}, {'Issue Key': 'A-9', Change: 'X'}], compareRanks);
  assert.deepEqual(k[0].stories.map(s => s['Issue Key']), ['A-9', 'A-10']);
}
// summary
{
  const hours = r => r.h;
  const filled = [{h: 10}, {h: null}], picked = [{h: 20}, {h: 30}, {h: null}];
  assert.deepEqual(M.summary({capacity: 100, filled, picked, hours}),
    {capacity: 100, filledHours: 10, filledUnknown: 1, pickedHours: 50, pickedUnknown: 1, planned: 60, remaining: 40, over: false,
      filledPct: 10, pickedPct: 50, plannedPct: 60});
  const o = M.summary({capacity: 50, filled, picked, hours});
  assert.equal(o.remaining, -10); assert.equal(o.over, true);
  assert.equal(o.filledPct, 20); assert.equal(o.pickedPct, 100); assert.equal(o.plannedPct, 120);
  const u = M.summary({capacity: null, filled, picked, hours});
  assert.equal(u.remaining, null); assert.equal(u.over, null);
  assert.equal(u.filledPct, null); assert.equal(u.pickedPct, null); assert.equal(u.plannedPct, null);
  const z = M.summary({capacity: 0, filled, picked, hours});
  assert.equal(z.filledPct, null); assert.equal(z.pickedPct, null); assert.equal(z.plannedPct, null);
}
// The overload threshold uses actual hours, including values that round to 110%.
{
  const tone = (planned, capacity = 260) => M.capacityTone(M.summary({capacity, filled: [planned], picked: [], hours: h => h}));
  assert.equal(tone(0, null), 'missing');
  assert.equal(tone(1, 0), 'missing');
  assert.equal(tone(260), 'near');
  assert.equal(tone(260.1), 'warning');
  assert.equal(tone(272), 'warning');
  assert.equal(tone(286), 'warning');
  assert.equal(tone(286.1), 'over');
}
// customers
{
  const rows = [{'Change Customer': 'ORG; Bank A', h: 5}, {'Change Customer': 'ORG', h: 3}, {'Change Customer': '', h: 1}, {'Change Customer': 'ORG; ORG', h: 1}];
  const c = M.customers(rows, [rows[0]], r => r.h);
  const by = Object.fromEntries(c.map(x => [x.customer, x]));
  assert.equal(by.ORG.all.stories, 3);
  assert.equal(by['Bank A'].all.stories, 1);
  assert.equal(by['No customer'].all.stories, 1);
  assert.equal(by.ORG.picked.hours, 5);
  assert.equal(c[0].customer === 'ORG' || c[0].customer === 'Bank A', true);
}
// ticks
{
  assert.equal(M.tickKey('Ali', 'T1', 'B2'), 'sp-pi-plan:ali:T1:B2');
  const store = {m: {}, getItem(k) { return k in this.m ? this.m[k] : null; }, setItem(k, v) { this.m[k] = v; }};
  assert.equal(M.readTicks(store, 'x').size, 0);
  store.setItem('x', '{bad'); assert.equal(M.readTicks(store, 'x').size, 0);
  store.setItem('x', '{"a":1}'); assert.equal(M.readTicks(store, 'x').size, 0);
  M.writeTicks(store, 'x', new Set(['b', 'a']));
  assert.equal(store.m.x, '["a","b"]');
  assert.deepEqual([...M.readTicks(store, 'x')], ['a', 'b']);
  assert.deepEqual([...M.pruneTicks(new Set(['A', 'B', 'Z']), ['A', 'B'])].sort(), ['A', 'B']);
}
// manual Changes
{
  assert.equal(M.manualKey('Ali', 'Framework', '2605'), 'sp-pi-plan-changes:ali:Framework:2605');
  assert.equal(M.parseChangeInput('  chg-12345  '), 'CHG-12345');
  assert.equal(M.parseChangeInput('https://jira.example.com/browse/chg-901?focused=1#top'), 'CHG-901');
  assert.equal(M.parseChangeInput('https://jira.example.com/browse/PIP_2-42/details'), 'PIP_2-42');
  assert.equal(M.parseChangeInput('not a key'), '');
  assert.equal(M.parseChangeInput('CHG-۱۲۳'), '');
  assert.equal(M.parseChangeInput(''), '');
  const store = {m: {}, getItem(k) { return k in this.m ? this.m[k] : null; }, setItem(k, v) { this.m[k] = v; }};
  assert.deepEqual(M.readManualChanges(store, 'm'), []);
  store.setItem('m', '{bad'); assert.deepEqual(M.readManualChanges(store, 'm'), []);
  store.setItem('m', '["chg-2", "bad", "CHG-2", "chg-1"]');
  assert.deepEqual(M.readManualChanges(store, 'm'), ['CHG-2', 'CHG-1']);
  M.writeManualChanges(store, 'm', ['CHG-2', 'CHG-1', 'CHG-2']);
  assert.equal(store.m.m, '["CHG-1","CHG-2"]');
}
// changeProgress
{
  const hours = r => r.h;
  const isCancelled = r => r.cancelled === true;
  const rows = [
    {'Issue Key': 'S-1', Basket: '2603', h: 12},
    {'Issue Key': 'S-2', Basket: '', h: 40},
    {'Issue Key': 'S-3', Basket: '', h: 48},
    {'Issue Key': 'S-4', Basket: '', h: null},
    {'Issue Key': 'S-5', Basket: '', h: 20, cancelled: true}
  ];
  const partial = M.changeProgress(rows, new Set(['S-1', 'S-2']), hours, isCancelled);
  assert.equal(partial.basketed, 12);
  assert.equal(partial.selected, 40); // S-1 is already basketed, never double-counted
  assert.equal(partial.covered, 52);
  assert.equal(partial.left, 48);
  assert.equal(partial.total, 100);
  assert.equal(partial.unknown, 1);
  assert.equal(partial.basketedPct, 12);
  assert.equal(partial.selectedPct, 40);
  assert.equal(partial.coveredPct, 52);

  const allIn = M.changeProgress(rows, new Set(['S-2', 'S-3']), hours, isCancelled);
  assert.equal(allIn.left, 0);
  assert.equal(allIn.covered, 100);
  assert.equal(allIn.coveredPct, 100);

  const empty = M.changeProgress([{'Issue Key': 'X-1', h: null}], new Set(), hours, isCancelled);
  assert.equal(empty.total, 0);
  assert.equal(empty.coveredPct, null);
  assert.equal(empty.basketedPct, 0);
  assert.equal(empty.selectedPct, 0);
  assert.equal(empty.unknown, 1);

  const none = M.changeProgress([], new Set(), hours, isCancelled);
  assert.equal(none.total, 0);
  assert.equal(none.unknown, 0);
  assert.equal(none.coveredPct, null);
}
