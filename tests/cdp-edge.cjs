// Minimal headless Edge driver over the DevTools protocol (no Playwright needed): launch, open a page,
// evaluate scripts, wait for conditions, resize, take screenshots, and collect page errors.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Windows: stop a process and everything it started (py.exe → python.exe, msedge → its helpers).
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill();
}

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
  .find(p => fs.existsSync(p));

// Windows virtual key codes for page.key(); keys not listed here are sent without one.
const KEY_CODES = { Enter: 13, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowUp: 38, ArrowDown: 40, Tab: 9 };

// options.args: extra Edge flags, e.g. ['--enable-unsafe-swiftshader'] for WebGL pages.
async function launch({ args = [] } = {}) {
  if (!EDGE) throw new Error('Microsoft Edge was not found.');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-edge-'));
  const child = spawn(EDGE, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', ...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  // Edge writes its DevTools port and path into the profile folder once it is ready.
  const portFile = path.join(profile, 'DevToolsActivePort');
  const started = Date.now();
  while (!fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').split('\n').length < 2) {
    if (Date.now() - started > 30000) { killTree(child); throw new Error('Edge did not start.'); }
    await new Promise(r => setTimeout(r, 100));
  }
  const [port, browserPath] = fs.readFileSync(portFile, 'utf8').split('\n');
  const wsUrl = `ws://127.0.0.1:${port.trim()}${browserPath.trim()}`;
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const pending = new Map(), listeners = [];
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id); pending.delete(message.id);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    } else listeners.forEach(listener => listener(message));
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const messageId = ++id;
    pending.set(messageId, { resolve, reject });
    socket.send(JSON.stringify({ id: messageId, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  async function newPage() {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const errors = [];
    listeners.push(message => {
      if (message.sessionId !== sessionId) return;
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(message.params.args.map(a => a.value || a.description).join(' '));
    });
    const call = (method, params) => send(method, params, sessionId);
    await call('Runtime.enable'); await call('Page.enable');
    const page = {
      errors,
      async addInitScript(source) { await call('Page.addScriptToEvaluateOnNewDocument', {source}); },
      async eval(expression) {
        const result = await call('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      },
      async goto(url, timeout = 8000) {
        await call('Page.navigate', { url });
        await page.waitFor('document.readyState === "complete"', timeout);
      },
      async waitFor(condition, timeout = 8000) {
        const started = Date.now();
        for (;;) {
          try { if (await page.eval(`return !!(${condition});`)) return; } catch (_) { /* page still loading */ }
          if (Date.now() - started > timeout) {
            let context = '';
            try { context = await page.eval('return JSON.stringify({ url: location.href, toast: document.querySelector("#cm-toast")?.textContent || "", startup: document.querySelector("#planner-startup-status")?.textContent, state:document.querySelector("#planner-startup")?.dataset.state, visibility:document.visibilityState, classes:document.documentElement.className });'); } catch (_) { /* page gone */ }
            throw new Error(`Timed out waiting for: ${condition}
  page: ${context}
  errors: ${JSON.stringify(errors)}`);
          }
          await new Promise(r => setTimeout(r, 100));
        }
      },
      async size(width, height = 900) {
        await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
      },
      async screenshot(file) {
        const { data } = await call('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
      },
      // features: [{name:'prefers-reduced-motion', value:'reduce'}]; [] clears the emulation.
      media: features => call('Emulation.setEmulatedMedia', { features }),
      // A key press through the browser's input pipeline (page listeners see a trusted event). Headless Edge
      // does not perform native keyboard scrolling for these, so scroll-key tests check the page's handling only.
      async key(key, code = key) {
        const vk = KEY_CODES[key];
        const event = { key, code, ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}) };
        const text = key.length === 1 ? { text: key, unmodifiedText: key } : {};
        await call('Input.dispatchKeyEvent', { type: text.text ? 'keyDown' : 'rawKeyDown', ...event, ...text });
        await call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
      },
      setCookie: (name, value, url) => call('Network.setCookie', { name, value, url }),
      deleteCookie: (name, url) => call('Network.deleteCookies', { name, url }),
    };
    return page;
  }

  async function close() {
    try { await Promise.race([send('Browser.close'), new Promise(r => setTimeout(r, 3000))]); } catch (_) { /* already closed */ }
    killTree(child);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* Edge may still hold files */ }
  }
  return { newPage, close };
}

module.exports = { launch, killTree };
