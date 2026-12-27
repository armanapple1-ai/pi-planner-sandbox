/* Release agent (Sandbox mode only): a simulated AI agent for the basket calendar. It reads the calendar, a sample
   release playbook and the sample stories and bugs, then says what needs doing today, what comes next on the roadmap,
   and which reports fit the moment. Rules decide and templates write: no AI model is called and nothing leaves the tab. */
(() => {
  const DAY = 86400000;
  // Iranian working week: Saturday to Wednesday.
  const WORKDAYS = new Set([6, 0, 1, 2, 3]);
  const isWorkday = date => WORKDAYS.has(date.getUTCDay());
  const addDays = (date, n) => new Date(date.getTime() + n * DAY);
  const shiftWorkdays = (date, n) => {
    let day = date, left = Math.abs(n); const step = n < 0 ? -1 : 1;
    while (left > 0) { day = addDays(day, step); if (isWorkday(day)) left--; }
    return day;
  };
  const onWorkday = date => isWorkday(date) ? date : shiftWorkdays(date, 1);
  // Working days after `from` up to and including `to`; negative when `to` is earlier.
  const workdaysUntil = (from, to) => {
    if (to < from) return -workdaysUntil(to, from);
    let n = 0; for (let day = addDays(from, 1); day <= to; day = addDays(day, 1)) if (isWorkday(day)) n++;
    return n;
  };
  const sameDay = (a, b) => a.getTime() === b.getTime();
  const localToday = () => { const now = new Date(); return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())); };

  const persianParts = new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
  const weekdayName = new Intl.DateTimeFormat('en', { timeZone: 'UTC', weekday: 'short' });
  const persianDate = date => { const p = Object.fromEntries(persianParts.formatToParts(date).map(x => [x.type, x.value])); return `${p.year}/${p.month}/${p.day}`; };
  const dayLabel = date => `${weekdayName.format(date)} ${persianDate(date)}`;
  const pad = n => String(n).padStart(2, '0');
  const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  const inDays = n => n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : n > 0 ? `in ${n} working days` : `${-n} working days ago`;
  const list = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

  // ---- Calendar ----------------------------------------------------------------------------------------------------
  // Stage n runs for stageDays[n] working days; its deadline is the next working day, which is also the next stage's
  // first day. A null entry is a stage whose days are unknown; a 0 entry is a stage this basket doesn't use.
  function buildCalendar(basket, stageDays, start) {
    const stages = [], unknown = []; let day = onWorkday(start);
    (stageDays || []).forEach((n, i) => {
      const id = `${basket}-${pad(i + 1)}`;
      if (n == null) { unknown.push(id); return; }
      if (!(n > 0)) return;
      const end = shiftWorkdays(day, n - 1), deadline = shiftWorkdays(end, 1);
      stages.push({ id, index: i + 1, label: `Stage ${pad(i + 1)}`, start: day, end, deadline, workingDays: n });
      day = deadline;
    });
    const last = stages.at(-1);
    return { basket, stages, unknown, start: stages[0]?.start || onWorkday(start), end: last?.end || null, deadline: last?.deadline || null,
      workingDays: stages.reduce((n, s) => n + s.workingDays, 0) };
  }

  // The sample stories read like the end of stage 02 (stage 01 mostly finished, stage 02 in progress), so the sample
  // calendar puts today one working day before stage 02 ends. Other baskets follow when the default basket finishes.
  const defaultBasket = () => String((typeof window === 'object' && window.PIPlannerConfig?.defaultBasket) || '2603');
  function sandboxCalendars(resources, today) {
    const def = defaultBasket();
    const days = basket => resources?.[basket]?.config?.stageDays || [];
    const first = days(def), now = onWorkday(today);
    const calendars = { [def]: buildCalendar(def, first, shiftWorkdays(now, -((first[0] || 0) + (first[1] || 0) - 2))) };
    let next = calendars[def].deadline || now;
    Object.keys(resources || {}).filter(b => b !== def).sort().forEach(b => {
      calendars[b] = buildCalendar(b, days(b), next); next = calendars[b].deadline || next;
    });
    return calendars;
  }

  function position(calendar, today) {
    const stage = calendar.stages.find(s => today >= s.start && today <= s.end);
    if (stage) return { phase: 'stage', stage, day: workdaysUntil(stage.start, today) + 1, left: workdaysUntil(today, stage.end), toDeadline: workdaysUntil(today, stage.deadline) };
    if (!calendar.stages.length || today < calendar.start) return { phase: 'before', toStart: workdaysUntil(today, calendar.start) };
    return { phase: 'after', since: workdaysUntil(calendar.end, today) };
  }

  // ---- Stories -----------------------------------------------------------------------------------------------------
  const DONE = new Set(['Ready to Test', 'Resolved', 'Closed', 'Done']);
  const BUILDING = new Set(['Ready to Implement', 'In Progress']);
  const CANCELLED = new Set(['Cancelled', 'Canceled']);
  const isDone = s => DONE.has(s.Status);
  const pastAnalysis = s => isDone(s) || BUILDING.has(s.Status);
  const keyOf = s => s['Issue Key'];
  const hours = s => Number(s['Dev Time']) || 0;
  const estimated = s => s['Dev Time'] !== null && s['Dev Time'] !== undefined && s['Dev Time'] !== '';
  const stageIndex = (s, basket) => { const m = /^(\d+)-(\d+)$/.exec(s['Dev Stage'] || ''); return m && m[1] === basket ? Number(m[2]) : 0; };
  const people = items => [...new Set(items.map(s => s.Assignee || 'Unassigned'))];
  const firstName = name => String(name).split(' ')[0];

  function scope(input) {
    const calendar = input.calendar, basket = calendar.basket;
    const stories = (input.stories || []).filter(s => s.Basket === basket && !CANCELLED.has(s.Status));
    const today = onWorkday(input.today);
    // A bug belongs to the basket named in its Environment ("2603 (ASSET-…)").
    const bugs = Object.values(input.bugs?.bugs || {}).filter(b => !b.unavailable && String(b.environment || '').startsWith(basket));
    const byKey = new Map((input.stories || []).map(s => [keyOf(s), s]));
    const inStage = stage => stories.filter(s => stageIndex(s, basket) === stage.index);
    // Unfinished predecessors of a story ("DEMO-102 DEMO-103" in the Predecessor field).
    const waitingOn = s => String(s.Predecessor || '').split(/[\s,;]+/).filter(Boolean).map(k => byKey.get(k)).filter(p => p && !isDone(p) && !CANCELLED.has(p.Status));
    return { ...input, basket, calendar, stories, today, bugs, inStage, waitingOn, pos: position(calendar, today), done: input.done || new Set() };
  }

  // Planned hours against capacity per team and stage; a team whose capacity is split by technology (Framework: Java
  // and .NET) is compared per technology, like the planner's capacity bars.
  const TECH = { java: 'Java', dotnet: '.NET' };
  function capacityRows(ctx, stage) {
    const teams = [...new Set(ctx.stories.map(s => s.Team))].sort();
    return teams.flatMap(team => {
      const rows = (ctx.capacities || []).filter(c => c.team === team && c.basket === ctx.basket && c.sprint === stage.id);
      const techs = [...new Set(rows.map(c => c.technology || ''))];
      return (techs.length ? techs : ['']).map(tech => {
        const own = rows.filter(c => (c.technology || '') === tech);
        const planned = ctx.inStage(stage).filter(s => s.Team === team && (!tech || (s.Labels || []).includes(tech))).reduce((n, s) => n + hours(s), 0);
        // TSRCapacity hours are fractions (TSR × stage days ÷ basket days): one decimal, as the planner shows them.
        const capacity = own.length && own.every(c => c.hours != null) ? Math.round(own.reduce((n, c) => n + c.hours, 0) * 10) / 10 : null;
        return { team: tech ? `${team} ${TECH[tech] || tech}` : team, stage: stage.id, planned, capacity, over: capacity != null && planned > capacity ? Math.round((planned - capacity) * 10) / 10 : 0 };
      });
    }).filter(row => row.planned > 0);
  }

  // Persian summaries inside English lines: first-strong isolate marks keep the line's word order when pasted anywhere.
  const isolate = text => `⁨${text}⁩`;
  // A drafted message per assignee. The agent drafts; a person sends.
  function reminders(items, line, ask) {
    const byPerson = new Map();
    items.forEach(s => { const p = s.Assignee || 'Unassigned'; byPerson.set(p, [...(byPerson.get(p) || []), s]); });
    return [...byPerson].map(([person, own]) => `To: ${person}\n\nHi ${firstName(person)},\n\n${line}\n${own.map(s => `• ${keyOf(s)}: ${isolate(s.Summary)} (${s.Status})`).join('\n')}\n\n${ask}\n\nThanks`).join('\n\n— — —\n\n');
  }

  // ---- Playbook ----------------------------------------------------------------------------------------------------
  // A sample release playbook: when each ceremony happens on the basket calendar, who it is for, what the agent checks
  // and which report fits it.
  const PLAYBOOK = [
    { id: 'planning', title: 'Basket planning', who: 'Planner and team leads', report: 'readiness',
      purpose: 'Every story is estimated, placed in a stage and within capacity before the basket starts.',
      window: cal => [shiftWorkdays(cal.start, -5), shiftWorkdays(cal.start, -1)] },
    { id: 'cto', title: 'CTO approval', who: 'Planner', report: 'cto',
      purpose: 'The basket scope is approved before stage 01 starts.',
      window: cal => [shiftWorkdays(cal.start, -3), shiftWorkdays(cal.start, -1)] },
    { id: 'kickoff', perStage: true, title: s => `${s.label} kickoff`, who: 'Team leads', report: 'kickoff',
      purpose: 'The stage’s stories have passed analysis and their predecessors are finished.',
      window: (cal, s) => [s.start, shiftWorkdays(s.start, 1)] },
    { id: 'risk', perStage: true, title: s => `${s.label} risk check`, who: 'Team leads and assignees', report: 'risk',
      purpose: 'Stories that will miss the stage are found while there is still time to act.',
      window: (cal, s) => [shiftWorkdays(s.end, -1), s.end] },
    { id: 'close', perStage: true, title: s => `${s.label} close`, who: 'Planner and RTO', report: 'close',
      purpose: 'What finished, what slipped, and where the slipped stories go next.',
      window: (cal, s) => [s.deadline, s.deadline] },
    { id: 'change', title: 'Plan change window', who: 'Planner', report: 'readiness',
      purpose: 'Scope changes are made while the basket can still absorb them.',
      window: cal => { const s = cal.stages[Math.ceil(cal.stages.length / 2) - 1]; return s && [s.start, s.end]; } },
    { id: 'triage', title: 'Bug triage', who: 'Team leads and QA', report: 'bugs',
      purpose: 'Blocking and repeatedly reopened bugs have an owner before the release ends.',
      window: cal => { const s = cal.stages.at(-2) || cal.stages.at(-1); return s && [s.start, cal.end]; } },
    { id: 'retro', title: 'Release retrospective', who: 'Everyone', report: 'retro',
      purpose: 'Planned against actual, per team, so the next basket is planned better.',
      window: cal => cal.deadline && [cal.deadline, shiftWorkdays(cal.deadline, 4)] },
  ];

  function roadmap(calendar) {
    if (!calendar.stages.length) return [];
    const items = [];
    PLAYBOOK.forEach(step => {
      const add = stage => {
        const range = step.window(calendar, stage); if (!range) return;
        items.push({ key: stage ? `${step.id}:${stage.id}` : step.id, step: step.id, stage, from: range[0], to: range[1],
          title: typeof step.title === 'function' ? step.title(stage) : step.title, who: step.who, report: step.report, purpose: step.purpose });
      };
      if (step.perStage) calendar.stages.forEach(add); else add(null);
    });
    return items.sort((a, b) => a.from - b.from || a.to - b.to);
  }

  const nudge = (id, level, text, extra = {}) => ({ id, level, text, keys: [], ...extra });
  const overCapacity = (ctx, stages) => stages.flatMap(stage => capacityRows(ctx, stage).filter(r => r.over));

  const CHECKS = {
    planning(ctx, occ) {
      const out = [], start = ctx.calendar.start;
      const unestimated = ctx.stories.filter(s => !estimated(s));
      if (unestimated.length) out.push(nudge('estimates', 'act', `${plural(unestimated.length, 'story has', 'stories have')} no Dev Time yet, so I can’t check capacity for them.`,
        { keys: unestimated.map(keyOf), people: people(unestimated),
          draft: reminders(unestimated, `Basket ${ctx.basket} starts ${dayLabel(start)}. These stories still need an estimate:`, 'Could you add the Dev Time (hours) before the basket starts?') }));
      const unplanned = ctx.stories.filter(s => estimated(s) && !stageIndex(s, ctx.basket));
      if (unplanned.length) out.push(nudge('unplanned', 'act', `${plural(unplanned.length, 'estimated story isn’t', 'estimated stories aren’t')} in any stage yet.`, { keys: unplanned.map(keyOf) }));
      const over = overCapacity(ctx, ctx.calendar.stages);
      if (over.length) out.push(nudge('capacity', 'warn', `Over capacity: ${list(over.map(r => `${r.team} in ${r.stage} (+${r.over}h)`))}. Move work to a lighter stage or agree on more capacity.`));
      if (ctx.calendar.unknown.length) out.push(nudge('unknown', 'info', `${list(ctx.calendar.unknown)} ${ctx.calendar.unknown.length === 1 ? 'has' : 'have'} no working days yet, so I can’t plan against ${ctx.calendar.unknown.length === 1 ? 'it' : 'them'}. Confirm them with the RTO.`));
      if (!out.length) out.push(nudge('ready', 'info', 'Every story is estimated, placed in a stage and within capacity.'));
      return out;
    },
    cto(ctx) {
      const changes = new Set(ctx.stories.map(s => s.Change));
      const total = ctx.stories.reduce((n, s) => n + hours(s), 0);
      const left = workdaysUntil(ctx.today, ctx.calendar.start);
      return [nudge('approval', 'act', `Basket ${ctx.basket} scope (${plural(ctx.stories.length, 'story', 'stories')}, ${total}h across ${plural(changes.size, 'Change')}) needs CTO approval before stage 01 starts ${inDays(left)}. I’ve prepared the packet.`, { report: 'cto' })];
    },
    kickoff(ctx, occ) {
      const out = [], stage = occ.stage, items = ctx.inStage(stage);
      const notReady = items.filter(s => !pastAnalysis(s));
      if (notReady.length) out.push(nudge('analysis', 'act', `${plural(notReady.length, 'story', 'stories')} in ${stage.id} ${notReady.length === 1 ? 'hasn’t' : 'haven’t'} passed analysis, but the stage started ${inDays(workdaysUntil(ctx.today, stage.start))}.`,
        { keys: notReady.map(keyOf), people: people(notReady),
          draft: reminders(notReady, `Stage ${stage.id} started ${dayLabel(stage.start)} and these stories are still before implementation:`, `Can analysis finish this week? Stage ${stage.id} ends ${dayLabel(stage.end)}.`) }));
      const waiting = items.filter(s => !isDone(s) && ctx.waitingOn(s).length);
      if (waiting.length) out.push(nudge('waiting', 'warn', `${plural(waiting.length, 'story starts', 'stories start')} this stage waiting on unfinished work: ${waiting.map(s => `${keyOf(s)} ← ${ctx.waitingOn(s).map(keyOf).join(', ')}`).join('; ')}.`, { keys: waiting.map(keyOf) }));
      const over = overCapacity(ctx, [stage]);
      if (over.length) out.push(nudge('capacity', 'warn', `${list(over.map(r => `${r.team} (+${r.over}h)`))} ${over.length === 1 ? 'is' : 'are'} over capacity in ${stage.id}.`));
      if (!out.length) out.push(nudge('ready', 'info', `All ${plural(items.length, 'story', 'stories')} in ${stage.id} passed analysis and nothing is waiting on a predecessor.`));
      return out;
    },
    risk(ctx, occ) {
      const out = [], stage = occ.stage, items = ctx.inStage(stage);
      const open = items.filter(s => !isDone(s)), next = ctx.calendar.stages.find(s => s.index === stage.index + 1);
      const ends = workdaysUntil(ctx.today, stage.end);
      if (open.length) out.push(nudge('open', 'act', `${stage.id} ends ${inDays(ends)}, and ${plural(open.length, 'story isn’t', 'stories aren’t')} ready to test yet. Ask the assignees for a yes or no now, while there’s time to move work.`,
        { keys: open.map(keyOf), people: people(open), report: 'risk',
          draft: reminders(open, `Stage ${stage.id} ends ${dayLabel(stage.end)} (deadline ${dayLabel(stage.deadline)}). These stories aren’t ready to test yet:`,
            `Will they be ready to test by the deadline? If not, tell me and I’ll draft the move${next ? ` to ${next.id}` : ''}.`) }));
      const blocked = open.filter(s => ctx.waitingOn(s).length);
      if (blocked.length) out.push(nudge('blocked', 'warn', `${plural(blocked.length, 'of them is', 'of them are')} still waiting on a predecessor: ${blocked.map(s => `${keyOf(s)} ← ${ctx.waitingOn(s).map(p => `${keyOf(p)} (${p.Status})`).join(', ')}`).join('; ')}. These are the likeliest to slip.`, { keys: blocked.map(keyOf) }));
      const over = overCapacity(ctx, [stage]);
      if (over.length) out.push(nudge('capacity', 'warn', `${list(over.map(r => `${r.team} planned ${r.planned}h against ${r.capacity}h`))} in ${stage.id}. Some of that work is likely to move.`));
      if (!out.length) out.push(nudge('clear', 'info', `Everything in ${stage.id} is ready to test. Nothing to chase.`));
      return out;
    },
    close(ctx, occ) {
      const stage = occ.stage, items = ctx.inStage(stage), slipped = items.filter(s => !isDone(s));
      const next = ctx.calendar.stages.find(s => s.index === stage.index + 1);
      const out = [nudge('result', 'info', `${stage.id} closes today: ${items.length - slipped.length} of ${plural(items.length, 'story', 'stories')} finished.`, { report: 'close' })];
      if (slipped.length) out.push(nudge('slipped', 'act', `${plural(slipped.length, 'story', 'stories')} slipped. Decide for each: move to ${next ? next.id : 'the next basket'} or escalate.`,
        { keys: slipped.map(keyOf), report: 'close',
          draft: `Proposed stage moves for ${stage.id} (draft, nothing applied):\n\n${slipped.map(s => `• ${keyOf(s)} (${s.Team}, ${s.Status}): ${stage.id} → ${next ? next.id : 'next basket'}`).join('\n')}\n\nIn the live app these would go to Pending changes for a person to apply to Jira.` }));
      return out;
    },
    change(ctx, occ) {
      const left = workdaysUntil(ctx.today, occ.to);
      const out = [nudge('window', 'info', `The plan change window closes ${inDays(left)} (${dayLabel(occ.to)}). After that, scope changes need CTO approval.`)];
      const loose = ctx.stories.filter(s => !estimated(s) || !stageIndex(s, ctx.basket));
      if (loose.length) out.push(nudge('loose', 'warn', `${plural(loose.length, 'story is', 'stories are')} still unestimated or unplanned. Settle them before the window closes.`, { keys: loose.map(keyOf), report: 'readiness' }));
      return out;
    },
    triage(ctx) {
      const out = [], open = ctx.bugs.filter(b => b.statusCategory !== 'done');
      const severe = open.filter(b => ['Blocker', 'Critical'].includes(b.severity));
      if (severe.length) out.push(nudge('severe', 'act', `${plural(severe.length, 'Blocker or Critical bug is', 'Blocker or Critical bugs are')} still open: ${severe.map(b => `${b.key} (${b.severity}, ${b.assignee || 'unassigned'})`).join(', ')}.`, { keys: severe.map(b => b.key), report: 'bugs' }));
      const reopenedBugs = ctx.bugs.filter(b => (b.reopenCount || 0) >= 2);
      if (reopenedBugs.length) out.push(nudge('reopened-bugs', 'warn', `${list(reopenedBugs.map(b => `${b.key} was reopened ${b.reopenCount} times`))}. Worth a root-cause look, not another quick fix.`, { keys: reopenedBugs.map(b => b.key) }));
      const reopenedStories = ctx.stories.filter(s => (s['Reopen Count'] || 0) >= 2);
      if (reopenedStories.length) out.push(nudge('reopened-stories', 'warn', `${list(reopenedStories.map(s => `${keyOf(s)} was reopened ${s['Reopen Count']} times`))}.`, { keys: reopenedStories.map(keyOf) }));
      if (!out.length) out.push(nudge('clear', 'info', 'No open Blocker or Critical bugs and nothing reopened repeatedly.'));
      return out;
    },
    retro() { return [nudge('ready', 'info', 'The basket is finished. The retrospective report is ready: planned against finished per team and stage.', { report: 'retro' })]; },
  };

  // Every working day while the basket runs: stories past their stage deadline, and severe bugs outside bug triage.
  function dailyWatch(ctx, activeSteps) {
    const out = [];
    const overdue = ctx.stories.filter(s => { const st = ctx.calendar.stages.find(x => x.index === stageIndex(s, ctx.basket)); return st && st.deadline < ctx.today && !isDone(s); });
    if (overdue.length) out.push(nudge('overdue', 'act', `${plural(overdue.length, 'story is', 'stories are')} past ${overdue.length === 1 ? 'its' : 'their'} stage deadline and not ready to test: ${overdue.map(s => `${keyOf(s)} (${s['Dev Stage']}, ${s.Status})`).join(', ')}. Move ${overdue.length === 1 ? 'it' : 'them'} or agree a new date.`,
      { keys: overdue.map(keyOf), people: people(overdue),
        draft: reminders(overdue, 'These stories passed their stage deadline and aren’t ready to test yet:', 'What’s the new expected date? I’ll update the plan from your answer.') }));
    if (!activeSteps.has('triage') && ctx.pos.phase === 'stage') {
      const severe = ctx.bugs.filter(b => b.statusCategory !== 'done' && ['Blocker', 'Critical'].includes(b.severity));
      if (severe.length) out.push(nudge('severe', 'warn', `${plural(severe.length, 'Blocker or Critical bug is', 'Blocker or Critical bugs are')} open: ${severe.map(b => b.key).join(', ')}.`, { keys: severe.map(b => b.key), report: 'bugs' }));
    }
    return out;
  }

  function intro(ctx, count) {
    const { pos, calendar, basket } = ctx;
    let where;
    if (!calendar.stages.length) where = `Basket ${basket} has no stage calendar yet.`;
    else if (pos.phase === 'before') where = `Basket ${basket} starts ${inDays(pos.toStart)} (${dayLabel(calendar.start)}).`;
    else if (pos.phase === 'stage') {
      const s = pos.stage;
      where = `We’re on day ${pos.day} of ${s.workingDays} in stage ${s.id}. ` + (pos.left === 0 ? `It ends today, and the deadline is ${inDays(pos.toDeadline)}.`
        : pos.left === 1 ? `It ends tomorrow, and the deadline is ${dayLabel(s.deadline)}.` : `It ends ${inDays(pos.left)} (${dayLabel(s.end)}).`);
    } else where = `Basket ${basket} finished ${inDays(-pos.since)} (${dayLabel(calendar.end)}).`;
    const read = `I read ${plural(ctx.stories.length, 'story', 'stories')}${ctx.bugs.length ? ` and ${plural(ctx.bugs.length, 'bug')}` : ''} and checked them against the release playbook.`;
    return `${where} ${read} ${count ? `${plural(count, 'thing needs', 'things need')} you today.` : 'Nothing needs you today.'}`;
  }

  // ---- Evaluate one day ---------------------------------------------------------------------------------------------
  function evaluate(input) {
    const ctx = scope(input), map = roadmap(ctx.calendar);
    const live = occ => ctx.today >= occ.from && ctx.today <= occ.to;
    const notDone = (prefix, items) => items.filter(n => !ctx.done.has(`${prefix}/${n.id}`)).map(n => ({ ...n, doneKey: `${prefix}/${n.id}` }));
    const active = map.filter(live).map(occ => ({ ...occ, nudges: notDone(occ.key, CHECKS[occ.step](ctx, occ)) }));
    const watch = notDone('daily', dailyWatch(ctx, new Set(active.map(o => o.step))));
    const needing = [...watch, ...active.flatMap(o => o.nudges)].filter(n => n.level !== 'info').length;
    const upcoming = map.filter(o => o.from > ctx.today).map(o => ({ ...o, inDays: workdaysUntil(ctx.today, o.from) }));
    const reports = [{ id: 'daily', title: REPORTS.daily.title }];
    active.forEach(o => { if (!reports.some(r => r.id === o.report && r.stage === o.stage)) reports.push({ id: o.report, stage: o.stage, title: REPORTS[o.report].title + (o.stage ? ` · ${o.stage.id}` : '') }); });
    return { today: ctx.today, label: dayLabel(ctx.today), position: ctx.pos, intro: intro(ctx, needing), watch, active, upcoming,
      roadmap: map.map(o => ({ ...o, state: o.to < ctx.today ? 'past' : live(o) ? 'now' : 'next' })), reports, needing, ctx };
  }

  // ---- Reports -------------------------------------------------------------------------------------------------------
  const storyRow = s => [keyOf(s), s.Summary, s.Team, s.Assignee || '', s.Status, estimated(s) ? `${hours(s)}h` : '-'];
  const STORY_HEAD = ['Key', 'Summary', 'Team', 'Assignee', 'Status', 'Dev Time'];
  const REPORTS = {
    daily: { title: 'Daily brief', build(ctx, stage, day) {
      const all = [...day.watch, ...day.active.flatMap(o => o.nudges)];
      return [{ heading: 'Where we are', lines: [day.intro] },
        { heading: 'Needs attention', lines: all.filter(n => n.level !== 'info').map(n => n.text).concat(all.some(n => n.level !== 'info') ? [] : ['Nothing today.']) },
        { heading: 'Coming up', lines: day.upcoming.slice(0, 5).map(o => `${dayLabel(o.from)} (${inDays(o.inDays)}): ${o.title}, for ${o.who.toLowerCase()}`) }];
    } },
    readiness: { title: 'Planning readiness', build(ctx) {
      const teams = [...new Set(ctx.stories.map(s => s.Team))].sort();
      const sections = [{ heading: 'Per team', table: { head: ['Team', 'Stories', 'Estimated', 'In a stage', 'Planned hours'], rows: teams.map(team => {
        const own = ctx.stories.filter(s => s.Team === team);
        return [team, own.length, own.filter(estimated).length, own.filter(s => stageIndex(s, ctx.basket)).length, `${own.reduce((n, s) => n + hours(s), 0)}h`];
      }) } }];
      const capacity = ctx.calendar.stages.flatMap(stage => capacityRows(ctx, stage));
      sections.push({ heading: 'Capacity per stage', table: { head: ['Stage', 'Team', 'Planned', 'Capacity', 'Status'], rows: capacity.map(r => [r.stage, r.team, `${r.planned}h`, r.capacity == null ? 'unknown' : `${r.capacity}h`, r.over ? `Over by ${r.over}h` : r.capacity == null ? 'Unknown' : 'OK']) } });
      const loose = ctx.stories.filter(s => !estimated(s) || !stageIndex(s, ctx.basket));
      if (loose.length) sections.push({ heading: 'Still to settle', table: { head: STORY_HEAD, rows: loose.map(storyRow) } });
      if (ctx.calendar.unknown.length) sections.push({ heading: 'Calendar gaps', lines: [`${list(ctx.calendar.unknown)}: working days not confirmed.`] });
      return sections;
    } },
    cto: { title: 'CTO approval packet', build(ctx) {
      const changes = new Map();
      ctx.stories.forEach(s => { const c = changes.get(s.Change) || { title: s['Change Summary'], teams: new Set(), stories: 0, hours: 0 }; c.teams.add(s.Team); c.stories++; c.hours += hours(s); changes.set(s.Change, c); });
      const total = ctx.stories.reduce((n, s) => n + hours(s), 0);
      return [{ heading: 'Request', lines: [`Approval of basket ${ctx.basket} scope before stage 01 starts on ${dayLabel(ctx.calendar.start)}: ${plural(ctx.stories.length, 'story', 'stories')} in ${plural(changes.size, 'Change')}, ${total}h of development.`] },
        { heading: 'Scope by Change', table: { head: ['Change', 'Title', 'Teams', 'Stories', 'Hours'], rows: [...changes].map(([key, c]) => [key, c.title, [...c.teams].join(', '), c.stories, `${c.hours}h`]) } },
        { heading: 'Next step', lines: ['The CTO Approval tab turns this scope into the approval email.'] }];
    } },
    kickoff: { title: 'Stage kickoff brief', build(ctx, stage) {
      const items = ctx.inStage(stage);
      return [{ heading: `${stage.id}: ${dayLabel(stage.start)} to ${dayLabel(stage.end)} (${stage.workingDays} working days)`, table: { head: [...STORY_HEAD, 'Ready to build', 'Waiting on'],
        rows: items.map(s => [...storyRow(s), pastAnalysis(s) ? 'Yes' : 'No', ctx.waitingOn(s).map(keyOf).join(', ') || '-']) } },
        { heading: 'Capacity', table: { head: ['Team', 'Planned', 'Capacity', 'Status'], rows: capacityRows(ctx, stage).map(r => [r.team, `${r.planned}h`, r.capacity == null ? 'unknown' : `${r.capacity}h`, r.over ? `Over by ${r.over}h` : 'OK']) } }];
    } },
    risk: { title: 'Stage risk report', build(ctx, stage) {
      const open = ctx.inStage(stage).filter(s => !isDone(s));
      return [{ heading: `${stage.id} ends ${dayLabel(stage.end)}, deadline ${dayLabel(stage.deadline)}`, lines: [`${open.length} of ${plural(ctx.inStage(stage).length, 'story', 'stories')} aren’t ready to test.`] },
        { heading: 'At risk', table: { head: [...STORY_HEAD, 'Waiting on'], rows: open.map(s => [...storyRow(s), ctx.waitingOn(s).map(p => `${keyOf(p)} (${p.Status})`).join(', ') || '-']) } },
        { heading: 'Capacity', table: { head: ['Team', 'Planned', 'Capacity', 'Status'], rows: capacityRows(ctx, stage).map(r => [r.team, `${r.planned}h`, r.capacity == null ? 'unknown' : `${r.capacity}h`, r.over ? `Over by ${r.over}h` : 'OK']) } }];
    } },
    close: { title: 'Stage close report', build(ctx, stage) {
      const items = ctx.inStage(stage), slipped = items.filter(s => !isDone(s));
      const teams = [...new Set(items.map(s => s.Team))].sort();
      return [{ heading: 'Result', lines: [`${stage.id}: ${items.length - slipped.length} of ${plural(items.length, 'story', 'stories')} finished${items.length ? ` (${Math.round((items.length - slipped.length) / items.length * 100)}%)` : ''}.`] },
        { heading: 'Per team', table: { head: ['Team', 'Planned', 'Finished', 'Slipped'], rows: teams.map(team => { const own = items.filter(s => s.Team === team); return [team, own.length, own.filter(isDone).length, own.filter(s => !isDone(s)).length]; }) } },
        { heading: 'Slipped', table: { head: STORY_HEAD, rows: slipped.map(storyRow) } }];
    } },
    bugs: { title: 'Bug risk report', build(ctx) {
      const open = ctx.bugs.filter(b => b.statusCategory !== 'done');
      const rank = { Blocker: 0, Critical: 1, Major: 2, Minor: 3 };
      return [{ heading: 'Open bugs', lines: ctx.bugs.length ? [] : [`No bug data for this basket in the sandbox. Try basket ${defaultBasket()}.`],
        table: ctx.bugs.length ? { head: ['Key', 'Summary', 'Severity', 'Status', 'Assignee', 'Reopened'], rows: open.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9)).map(b => [b.key, b.summary, b.severity || '-', b.status, b.assignee || '', b.reopenCount || 0]) } : null },
        { heading: 'Stories reopened', table: { head: ['Key', 'Summary', 'Team', 'Status', 'Reopened'], rows: ctx.stories.filter(s => s['Reopen Count'] > 0).sort((a, b) => b['Reopen Count'] - a['Reopen Count']).map(s => [keyOf(s), s.Summary, s.Team, s.Status, s['Reopen Count']]) } }];
    } },
    retro: { title: 'Release retrospective', build(ctx) {
      const rows = ctx.calendar.stages.map(stage => { const items = ctx.inStage(stage); return [stage.id, items.length, items.filter(isDone).length, items.filter(s => !isDone(s)).length, `${items.reduce((n, s) => n + hours(s), 0)}h`]; });
      const teams = [...new Set(ctx.stories.map(s => s.Team))].sort();
      return [{ heading: 'Per stage', table: { head: ['Stage', 'Planned', 'Finished', 'Not finished', 'Hours'], rows } },
        { heading: 'Per team', table: { head: ['Team', 'Stories', 'Finished', 'Reopens'], rows: teams.map(team => { const own = ctx.stories.filter(s => s.Team === team); return [team, own.length, own.filter(isDone).length, own.reduce((n, s) => n + (s['Reopen Count'] || 0), 0)]; }) } },
        { heading: 'Note', lines: ['Sandbox data is one snapshot, so this shows where the stories stand now rather than how they moved.'] }];
    } },
  };

  function report(id, day, stage) {
    const spec = REPORTS[id]; if (!spec) return null;
    const target = stage || day.position.stage || day.ctx.calendar.stages[0];
    return { id, title: spec.title + (['kickoff', 'risk', 'close'].includes(id) && target ? ` · ${target.id}` : ''),
      subtitle: `Basket ${day.ctx.basket} · ${day.label} · drafted by the release agent (simulated)`, sections: spec.build(day.ctx, target, day) };
  }
  function reportText(r) {
    const cell = v => String(v ?? '');
    return [r.title, r.subtitle, ...r.sections.flatMap(sec => ['', sec.heading.toUpperCase(), ...(sec.lines || []),
      ...(sec.table ? [sec.table.head.join(' | '), ...sec.table.rows.map(row => row.map(cell).join(' | '))] : [])])].join('\n');
  }

  const api = { WORKDAYS, isWorkday, shiftWorkdays, onWorkday, workdaysUntil, persianDate, dayLabel, buildCalendar, sandboxCalendars, position,
    PLAYBOOK, roadmap, evaluate, report, reportText, REPORTS };

  // ---- Sandbox panel -------------------------------------------------------------------------------------------------
  const browser = typeof document !== 'undefined' && typeof location !== 'undefined';
  const sandbox = browser && (((typeof window === 'object' && window.PIPlannerConfig?.sandboxOnly !== false)) || ['sandbox', 'demo'].some(p => new URLSearchParams(location.search).get(p) === '1'));
  if (!sandbox) { if (typeof window !== 'undefined') window.PIPlannerReleaseAgent = api; return; }

  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rtl = value => /[؀-ۿ]/.test(String(value)) ? ' dir="rtl"' : '';
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const state = { open: false, today: onWorkday(localToday()), view: 'brief', report: null, done: new Set(), draft: null, fullRoadmap: false, thinking: false, calendars: null };
  const realToday = () => onWorkday(localToday());
  const sample = () => window.PIPlannerDemo?.sample;
  const basket = () => document.querySelector('#basket')?.value || defaultBasket();
  const calendars = () => (state.calendars ||= sandboxCalendars(sample()?.resources, realToday()));

  function evaluateNow() {
    const calendar = calendars()[basket()];
    if (!calendar) return null;
    return evaluate({ calendar, today: state.today, stories: sample()?.stories, capacities: sample()?.capacities, bugs: window.PIPlannerDemo?.bugs?.(), done: state.done });
  }

  let panel, button;
  // The launcher sits in the top header, before search (the sandbox banner is hidden in the planner).
  function ensureButton() {
    const header = document.querySelector('.workspace > header'); if (!header) return;
    button = header.querySelector('#release-agent-open');
    if (!button) {
      button = document.createElement('button'); button.type = 'button'; button.id = 'release-agent-open'; button.className = 'ra-launch';
      button.setAttribute('aria-controls', 'release-agent'); button.onclick = () => toggle(!state.open);
      // Only the sandbox has it: PI Planner itself has no Release agent yet.
      button.title = 'Sandbox preview: PI Planner doesn’t have a Release agent yet.';
      header.insertBefore(button, header.querySelector(':scope > .search'));
    }
    const day = evaluateNow(), count = day?.needing || 0;
    button.innerHTML = `<span class="ra-spark" aria-hidden="true">✦</span>Release agent<span class="ra-preview">preview</span>${count ? `<span class="ra-badge" aria-label="${count} items">${count}</span>` : ''}`;
    button.setAttribute('aria-expanded', String(state.open));
  }

  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement('aside'); panel.id = 'release-agent'; panel.className = 'ra'; panel.hidden = true;
    panel.setAttribute('aria-label', 'Release agent');
    document.body.append(panel);
    panel.addEventListener('click', onClick);
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && state.open) toggle(false); });
    return panel;
  }

  function toggle(open) {
    state.open = open; ensurePanel().hidden = !open;
    document.body.classList.toggle('ra-open', open);
    if (open) think(); ensureButton();
  }

  // A short "reading" pause so the brief reads as the agent's work; skipped when reduced motion is preferred.
  function think() {
    if (reducedMotion()) { state.thinking = false; render(); return; }
    state.thinking = true; render();
    clearTimeout(think.timer); think.timer = setTimeout(() => { state.thinking = false; render(); }, 650);
  }

  function nudgeCard(n) {
    const keys = n.keys.slice(0, 10).map(k => `<button type="button" class="ra-key" data-key="${esc(k)}" title="Show ${esc(k)} in the planner">${esc(k)}</button>`).join('');
    const more = n.keys.length > 10 ? `<span class="ra-more">+${n.keys.length - 10} more</span>` : '';
    const open = state.draft === n.doneKey;
    const actions = [n.draft ? `<button type="button" data-draft="${esc(n.doneKey)}" aria-expanded="${open}">${open ? 'Hide draft' : n.people?.length > 1 ? `Draft ${n.people.length} messages` : 'Draft message'}</button>` : '',
      n.report ? `<button type="button" data-report="${esc(n.report)}">Open report</button>` : '',
      n.level !== 'info' ? `<button type="button" data-done="${esc(n.doneKey)}">Mark done</button>` : ''].join('');
    return `<li class="ra-nudge is-${n.level}"><p>${esc(n.text)}</p>${keys || more ? `<div class="ra-keys">${keys}${more}</div>` : ''}
      ${actions ? `<div class="ra-actions">${actions}</div>` : ''}
      ${open ? `<div class="ra-draft"><div class="ra-draft-head"><span>Draft only. Nothing is sent.</span><button type="button" data-copy-draft="${esc(n.doneKey)}">Copy</button></div><pre>${esc(n.draft)}</pre></div>` : ''}</li>`;
  }

  function timeline(day) {
    const cal = day.ctx.calendar; if (!cal.stages.length) return '';
    const total = cal.workingDays, now = day.today;
    let at = now < cal.start ? 0 : now > cal.end ? 100 : (workdaysUntil(cal.start, now) + 0.5) / total * 100;
    at = Math.max(0, Math.min(100, at));
    const segs = cal.stages.map(s => `<span class="ra-seg ${s.end < now ? 'is-past' : now >= s.start && now <= s.end ? 'is-now' : ''}" style="flex:${s.workingDays}" title="${esc(`${s.id}: ${dayLabel(s.start)} to ${dayLabel(s.end)}, ${s.workingDays} working days`)}">${pad(s.index)}</span>`).join('');
    const unknown = cal.unknown.map(id => `<span class="ra-seg is-unknown" title="${esc(id)}: working days unknown">${esc(id.split('-')[1])}?</span>`).join('');
    return `<div class="ra-timeline" aria-label="Basket ${esc(cal.basket)} stages"><div class="ra-track">${segs}${unknown}<i class="ra-now" style="left:${at}%" aria-hidden="true"></i></div>
      <div class="ra-dates"><span>${esc(persianDate(cal.start))}</span><span>${esc(cal.end ? persianDate(cal.end) : '')}</span></div></div>`;
  }

  function roadmapList(day) {
    const items = state.fullRoadmap ? day.roadmap : day.roadmap.filter(o => o.state !== 'past').slice(0, 6);
    return `<ol class="ra-roadmap">${items.map(o => `<li class="is-${o.state}"><button type="button" data-jump="${o.from.getTime()}" title="${esc(o.purpose)}">
      <span class="ra-when">${esc(dayLabel(o.from))}</span><span class="ra-what">${esc(o.title)}<small>${esc(o.who)}${o.state === 'now' ? ' · now' : o.state === 'next' ? ` · ${esc(inDays(workdaysUntil(day.today, o.from)))}` : ''}</small></span></button></li>`).join('')}</ol>
      <button type="button" class="ra-link" data-full-roadmap>${state.fullRoadmap ? 'Show what’s next only' : `Show the full roadmap (${day.roadmap.length} steps)`}</button>`;
  }

  function briefView(day) {
    const sections = [];
    if (day.watch.length) sections.push(`<section><h3>Every day</h3><ul class="ra-nudges">${day.watch.map(nudgeCard).join('')}</ul></section>`);
    day.active.forEach(o => sections.push(`<section><h3>${esc(o.title)} <small>${esc(o.who)}</small></h3><p class="ra-purpose">${esc(o.purpose)}</p><ul class="ra-nudges">${o.nudges.map(nudgeCard).join('') || '<li class="ra-nudge is-info"><p>All done here.</p></li>'}</ul></section>`));
    if (!day.watch.length && !day.active.length) sections.push(`<section><p class="ra-quiet">No ceremony today. Next up: ${esc(day.upcoming[0] ? `${day.upcoming[0].title}, ${inDays(day.upcoming[0].inDays)}` : 'nothing on the roadmap')}.</p></section>`);
    return `<div class="ra-say"><span class="ra-avatar" aria-hidden="true">✦</span><p>${esc(day.intro)}</p></div>
      ${sections.join('')}
      <section><h3>Reports for today</h3><div class="ra-reports">${day.reports.map(r => `<button type="button" data-report="${esc(r.id)}" data-stage="${esc(r.stage?.id || '')}">${esc(r.title)}</button>`).join('')}</div></section>
      <section><h3>Roadmap</h3>${timeline(day)}${roadmapList(day)}</section>`;
  }

  function reportView(day) {
    const stage = day.ctx.calendar.stages.find(s => s.id === state.report.stage);
    const r = report(state.report.id, day, stage); state.report.text = reportText(r);
    const table = t => `<div class="ra-table-scroll"><table><thead><tr>${t.head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows.length ? t.rows.map(row => `<tr>${row.map(v => `<td${rtl(v)}>${esc(v)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${t.head.length}" class="ra-empty">None</td></tr>`}</tbody></table></div>`;
    return `<div class="ra-report-head"><button type="button" class="ra-link" data-back>← Back to today’s brief</button><button type="button" data-copy-report>Copy report</button></div>
      <h3 class="ra-report-title">${esc(r.title)}</h3><p class="ra-report-sub">${esc(r.subtitle)}</p>
      ${r.sections.map(sec => `<section><h4>${esc(sec.heading)}</h4>${(sec.lines || []).map(line => `<p>${esc(line)}</p>`).join('')}${sec.table ? table(sec.table) : ''}</section>`).join('')}`;
  }

  function render() {
    if (!panel || !state.open) return;
    const day = evaluateNow(), isToday = sameDay(state.today, realToday());
    const head = `<header class="ra-head"><div><h2><span class="ra-spark" aria-hidden="true">✦</span> Release agent</h2><p>Basket ${esc(basket())} · Sandbox preview, not in PI Planner yet · simulated with sample data, nothing leaves this browser</p></div>
      <button type="button" class="ra-close" data-close aria-label="Close the release agent">×</button></header>
      <div class="ra-day" role="group" aria-label="Simulated day"><button type="button" data-step="-1" aria-label="Previous working day">‹</button>
      <div><small>${isToday ? 'Today' : 'Simulated day'}</small><strong>${esc(dayLabel(state.today))}</strong></div>
      <button type="button" data-step="1" aria-label="Next working day">›</button><button type="button" class="ra-link" data-today ${isToday ? 'disabled' : ''}>Back to today</button></div>`;
    let body;
    if (!day) body = `<p class="ra-quiet">Basket ${esc(basket())} has no calendar in the sandbox.</p>`;
    else if (state.thinking) body = `<div class="ra-thinking" role="status"><span class="ra-avatar" aria-hidden="true">✦</span><ul><li>Reading the basket ${esc(basket())} calendar…</li><li>Checking ${plural(day.ctx.stories.length, 'story', 'stories')} and ${plural(day.ctx.bugs.length, 'bug')}…</li><li>Matching the release playbook…</li></ul></div>`;
    else body = state.view === 'report' && state.report ? reportView(day) : briefView(day);
    const scroll = panel.querySelector('.ra-body')?.scrollTop || 0;  // planner edits re-render the panel; keep the reader's place
    panel.innerHTML = `${head}<div class="ra-body">${body}</div>`;
    panel.querySelector('.ra-body').scrollTop = scroll;
  }

  async function copy(text, buttonEl) {
    try { await navigator.clipboard.writeText(text); buttonEl.textContent = 'Copied'; }
    catch { buttonEl.textContent = 'Copy failed'; }
    setTimeout(() => { buttonEl.textContent = buttonEl.matches('[data-copy-report]') ? 'Copy report' : 'Copy'; }, 1600);
  }

  function showStory(key) {
    const story = sample()?.stories.find(s => s['Issue Key'] === key);
    if (!story) return;  // bugs live in Bug mode
    const team = document.querySelector('#team'), basketSelect = document.querySelector('#basket'), search = document.querySelector('#search');
    if (team && team.value !== story.Team) { team.value = story.Team; team.dispatchEvent(new Event('change', { bubbles: true })); }
    if (basketSelect && basketSelect.value !== story.Basket) { basketSelect.value = story.Basket; basketSelect.dispatchEvent(new Event('change', { bubbles: true })); }
    if (search) { search.value = key; search.dispatchEvent(new Event('input', { bubbles: true })); }
    document.querySelector('[data-bug-mode="stories"][aria-pressed="false"]')?.click();  // leave Bug mode so the story shows
  }

  function onClick(event) {
    const el = event.target.closest('button'); if (!el) return;
    const day = evaluateNow();
    const find = key => day && [...day.watch, ...day.active.flatMap(o => o.nudges)].find(n => n.doneKey === key);
    if (el.matches('[data-close]')) toggle(false);
    else if (el.dataset.step) { const next = shiftWorkdays(state.today, Number(el.dataset.step)); setDay(next); }
    else if (el.matches('[data-today]')) setDay(realToday());
    else if (el.dataset.jump) setDay(new Date(Number(el.dataset.jump)));
    else if (el.matches('[data-full-roadmap]')) { state.fullRoadmap = !state.fullRoadmap; render(); }
    else if (el.dataset.key) showStory(el.dataset.key);
    else if (el.dataset.draft) { state.draft = state.draft === el.dataset.draft ? null : el.dataset.draft; render(); }
    else if (el.dataset.copyDraft) copy(find(el.dataset.copyDraft)?.draft || '', el);
    else if (el.dataset.done) { state.done.add(el.dataset.done); render(); ensureButton(); }
    else if (el.dataset.report) { state.view = 'report'; state.report = { id: el.dataset.report, stage: el.dataset.stage || '' }; render(); panel.querySelector('.ra-body').scrollTop = 0; }
    else if (el.matches('[data-back]')) { state.view = 'brief'; state.report = null; render(); }
    else if (el.matches('[data-copy-report]')) copy(state.report?.text || '', el);
  }

  function setDay(date) { state.today = onWorkday(date); state.view = 'brief'; state.draft = null; think(); ensureButton(); }

  // Called by the sandbox after every planner render: keeps the banner button and an open panel in step with the basket
  // and with edits made in the planner.
  function sync() {
    ensurePanel(); ensureButton();
    if (state.open && !state.thinking) render();
  }

  window.PIPlannerReleaseAgent = { ...api, sync, open: () => toggle(true), close: () => toggle(false) };
})();
