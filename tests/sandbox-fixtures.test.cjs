'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'app', 'web');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Dynamically constructed forbidden tokens so this test file itself stays clean.
const BRAND_WORDS = ['to' + 'san', 't' + 'sn'];
const LEGACY_BASKETS = ['40' + '51', '40' + '52', '40' + '53', '40' + '54', '40' + '43', '40' + '44', '40' + '61'];
const LEGACY_SHARED = ['Modern' + 'Bo', 'Internet' + 'Bank', 'Channel' + 'Manager', 'Mobile' + 'Bank', 'Branch' + 'way', 'Ex' + 'ir', 'Inter' + 'bank', 'Si' + 'ma'];
const LEGACY_PEOPLE = ['Kar' + 'imi', 'Hosse' + 'ini', 'Rah' + 'imi', 'Nou' + 'ri', 'Ahm' + 'adi', 'Rost' + 'ami', 'Om' + 'id', 'Mi' + 'na', 'Ta' + 'ra'];
const LEGACY_PREFIX = 'pr' + 'd-';
const LEGACY_KEY = 'PR' + 'D-';
const LEGACY_SRV = 'SR' + 'V-';
const LEGACY_CMDB = 'CM' + 'DB-';
const LEGACY_CF_IDS = ['1', '2', '3', '4', '10', '11', '10702', '10900', '11001', '12208', '12319', '12404', '12503', '13402', '15705', '21900', '22700', '22701', '23400', '23401', '28400'];

const EXPECTED_TEAMS = [
  'Framework', 'A-Platform', 'PlatformTest',
  'Payments', 'A-Payments', 'PaymentsTest',
  'WebPortal', 'MobileApp', 'ApiGateway', 'BackOffice',
  'Analytics', 'DataTest',
];
const EXPECTED_LINES = ['Platform', 'Payments', 'Channels', 'Data'];
const EXPECTED_SHARED = ['BackOffice', 'WebPortal', 'ApiGateway', 'MobileApp'];

const FORBIDDEN_RE = new RegExp(
  [
    '\\b(?:' + [...BRAND_WORDS, ...LEGACY_BASKETS, ...LEGACY_SHARED, ...LEGACY_PEOPLE].join('|') + ')\\b',
    '\\b' + LEGACY_PREFIX,
    '\\b' + LEGACY_KEY + '\\d*',
    '\\b' + LEGACY_SRV + '\\d*',
    LEGACY_CMDB + '\\d+',
    'custom' + 'field_(?:' + LEGACY_CF_IDS.join('|') + ')\\b',
  ].join('|'),
  'i'
);

const EXPECTED_PERSIAN_FORBIDDEN = [
  '\u0645\u062f\u0631\u0646', // modern
  '\u062a\u0648\u0633\u0646', // brand
  '\u0628\u0627\u0646\u06a9', // bank
  '\u0633\u06cc\u0645\u0627', // legacy service
  '\u0627\u06a9\u0633\u06cc\u0631', // legacy line
];

function findForbidden(text, allowFirstName = false) {
  const hits = [];
  const rx = allowFirstName
    ? new RegExp(
        [
          '\\b(?:' + [...BRAND_WORDS, ...LEGACY_BASKETS, ...LEGACY_SHARED].join('|') + ')\\b',
          '\\b' + LEGACY_PREFIX,
          '\\b' + LEGACY_KEY + '\\d*',
          '\\b' + LEGACY_SRV + '\\d*',
          LEGACY_CMDB + '\\d+',
          'custom' + 'field_(?:' + LEGACY_CF_IDS.join('|') + ')\\b',
        ].join('|'),
        'i'
      )
    : FORBIDDEN_RE;
  const m = rx.exec(text);
  if (m) hits.push(m[0]);
  for (const p of EXPECTED_PERSIAN_FORBIDDEN) {
    if (text.includes(p)) hits.push(p);
  }
  return hits;
}

