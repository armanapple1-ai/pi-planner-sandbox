// The shared hierarchy's opt-in `pick` option: a checkbox on root story rows and group rows. Screens that do not
// pass it (every screen except PI Plan) render exactly as before. The framework draws the controls only.
const assert = require('node:assert/strict');
const H = require('../app/web/story-hierarchy.js');
const A = {'Issue Key': 'A', Summary: 'Story A', Predecessor: 'C'}, B = {'Issue Key': 'B', Summary: 'Story B'}, C = {'Issue Key': 'C', Summary: 'Story C'};
const count = (html, text) => html.split(text).length - 1;

// Output without pick is byte-identical to the output before the option existed (first model made in this file).
const plain = H.create({records: [B]}).rows([B]);
assert.equal(plain, '<tr class="story-row " data-hierarchy-key="B" data-hierarchy-model="1"><td data-col="relationship"><span class="hierarchy-relationship-controls"><span class="dependency-toggle-space" aria-hidden="true"></span></span></td><td data-col="issue-key"><span class="story-issue-identity" dir="ltr"><a class="issue-link" href="https://jira.example.com/browse/B" target="_blank" rel="noopener noreferrer">B</a></span></td><td data-col="summary" class="summary story-summary" dir="rtl" lang="fa"><small class="issue-type-tag" dir="ltr">Story</small><span dir="auto">Story B</span></td><td data-col="business-service" title="">—</td><td data-col="dev-time">—</td><td data-col="dev-stage"><span class="stage-readonly">—</span></td><td data-col="status"><span class="status-tag">Unknown</span></td><td data-col="description"></td></tr>');
assert.ok(!plain.includes('hierarchy-pick'));

// With pick: one checkbox per root row, first in the Relationship controls, escaped label, checked from isPicked.
const pick = {isPicked: k => k === 'A', label: k => 'Take ' + k + ' into the PI'};
const html = H.create({records: [A, B, C], pick}).rows([A, B]);
assert.equal(count(html, 'class="hierarchy-pick"'), 2);
assert.match(html, /<span class="hierarchy-relationship-controls"><input type="checkbox" class="hierarchy-pick" data-pick-key="A" aria-label="Take A into the PI" checked>/);
assert.match(html, /<input type="checkbox" class="hierarchy-pick" data-pick-key="B" aria-label="Take B into the PI">/);
assert.equal(count(html, ' checked'), 1);
const hostile = H.create({records: [B], pick: {isPicked: () => false, label: () => '"><b>'}}).rows([B]);
assert.ok(!hostile.includes('"><b>') && hostile.includes('&quot;&gt;&lt;b&gt;'));

// Linked (dependency) rows never get one by default.
const open = new Set();
const model = H.create({records: [A, B, C], pick, expanded: open});
open.add(model.path(['A']));
const expanded = model.rows([A]);
assert.ok(expanded.includes('data-hierarchy-key="C"'));
assert.equal(count(expanded, 'class="hierarchy-pick"'), 1);

// Opt-in includeLinked: linked rows get a checkbox too (subject to canPick), and revealable().pickLinked is true.
const openLinked = new Set();
const linkedPick = {isPicked: k => k === 'C', label: k => 'Take ' + k, includeLinked: true, canPick: (_id, rec) => !rec?.Basket};
const C2 = {'Issue Key': 'C', Summary: 'Story C'}, E = {'Issue Key': 'E', Summary: 'Story E', Basket: '2603'};
const A2 = {'Issue Key': 'A', Summary: 'Story A', Predecessor: 'C; E'};
const linkedModel = H.create({records: [A2, C2, E], pick: linkedPick, expanded: openLinked});
openLinked.add(linkedModel.path(['A']));
const expandedLinked = linkedModel.rows([A2]);
assert.equal(count(expandedLinked, 'class="hierarchy-pick"'), 2);
assert.ok(expandedLinked.includes('data-pick-key="A"') && expandedLinked.includes('data-pick-key="C"'));
assert.ok(!expandedLinked.includes('data-pick-key="E"'));

// Opt-in includeExternal: external-team context rows get a checkbox (subject to canPick), no double team- prefix.
const extPick = {isPicked: () => false, label: k => 'Take ' + k, includeExternal: true, canPick: (_id, rec) => !rec?.Basket};
const extHtml = H.create({records: [B], pick: extPick}).row(B, {externalTeam: 'team-Payments'});
assert.ok(extHtml.includes('data-pick-key="B"'));
assert.ok(extHtml.includes('>team-Payments</span>'));
assert.ok(!extHtml.includes('team-team-Payments'));
assert.ok(extHtml.includes(', selectable"'));
const extReadOnly = H.create({records: [B]}).row(B, {externalTeam: 'Payments'});
assert.ok(!extReadOnly.includes('hierarchy-pick'));
assert.ok(extReadOnly.includes(', read-only"'));

// With canPick: omit the checkbox when canPick(id, record) returns falsy.
const D = {'Issue Key': 'D', Summary: 'Bug D', 'Issue Type': 'Bug'};
const storyPick = {isPicked: k => k === 'A', label: k => 'Take ' + k, canPick: (_id, rec) => String(rec?.['Issue Type'] || 'Story').toLowerCase() === 'story'};
const filtered = H.create({records: [A, B, D], pick: storyPick}).rows([A, B, D]);
assert.equal(count(filtered, 'class="hierarchy-pick"'), 2);
assert.ok(filtered.includes('data-pick-key="A"') && filtered.includes('data-pick-key="B"'));
const dRow = filtered.match(/<tr[^>]*data-hierarchy-key="D"[^>]*>.*?<\/tr>/)?.[0];
assert.ok(dRow && !dRow.includes('hierarchy-pick'));

// Group rows.
const some = H.group({key: 'CH-1', pick: {state: 'some', label: 'Take all of CH-1'}});
assert.match(some, /<input type="checkbox" class="hierarchy-pick-group" data-pick-group="CH-1" aria-label="Take all of CH-1" data-indeterminate="true"><button class="group-collapse"/);
assert.ok(!/ checked/.test(some));
assert.match(H.group({key: 'CH-1', pick: {state: 'all', label: 'x'}}), /class="hierarchy-pick-group"[^>]* checked/);
assert.ok(!H.group({key: 'CH-1', pick: {state: 'none', label: 'x'}}).includes('data-indeterminate'));
assert.ok(!H.group({key: 'CH-1'}).includes('hierarchy-pick-group'));

// Optional trailingHtml sits immediately after typeHtml inside .change-heading; omitted output is unchanged.
const withTrailing = H.group({key: 'CH-1', typeHtml: '<small class="issue-type-tag">Change</small>', trailingHtml: '<span class="pi-change-gauge">ok</span>'});
assert.match(withTrailing, /<small class="issue-type-tag">Change<\/small><span class="pi-change-gauge">ok<\/span><\/div><\/td><\/tr>$/);
assert.ok(!H.group({key: 'CH-1', typeHtml: '<small class="issue-type-tag">Change</small>'}).includes('pi-change-gauge'));

console.log('PASS: hierarchy pick option');
