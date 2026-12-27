'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'app', 'web');
const readWeb = rel => fs.readFileSync(path.join(WEB, rel), 'utf8');

// Dynamically constructed forbidden tokens so this test file itself stays clean.
const BRAND = 'to' + 'san';
const LEGACY_LINES = ['ex' + 'ir', 'inter' + 'bank', 'bp' + 'ms', 'lo' + 'an', 'ca' + 'rd', 'term' + 'inal', 'mod' + 'ern'];
const LEGACY_SHARED = ['Modern' + 'Bo', 'Internet' + 'Bank', 'Channel' + 'Manager', 'Mobile' + 'Bank'];
const LEGACY_BASKETS = ['40' + '53', '40' + '52', '40' + '54', '40' + '43', '40' + '61'];
const LEGACY_PREFIX = 'pr' + 'd-';
const LEGACY_KEY = 'PR' + 'D-';
const LEGACY_SRV = 'SR' + 'V-';
const LEGACY_CMDB = 'CM' + 'DB-1054652';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

function runSandboxLoader({ config, search = '', when = 'sandbox demo', src = 'demo.js demo-access.js' }) {
  const written = [];
  const context = {
    window: config === undefined ? {} : { PIPlannerConfig: config },
    location: { search },
    URLSearchParams,
    document: {
      currentScript: { dataset: { when, src } },
      write: html => written.push(html),
    },
  };
  vm.runInNewContext(readWeb('sandbox-scripts.js'), context, { filename: 'sandbox-scripts.js' });
  return written;
}

