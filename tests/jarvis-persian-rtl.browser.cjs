// Headless Edge test verifying Jarvis UI Persian text standard compliance (docs/persian-text.md):
// 1. Serves /b-nazanin-bold.woff2 (font/woff2) from the real Jarvis DashboardHttpServer and loads "Planner Persian".
// 2. Whole-text RTL detection for Persian blocks opening with a Latin issue key (e.g. DEV-471338).
// 3. Computed typography rules: direction, text-align, letter-spacing, font-style, text-transform, line-height >= 1.8,
//    and Latin UI fonts listed before "Planner Persian".
// 4. Latin keys, codes, versions, emails, and URLs isolated in <bdi dir="ltr"> with unicode-bidi: isolate and
//    white-space: nowrap; Jira issue keys linked to pi-planner://story/<KEY>.
// 5. Persian prose digits converted to Persian while digits inside Latin tokens stay ASCII.
// 6. Persian ordered lists render as <ol dir="rtl" lang="fa"> with computed list-style-type: persian and direction: rtl.
// 7. ZWNJ (U+200C) in words like "می‌شود" and "داده‌ها" preserved verbatim in textContent.
// 8. HTML/XSS payloads remain escaped text inside Persian blocks.
// Run: node tests/jarvis-persian-rtl.browser.cjs
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { launch, killTree } = require('./cdp-edge.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const JARVIS_SRC = path.join(REPO_ROOT, 'jarvis', 'src');

const SERVER_BOOTSTRAP = `
import json, sys
from pathlib import Path
from jarvis.app import JarvisHost

data_dir = Path(sys.argv[1])
host = JarvisHost(
    data_dir,
    mode="simulation",
    enable_ipc=False,
    enable_http=True,
    http_port=0,
    start_scheduler=False,
    start_hermes_async=False,
)
host.start()
try:
    print(json.dumps({
        "base_url": host.base_url,
        "dashboard_url": host.dashboard_url,
        "token": host.session_token,
    }), flush=True)
    sys.stdin.readline()
finally:
    host.stop()
`;

async function startJarvisServer(dataDir) {
  const proc = spawn('py', ['-c', SERVER_BOOTSTRAP, dataDir], {
    cwd: path.join(REPO_ROOT, 'jarvis'),
    env: { ...process.env, PYTHONPATH: JARVIS_SRC, PYTHONIOENCODING: 'utf-8' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killTree(proc);
      reject(new Error(`Timed out waiting for Jarvis server. stderr: ${stderr}`));
    }, 15000);

    const rl = readline.createInterface({ input: proc.stdout });
    rl.once('line', line => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line));
      } catch (err) {
        killTree(proc);
        reject(new Error(`Invalid server handshake: ${line}\nstderr: ${stderr}`));
      }
    });
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Jarvis server exited early (${code}). stderr: ${stderr}`));
    });
  });

  async function stop() {
    try { proc.stdin.end('\n'); } catch (_) {}
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        killTree(proc);
        resolve();
      }, 4000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { ...info, stop };
}

async function apiJson(baseUrl, token, method, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} failed (${res.status}): ${text}`);
  return text ? JSON.parse(text) : {};
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-persian-rtl-'));
  let server = null;
  let browser = null;

  try {
    server = await startJarvisServer(tmpDir);

    // Complete first-run setup in simulation mode so the dashboard opens directly.
    await apiJson(server.base_url, server.token, 'POST', '/api/settings/complete-wizard', {
      mode: 'simulation',
      ui: { language: 'en' },
    });

    const persianMixed =
      'DEV-471338 را برای تیم Framework بررسی کن و گزارش نسخه v1.2.3 را با تعداد 12 مورد به jarvis@ai.invalid و https://docs.example.invalid/guide ارسال کن تا داده‌ها به‌روز می‌شود.';
    const persianList =
      'مراحل بررسی DEV-471338:\n1. بررسی تغییرات تیم Framework و داده‌ها\n2. ارسال گزارش به jarvis@ai.invalid که انجام می‌شود\n3. تایید نهایی مورد 2 و ارسال <img src=x onerror="window.__xss=1">';
    const englishControl = 'Sprint review for DEV-471338 with Framework team';

    await apiJson(server.base_url, server.token, 'POST', '/api/memory', {
      category: 'decision',
      title: 'mixed-rtl-case',
      content: persianMixed,
    });
    await apiJson(server.base_url, server.token, 'POST', '/api/memory', {
      category: 'procedural',
      title: 'persian-list-case',
      content: persianList,
    });
    await apiJson(server.base_url, server.token, 'POST', '/api/memory', {
      category: 'episodic',
      title: 'english-ltr-case',
      content: englishControl,
    });

    // Also submit a real Persian instruction opening with a Latin key into Conversations.
    await apiJson(server.base_url, server.token, 'POST', '/api/capture/forward', {
      user_instruction: 'DEV-471338 را برای تیم Framework بررسی کن و گزارش را به jarvis@ai.invalid ارسال کن',
      sync: true,
    });

    // Verify font asset served over loopback with font/woff2 content type.
    const fontResp = await fetch(`${server.base_url}/b-nazanin-bold.woff2`);
    assert.equal(fontResp.status, 200, 'Expected /b-nazanin-bold.woff2 to return HTTP 200');
    assert.match(
      fontResp.headers.get('content-type') || '',
      /^font\/woff2\b/i,
      'Expected /b-nazanin-bold.woff2 Content-Type to be font/woff2'
    );
    const fontBytes = await fontResp.arrayBuffer();
    assert.ok(fontBytes.byteLength > 1000, 'Expected non-trivial woff2 font payload');

    browser = await launch();
    const page = await browser.newPage();
    await page.size(1366, 900);
    await page.goto(server.dashboard_url);
    await page.waitFor('document.querySelector("#main-nav .nav-item[data-view=\\"memory\\"]")');

    // Open Memory view to inspect mixed Persian prose, Persian ordered list, and English control block.
    await page.eval('document.querySelector("#main-nav .nav-item[data-view=\\"memory\\"]").click()');
    await page.waitFor('document.querySelectorAll("#memory-tbody tr").length >= 3');

    // Wait for fonts to finish loading so "Planner Persian" status can be inspected.
    const fontInfo = await page.eval(`
      await document.fonts.ready;
      const faces = [...document.fonts].filter(f => f.family.replace(/['"]/g, '') === 'Planner Persian');
      const rules = [];
      for (const sheet of document.styleSheets) {
        for (const rule of sheet.cssRules || []) {
          if (rule.cssText && rule.cssText.includes('@font-face') && rule.cssText.includes('Planner Persian')) {
            rules.push(rule.cssText);
          }
        }
      }
      return {
        statuses: faces.map(f => f.status),
        unicodeRanges: faces.map(f => f.unicodeRange),
        rules,
      };
    `);
    assert.ok(fontInfo.rules.length >= 1, 'Expected @font-face rule for "Planner Persian" in styles.css');
    assert.match(fontInfo.rules[0], /size-adjust:\s*115%/i, 'Expected size-adjust: 115% on "Planner Persian" @font-face');
    assert.match(fontInfo.rules[0], /U\+0?600-0?6FF/i, 'Expected Persian/Arabic unicode-range on @font-face');
    assert.ok(
      fontInfo.statuses.includes('loaded'),
      `Expected "Planner Persian" font to load, got statuses=${JSON.stringify(fontInfo.statuses)}`
    );

    // Inspect the mixed Persian block opening with DEV-471338.
    const mixed = await page.eval(`
      const row = [...document.querySelectorAll('#memory-tbody tr')].find(tr => tr.textContent.includes('mixed-rtl-case'));
      if (!row) return null;
      const cell = row.querySelector('td[data-label="Content"]');
      const block = cell.querySelector('.persian-block, [dir]');
      const cs = getComputedStyle(block);
      const bdis = [...block.querySelectorAll('bdi')].map(el => {
        const bcs = getComputedStyle(el);
        const link = el.querySelector('a');
        return {
          text: el.textContent,
          dirAttr: el.getAttribute('dir'),
          direction: bcs.direction,
          unicodeBidi: bcs.unicodeBidi,
          whiteSpace: bcs.whiteSpace,
          href: link ? link.getAttribute('href') : null,
        };
      });
      return {
        dirAttr: block.getAttribute('dir'),
        langAttr: block.getAttribute('lang'),
        direction: cs.direction,
        textAlign: cs.textAlign,
        letterSpacing: cs.letterSpacing,
        fontStyle: cs.fontStyle,
        textTransform: cs.textTransform,
        fontFamily: cs.fontFamily,
        lineHeight: parseFloat(cs.lineHeight),
        fontSize: parseFloat(cs.fontSize),
        textContent: block.textContent,
        bdis,
      };
    `);
    assert.ok(mixed, 'Expected mixed-rtl-case memory row');
    assert.equal(mixed.dirAttr, 'rtl', 'Persian block opening with Latin key must have dir="rtl"');
    assert.equal(mixed.langAttr, 'fa', 'Persian block must have lang="fa"');
    assert.equal(mixed.direction, 'rtl', 'Computed direction must be rtl');
    assert.ok(['start', 'right'].includes(mixed.textAlign), `Expected textAlign start/right, got ${mixed.textAlign}`);
    assert.ok(['normal', '0px'].includes(mixed.letterSpacing), `Expected letterSpacing normal/0px, got ${mixed.letterSpacing}`);
    assert.equal(mixed.fontStyle, 'normal', 'Persian font-style must be normal');
    assert.equal(mixed.textTransform, 'none', 'Persian text-transform must be none');
    assert.ok(
      mixed.lineHeight / mixed.fontSize >= 1.8,
      `Expected line-height ratio >= 1.8, got ${mixed.lineHeight / mixed.fontSize}`
    );
    const ffLower = mixed.fontFamily.toLowerCase();
    const persianIdx = ffLower.indexOf('planner persian');
    assert.ok(persianIdx > 0, `Expected Latin UI font before "Planner Persian" in font-family: ${mixed.fontFamily}`);

    // ZWNJ preserved verbatim
    assert.ok(mixed.textContent.includes('داده‌ها'), 'ZWNJ in "داده‌ها" must be preserved');
    assert.ok(mixed.textContent.includes('می‌شود'), 'ZWNJ in "می‌شود" must be preserved');

    // Persian digits in prose; Latin tokens isolated and untouched
    assert.ok(mixed.textContent.includes('۱۲'), `Expected Persian digits "۱۲" in prose: ${mixed.textContent}`);

    for (const token of ['DEV-471338', 'v1.2.3', 'jarvis@ai.invalid', 'https://docs.example.invalid/guide']) {
      const found = mixed.bdis.find(b => b.text === token);
      assert.ok(found, `Expected "${token}" inside <bdi dir="ltr">, got ${JSON.stringify(mixed.bdis)}`);
      assert.equal(found.dirAttr, 'ltr', `${token} must have dir="ltr"`);
      assert.equal(found.direction, 'ltr', `${token} computed direction must be ltr`);
      assert.equal(found.unicodeBidi, 'isolate', `${token} unicode-bidi must be isolate`);
      assert.equal(found.whiteSpace, 'nowrap', `${token} white-space must be nowrap`);
    }
    const prdBdi = mixed.bdis.find(b => b.text === 'DEV-471338');
    assert.equal(prdBdi.href, 'pi-planner://story/DEV-471338', 'Jira issue key must link to pi-planner://story/DEV-471338');

    // Inspect the Persian ordered list block.
    const listInfo = await page.eval(`
      const row = [...document.querySelectorAll('#memory-tbody tr')].find(tr => tr.textContent.includes('persian-list-case'));
      if (!row) return null;
      const cell = row.querySelector('td[data-label="Content"]');
      const ol = cell.querySelector('ol');
      if (!ol) return { hasOl: false, html: cell.innerHTML };
      const cs = getComputedStyle(ol);
      const items = [...ol.querySelectorAll('li')].map(li => {
        const lcs = getComputedStyle(li);
        return {
          dirAttr: li.getAttribute('dir'),
          langAttr: li.getAttribute('lang'),
          direction: lcs.direction,
          lineHeight: parseFloat(lcs.lineHeight),
          fontSize: parseFloat(lcs.fontSize),
          textContent: li.textContent,
        };
      });
      return {
        hasOl: true,
        dirAttr: ol.getAttribute('dir'),
        langAttr: ol.getAttribute('lang'),
        direction: cs.direction,
        listStyleType: cs.listStyleType,
        textAlign: cs.textAlign,
        items,
        xss: window.__xss,
      };
    `);
    assert.ok(listInfo && listInfo.hasOl, `Expected <ol> for Persian numbered list, got ${JSON.stringify(listInfo)}`);
    assert.equal(listInfo.dirAttr, 'rtl', 'Persian <ol> must have dir="rtl"');
    assert.equal(listInfo.langAttr, 'fa', 'Persian <ol> must have lang="fa"');
    assert.equal(listInfo.direction, 'rtl', 'Persian <ol> computed direction must be rtl');
    assert.equal(listInfo.listStyleType, 'persian', 'Persian <ol> computed list-style-type must be persian');
    assert.ok(['start', 'right'].includes(listInfo.textAlign), `Expected <ol> textAlign start/right, got ${listInfo.textAlign}`);
    assert.equal(listInfo.items.length, 3, 'Expected 3 Persian ordered list items');
    assert.ok(listInfo.items[0].textContent.includes('داده‌ها'), 'ZWNJ in list item 1 must be preserved');
    assert.ok(listInfo.items[1].textContent.includes('می‌شود'), 'ZWNJ in list item 2 must be preserved');
    assert.ok(listInfo.items[2].textContent.includes('۲'), 'Persian prose digit "۲" expected in list item 3');
    assert.ok(listInfo.items[2].textContent.includes('<img src=x'), 'HTML/XSS payload must remain escaped text');
    assert.equal(listInfo.xss, undefined, 'XSS payload must not execute');
    for (const item of listInfo.items) {
      assert.equal(item.dirAttr, 'rtl', 'Each Persian <li> must have dir="rtl"');
      assert.equal(item.langAttr, 'fa', 'Each Persian <li> must have lang="fa"');
      assert.equal(item.direction, 'rtl', 'Each Persian <li> computed direction must be rtl');
      assert.ok(item.lineHeight / item.fontSize >= 1.8, `Expected <li> line-height ratio >= 1.8`);
    }

    // English control block stays LTR.
    const ltr = await page.eval(`
      const row = [...document.querySelectorAll('#memory-tbody tr')].find(tr => tr.textContent.includes('english-ltr-case'));
      const block = row.querySelector('td[data-label="Content"] [dir]');
      return {
        dirAttr: block.getAttribute('dir'),
        langAttr: block.getAttribute('lang'),
        direction: getComputedStyle(block).direction,
      };
    `);
    assert.deepEqual(ltr, { dirAttr: 'ltr', langAttr: 'en', direction: 'ltr' });

    // Check Conversations view for captured Persian instruction starting with DEV-471338.
    await page.eval('document.querySelector("#main-nav .nav-item[data-view=\\"conversations\\"]").click()');
    await page.waitFor('document.querySelectorAll("#conversations-list .conv-card").length >= 1');
    await page.eval('document.querySelector("#conversations-list .conv-card").click()');
    await page.waitFor('document.querySelectorAll("#conversation-detail .msg-bubble").length >= 1');
    const convCheck = await page.eval(`
      const bubble = document.querySelector('#conversation-detail .msg-bubble .persian-block');
      if (!bubble) return null;
      const cs = getComputedStyle(bubble);
      const prd = [...bubble.querySelectorAll('bdi')].find(b => b.textContent === 'DEV-471338');
      const mail = [...bubble.querySelectorAll('bdi')].find(b => b.textContent === 'jarvis@ai.invalid');
      return {
        direction: cs.direction,
        lang: bubble.getAttribute('lang'),
        prdWhiteSpace: prd ? getComputedStyle(prd).whiteSpace : null,
        prdHref: prd && prd.querySelector('a') ? prd.querySelector('a').getAttribute('href') : null,
        mailWhiteSpace: mail ? getComputedStyle(mail).whiteSpace : null,
      };
    `);
    assert.ok(convCheck, 'Expected rendered Persian message bubble in Conversations view');
    assert.equal(convCheck.direction, 'rtl');
    assert.equal(convCheck.lang, 'fa');
    assert.equal(convCheck.prdWhiteSpace, 'nowrap');
    assert.equal(convCheck.prdHref, 'pi-planner://story/DEV-471338');
    assert.equal(convCheck.mailWhiteSpace, 'nowrap');

    // Toggle UI language to Persian and verify body font stack & typography, then switch back to English.
    await page.eval('document.getElementById("btn-lang-switch").click()');
    await page.waitFor('document.documentElement.lang === "fa"');
    const faBody = await page.eval(`
      const cs = getComputedStyle(document.body);
      return {
        dir: document.documentElement.dir,
        fontFamily: cs.fontFamily,
        letterSpacing: cs.letterSpacing,
        fontStyle: cs.fontStyle,
        ratio: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize),
      };
    `);
    assert.equal(faBody.dir, 'rtl');
    assert.ok(
      faBody.fontFamily.toLowerCase().indexOf('planner persian') > 0,
      `Expected Latin UI font before "Planner Persian" on html[lang="fa"] body: ${faBody.fontFamily}`
    );
    assert.ok(['normal', '0px'].includes(faBody.letterSpacing));
    assert.equal(faBody.fontStyle, 'normal');
    assert.ok(faBody.ratio >= 1.8);

    await page.eval('document.getElementById("btn-lang-switch").click()');
    await page.waitFor('document.documentElement.lang === "en"');

    assert.deepEqual(page.errors, [], `Unexpected page errors: ${JSON.stringify(page.errors)}`);
    console.log('Jarvis UI Persian RTL, font loading, bdi isolation, issue links, Persian digits, lists, and ZWNJ checks PASSED.');
  } finally {
    if (browser) await browser.close();
    if (server) await server.stop();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
