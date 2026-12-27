/* AI Agents round table (ai-agents.js): who is working, at one moment of a run.
 * Pure rules over the run's events (lookups and notes, oldest first, each with a `round` from ai-agents.js shape()).
 * PI Planner only sees what the agents write, so "working" means: the agent's latest lookup or note is at most
 * WORKING_MS before the moment. The moment is the browser clock while the run is live at its last event; otherwise
 * the time of the event at the timeline position, so replaying the timeline relights the lamps as they were.
 * Seat states: working | waiting (worked, not recently) | idle (no events yet) | off (source not enabled for the case)
 * | done | stopped (the run ended, timeline at its end). Tested by tests/agent-table-rules.test.cjs.
 */
(() => {
  'use strict';
  const WORKING_MS = 2 * 60 * 1000;
  const COLLECTORS = new Set(['ic-jira', 'ic-planner', 'ic-bitbucket', 'ic-bamboo', 'ic-confluence', 'ic-outlook']);
  const timeOf = e => Date.parse(e?.t);  // NaN for a missing or bad time: never recent

  function momentOf({ events, t, live, runState, nowMs }) {
    const atEnd = t >= events.length;
    const finished = atEnd && (runState === 'done' || runState === 'stopped') ? runState : null;
    const clock = t === 0 || (live && atEnd && runState === 'running');
    return { ms: clock ? nowMs : timeOf(events[t - 1]), atEnd, finished };
  }

  function seatState(id, past, moment, enabledSources) {
    if (COLLECTORS.has(id) && Array.isArray(enabledSources) && !enabledSources.includes(id.slice(3))) return 'off';
    const mine = past.filter(e => e.agent === id);
    if (!mine.length) return 'idle';
    if (moment.finished) return moment.finished;
    const last = Math.max(...mine.map(timeOf).filter(ms => !Number.isNaN(ms)));
    return moment.ms - last <= WORKING_MS ? 'working' : 'waiting';
  }

  function lastResult(id, past) {
    const mine = past.filter(e => e.agent === id);
    const note = mine.filter(e => e.type === 'note').pop();
    if (note) return { kind: 'note', noteKind: note.kind ?? null, text: String(note.text ?? ''), wording: note.wording ?? null, withheld: !!note.withheld, t: note.t ?? null,
      label: note.label ?? null, verdict: note.verdict ?? null };  // the claim a candidate or verdict is about, and the reviewer's verdict
    const query = mine.filter(e => e.type === 'query').pop();
    return query ? { kind: 'query', noteKind: null, text: String(query.why ?? ''), wording: null, withheld: false, t: query.t ?? null, label: null, verdict: null } : null;
  }

  function coordinatorOf(past, moment) {
    const last = past[past.length - 1];
    const step = !last ? 'start' : last.agent === 'ic-evidence-review' ? 'review'
      : last.agent === 'ic-analyst' ? (last.kind === 'candidate' ? 'rank' : 'analyst') : 'round';
    return { state: moment.finished || 'working', step, round: last ? last.round || 1 : 0 };
  }

  function recentMessages(past, momentMs) {
    return past.filter(e => e.type === 'note' && e.to && e.agent && Math.abs(momentMs - timeOf(e)) <= WORKING_MS)
      .map(e => ({ from: e.agent, to: e.to, t: e.t, ms: timeOf(e) }));
  }

  function tableAt({ events, t, live, runState, nowMs, enabledSources, seats }) {
    const past = events.slice(0, t), moment = momentOf({ events, t, live, runState, nowMs });
    const table = {};
    for (const id of seats) {
      table[id] = { state: seatState(id, past, moment, enabledSources), result: lastResult(id, past),
        lookups: past.filter(e => e.type === 'query' && e.agent === id).length };
    }
    return { moment, seats: table, working: seats.filter(id => table[id].state === 'working'),
      coordinator: coordinatorOf(past, moment), messages: recentMessages(past, moment.ms) };
  }

  const exported = { WORKING_MS, momentOf, seatState, lastResult, coordinatorOf, recentMessages, tableAt };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else window.PIPlannerAgentTable = exported;
})();
