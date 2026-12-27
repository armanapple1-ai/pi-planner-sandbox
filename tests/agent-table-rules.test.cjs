// AI Agents round table rules (app/web/agent-table-rules.js). Run: node tests/agent-table-rules.test.cjs
const assert = require('assert');
const r = require('../app/web/agent-table-rules.js');

const T0 = Date.parse('2026-12-04T10:00:00Z');
const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const q = (agent, t, why = 'look', round = 1) => ({ type: 'query', t, agent, why, round });
const n = (agent, t, kind, text, extra = {}) => ({ type: 'note', t, agent, kind, text, round: 1, ...extra });

assert.strictEqual(r.WORKING_MS, 120000);

// momentOf: the live clock only when live at the end of a running run; otherwise the event at the position
const ev = [q('ic-jira', iso(T0)), n('ic-bitbucket', iso(T0 + 60000), 'finding', 'PR #482')];
assert.deepStrictEqual(r.momentOf({ events: ev, t: 2, live: true, runState: 'running', nowMs: T0 + 999999 }), { ms: T0 + 999999, atEnd: true, finished: null });
assert.deepStrictEqual(r.momentOf({ events: ev, t: 1, live: false, runState: 'running', nowMs: T0 + 999999 }), { ms: T0, atEnd: false, finished: null });
assert.deepStrictEqual(r.momentOf({ events: ev, t: 2, live: true, runState: 'done', nowMs: T0 + 999999 }), { ms: T0 + 60000, atEnd: true, finished: 'done' });
assert.strictEqual(r.momentOf({ events: ev, t: 2, live: true, runState: 'stopped', nowMs: 0 }).finished, 'stopped');
assert.strictEqual(r.momentOf({ events: [], t: 0, live: true, runState: 'running', nowMs: 5 }).ms, 5);

// seatState: the 2-minute edge, off, idle, done, stopped, clock skew, missing or bad times
const at = ms => ({ ms, atEnd: false, finished: null });
const past = [q('ic-jira', iso(T0))];
assert.strictEqual(r.seatState('ic-jira', past, at(T0 + 120000), ['jira']), 'working');
assert.strictEqual(r.seatState('ic-jira', past, at(T0 + 120001), ['jira']), 'waiting');
assert.strictEqual(r.seatState('ic-jira', past, at(T0 - 30000), ['jira']), 'working', 'clock behind the agents still counts as working');
assert.strictEqual(r.seatState('ic-bamboo', past, at(T0), ['jira', 'bamboo']), 'idle');
assert.strictEqual(r.seatState('ic-outlook', past, at(T0), ['jira']), 'off');
assert.strictEqual(r.seatState('ic-outlook', past, at(T0), undefined), 'idle', 'no enabled list: nothing is off');
assert.strictEqual(r.seatState('ic-analyst', past, at(T0), []), 'idle', 'the analyst is never off');
assert.strictEqual(r.seatState('ic-jira', [q('ic-jira', null)], at(T0), ['jira']), 'waiting', 'no time is never working');
assert.strictEqual(r.seatState('ic-jira', [q('ic-jira', 'not a date')], at(T0), ['jira']), 'waiting');
assert.strictEqual(r.seatState('ic-jira', past, { ms: T0, atEnd: true, finished: 'done' }, ['jira']), 'done');
assert.strictEqual(r.seatState('ic-jira', past, { ms: T0, atEnd: true, finished: 'stopped' }, ['jira']), 'stopped');
assert.strictEqual(r.seatState('ic-bamboo', past, { ms: T0, atEnd: true, finished: 'done' }, ['bamboo']), 'idle');

// lastResult: the latest note beats a later lookup; a lookup's reason when there is no note; withheld and wording kept
const mix = [n('ic-jira', iso(T0), 'finding', 'Reopened twice'), q('ic-jira', iso(T0 + 1000), 'comments after 2 Oct')];
assert.deepStrictEqual(r.lastResult('ic-jira', mix), { kind: 'note', noteKind: 'finding', text: 'Reopened twice', wording: null, withheld: false, t: iso(T0), label: null, verdict: null });
assert.deepStrictEqual(r.lastResult('ic-jira', [mix[1]]), { kind: 'query', noteKind: null, text: 'comments after 2 Oct', wording: null, withheld: false, t: iso(T0 + 1000), label: null, verdict: null });
assert.strictEqual(r.lastResult('ic-jira', []), null);
const hidden = n('ic-outlook', iso(T0), 'finding', 'Email evidence hidden (needs mail permission)', { withheld: true });
assert.strictEqual(r.lastResult('ic-outlook', [hidden]).withheld, true);
assert.strictEqual(r.lastResult('ic-outlook', [hidden]).text, 'Email evidence hidden (needs mail permission)');
assert.strictEqual(r.lastResult('ic-evidence-review', [n('ic-evidence-review', iso(T0), 'verdict', 'H1', { wording: 'narrowed' })]).wording, 'narrowed');
// the reviewer's result is its verdict on a claim, and the analyst's a labelled claim: both carry the claim label
const verdict = r.lastResult('ic-evidence-review', [n('ic-evidence-review', iso(T0), 'verdict', 'Checked against the cited evidence.', { label: 'H1', verdict: 'supported' })]);
assert.deepStrictEqual([verdict.label, verdict.verdict], ['H1', 'supported']);
assert.deepStrictEqual([r.lastResult('ic-analyst', [n('ic-analyst', iso(T0), 'candidate', 'Scope grew', { label: 'F2' })]).label], ['F2']);

