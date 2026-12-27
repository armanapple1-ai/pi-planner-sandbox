// PI Planner Desktop (Electron): Jarvis embedded host supervisor, bridge token discovery, host HTTP API,
// SSE notification streaming, and clean shutdown. Runs desktop/electron/main/jarvis-server.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const jarvis = require(path.join(__dirname, '../desktop/electron/main/jarvis-server.js'));

const STUB_SOURCE = `
'use strict';
const mode = process.argv[2] || 'ready';
let handshake = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  handshake += chunk;
  const idx = handshake.indexOf('\\n');
  if (idx === -1) return;
  const line = handshake.slice(0, idx);
  handshake = handshake.slice(idx + 1);
  if (mode === 'ready') {
    let parsed;
    try { parsed = JSON.parse(line); } catch (err) {
      process.stdout.write('Jarvis-Error: ' + JSON.stringify({ code: 'STARTUP_FAILED', message: err.message }) + '\\n');
      process.exit(1);
    }
    const hasBridge = Boolean(parsed.pi_planner && parsed.pi_planner.base_url && parsed.pi_planner.token);
    process.stdout.write('starting embedded jarvis...\\n');
    process.stdout.write('Jarvis-Ready: ' + JSON.stringify({
      base_url: 'http://127.0.0.1:41234',
      mode: 'simulation',
      version: '0.1.0',
      pipe: hasBridge ? '\\\\\\\\.\\\\pipe\\\\jarvis-bridge' : '',
      data_dir: 'C:\\\\temp\\\\jarvis',
      saw_token: Boolean(parsed.session_token),
    }) + '\\n');
    const rest = () => {
      const nl = handshake.indexOf('\\n');
      if (nl === -1) return;
      const cmdLine = handshake.slice(0, nl);
      handshake = handshake.slice(nl + 1);
      try {
        const msg = JSON.parse(cmdLine);
        if (msg.cmd === 'update_pi_planner') {
          process.stdout.write('Updated bridge: ' + msg.base_url + '\\n');
        } else if (msg.cmd === 'shutdown') {
          process.stdout.write('Shutting down cleanly\\n');
          process.exit(0);
        }
      } catch { /* ignore */ }
      rest();
    };
    rest();
    process.stdin.removeAllListeners('data');
    process.stdin.on('data', (more) => { handshake += more; rest(); });
    process.stdin.on('end', () => process.exit(0));
  } else if (mode === 'pipe-in-use') {
    process.stdout.write('Jarvis-Error: ' + JSON.stringify({ code: 'PIPE_IN_USE', message: 'Named pipe already owned.' }) + '\\n');
    process.exit(1);
  } else if (mode === 'missing-dep') {
    process.stdout.write('Jarvis-Error: ' + JSON.stringify({ code: 'MISSING_DEPENDENCY', message: 'Missing pywin32.' }) + '\\n');
    process.exit(1);
  } else if (mode === 'error-no-exit') {
    process.stdout.write('Jarvis-Error: ' + JSON.stringify({ code: 'PIPE_IN_USE', message: 'Stuck pipe error.' }) + '\\n');
    setInterval(() => {}, 10000);
  } else if (mode === 'ignore-shutdown') {
    process.stdout.write('Jarvis-Ready: ' + JSON.stringify({ base_url: 'http://127.0.0.1:41235', mode: 'simulation' }) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => {});
    setInterval(() => {}, 10000);
  } else if (mode === 'bad-origin') {
    process.stdout.write('Jarvis-Ready: ' + JSON.stringify({ base_url: 'http://evil.example:41235', mode: 'simulation' }) + '\\n');
    setInterval(() => {}, 10000);
  } else if (mode === 'silent') {
    setInterval(() => {}, 10000);
  }
});
`;

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl, server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

