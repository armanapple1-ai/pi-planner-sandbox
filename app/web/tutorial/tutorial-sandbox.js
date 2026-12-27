/* PI Planner tutorial: the practice workspace.
 *
 * Load as the first script of planner.html. Without ?tutorial=1 in the URL it does nothing.
 * With it, this tab becomes a practice copy of PI Planner:
 *  - every /api request is answered here, in the browser, with fictional data that behaves like
 *    imported Jira Stories: Dev Stage drafts, Review pending changes, Cancel and Apply to Jira work
 *    as in real planning, but nothing is sent to Jira or to the PI Planner server;
 *  - the planner's browser storage lives in memory, so saved drafts, filters and layout choices of
 *    the real planner are never read or changed;
 *  - links to Jira and to other pages are turned off, so the practice frame never leaves the page.
 * Reloading the page restores the starting state. ?lesson=<id> picks a lesson's starting state.
 * The bug and batch simulations follow dist/demo.js (Sandbox mode).
 */
(() => {
  const params = new URLSearchParams(location.search);
  if (params.get('tutorial') !== '1') return;
  const lesson = params.get('lesson') || '';

  /* ---------- Browser storage, in memory ---------- */
  const memoryStorage = () => {
    const items = new Map();
    return {
      get length() { return items.size; },
      key: i => [...items.keys()][i] ?? null,
      getItem: k => items.has(String(k)) ? items.get(String(k)) : null,
      setItem: (k, v) => { items.set(String(k), String(v)); },
      removeItem: k => { items.delete(String(k)); },
      clear: () => items.clear(),
    };
  };
  const stores = { localStorage: memoryStorage(), sessionStorage: memoryStorage() };
  Object.entries(stores).forEach(([name, store]) => {
    try { Object.defineProperty(window, name, { configurable: true, get: () => store }); } catch { /* keep the browser's */ }
  });

  /* ---------- Manual stage edits ---------- */
  function stagePlan(dev){return dev===''||/^\d+-0[1-8]$/.test(dev)?{'Dev Stage':dev}:null;}
  const describePlan = plan => Object.entries(plan).map(([label, value]) => `${label.split(' ')[0]} ${value || '(blank)'}`).join(', ');

  /* ---------- Fictional workspace ---------- */
  const teamPrefix = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  const people = {
    alex: ['alex.morgan', 'Alex Morgan'], jordan: ['jordan.lee', 'Jordan Lee'],
    sam: ['sam.taylor', 'Sam Taylor'], maya: ['maya.patel', 'Maya Patel'],
    liam: ['liam.chen', 'Liam Chen'], nina: ['nina.brooks', 'Nina Brooks'],
  };
  const story = (key, summary, service, effort, sprint, status, skill, person, predecessor = '', successor = '', options = {}) => {
    const basket = options.basket || '2603', stage = sprint ? `${basket}-${String(sprint).padStart(2, '0')}` : '';
    return {
      'Issue Key': key, Summary: summary, 'Business Service': service, 'Dev Time': effort,
      ...(stagePlan(stage) || { 'Dev Stage': stage }),
      Status: status, Labels: [skill], Team: options.team || 'Framework', Basket: basket,
      Change: options.change, 'Change Summary': options.changeSummary || service, 'Change BacklogRank': options.rank ?? 1,
      Assignee: people[person][1], 'Assignee ID': people[person][0], Predecessor: predecessor, Successor: successor,
      Source: 'Jira', 'Planning Locked': !!options.locked, 'Stage Draft Version': 0, 'Jira Values': {},
      Priority: options.priority || 'Medium',
      Description: options.description || '',
    };
  };
  const stories = [
    story('DEMO-101', 'تعریف رابط برنامه‌نویسی حساب مشتری', 'Customer accounts', 24, 1, 'Closed', 'java', 'alex', '', 'DEMO-102 DEMO-103', { change: 'DEMO-100', rank: 1 }),
    story('DEMO-102', 'پیاده‌سازی سرویس نمای کلی حساب', 'Customer accounts', 40, 2, 'In Progress', 'java', 'alex', 'DEMO-101', 'DEMO-104', { change: 'DEMO-100', rank: 1 }),
    story('DEMO-103', 'نمایش اطلاعات حساب مشتری', 'Customer accounts', 32, 2, 'Ready to Test', 'dotnet', 'sam', 'DEMO-101', 'DEMO-104', { change: 'DEMO-100', rank: 1 }),
    story('DEMO-104', 'اتصال جزئیات حساب به داشبورد', 'Customer accounts', 48, 3, 'Open', 'dotnet', 'sam', 'DEMO-102 DEMO-103', 'DEMO-105', { change: 'DEMO-100', rank: 1 }),
    story('DEMO-105', 'افزودن فیلترهای فعالیت حساب', 'Customer accounts', 24, 4, 'Open', 'java', 'jordan', 'DEMO-104', '', { change: 'DEMO-100', rank: 1 }),
    story('DEMO-201', 'ایجاد تنظیمات اعلان‌ها', 'Notifications', 16, 1, 'Cancelled', 'java', 'jordan', '', 'DEMO-202', { change: 'DEMO-200', rank: 2 }),
    story('DEMO-202', 'ارسال هشدارهای حساب', 'Notifications', 40, 3, 'In Progress', 'java', 'alex', 'DEMO-201', 'DEMO-203', { change: 'DEMO-200', rank: 2 }),
    story('DEMO-203', 'افزودن تاریخچه اعلان‌ها', 'Notifications', 24, 4, 'Open', 'dotnet', 'sam', 'DEMO-202', '', { change: 'DEMO-200', rank: 2 }),
    story('DEMO-301', 'تعریف رویدادهای ممیزی', 'Audit trail', 32, 2, 'Ready to Implement', 'java', 'jordan', '', 'DEMO-302', { change: 'DEMO-300', rank: 3 }),
    story('DEMO-302', 'ساخت صفحه جست‌وجوی ممیزی', 'Audit trail', 40, 1, 'Open', 'dotnet', 'sam', 'DEMO-301', 'DEMO-303', { change: 'DEMO-300', rank: 3 }),
    story('DEMO-303', 'خروجی گرفتن از گزارش‌های ممیزی', 'Audit trail', 16, 2, 'Open', 'java', 'alex', 'DEMO-302', '', { change: 'DEMO-300', rank: 3 }),
    story('DEMO-401', 'بررسی پایان زمان نشست قدیمی', 'Session reliability', null, 2, 'Open', 'java', 'maya', '', 'DEMO-402', { change: 'DEMO-400', rank: 4, changeSummary: 'کارهای بدون برآورد' }),
    story('DEMO-402', 'فعال نگه‌داشتن نشست‌های جیرا', 'Session reliability', 56, 2, 'Open', 'java', 'maya', 'DEMO-401', '', { change: 'DEMO-400', rank: 4, changeSummary: 'کارهای بدون برآورد' }),
    story('DEMO-501', 'بررسی اولیه فرایند جدید گزارش‌گیری', 'Reporting', null, 0, 'Open', 'dotnet', 'nina', '', '', { change: 'DEMO-500', rank: 5, changeSummary: 'کارهای برنامه‌ریزی‌نشده و بدون برآورد' }),
    story('PAY-101', 'توافق بر قرارداد مجوز پرداخت', 'Payments', 32, 1, 'Closed', 'java', 'liam', '', 'PAY-102', { team: 'Payments', change: 'PAY-100', rank: 1 }),
    story('PAY-102', 'پیاده‌سازی مجوز پرداخت', 'Payments', 72, 2, 'In Progress', 'java', 'liam', 'PAY-101', 'PAY-103', { team: 'Payments', change: 'PAY-100', rank: 1 }),
    story('PAY-103', 'افزودن تلاش مجدد برای صدور مجوز', 'Payments', 64, 2, 'Open', 'java', 'maya', 'PAY-102', 'PAY-104', { team: 'Payments', change: 'PAY-100', rank: 1 }),
    story('PAY-104', 'نمایش شاخص‌های مجوز پرداخت', 'Payments', 48, 3, 'Open', 'dotnet', 'nina', 'PAY-103', '', { team: 'Payments', change: 'PAY-100', rank: 1 }),
    story('PAY-201', 'طراحی گزارش تسویه', 'Settlement', 40, 1, 'Ready to Test', 'dotnet', 'nina', '', 'PAY-202', { team: 'Payments', change: 'PAY-200', rank: 2 }),
    story('PAY-202', 'تولید گزارش تسویه', 'Settlement', 80, 1, 'Open', 'dotnet', 'sam', 'PAY-201', '', { team: 'Payments', change: 'PAY-200', rank: 2 }),
    story('PAY-301', 'مستندسازی مغایرت‌های تطبیق', 'Reconciliation', null, 0, 'Open', 'java', 'jordan', '', '', { team: 'Payments', change: 'PAY-300', rank: 3 }),
    story('MOB-101', 'ایجاد پوسته حساب موبایل', 'Mobile app', 24, 1, 'Closed', 'java', 'maya', '', 'MOB-102', { team: 'MobileApp', basket: '2604', change: 'MOB-100', rank: 1 }),
    story('MOB-102', 'افزودن ورود بیومتریک', 'Mobile app', 40, 2, 'In Progress', 'java', 'maya', 'MOB-101', 'MOB-103', { team: 'MobileApp', basket: '2604', change: 'MOB-100', rank: 1 }),
    story('MOB-103', 'ساخت بررسی‌های اعتماد دستگاه', 'Mobile app', 32, 3, 'Open', 'dotnet', 'nina', 'MOB-102', 'MOB-104', { team: 'MobileApp', basket: '2604', change: 'MOB-100', rank: 1 }),
    story('MOB-104', 'انتشار فرایند حساب موبایل', 'Mobile app', 56, 6, 'Open', 'java', 'liam', 'MOB-103', '', { team: 'MobileApp', basket: '2604', change: 'MOB-100', rank: 1, locked: true }),
    story('MOB-201', 'بررسی اعلان‌های آفلاین', 'Mobile notifications', null, 0, 'Open', 'dotnet', 'nina', '', '', { team: 'MobileApp', basket: '2604', change: 'MOB-200', rank: 2 }),
  ];
  const find = key => stories.find(item => item['Issue Key'] === key);

  const snapshot = (team, basket, resourceKey, tsrCapacity, members, warnings = []) => {
    const totalPlannable = members.reduce((n, p) => n + p[2], 0);
    return { team, basket, resourceKey, tsrCapacity, totalPlannable, warnings, importedAt: 'Tutorial · fictional data',
      people: members.map(([id, name, plannable, technology], i) => ({ id, name, resourceKey: `RES-${basket}-${i + 1}`, plannable,
        skill: [technology === 'dotnet' ? '.NET' : 'Java'], technology, basketHours: tsrCapacity * plannable / totalPlannable })) };
  };
  const resourceState = (basket, stageDays, teams) => ({ teams, config: { enabled: true, basket, devWorkDays: 56, workingHour: 6, stageDays,
    resourceKeys: Object.fromEntries(Object.entries(teams).map(([team, snap]) => [team, snap.resourceKey])) } });
  const capacities = [];
  const addCapacity = (team, basket, values, technology = '') => values.forEach((hours, i) => capacities.push({ team, basket,
    sprint: `${basket}-${String(i + 1).padStart(2, '0')}`, technology, hours: hours ?? null, status: hours == null ? 'unknown' : 'ready', source: 'Tutorial' }));
  addCapacity('Framework', '2603', [120, 120, 120, 120, 120, 120, 0, 0], 'java');
  addCapacity('Framework', '2603', [80, 80, 80, 80, 80, 80, 0, 0], 'dotnet');
  addCapacity('Payments', '2603', [48, 72, 48, 40, 32, 0, 0, 0]);
  addCapacity('MobileApp', '2604', [64, 64, 56, 48, 48, 40, null, null]);
  const workspace = {
    teams: ['Framework', 'Payments', 'MobileApp'], stories, dependencies: [], capacities, stageRules: {}, fullView: false, sharedStageTeams: [],
    resources: {
      '2603': resourceState('2603', [8, 10, 9, 8, 7, 6, 0, 0], {
        Framework: snapshot('Framework', '2603', 'RES-2603-FW', 560, [[...people.alex, 1, 'java'], [...people.jordan, .8, 'java'], [...people.sam, 1, 'dotnet'], [...people.maya, .6, 'java'], [...people.nina, .5, 'dotnet']]),
        Payments: snapshot('Payments', '2603', 'RES-2603-PAY', 240, [[...people.liam, 1, 'java'], [...people.maya, .75, 'java'], [...people.nina, .5, 'dotnet']]),
      }),
      '2604': resourceState('2604', [9, 9, 8, 8, 7, 7, null, null], {
        MobileApp: snapshot('MobileApp', '2604', 'RES-2604-MOB', 320, [[...people.maya, 1, 'java'], [...people.liam, .75, 'java'], [...people.nina, .75, 'dotnet']], ['Stages 2604-07 and 2604-08 have no confirmed working-day allocation.']),
      }),
    },
  };

  /* ---------- Planning writes, as the PI Planner server does them ---------- */
  // /api/stage: a Dev Stage edit is a local draft until Apply to Jira. Choosing the Jira value again cancels it.
  function saveStage(item, stage, origin) {
    if (origin === 'suggestion' && item['Planning Locked']) throw new Error('Story changed or is fixed. Recalculate suggestions.');
    const pending = !!item['Local Dev Stage'];
    const jiraDev = pending ? (item['Jira Dev Stage'] ?? item['Dev Stage'] ?? '') : (item['Dev Stage'] || '');
    if (!pending) item['Jira Stage Values'] = { 'Analysis Stage': item['Analysis Stage'] || '', 'Test Stage': item['Test Stage'] || '' };
    item['Jira Dev Stage'] = jiraDev;
    item['Dev Stage'] = stage;
    item['Stage Draft Version'] = (item['Stage Draft Version'] || 0) + 1;
    if (stage === jiraDev) {
      item['Local Dev Stage'] = false;
      Object.assign(item, item['Jira Stage Values'] || {});
      delete item['Jira Stage Values'];
    } else {
      item['Local Dev Stage'] = true;
      Object.assign(item, stagePlan(stage) || {});
    }
  }
  // /api/pending/discard: back to the values Jira holds. Returns the kinds discarded.
  function discardStory(item, only) {
    const kinds = [];
    if ((!only || only === 'stage') && item['Local Dev Stage']) {
      item['Dev Stage'] = item['Jira Dev Stage'] ?? item['Dev Stage'];
      Object.assign(item, item['Jira Stage Values'] || {});
      delete item['Jira Stage Values'];
      item['Local Dev Stage'] = false;
      item['Stage Draft Version'] = (item['Stage Draft Version'] || 0) + 1;
      kinds.push('stage');
    }
    const queued = item['Jira Values'] || {};
    if ((!only || only === 'fields') && Object.keys(queued).length) {
      Object.entries(queued).forEach(([label, value]) => assignField(item, label, value));
      item['Jira Values'] = {};
      kinds.push('fields');
    }
    return kinds;
  }
  function assignField(item, label, value) {
    if (label === 'Assignee') { item.Assignee = value?.displayName || ''; item['Assignee ID'] = value?.name || ''; }
    else item[label] = value;
  }
  const fieldValue = (item, label) => label === 'Assignee' ? { name: item['Assignee ID'] || '', displayName: item.Assignee || '' } : item[label];
  const comparable = value => JSON.stringify(value && typeof value === 'object' && !Array.isArray(value) ? value.name : value ?? '');

  // Each lesson starts from its own state; reloading the page restores it.
  const lessonStarts = {
    // Three Dev Stage drafts waiting to be reviewed, cancelled or applied.
    pending: () => [['DEMO-104', '2603-04'], ['DEMO-203', '2603-05'], ['DEMO-303', '2603-03']].forEach(([key, stage]) => saveStage(find(key), stage)),
  };
  lessonStarts[lesson]?.();

  /* ---------- Bug mode (same sample as Sandbox mode) ---------- */
  const savedBugs = new Map();
  const sampleBug = (key, summary, status, statusCategory, priority, priorityId, person) => ({ key, summary, status, statusCategory, priority, priorityId,
    assignee: people[person][1], team: `${teamPrefix}Framework`, environment: '2603 (ASSET-1001)' });
  const bugSnapshot = () => ({
    bugs: Object.fromEntries([
      sampleBug('DBUG-11', 'Retry loop never stops after a timeout', 'In Progress', 'indeterminate', 'High', 2, 'maya'),
      sampleBug('DBUG-12', 'Account overview shows a stale balance', 'Closed', 'done', 'Medium', 3, 'alex'),
      sampleBug('DBUG-15', 'Timeout value ignored by the gateway client', 'Open', 'new', 'Highest', 1, 'liam'),
      sampleBug('DBUG-16', 'Gateway logs miss the correlation id', 'Open', 'new', 'Low', 4, 'nina'),
      sampleBug('DBUG-21', 'Alert sent twice for the same event', 'Open', 'new', 'Medium', 3, 'jordan'),
      sampleBug('DBUG-22', 'History page crashes on an empty list', 'Resolved', 'done', 'High', 2, 'sam'),
      sampleBug('DBUG-23', 'Empty-list API returns 500', 'Open', 'new', 'High', 2, 'sam'),
      sampleBug('DBUG-31', 'Login banner overlaps the header on small screens', 'Open', 'new', 'Medium', 3, 'nina'),
      sampleBug('DBUG-32', 'Audit log misses the user id', 'In Progress', 'indeterminate', 'Highest', 1, 'liam'),
      sampleBug('DBUG-33', 'Typo in the account settings label', 'Closed', 'done', 'Low', 4, 'alex'),
      { key: 'DBUG-40', summary: '', status: '', statusCategory: '', priority: '', priorityId: null, assignee: '', team: '', environment: '',
        unavailable: true, warning: 'Not returned by Jira: unavailable or not permitted.' },
    ].map(item => [item.key, item])),
    edges: [['DEMO-102', 'DBUG-11', 'is blocked by'], ['DEMO-102', 'DBUG-12', 'relates to'], ['DEMO-104', 'DBUG-11', 'relates to'],
      ['DBUG-11', 'DBUG-15', 'is blocked by'], ['DBUG-15', 'DBUG-11', 'is blocked by'], ['DBUG-11', 'DBUG-16', 'relates to'], ['DBUG-16', 'DBUG-11', 'relates to'],
      ['DEMO-202', 'DBUG-21', 'relates to'], ['DEMO-203', 'DBUG-22', 'is blocked by'], ['DBUG-22', 'DBUG-23', 'is blocked by'], ['DEMO-105', 'DBUG-40', 'is blocked by']]
      .map(([from, to, relation]) => ({ from, to, relation })),
    other: ['DBUG-31', 'DBUG-32', 'DBUG-33'],
    warnings: ['DBUG-40: Not returned by Jira: unavailable or not permitted.'],
  });

  /* ---------- Batch Issue Creator (same simulation as Sandbox mode) ---------- */
  // A summary containing "fail" is rejected, to show the retry flow.
  const cmdb = (label, key) => ({ label, key });
  const batchOptions = {
    change: { problems: [], fields: {
      Summary: { id: 'summary', kind: 'text', required: true, array: false, options: [] },
      Customer: { id: 'customfield_10116', kind: 'cmdb', required: true, array: false, options: [] },
      'Business Service': { id: 'customfield_10103', kind: 'cmdb', required: true, array: false, options: [] },
      Assignee: { id: 'assignee', kind: 'user', required: true, array: false, options: [] },
      'Primary Customer': { id: 'customfield_10133', kind: 'option', required: true, array: false, options: [{ id: '21', label: 'Primary' }, { id: '22', label: 'Secondary' }] },
      'Change Type': { id: 'customfield_10134', kind: 'option', required: true, array: false, options: [{ id: '31', label: 'Normal' }, { id: '32', label: 'Standard' }, { id: '33', label: 'R&D' }, { id: '34', label: 'V&V' }] } } },
    story: { problems: [], fields: {
      Summary: { id: 'summary', kind: 'text', required: true, array: false, options: [] },
      'Business Service': { id: 'customfield_10103', kind: 'cmdb', required: true, array: false, options: [] },
      Reporter: { id: 'reporter', kind: 'user', required: true, array: false, options: [] },
      'Dev Time': { id: 'customfield_10104', kind: 'number', required: false, array: false, options: [], after: false },
      Candidate: { id: 'customfield_10117', kind: 'option', required: false, array: false, options: [{ id: '51', label: 'Yes' }, { id: '52', label: 'No' }], yes: { id: '51', label: 'Yes' }, no: { id: '52', label: 'No' }, after: false } } },
    user: { name: 'tutorial-user', displayName: 'Tutorial User' }, parentLink: { id: '10600', name: 'Parent-Child', inward: 'child', outward: 'parent' },
    linkTypes: [{ id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' },
      { id: '10200', name: 'Dependency', inward: 'is predecessor of', outward: 'depends on' }],
    defaults: { Customer: 'ACME', Assignee: 'APM', 'Primary Customer': 'Primary', 'Change Type': 'Normal' }, projects: { change: 'CHG', story: 'DEV' },
    known: { Customer: [cmdb('Sample Org', 'ASSET-7002'), cmdb('ACME', 'ASSET-7001')],
      'Change Business Service': [cmdb('Customer accounts', 'ASSET-8101'), cmdb('Notifications', 'ASSET-8102'), cmdb('Payments', 'ASSET-8103')],
      'Story Business Service': [cmdb('Audit trail', 'ASSET-8104'), cmdb('Customer accounts', 'ASSET-8101'), cmdb('Notifications', 'ASSET-8102'), cmdb('Payments', 'ASSET-8103')] },
    warnings: [] };
  const batches = new Map();
  let issueCounter = 900100;
  const linkKey = (row, l) => `${row}|${l.typeId}|${String(l.wording).toLowerCase()}|${l.target}`;
  async function batchRun(plan) {
    await new Promise(resolve => setTimeout(resolve, 900));
    const old = batches.get(plan.id);
    const b = old || { id: plan.id, createdAt: new Date().toISOString(), closed: false, change: { ...plan.change, state: 'pending', error: '', summary: '' }, stories: [] };
    if (!['created', 'existing'].includes(b.change.state)) b.change = { ...plan.change, key: plan.change.mode === 'existing' ? plan.change.key : '', state: 'pending', error: '', summary: '' };
    const change = b.change;
    b.message = '';
    if (change.state === 'pending') {
      if (change.mode === 'existing') Object.assign(change, { state: 'existing', summary: 'تغییر نمونه برای سامانه پرداخت', businessService: cmdb('Payments', 'ASSET-8103') });
      else if (/fail/i.test(change.fields.Summary)) Object.assign(change, { state: 'failed', error: 'Customer: Object not found. (tutorial example)' });
      else Object.assign(change, { key: `CHG-${++issueCounter}`, state: 'created', summary: change.fields.Summary });
    }
    if (change.state === 'failed') { b.status = 'partial'; b.message = 'The Change wasn’t created, so no Stories were created. ' + change.error; batches.set(b.id, b); return { batch: b }; }
    const before = new Map(b.stories.map(s => [s.row, s]));
    b.stories = plan.stories.map(s => {
      const prior = before.get(s.row);
      const created = prior?.key ? prior : { row: s.row, fields: s.fields, key: '', state: 'pending', error: '', parent: { state: 'pending', error: '' }, extra: { state: 'none', error: '' }, links: [] };
      if (!created.key) {
        if (/fail/i.test(s.fields.Summary)) Object.assign(created, { fields: s.fields, state: 'failed', error: 'Business Service: Object not found. (tutorial example — change the summary and retry)' });
        else Object.assign(created, { fields: s.fields, key: `DEV-${++issueCounter}`, state: 'created', error: '', parent: { state: 'verified', error: '' } });
      }
      const kept = new Map((prior?.links || []).filter(l => l.state === 'verified').map(l => [linkKey(s.row, l), l]));
      created.links = [...kept.values(), ...s.links.filter(l => !kept.has(linkKey(s.row, l))).map(l => ({ ...l, state: 'pending', error: '', targetKey: '' }))];
      return created;
    });
    const keyOf = row => b.stories.find(s => s.row === row)?.key;
    b.stories.forEach(s => s.links.forEach(l => {
      if (l.state === 'verified') return;
      const target = l.target.startsWith('#') ? keyOf(Number(l.target.slice(1))) : l.target;
      if (!s.key || !target) Object.assign(l, { state: 'waiting', error: `Waits for ${s.key ? 'Story ' + l.target : 'this Story'} to be created.` });
      else Object.assign(l, { state: 'verified', error: '', targetKey: target });
    }));
    const done = b.stories.every(s => s.state === 'created' && s.links.every(l => l.state === 'verified'));
    const made = b.stories.filter(s => s.key).length;
    b.status = done ? 'done' : 'partial';
    b.message = done ? `${change.state === 'created' ? 'Created ' + change.key + ' and' : 'Under ' + change.key + ':'} ${made} Stor${made === 1 ? 'y' : 'ies'}, all linked and checked in Jira. (Tutorial — nothing was sent to Jira.)`
      : `${made} of ${b.stories.length} Stories created. Some items need attention; retry does only what’s missing. (Tutorial)`;
    batches.set(b.id, b);
    return { batch: b };
  }

  /* ---------- The /api answers ---------- */
  const jiraSession = { connected: true, displayName: 'Tutorial User', username: 'tutorial-user', fields: [], linkTypes: [], mapping: {}, config: {},
    writeMapping: { 'Analysis Stage': 'customfield_analysis', 'Dev Stage': 'customfield_dev', 'Test Stage': 'customfield_test' }, writeConfig: {} };
  const NOT_IN_TUTORIAL = 'This part of PI Planner isn’t part of the tutorial. Nothing was changed.';
  const EDITABLE = ['Summary', 'Assignee', 'Priority', 'Labels', 'Dev Time', 'Business Service'];
  class Refusal extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
  const later = ms => new Promise(resolve => setTimeout(resolve, ms));
  const needStory = key => { const item = find(key); if (!item) throw new Refusal('Story not found. Dependency-only stories are read only.', 404); return item; };

  async function answer(method, path, url, body) {
    if (path === '/api/data') return workspace;
    if (path === '/api/version') return { version: 'Tutorial', name: 'Practice workspace', releaseDate: '', port: location.port };
    if (path === '/api/jira/status' || path === '/api/jira/connect') return jiraSession;
    if (path === '/api/jira/disconnect') throw new Refusal('In the tutorial the Jira connection is simulated and stays on.');
    if (path === '/api/jira/users') return { users: Object.values(people).map(([name, displayName]) => ({ name, displayName })) };
    const preview = path.match(/^\/api\/issues\/([^/]+)\/preview$/);
    if (preview) {
      const item = needStory(decodeURIComponent(preview[1]));
      return { key: item['Issue Key'], summary: item.Summary, status: item.Status, assignee: item.Assignee, reporter: 'Tutorial User', sprint: item['Dev Stage'],
        devTime: item['Dev Time'], businessService: item['Business Service'], labels: item.Labels, description: 'Fictional story for the tutorial.', created: '', updated: '' };
    }
    if (path === '/api/bugs') return savedBugs.get(`${url.searchParams.get('team')}|${url.searchParams.get('basket')}`) || { snapshot: null, fetchedAt: null };
    if (method !== 'POST') {
      if (path === '/api/issue-batches/current') return { batch: [...batches.values()].reverse().find(b => !b.closed) || null };
      if (path === '/api/issue-batches') return { batch: batches.get(url.searchParams.get('id')) || null };
      throw new Refusal(NOT_IN_TUTORIAL, 404);
    }
    switch (path) {
      case '/api/stage': {
        const item = needStory(body.key);
        if (body.origin === 'suggestion' && ((item['Dev Stage'] || '') !== body.expectedStage || (item['Stage Draft Version'] || 0) !== body.expectedRevision))
          throw new Refusal('Story changed or is fixed. Recalculate suggestions.');
        saveStage(item, body.stage || '', body.origin);
        return { message: 'Saved.' };
      }
      case '/api/pending/discard': {
        if (!Array.isArray(body.keys) || !body.keys.length) throw new Refusal('Choose the stories whose pending changes to cancel.');
        const done = [...new Set(body.keys)].filter(key => { const item = find(key); return item && discardStory(item, body.only).length; });
        return { count: done.length, keys: done, message: `Cancelled pending changes for ${done.length} ${done.length === 1 ? 'story' : 'stories'}. Jira has not been changed.` };
      }
      case '/api/jira/write-config': return { message: 'Stage mappings saved.' };
      case '/api/jira/apply-stage': {
        const item = needStory(body.key);
        await later(650);
        if (!item['Local Dev Stage']) throw new Refusal('This Story has no pending Dev Stage edit.');
        if ((item['Stage Draft Version'] || 0) !== body.expectedRevision || (item['Dev Stage'] || '') !== body.expectedStage) throw new Refusal('This Story draft changed. Refresh the pending list before applying it.');
        const plan = stagePlan(item['Dev Stage'] || '');
        if (!plan) throw new Refusal('Choose a valid Dev Stage.');
        Object.assign(item, plan, { 'Jira Dev Stage': plan['Dev Stage'], 'Local Dev Stage': false });
        delete item['Jira Stage Values'];
        return { message: `Saved and verified in Jira: ${describePlan(plan)}. (Tutorial — nothing was sent to Jira.)`, stages: plan, newerDraft: false };
      }
      case '/api/jira/apply-fields': {
        const item = needStory(body.key);
        await later(500);
        const labels = Object.keys(item['Jira Values'] || {});
        item['Jira Values'] = {};
        return { message: `Saved and verified in Jira: ${labels.join(', ')}. (Tutorial — nothing was sent to Jira.)`, fields: labels };
      }
      case '/api/jira/stage-status': return { message: 'No pending Jira save for this Story.' };
      case '/api/field-edit': {
        const item = needStory(body.key), label = body.field;
        if (!EDITABLE.includes(label)) throw new Refusal(`${label} cannot be edited here.`);
        const queued = { ...(item['Jira Values'] || {}) };
        if (body.value === null) {
          if (label in queued) { assignField(item, label, queued[label]); delete queued[label]; }
        } else {
          let value = body.value;
          if (label === 'Summary' && !String(value).trim()) throw new Refusal('Summary cannot be empty.');
          if (label === 'Dev Time') { if (value !== '' && !(Number(value) >= 0)) throw new Refusal('Dev Time must be a number of hours.'); value = value === '' ? null : Number(value); }
          if (label === 'Labels') value = [...new Set(String(value).split(/[,\s]+/).filter(Boolean))].sort();
          const original = label in queued ? queued[label] : fieldValue(item, label);
          assignField(item, label, value);
          if (comparable(value) === comparable(original)) delete queued[label]; else queued[label] = original;
        }
        item['Jira Values'] = queued;
        return { message: Object.keys(queued).length ? 'Edit saved locally. Jira has not been changed.' : 'Saved.', story: item };
      }
      case '/api/description': needStory(body.key).Description = String(body.description || ''); return { message: 'Description saved.' };
      case '/api/planning-lock': needStory(body.key)['Planning Locked'] = !!body.locked; return { message: 'Planning lock updated.' };
      case '/api/stages/clear': {
        const rows = stories.filter(item => item.Team === body.team && item.Basket === body.basket && item['Dev Stage']);
        rows.forEach(item => saveStage(item, ''));
        return { message: `Cleared ${rows.length} story stages. Use Apply to Jira to publish them.`, count: rows.length };
      }
      case '/api/story': {
        if (!body['Issue Key'] || find(body['Issue Key'])) throw new Refusal('Enter a unique issue key.');
        stories.push({ ...body, Source: 'Manual', Predecessor: '', Successor: '', Description: '', 'Jira Values': {},
          Labels: String(body.Labels || '').split(/[;,\s]+/).filter(Boolean), 'Dev Time': body['Dev Time'] === '' ? null : Number(body['Dev Time']) });
        return { message: 'Story added.' };
      }
      case '/api/view-settings': workspace.fullView = !!body.fullView; return { message: body.fullView ? 'Full view turned on.' : 'Full view turned off.', fullView: workspace.fullView };
      case '/api/jira/refresh': {
        await later(900);
        const rows = stories.filter(item => item.Team === body.team && item.Basket === body.basket);
        return { resources: { success: true }, warnings: [], message: `Imported ${rows.length} Jira Stories. Preserved ${rows.filter(item => item['Local Dev Stage']).length} local sprint edits. (Tutorial — nothing was read from Jira.)` };
      }
      case '/api/jira/bugs': {
        await later(500);
        const snap = body.team === 'Framework' && body.basket === '2603' ? bugSnapshot() : { bugs: {}, edges: [], other: [], warnings: [] };
        const result = { snapshot: snap, fetchedAt: new Date().toISOString() };
        savedBugs.set(`${body.team}|${body.basket}`, result);
        return { ...result, message: `Loaded ${Object.keys(snap.bugs).length} sample bugs. Jira has not been changed.` };
      }
      case '/api/jira/batch/options': return batchOptions;
      case '/api/jira/batch/change': {
        const key = String(body.key || '').trim().toUpperCase();
        if (!/^CHG-\d+$/.test(key)) throw new Refusal(`${key || 'That key'} isn’t a Change in this tutorial. Try CHG-1001.`);
        return { key, summary: 'تغییر نمونه برای سامانه پرداخت', businessService: cmdb('Payments', 'ASSET-8103') };
      }
      case '/api/issue-batches/close': { const b = batches.get(body.id); if (b) b.closed = true; return { message: 'Batch closed.' }; }
      case '/api/jira/batch/resolve': {
        const b = batches.get(body.id), item = body.target === 'change' ? b?.change : b?.stories.find(s => s.row === body.target);
        if (!item) throw new Refusal('That item isn’t waiting for a check.');
        Object.assign(item, body.key ? { key: String(body.key).toUpperCase(), state: 'created', error: '' } : { state: 'pending', error: '' });
        b.message = 'Updated. Retry to finish the batch.';
        return { batch: b };
      }
      case '/api/jira/batch/run': return batchRun(body.batch);
      case '/api/issue-batches/parse': throw new Refusal('Import Excel isn’t available in the tutorial. Fill the rows on the page instead.');
      default: throw new Refusal(NOT_IN_TUTORIAL, 403);
    }
  }

  const reply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  const pageFetch = window.fetch.bind(window);
  window.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return pageFetch(input, options);
    const method = (options.method || input.method || 'GET').toUpperCase();
    let body = {};
    try { body = typeof options.body === 'string' ? JSON.parse(options.body || '{}') : {}; } catch { body = {}; }
    try { return reply(await answer(method, url.pathname, url, body)); }
    catch (error) { return reply({ error: error.message }, error.status || 400); }
  };

  /* ---------- Stay on this page ---------- */
  const stayNote = () => typeof message === 'function' && message('The tutorial stays on this page: links to Jira, downloads and other pages are turned off.');
  const staysHere = a => (a.getAttribute('href') || '#').startsWith('#');
  window.addEventListener('click', e => {
    const a = e.target.closest?.('a[href]');
    if (!a || staysHere(a)) return;
    e.preventDefault();
    if (a.hasAttribute('data-page-transition')) e.stopImmediatePropagation();
    stayNote();
  }, true);
  const anchorClick = HTMLAnchorElement.prototype.click; // Excel export and templates click links made in code.
  HTMLAnchorElement.prototype.click = function () { if (staysHere(this)) return anchorClick.call(this); stayNote(); };
  window.open = () => { stayNote(); return null; };

  // Buttons that only make sense with the real server stay hidden in the tutorial.
  const style = document.createElement('style');
  style.textContent = '#excel-export,#jira-open,.sp-decoration{display:none!important}';
  document.head.append(style);
  window.PIPlannerTutorial = { lesson, stories, stagePlan };
})();