// coordinatorOf: the step from the latest event; finished runs
assert.deepStrictEqual(r.coordinatorOf([], at(T0)), { state: 'working', step: 'start', round: 0 });
assert.deepStrictEqual(r.coordinatorOf([q('ic-jira', iso(T0), 'x', 2)], at(T0)), { state: 'working', step: 'round', round: 2 });
assert.strictEqual(r.coordinatorOf([n('ic-analyst', iso(T0), 'question', 'q', { round: 4 })], at(T0)).step, 'analyst');
assert.strictEqual(r.coordinatorOf([n('ic-analyst', iso(T0), 'candidate', 'H1', { round: 4 })], at(T0)).step, 'rank');
assert.strictEqual(r.coordinatorOf([n('ic-evidence-review', iso(T0), 'verdict', 'H1', { round: 5 })], at(T0)).step, 'review');
assert.strictEqual(r.coordinatorOf(past, { ms: T0, atEnd: true, finished: 'done' }).state, 'done');
assert.strictEqual(r.coordinatorOf(past, { ms: T0, atEnd: true, finished: 'stopped' }).state, 'stopped');

// recentMessages: the 2-minute window, the coordinator as a receiver, notes without `to` ignored, oldest first
const msgs = [n('ic-jira', iso(T0), 'lead', 'old', { to: 'ic-bamboo' }), n('ic-outlook', iso(T0 + 200000), 'lead', 'a', { to: 'ic-bitbucket' }),
  n('ic-bamboo', iso(T0 + 210000), 'question', 'b', { to: 'ic-issue-story' }), n('ic-jira', iso(T0 + 215000), 'finding', 'c')];
assert.deepStrictEqual(r.recentMessages(msgs, T0 + 220000).map(m => m.from + '>' + m.to), ['ic-outlook>ic-bitbucket', 'ic-bamboo>ic-issue-story']);
assert.deepStrictEqual(r.recentMessages([n('ic-jira', null, 'lead', 'no time', { to: 'ic-bamboo' })], T0), [], 'a message with no time is not recent');

// tableAt: silence while live turns every lamp off and the coordinator stays on
const seats = ['ic-jira', 'ic-bitbucket', 'ic-outlook', 'ic-analyst'];
const quiet = r.tableAt({ events: ev, t: 2, live: true, runState: 'running', nowMs: T0 + 60000 + 120001, enabledSources: ['jira', 'bitbucket'], seats });
assert.deepStrictEqual(quiet.working, []);
assert.strictEqual(quiet.coordinator.state, 'working');
assert.deepStrictEqual(Object.keys(quiet.seats), seats);
assert.strictEqual(quiet.seats['ic-outlook'].state, 'off');
assert.strictEqual(quiet.seats['ic-analyst'].state, 'idle');
assert.strictEqual(quiet.seats['ic-jira'].lookups, 1);
assert.strictEqual(quiet.seats['ic-bitbucket'].result.text, 'PR #482');
const busy = r.tableAt({ events: ev, t: 2, live: true, runState: 'running', nowMs: T0 + 90000, enabledSources: ['jira', 'bitbucket'], seats });
assert.deepStrictEqual(busy.working, ['ic-jira', 'ic-bitbucket']);
const replay = r.tableAt({ events: ev, t: 1, live: false, runState: 'running', nowMs: T0 + 999999, enabledSources: ['jira', 'bitbucket'], seats });
assert.deepStrictEqual(replay.working, ['ic-jira'], 'replay uses the moment of the timeline position');
assert.strictEqual(replay.seats['ic-bitbucket'].state, 'idle', 'later events are not seen in a replay');

console.log('Agent table rules: ok');