(async () => {
  await test('sandbox-scripts auto-activates sandbox scripts when sandboxOnly is true and search is empty', () => {
    const written = runSandboxLoader({ config: { sandboxOnly: true }, search: '' });
    assert.deepEqual(written, ['<script src="demo.js"><\/script>', '<script src="demo-access.js"><\/script>']);
  });

  await test('sandbox-scripts auto-activates when PIPlannerConfig is absent (fail-safe sandbox default)', () => {
    const written = runSandboxLoader({ config: undefined, search: '' });
    assert.equal(written.length, 2);
  });

  await test('sandbox-scripts keeps tutorial scripts conditional on ?tutorial=1', () => {
    const off = runSandboxLoader({ config: { sandboxOnly: true }, search: '', when: 'tutorial', src: '/tutorial/tutorial-sandbox.js' });
    assert.deepEqual(off, []);
    const on = runSandboxLoader({ config: { sandboxOnly: true }, search: '?tutorial=1', when: 'tutorial', src: '/tutorial/tutorial-sandbox.js' });
    assert.deepEqual(on, ['<script src="/tutorial/tutorial-sandbox.js"><\/script>']);
  });

  await test('sandbox-scripts stays dormant when sandboxOnly is false and no query flag is set', () => {
    const off = runSandboxLoader({ config: { sandboxOnly: false }, search: '' });
    assert.deepEqual(off, []);
    const on = runSandboxLoader({ config: { sandboxOnly: false }, search: '?sandbox=1' });
    assert.equal(on.length, 2);
  });

  await test('team-group-icons exports clean default lines and honors PIPlannerConfig overrides', () => {
    const ctxDefault = { window: {}, document: { createElement: () => ({ innerHTML: '', content: { firstElementChild: null } }) } };
    vm.runInNewContext(readWeb('team-group-icons.js'), ctxDefault, { filename: 'team-group-icons.js' });
    const lines = Array.from(ctxDefault.window.PITeamLines.order);
    assert.deepEqual(lines, ['Platform', 'Payments', 'Channels', 'Data']);
    for (const legacy of LEGACY_LINES) {
      assert.equal(lines.some(l => l.toLowerCase() === legacy), false, `Unexpected legacy line: ${legacy}`);
    }

    const ctxCustom = {
      window: { PIPlannerConfig: { lineOrder: ['Alpha', 'Beta'], lineColors: { Alpha: '#111111', Beta: '#222222' } } },
      document: { createElement: () => ({ innerHTML: '', content: { firstElementChild: null } }) },
    };
    vm.runInNewContext(readWeb('team-group-icons.js'), ctxCustom, { filename: 'team-group-icons.js' });
    assert.deepEqual(Array.from(ctxCustom.window.PITeamLines.order), ['Alpha', 'Beta']);
    assert.equal(ctxCustom.window.PITeamLines.color('Alpha'), '#111111');
  });

  await test('desktop/quick-find-model uses jira.example.com and honors PIPlannerConfig.jiraBaseUrl', () => {
    const modelPath = path.join(WEB, 'desktop', 'quick-find-model.js');
    delete require.cache[require.resolve(modelPath)];
    const model = require(modelPath);
    assert.equal(model.jiraLink('DEV-101'), 'https://jira.example.com/browse/DEV-101');

    const prev = globalThis.PIPlannerConfig;
    try {
      globalThis.PIPlannerConfig = { jiraBaseUrl: 'https://jira.custom.example/' };
      assert.equal(model.jiraLink('DEV-202'), 'https://jira.custom.example/browse/DEV-202');
    } finally {
      if (prev === undefined) delete globalThis.PIPlannerConfig;
      else globalThis.PIPlannerConfig = prev;
    }
  });

  await test('core HTML pages include /org-config.js first and have zero legacy branding or intro links', () => {
    const pages = ['login.html', 'index.html', 'choose-team.html', 'planner.html'];
    for (const page of pages) {
      const html = readWeb(page);
      const cfgIdx = html.indexOf('/org-config.js');
      const firstScriptIdx = html.toLowerCase().indexOf('<script');
      assert.ok(cfgIdx > 0, `${page} must load /org-config.js`);
      assert.ok(cfgIdx < firstScriptIdx + 20, `${page} must load /org-config.js as the first script`);
      assert.equal(html.toLowerCase().includes(BRAND), false, `${page} must not reference legacy brand`);
      assert.equal(html.includes(LEGACY_PREFIX), false, `${page} must not contain legacy team prefix`);
      assert.equal(html.toLowerCase().includes('tos' + 'an-intro'), false, `${page} must not load intro film`);
    }
    const indexHtml = readWeb('index.html');
    assert.ok(indexHtml.includes('12 TEAMS'));
    for (const l of ['PLATFORM', 'PAYMENTS', 'CHANNELS', 'DATA']) {
      assert.ok(indexHtml.includes(`data-line="${l}"`), `index.html missing line ${l}`);
    }
    const loginHtml = readWeb('login.html');
    assert.ok(loginHtml.includes('entry-brand-emblem'));
    assert.ok(loginHtml.includes('<svg'));
    assert.ok(loginHtml.includes('jira.example.com'));
  });

  await test('rto-train.js and tools/rto-train/main.js default to clean 4-line array', () => {
    const trainBundle = readWeb('rto-train.js');
    assert.ok(trainBundle.includes('["PLATFORM","PAYMENTS","CHANNELS","DATA"]'));
    assert.equal(trainBundle.includes('"EX' + 'IR"'), false);
    const trainMain = fs.readFileSync(path.join(ROOT, 'tools', 'rto-train', 'main.js'), 'utf8');
    assert.ok(trainMain.includes("['PLATFORM', 'PAYMENTS', 'CHANNELS', 'DATA']"));
    assert.equal(trainMain.includes("'EX" + "IR'"), false);
  });

  await test('login-session.js routes straight to sandbox without probing /api/jira/status when sandboxOnly is true', async () => {
    let fetchCalls = 0;
    const listeners = {};
    const links = [{ href: 'login.html', attrs: { href: 'login.html' }, setAttribute(k, v) { this.attrs[k] = v; if (k === 'href') this.href = v; } }];
    const context = {
      window: { PIPlannerConfig: { sandboxOnly: true }, location: { replace() {} } },
      localStorage: { setItem() {} },
      document: {
        currentScript: { dataset: { entry: 'welcome' } },
        readyState: 'complete',
        querySelectorAll: () => links,
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
      },
      fetch: async () => { fetchCalls += 1; throw new Error('should not call fetch'); },
    };
    vm.runInNewContext(readWeb('login-session.js'), context, { filename: 'login-session.js' });
    assert.equal(links[0].href, 'choose-team.html?sandbox=1');
    assert.equal(await context.window.PIPlannerEntry.destination(), 'choose-team.html?sandbox=1');
    assert.equal(fetchCalls, 0);
  });

  await test('login.js mounts sandbox persona sign-in with zero live Jira API calls', async () => {
    const makeEl = (tag = 'div') => {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        id: '',
        textContent: '',
        innerHTML: '',
        hidden: false,
        disabled: false,
        type: '',
        dataset: {},
        attrs: {},
        style: {},
        children: [],
        listeners: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        addEventListener(ev, fn) { this.listeners[ev] = fn; },
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = [...nodes]; },
        click() { if (this.listeners.click) this.listeners.click({ preventDefault() {} }); },
      };
      return el;
    };
    const els = {
      '#entry-server-label': makeEl('span'),
      '.entry-eyebrow': makeEl('p'),
      '.entry-heading h1': makeEl('h1'),
      '.entry-form': makeEl('form'),
      '.entry-sandbox': makeEl('div'),
    };
    const root = makeEl('div');
    root.querySelector = sel => els[sel] || null;
    let fetchCalls = 0;
    let navigatedTo = null;
    const context = {
      URL,
      window: {
        PIPlannerConfig: {
          sandboxOnly: true,
          jiraBaseUrl: 'https://jira.example.com',
          sampleUsers: ['alex.morgan', 'jordan.lee', 'sam.taylor'],
        },
        PIPlannerLoginReady: Promise.resolve(true),
        PIPlannerNavigation: { go: target => { navigatedTo = target; } },
        location: { assign: target => { navigatedTo = target; } },
      },
      localStorage: { getItem: () => null, setItem() {} },
      document: {
        getElementById: id => id === 'login-root' ? root : { content: { cloneNode: () => makeEl('div') } },
        createElement: tag => makeEl(tag),
      },
      fetch: async () => { fetchCalls += 1; throw new Error('must not call live Jira in sandboxOnly'); },
    };
    vm.runInNewContext(readWeb('login.js'), context, { filename: 'login.js' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetchCalls, 0);
    assert.equal(els['#entry-server-label'].textContent, 'jira.example.com · Sandbox mode');
    assert.equal(els['.entry-sandbox'].hidden, true);
    const [wrap, enter] = els['.entry-form'].children;
    assert.equal(wrap.children[1].children.length, 3);
    assert.equal(wrap.children[1].children[0].textContent, 'Alex Morgan');
    enter.click();
    assert.equal(navigatedTo, 'choose-team.html?sandbox=1');
  });

  await test('no non-demo web file leaks legacy brand, team prefix, basket IDs, or shared team names', () => {
    const tokens = [BRAND, LEGACY_PREFIX, LEGACY_KEY, LEGACY_SRV, LEGACY_CMDB, ...LEGACY_SHARED];
    const basketRe = new RegExp(`\\b(${LEGACY_BASKETS.join('|')})\\b`);
    const bad = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === 'vendor' || entry.name === 'tutorial') continue;
          walk(path.join(dir, entry.name));
        } else {
          if (/^demo.*\.js$/i.test(entry.name)) continue;
          if (!/\.(html|js|css|json|svg|txt)$/i.test(entry.name)) continue;
          const full = path.join(dir, entry.name);
          const text = fs.readFileSync(full, 'utf8');
          const lower = text.toLowerCase();
          for (const tok of tokens) {
            if (lower.includes(tok.toLowerCase())) {
              bad.push(`${path.relative(ROOT, full)}: ${tok}`);
            }
          }
          if (basketRe.test(text)) {
            bad.push(`${path.relative(ROOT, full)}: legacy basket`);
          }
        }
      }
    };
    walk(WEB);
    assert.deepEqual(bad, []);
  });

  await test('all classic scripts in planner.html (including sandbox data-src) compile in one shared vm.Context without lexical collisions', () => {
    const html = readWeb('planner.html');
    const scriptUrls = [];
    const tagRe = /<script\b([^>]*)>/gi;
    let m;
    while ((m = tagRe.exec(html)) !== null) {
      const attrs = m[1];
      if (/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
      const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!srcMatch) continue;
      const rawSrc = srcMatch[1];
      const cleanSrc = rawSrc.split('?')[0].replace(/^\/+/, '');
      if (cleanSrc === 'org-config.js') continue;
      scriptUrls.push(cleanSrc);
      const whenMatch = /\bdata-when\s*=\s*["']([^"']+)["']/i.exec(attrs);
      const dataSrcMatch = /\bdata-src\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (whenMatch && dataSrcMatch && whenMatch[1].split(/\s+/).includes('sandbox')) {
        for (const extra of dataSrcMatch[1].split(/\s+/).filter(Boolean)) {
          scriptUrls.push(extra.split('?')[0].replace(/^\/+/, ''));
        }
      }
    }
    assert.ok(scriptUrls.includes('dependencies.js'), 'planner.html should include dependencies.js');
    assert.ok(scriptUrls.includes('jira.js'), 'planner.html should include jira.js');
    assert.ok(scriptUrls.includes('demo.js'), 'planner.html should include sandbox data-src demo.js');

    const noop = () => {};
    const makeNode = () => ({
      classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
      dataset: {},
      style: {},
      attrs: {},
      children: [],
      addEventListener: noop,
      removeEventListener: noop,
      setAttribute: noop,
      getAttribute: () => null,
      removeAttribute: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
      append: noop,
      prepend: noop,
      replaceChildren: noop,
      closest: () => null,
      focus: noop,
    });
    const sharedWindow = {
      PIPlannerConfig: {
        sandboxOnly: true,
        jiraBaseUrl: 'https://jira.example.com',
        teamPrefix: 'team-',
        defaultBasket: '2603',
        defaultBasketLabel: '2603 (ASSET-1001)',
      },
      addEventListener: noop,
      removeEventListener: noop,
      dispatchEvent: noop,
      matchMedia: () => ({ matches: false, addEventListener: noop }),
    };
    const sharedContext = vm.createContext({
      window: sharedWindow,
      self: sharedWindow,
      globalThis: undefined,
      location: { search: '', pathname: '/planner.html', href: 'http://127.0.0.1:30/planner.html', origin: 'http://127.0.0.1:30', assign: noop, replace: noop, reload: noop },
      document: {
        documentElement: makeNode(),
        head: makeNode(),
        body: makeNode(),
        currentScript: { dataset: { when: 'sandbox demo', src: '' } },
        readyState: 'loading',
        visibilityState: 'visible',
        addEventListener: noop,
        removeEventListener: noop,
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: () => makeNode(),
        write: noop,
      },
      navigator: { userAgent: 'node', platform: 'Win32' },
      localStorage: { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 },
      sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 },
      URL,
      URLSearchParams,
      Event: class { constructor(type) { this.type = type; } },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      AbortController: class { constructor() { this.signal = {}; } abort() {} },
      performance: { now: () => 0 },
      requestAnimationFrame: noop,
      cancelAnimationFrame: noop,
      setTimeout: () => 0,
      clearTimeout: noop,
      setInterval: () => 0,
      clearInterval: noop,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
      console: { log: noop, warn: noop, error: noop, info: noop, debug: noop },
    });
    sharedContext.globalThis = sharedContext;
    sharedWindow.window = sharedWindow;
    sharedWindow.document = sharedContext.document;
    sharedWindow.location = sharedContext.location;

    const syntaxErrors = [];
    for (const rel of scriptUrls) {
      const code = readWeb(rel);
      try {
        vm.runInContext(code, sharedContext, { filename: rel });
      } catch (err) {
        if (err instanceof SyntaxError || err?.name === 'SyntaxError') {
          syntaxErrors.push(`${rel}: ${err.message}`);
        }
      }
    }
    assert.deepEqual(syntaxErrors, []);
  });

  console.log(`\nALL ${passed} TESTS PASSED`);
})().catch(err => {
  console.error('FAIL', err);
  process.exit(1);
});