function makeStorage(seed = {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, String(v)]));
  return {
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: k => map.has(String(k)) ? map.get(String(k)) : null,
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: k => { map.delete(String(k)); },
    clear: () => map.clear(),
    _raw: map,
  };
}

function createSandboxContext({
  config = {
    sandboxOnly: true,
    jiraBaseUrl: 'https://jira.example.com',
    teamPrefix: 'team-',
    defaultBasket: '2603',
    secondaryBasket: '2604',
    defaultCustomer: 'ACME',
    lineOrder: EXPECTED_LINES,
    sharedStageTeams: EXPECTED_SHARED,
    sampleUsers: ['alex.morgan', 'jordan.lee', 'sam.taylor', 'maya.patel', 'liam.chen', 'nina.brooks'],
  },
  search = '',
  pathname = '/planner.html',
  localSeed = {},
  scripts = ['app/web/demo.js', 'app/web/demo-access.js'],
  mockDocument = false,
} = {}) {
  const rawLocal = makeStorage(localSeed);
  const rawSession = makeStorage();
  let liveFetchCalls = 0;
  let reloaded = 0;

  const location = {
    href: `http://127.0.0.1:8787${pathname}${search}`,
    origin: 'http://127.0.0.1:8787',
    pathname,
    search,
    hash: '',
    port: '8787',
    assign(target) { this.href = String(target); },
    replace(target) { this.href = String(target); },
    reload() { reloaded += 1; },
  };

  const windowObj = {
    PIPlannerConfig: config,
    localStorage: rawLocal,
    sessionStorage: rawSession,
    location,
    fetch: async () => { liveFetchCalls += 1; throw new Error('Live fetch must not be called in sandbox mode'); },
    open: () => ({ opened: true }),
    addEventListener: () => {},
    setTimeout: fn => { return 0; },
    clearTimeout: () => {},
  };
  Object.defineProperty(windowObj, 'localStorage', { configurable: true, enumerable: true, writable: true, value: rawLocal });

  const context = {
    window: windowObj,
    globalThis: windowObj,
    location,
    URL,
    URLSearchParams,
    Response,
    Headers,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Intl,
    Map,
    Set,
    Date,
    Math,
    JSON,
    Promise,
    Error,
    TypeError,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    console,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001' },
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    setTimeout: (fn, _ms) => { queueMicrotask(fn); return 0; },
    clearTimeout: () => {},
    performance: { now: () => 0 },
    sessionStorage: rawSession,
    HTMLAnchorElement: function HTMLAnchorElement() {},
    document: mockDocument ? {
      documentElement: {},
      head: { append() {} },
      body: { append() {}, classList: { add() {} } },
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ className: '', textContent: '', setAttribute() {}, append() {} }),
    } : undefined,
    MutationObserver: mockDocument ? class { observe() {} } : undefined,
    isCancelledStory: row => /^(cancelled|canceled)$/i.test(String(row?.Status || '').trim()),
  };
  context.HTMLAnchorElement.prototype = { click() {} };
  Object.defineProperty(context, 'localStorage', {
    configurable: true,
    get: () => windowObj.localStorage,
    set: v => { windowObj.localStorage = v; },
  });
  windowObj.fetch = context.window.fetch;
  vm.createContext(context);
  for (const rel of scripts) {
    vm.runInContext(read(rel), context, { filename: rel });
  }
  return {
    window: windowObj,
    rawLocal,
    rawSession,
    get liveFetchCalls() { return liveFetchCalls; },
    get reloaded() { return reloaded; },
    async api(apiPath, { method = 'GET', body } = {}) {
      const opts = { method };
      if (body !== undefined) {
        opts.body = JSON.stringify(body);
        opts.headers = { 'Content-Type': 'application/json' };
      }
      const res = await windowObj.fetch(apiPath, opts);
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = text; }
      return { ok: res.ok, status: res.status, text, data };
    },
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