(async () => {
  const children = [];
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-jarvis-'));
  const stubFile = path.join(folder, 'fake-jarvis.cjs');
  fs.writeFileSync(stubFile, STUB_SOURCE, 'utf8');
  const stub = (mode) => ({ command: process.execPath, args: [stubFile, mode], cwd: __dirname, env: { ...process.env } });

  try {
    // 1. readBridgeToken validation
    const dbId = '0123456789abcdef';
    const tokenPath = path.join(folder, `bridge-${dbId}.json`);
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: dbId, port: 5007 }), null, 'missing file');

    fs.writeFileSync(tokenPath, JSON.stringify({ port: 5007, databaseId: dbId, token: 'tok-xyz', pid: 1234 }));
    assert.deepEqual(
      jarvis.readBridgeToken(folder, { databaseId: dbId, port: 5007 }),
      { base_url: 'http://127.0.0.1:5007', token: 'tok-xyz' },
      'exact match returns base_url and token',
    );
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: 'fedcba9876543210', port: 5007, tokenFile: tokenPath }), null, 'wrong databaseId rejected');
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: dbId, port: 5008 }), null, 'wrong port rejected');
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: dbId, port: '5007' }), null, 'string port rejected');
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: dbId, port: 5007, tokenFile: path.join(folder, 'nope.json') }), null, 'missing explicit tokenFile');

    fs.writeFileSync(tokenPath, '{corrupt json');
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: dbId, port: 5007 }), null, 'invalid JSON returns null');
    fs.writeFileSync(tokenPath, JSON.stringify({ port: 5007, databaseId: dbId, token: '   ', pid: 1234 }));
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: dbId, port: 5007 }), null, 'blank token rejected');
    fs.writeFileSync(tokenPath, JSON.stringify([1, 2, 3]));
    assert.equal(jarvis.readBridgeToken(folder, { databaseId: dbId, port: 5007 }), null, 'non-object JSON rejected');

    const explicitFile = path.join(folder, 'custom-bridge.json');
    fs.writeFileSync(explicitFile, JSON.stringify({ port: 6123, databaseId: dbId, token: 'tok-custom', pid: 42 }));
    assert.deepEqual(
      jarvis.readBridgeToken(folder, { databaseId: dbId, port: 6123, tokenFile: explicitFile }),
      { base_url: 'http://127.0.0.1:6123', token: 'tok-custom' },
      'explicit tokenFile works when databaseId and port match',
    );

    // 2. parseJarvisLine
    assert.deepEqual(
      jarvis.parseJarvisLine('Jarvis-Ready: {"base_url":"http://127.0.0.1:9001","mode":"simulation"}'),
      { kind: 'ready', payload: { base_url: 'http://127.0.0.1:9001', mode: 'simulation' } },
    );
    assert.deepEqual(
      jarvis.parseJarvisLine('Jarvis-Error: {"code":"PIPE_IN_USE","message":"busy"}'),
      { kind: 'error', payload: { code: 'PIPE_IN_USE', message: 'busy' } },
    );
    assert.equal(jarvis.parseJarvisLine('INFO: server listening'), null);
    assert.equal(jarvis.parseJarvisLine('Jarvis-Ready: {broken'), null);
    assert.equal(jarvis.parseJarvisLine('Jarvis-Error: []'), null);
    assert.equal(jarvis.parseJarvisLine('prefix Jarvis-Ready: {"base_url":"http://127.0.0.1:1"}'), null);

    // 3. jarvisArgs
    assert.deepEqual(
      jarvis.jarvisArgs({ prefix: ['-3'], dataDir: 'D:\\Jarvis', mode: 'simulation', noIpc: true, noHermes: true, port: 5512 }),
      ['-3', '-B', '-m', 'jarvis', '--embedded', '--port', '5512', '--exit-with-parent', '--data-dir', 'D:\\Jarvis', '--mode', 'simulation', '--no-ipc', '--no-hermes'],
    );
    assert.deepEqual(
      jarvis.jarvisArgs({ prefix: [], port: 0 }),
      ['-B', '-m', 'jarvis', '--embedded', '--port', '0', '--exit-with-parent'],
    );

    // 4. startJarvis happy path, sendCommand, and stopJarvis clean
    const lines = [];
    const started = await jarvis.startJarvis({
      ...stub('ready'),
      sessionToken: 'secret-session-token',
      piPlanner: { base_url: 'http://127.0.0.1:5007', token: 'bridge-secret' },
      onLine: (line) => lines.push(line),
    });
    children.push(started.child);
    assert.equal(started.baseUrl, 'http://127.0.0.1:41234');
    assert.equal(started.origin, 'http://127.0.0.1:41234');
    assert.equal(started.sessionToken, 'secret-session-token');
    assert.equal(started.info.mode, 'simulation');
    assert.equal(started.info.saw_token, true);
    assert.equal(started.info.pipe, '\\\\.\\pipe\\jarvis-bridge');
    assert.equal(jarvis.sendCommand(started.child, { cmd: 'update_pi_planner', base_url: 'http://127.0.0.1:5009', token: 'bridge-2' }), true);
    assert.equal(await jarvis.stopJarvis(started.child, 3000), 'clean');
    assert.equal(await jarvis.stopJarvis(started.child, 3000), 'already-stopped');
    assert.equal(jarvis.sendCommand(started.child, { cmd: 'shutdown' }), false);
    assert.equal(lines.some((line) => line.includes('Updated bridge: http://127.0.0.1:5009')), true);

    // 5. startJarvis rejects on Jarvis-Error with structured error code (and does not hang)
    await assert.rejects(
      jarvis.startJarvis({ ...stub('pipe-in-use'), sessionToken: 'tok-1', piPlanner: null }),
      (err) => err.code === 'PIPE_IN_USE' && /Named pipe/.test(err.message),
    );
    await assert.rejects(
      jarvis.startJarvis({ ...stub('missing-dep'), sessionToken: 'tok-2', piPlanner: null }),
      (err) => err.code === 'MISSING_DEPENDENCY' && /pywin32/.test(err.message),
    );
    await assert.rejects(
      jarvis.startJarvis({ ...stub('error-no-exit'), sessionToken: 'tok-3', piPlanner: null }),
      (err) => err.code === 'PIPE_IN_USE',
    );
    await assert.rejects(
      jarvis.startJarvis({ ...stub('bad-origin'), sessionToken: 'tok-4', piPlanner: null }),
      (err) => err.code === 'STARTUP_FAILED' && /loopback/i.test(err.message),
    );

    // Timeout path kills child
    let timedOutChild;
    await assert.rejects(
      jarvis.startJarvis({
        ...stub('silent'),
        sessionToken: 'tok-timeout',
        readyTimeoutMs: 600,
        onSpawn: (c) => { timedOutChild = c; children.push(c); },
      }),
      (err) => err.code === 'STARTUP_FAILED' && /did not start/.test(err.message),
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(timedOutChild.exitCode === null && timedOutChild.signalCode === null, false, 'timed-out jarvis stopped');

    // stopJarvis forces kill if child ignores shutdown
    const stubborn = await jarvis.startJarvis({ ...stub('ignore-shutdown'), sessionToken: 'tok-stubborn' });
    children.push(stubborn.child);
    assert.equal(await jarvis.stopJarvis(stubborn.child, 300), 'killed');

    // 6. fetchBootstrapUrl and fetchOverview send Authorization: Bearer <token>
    const seen = [];
    await withMockServer((req, res) => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, lastEventId: req.headers['last-event-id'] });
      if (req.method === 'POST' && req.url === '/api/host/bootstrap') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const parsed = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          const port = req.socket.localPort;
          res.end(JSON.stringify({ ok: true, launch_url: `http://127.0.0.1:${port}/?code=boot#${parsed.route_hash}` }));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/api/overview') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mode: 'simulation', pending_approvals_count: 2, automation_paused: false }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/host/notifications') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(': keepalive\n\n');
        res.write('id: 7\nevent: notification\ndata: {"title":"Approval needed","route":"approvals"}\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    }, async (baseUrl) => {
      const launchUrl = await jarvis.fetchBootstrapUrl(baseUrl, 'bearer-abc', 'approvals');
      assert.equal(launchUrl, `${baseUrl}/?code=boot#approvals`);
      const overview = await jarvis.fetchOverview(baseUrl, 'bearer-abc', 2000);
      assert.deepEqual(overview, { mode: 'simulation', pending_approvals_count: 2, automation_paused: false });
      assert.equal(seen[0].auth, 'Bearer bearer-abc');
      assert.equal(seen[1].auth, 'Bearer bearer-abc');

      // Refuses non-loopback origin
      await assert.rejects(jarvis.fetchBootstrapUrl('https://evil.example', 'bearer-abc', ''), /loopback/i);
      assert.equal(await jarvis.fetchOverview('https://evil.example', 'bearer-abc', 500), null);

      // 7. subscribeNotifications parses SSE events and closes cleanly
      const events = [];
      const errors = [];
      let sub;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SSE event timed out')), 3000);
        sub = jarvis.subscribeNotifications({
          baseUrl,
          sessionToken: 'bearer-abc',
          onEvent: (ev) => { events.push(ev); clearTimeout(timer); resolve(); },
          onError: (err) => errors.push(err),
        });
      });
      sub.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(events, [{ id: '7', event: 'notification', data: { title: 'Approval needed', route: 'approvals' } }]);
      assert.equal(errors.length, 0, 'closing stream does not emit error');
      assert.equal(seen[2].auth, 'Bearer bearer-abc');
    });

    // fetchOverview returns null on error/non-200
    await withMockServer((_req, res) => { res.writeHead(401); res.end('{}'); }, async (baseUrl) => {
      assert.equal(await jarvis.fetchOverview(baseUrl, 'bad-tok', 1000), null);
      await assert.rejects(jarvis.fetchBootstrapUrl(baseUrl, 'bad-tok', ''), /401/);
    });

    // fetchBootstrapUrl rejects cross-origin launch_url
    await withMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, launch_url: 'https://evil.example/steal' }));
    }, async (baseUrl) => {
      await assert.rejects(jarvis.fetchBootstrapUrl(baseUrl, 'tok', ''), /origin/i);
    });

    // fetchBootstrapUrl rejects cleanly when server destroys socket mid-body after 200 headers
    await withMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
      res.write('{"ok":true,"laun');
      setTimeout(() => res.socket.destroy(), 20);
    }, async (baseUrl) => {
      await assert.rejects(jarvis.fetchBootstrapUrl(baseUrl, 'tok', ''), (err) => err instanceof Error);
    });

    console.log('desktop-jarvis-server: ok');
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