(async () => {
  await test('demo.js auto-activates with sandboxOnly: true and empty location.search', async () => {
    const sb = createSandboxContext({ search: '' });
    assert.ok(sb.window.PIPlannerSandbox, 'PIPlannerSandbox should initialize automatically');
    assert.equal(sb.window.PIPlannerSandbox, sb.window.PIPlannerDemo);
    assert.equal(sb.liveFetchCalls, 0);
  });

  await test('demo.js stays dormant when sandboxOnly is false and URL has no sandbox/demo flag', () => {
    const sb = createSandboxContext({ config: { sandboxOnly: false }, search: '' });
    assert.equal(sb.window.PIPlannerSandbox, undefined);
    assert.equal(sb.window.PIPlannerDemo, undefined);
  });

  await test('/api/teams and /api/data return 12 sample teams, baskets 2603/2604, and zero forbidden tokens', async () => {
    const sb = createSandboxContext({ search: '' });
    const teams = await sb.api('/api/teams');
    assert.equal(teams.status, 200);
    assert.deepEqual(Array.from(teams.data.teams), EXPECTED_TEAMS);
    assert.deepEqual(Array.from(teams.data.lineOrder), EXPECTED_LINES);
    assert.deepEqual(findForbidden(teams.text), [], `Forbidden tokens in /api/teams: ${findForbidden(teams.text)}`);

    const data = await sb.api('/api/data');
    assert.equal(data.status, 200);
    assert.deepEqual(Array.from(data.data.teams), EXPECTED_TEAMS);
    assert.deepEqual(Array.from(data.data.lineOrder), EXPECTED_LINES);
    assert.deepEqual(Array.from(data.data.sharedStageTeams), [...EXPECTED_SHARED].sort());
    assert.ok(data.data.resources['2603'], 'Missing basket 2603 resources');
    assert.ok(data.data.resources['2604'], 'Missing basket 2604 resources');
    assert.equal(data.data.resources['2603'].config.objectKey, 'ASSET-1001');
    assert.equal(data.data.resources['2604'].config.objectKey, 'ASSET-1002');
    assert.deepEqual(
      Object.keys(data.data.resources['2603'].teams).sort(),
      [...EXPECTED_TEAMS].sort(),
      'Basket 2603 should include resource snapshots for all 12 sample teams'
    );
    const stages2603 = data.data.capacities.filter(c => c.team === 'Framework' && c.basket === '2603' && c.technology === 'java').map(c => c.sprint);
    assert.deepEqual(stages2603, ['2603-01', '2603-02', '2603-03', '2603-04', '2603-05', '2603-06', '2603-07', '2603-08']);
    assert.deepEqual(findForbidden(data.text), [], `Forbidden tokens in /api/data: ${findForbidden(data.text)}`);
    assert.equal(sb.liveFetchCalls, 0);
  });

  await test('sandbox Jira endpoints return clean white-labeled payloads', async () => {
    const sb = createSandboxContext({ search: '' });
    const calls = [
      ['/api/jira/status', { method: 'POST', body: {} }],
      ['/api/jira/baskets', { method: 'POST', body: {} }],
      ['/api/jira/resources', { method: 'POST', body: { team: 'Framework', basket: '2603' } }],
      ['/api/jira/mover/dashboard', { method: 'POST', body: { team: 'Framework', plannerBasket: '2603' } }],
      ['/api/jira/pi-plan', { method: 'POST', body: { team: 'Framework', basket: '2604' } }],
      ['/api/jira/cto-approval/issues', { method: 'POST', body: { keys: ['DEV-12345', 'DEV-12346', 'DEMO-105'] } }],
      ['/api/jira/calculator/load', { method: 'POST', body: { team: 'Framework', basket: '2603' } }],
      ['/api/jira/batch/options', { method: 'POST', body: {} }],
      ['/api/jira/batch/change', { method: 'POST', body: { key: 'CHG-1001' } }],
      ['/api/jira/bugs', { method: 'POST', body: { team: 'Framework', basket: '2603' } }],
    ];
    for (const [url, opts] of calls) {
      const res = await sb.api(url, opts);
      assert.equal(res.status, 200, `${url} failed with ${res.status}: ${res.text}`);
      assert.deepEqual(findForbidden(res.text), [], `Forbidden token in ${url}: ${findForbidden(res.text)}`);
    }

    const status = await sb.api('/api/jira/status', { method: 'POST', body: {} });
    assert.equal(status.data.mapping['Related Teams'], 'customfield_10101');
    assert.equal(status.data.mapping.Basket, 'customfield_10102');
    assert.equal(status.data.writeMapping['Dev Stage'], 'customfield_10105');

    const baskets = await sb.api('/api/jira/baskets', { method: 'POST', body: {} });
    assert.deepEqual(Array.from(baskets.data.baskets), [
      { basket: '2604', label: '2604 (ASSET-1002)' },
      { basket: '2603', label: '2603 (ASSET-1001)' },
    ]);

    const batchOpts = await sb.api('/api/jira/batch/options', { method: 'POST', body: {} });
    assert.equal(batchOpts.data.defaults.Customer, 'ACME');
    assert.deepEqual(batchOpts.data.projects, { change: 'CHG', story: 'DEV' });
    assert.equal(sb.liveFetchCalls, 0);

    // Also test demo-community, demo-polls, demo-trending, demo-files, demo-combiner adapters cleanly.
    const sbAll = createSandboxContext({
      search: '',
      mockDocument: true,
      scripts: [
        'app/web/demo.js',
        'app/web/demo-access.js',
        'app/web/demo-community.js',
        'app/web/demo-polls.js',
        'app/web/demo-trending.js',
        'app/web/demo-files.js',
        'app/web/combiner-core.js',
        'app/web/demo-combiner.js',
      ],
    });
    const extraCalls = [
      ['/api/community/me', {}],
      ['/api/community/feed', {}],
      ['/api/polls/' + 'sample-poll'.padEnd(24, '0'), {}],
      ['/api/trending', {}],
      ['/api/combiner', {}],
      ['/api/combiner/sample-on-call', {}],
    ];
    for (const [url, opts] of extraCalls) {
      const res = await sbAll.api(url, opts);
      assert.equal(res.status, 200, `${url} failed with ${res.status}: ${res.text}`);
      assert.deepEqual(findForbidden(res.text), [], `Forbidden token in ${url}: ${findForbidden(res.text)}`);
    }
    assert.equal(sbAll.liveFetchCalls, 0);
  });

  await test('demo.js blocks window.open for configured jiraBaseUrl', () => {
    const sb = createSandboxContext({
      config: { sandboxOnly: true, jiraBaseUrl: 'https://jira.custom.example/' },
      search: '',
      mockDocument: true,
      scripts: ['app/web/demo.js'],
    });
    assert.equal(sb.window.open('https://jira.custom.example/browse/DEV-101'), null);
    assert.deepEqual(sb.window.open('https://other.example/page'), { opened: true });
  });

  await test('pi-planner-sandbox-user handoff signs into the chosen persona and signInAs supports dot and hyphen forms', async () => {
    const sb = createSandboxContext({
      search: '',
      localSeed: { 'pi-planner-sandbox-user': 'jordan.lee' },
    });
    assert.equal(sb.window.PIPlannerDemo.identity.username, 'jordan.lee');
    assert.equal(sb.window.PIPlannerDemo.identity.displayName, 'Jordan Lee');

    const access = await sb.api('/api/access');
    assert.equal(access.status, 200);
    assert.equal(access.data.username, 'jordan.lee');
    assert.equal(access.data.owner, false);
    assert.deepEqual(Array.from(access.data.roles), ['planner']);

    sb.window.PIPlannerDemo.signInAs('liam-chen');
    assert.equal(sb.window.PIPlannerDemo.identity.username, 'liam.chen');
    assert.equal(sb.window.PIPlannerDemo.identity.displayName, 'Liam Chen');
    assert.equal(sb.rawLocal.getItem('pi-planner-sandbox-user'), 'liam.chen');
    assert.equal(sb.reloaded, 1);

    const conn = await sb.api('/api/jira/connect', { method: 'POST', body: { username: 'maya.patel' } });
    assert.equal(conn.status, 200);
    assert.equal(conn.data.username, 'maya.patel');
    assert.equal(conn.data.redirect, 'choose-team.html?sandbox=1');
    assert.equal(sb.rawLocal.getItem('pi-planner-sandbox-user'), 'maya.patel');
  });

  await test('tutorial-sandbox.js activates only with ?tutorial=1 and serves clean fixtures', async () => {
    const off = createSandboxContext({ search: '', scripts: ['app/web/tutorial/tutorial-sandbox.js'] });
    assert.equal(off.window.PIPlannerTutorial, undefined);

    const on = createSandboxContext({ search: '?tutorial=1', mockDocument: true, scripts: ['app/web/tutorial/tutorial-sandbox.js'] });
    assert.ok(on.window.PIPlannerTutorial);
    const data = await on.api('/api/data');
    assert.equal(data.status, 200);
    assert.deepEqual(Array.from(data.data.teams), ['Framework', 'Payments', 'MobileApp']);
    assert.ok(data.data.resources['2603']);
    assert.ok(data.data.resources['2604']);
    assert.deepEqual(findForbidden(data.text), [], `Forbidden tokens in tutorial /api/data: ${findForbidden(data.text)}`);

    const bugs = await on.api('/api/jira/bugs', { method: 'POST', body: { team: 'Framework', basket: '2603' } });
    assert.equal(bugs.status, 200);
    assert.deepEqual(findForbidden(bugs.text), []);

    const batch = await on.api('/api/jira/batch/options', { method: 'POST', body: {} });
    assert.equal(batch.data.defaults.Customer, 'ACME');
    assert.deepEqual(batch.data.projects, { change: 'CHG', story: 'DEV' });
    assert.deepEqual(findForbidden(batch.text), []);
  });

  await test('demo*.js, tutorial/*, ai-agents-demo.json, pi-plan.js, and pi_plan.py contain zero forbidden tokens', () => {
    const demoFiles = fs.readdirSync(WEB).filter(f => /^demo.*\.js$/i.test(f)).map(f => path.join('app', 'web', f));
    const tutorialFiles = fs.readdirSync(path.join(WEB, 'tutorial')).map(f => path.join('app', 'web', 'tutorial', f));
    const targets = [...demoFiles, ...tutorialFiles, path.join('app', 'web', 'ai-agents-demo.json'), path.join('app', 'web', 'pi-plan.js'), path.join('app', 'pi_plan.py')];
    const failures = [];
    for (const rel of targets) {
      const text = read(rel);
      const allowFirstName = rel.endsWith('ai-agents-demo.json');
      const hits = findForbidden(text, allowFirstName);
      if (hits.length) failures.push(`${rel}: ${hits.join(', ')}`);
    }
    assert.deepEqual(failures, []);

    for (const page of ['index.html', 'lesson.html']) {
      const html = read(path.join('app', 'web', 'tutorial', page));
      assert.ok(html.includes('/org-config.js'), `tutorial/${page} must include /org-config.js`);
    }
    assert.ok(read(path.join('app', 'web', 'pi-plan.js')).includes("secondaryBasket) || '2604'"));
    assert.ok(read(path.join('app', 'pi_plan.py')).includes("org_config.get('secondaryBasket', '2604')"));
  });

  console.log(`\nALL ${passed} TESTS PASSED`);
})().catch(err => {
  console.error('FAIL', err);
  process.exit(1);
});
