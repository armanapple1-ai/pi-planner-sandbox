'use strict';
// Embedded Project Jarvis host supervisor for PI Planner 5 Desktop.
// Launches `python -B -m jarvis --embedded --exit-with-parent`, sends the session token and optional
// read-only PI Planner bridge credentials on stdin line 1, parses Jarvis-Ready / Jarvis-Error lines,
// and talks to Jarvis's loopback host API with Authorization: Bearer <sessionToken>.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');

const READY_RE = /^Jarvis-Ready:\s*(\{.*\})\s*$/;
const ERROR_RE = /^Jarvis-Error:\s*(\{.*\})\s*$/;
const KEEP_LINES = 20;

const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function parseLoopbackOrigin(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  return parsed.origin;
}

function readBridgeToken(stateDir, { databaseId, port, tokenFile } = {}) {
  if (typeof databaseId !== 'string' || !databaseId) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const target = typeof tokenFile === 'string' && tokenFile
    ? tokenFile
    : (typeof stateDir === 'string' && stateDir ? path.join(stateDir, `bridge-${databaseId}.json`) : '');
  if (!target) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return null;
  }
  if (!plainObject(parsed)) return null;
  if (typeof parsed.databaseId !== 'string' || parsed.databaseId !== databaseId) return null;
  if (!Number.isInteger(parsed.port) || parsed.port !== port) return null;
  if (typeof parsed.token !== 'string' || !parsed.token.trim()) return null;
  return { base_url: `http://127.0.0.1:${parsed.port}`, token: parsed.token };
}

function parseJarvisLine(line) {
  const text = String(line);
  let kind = null;
  let match = READY_RE.exec(text);
  if (match) {
    kind = 'ready';
  } else {
    match = ERROR_RE.exec(text);
    if (match) kind = 'error';
  }
  if (!kind) return null;
  let payload;
  try {
    payload = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!plainObject(payload)) return null;
  return { kind, payload };
}

function jarvisArgs({ prefix = [], dataDir, mode, noIpc = false, noHermes = false, port = 0 } = {}) {
  const args = [...prefix, '-B', '-m', 'jarvis', '--embedded', '--port', String(port || 0), '--exit-with-parent'];
  if (dataDir) args.push('--data-dir', String(dataDir));
  if (mode) args.push('--mode', String(mode));
  if (noIpc) args.push('--no-ipc');
  if (noHermes) args.push('--no-hermes');
  return args;
}

function sendCommand(child, commandObj) {
  if (!child || exited(child) || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
  if (!plainObject(commandObj)) return false;
  try {
    const line = `${JSON.stringify(commandObj)}\n`;
    child.stdin.write(line, 'utf8', () => {});
    return true;
  } catch {
    return false;
  }
}

function startJarvis({ command, args, cwd, env, sessionToken, piPlanner = null, readyTimeoutMs = 25000, onLine, onSpawn }) {
  if (typeof sessionToken !== 'string' || !sessionToken.trim()) {
    const err = new Error('Jarvis requires a non-empty session token.');
    err.code = 'STARTUP_FAILED';
    err.lines = [];
    return Promise.reject(err);
  }
  const bridge = plainObject(piPlanner) && typeof piPlanner.base_url === 'string' && piPlanner.base_url
    && typeof piPlanner.token === 'string' && piPlanner.token
    ? { base_url: piPlanner.base_url, token: piPlanner.token }
    : null;

  return new Promise((resolve, reject) => {
    const lines = [];
    let settled = false;
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    if (child.stdin) child.stdin.on('error', () => {});
    if (onSpawn) onSpawn(child);

    const fail = (message, { code = 'STARTUP_FAILED', payload, cause, terminate = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (terminate) {
        try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch { /* ignore */ }
        if (!exited(child)) {
          try { child.kill(); } catch { /* ignore */ }
        }
      }
      const error = new Error(message);
      error.code = String(code || 'STARTUP_FAILED');
      error.lines = lines.slice(-KEEP_LINES);
      if (payload) error.payload = payload;
      if (cause) error.cause = cause;
      reject(error);
    };

    const record = (line) => {
      lines.push(line);
      if (lines.length > KEEP_LINES * 5) lines.splice(0, lines.length - KEEP_LINES);
      if (onLine) onLine(line);
    };

    const takeStdout = (line) => {
      record(line);
      if (settled) return;
      const parsed = parseJarvisLine(line);
      if (!parsed) return;
      if (parsed.kind === 'error') {
        const code = typeof parsed.payload.code === 'string' && parsed.payload.code ? parsed.payload.code : 'STARTUP_FAILED';
        const message = typeof parsed.payload.message === 'string' && parsed.payload.message
          ? parsed.payload.message
          : 'Jarvis failed to start.';
        fail(message, { code, payload: parsed.payload, terminate: true });
        return;
      }
      const origin = parseLoopbackOrigin(parsed.payload.base_url);
      if (!origin) {
        fail('Jarvis reported a non-loopback or invalid base_url.', { code: 'STARTUP_FAILED', payload: parsed.payload, terminate: true });
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ child, baseUrl: origin, origin, info: parsed.payload, sessionToken });
    };

    readline.createInterface({ input: child.stdout }).on('line', takeStdout);
    readline.createInterface({ input: child.stderr }).on('line', record);

    child.on('error', (error) => {
      lines.push(`Could not run ${command}: ${error.message}`);
      fail(`Could not run ${command}: ${error.message}`, { code: 'STARTUP_FAILED', cause: error });
    });
    child.on('close', (exitCode) => {
      fail(`Jarvis exited before becoming ready (code ${exitCode}).`, { code: 'STARTUP_FAILED' });
    });

    const timer = setTimeout(() => {
      fail(`Jarvis did not start within ${Math.round(readyTimeoutMs / 1000)} seconds.`, {
        code: 'STARTUP_FAILED',
        terminate: true,
      });
    }, readyTimeoutMs);

    try {
      const handshake = JSON.stringify({ session_token: sessionToken, pi_planner: bridge });
      child.stdin.write(`${handshake}\n`, 'utf8', () => {});
    } catch (error) {
      fail(`Could not send Jarvis handshake: ${error.message}`, { code: 'STARTUP_FAILED', cause: error, terminate: true });
    }
  });
}

function fetchBootstrapUrl(baseUrl, sessionToken, routeHash = '') {
  const origin = parseLoopbackOrigin(baseUrl);
  if (!origin) return Promise.reject(new Error('Jarvis base URL must be a loopback origin.'));
  if (typeof sessionToken !== 'string' || !sessionToken.trim()) {
    return Promise.reject(new Error('Jarvis bootstrap requires a non-empty session token.'));
  }
  const body = JSON.stringify({ route_hash: String(routeHash || '') });
  const target = new URL('/api/host/bootstrap', origin);
  return new Promise((resolve, reject) => {
    let done = false;
    const succeed = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      timeout: 5000,
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', fail);
      res.on('close', () => {
        if (!res.complete) fail(new Error('Jarvis bootstrap response closed before completion.'));
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          fail(new Error(`Jarvis bootstrap failed with HTTP ${res.statusCode}.`));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          fail(new Error('Jarvis bootstrap returned invalid JSON.'));
          return;
        }
        if (!plainObject(parsed) || parsed.ok !== true || typeof parsed.launch_url !== 'string') {
          fail(new Error('Jarvis bootstrap returned an invalid response.'));
          return;
        }
        let launch;
        try {
          launch = new URL(parsed.launch_url);
        } catch {
          fail(new Error('Jarvis bootstrap returned an invalid launch_url.'));
          return;
        }
        if (launch.origin !== origin) {
          fail(new Error('Jarvis bootstrap launch_url origin does not match Jarvis server.'));
          return;
        }
        succeed(parsed.launch_url);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Jarvis bootstrap request timed out.')));
    req.on('error', fail);
    req.write(body, 'utf8');
    req.end();
  });
}

function fetchOverview(baseUrl, sessionToken, timeoutMs = 4000) {
  const origin = parseLoopbackOrigin(baseUrl);
  if (!origin || typeof sessionToken !== 'string' || !sessionToken.trim()) return Promise.resolve(null);
  const target = new URL('/api/overview', origin);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'GET',
      timeout: timeoutMs,
      headers: { Authorization: `Bearer ${sessionToken}` },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          finish(null);
          return;
        }
        try {
          const parsed = JSON.parse(text);
          finish(plainObject(parsed) ? parsed : null);
        } catch {
          finish(null);
        }
      });
      res.on('error', () => finish(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => finish(null));
    req.end();
  });
}

function subscribeNotifications({ baseUrl, sessionToken, cursor = 0, onEvent, onError }) {
  const origin = parseLoopbackOrigin(baseUrl);
  let closed = false;
  let errored = false;
  let req = null;
  let res = null;

  const emitError = (err) => {
    if (closed || errored) return;
    errored = true;
    if (onError) onError(err);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (res) {
      try { res.destroy(); } catch { /* ignore */ }
    }
    if (req) {
      try { req.destroy(); } catch { /* ignore */ }
    }
  };

  if (!origin || typeof sessionToken !== 'string' || !sessionToken.trim()) {
    queueMicrotask(() => emitError(new Error('Jarvis notifications require a loopback base URL and session token.')));
    return { close };
  }

  const target = new URL('/api/host/notifications', origin);
  const headers = {
    Accept: 'text/event-stream',
    Authorization: `Bearer ${sessionToken}`,
  };
  if (Number.isInteger(cursor) && cursor > 0) headers['Last-Event-ID'] = String(cursor);

  let buffer = '';
  let eventId = null;
  let eventName = '';
  let dataLines = [];

  const handleLine = (line) => {
    if (line === '') {
      if (dataLines.length > 0) {
        const raw = dataLines.join('\n');
        let data = raw;
        try { data = JSON.parse(raw); } catch { /* keep raw string */ }
        if (!closed && onEvent) onEvent({ id: eventId, event: eventName || 'message', data });
      }
      eventId = null;
      eventName = '';
      dataLines = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') eventId = value;
    else if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  };

  req = http.request({
    hostname: target.hostname,
    port: target.port,
    path: target.pathname,
    method: 'GET',
    headers,
  }, (response) => {
    res = response;
    if (closed) {
      res.destroy();
      return;
    }
    if (res.statusCode !== 200) {
      const code = res.statusCode;
      res.resume();
      emitError(new Error(`Jarvis notifications failed with HTTP ${code}.`));
      return;
    }
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      if (closed) return;
      buffer += chunk;
      let match;
      while ((match = /\r\n|\n|\r/.exec(buffer)) !== null) {
        if (match[0] === '\r' && match.index === buffer.length - 1) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        handleLine(line);
      }
    });
    res.on('end', () => emitError(new Error('Jarvis notification stream ended.')));
    res.on('error', emitError);
  });
  req.on('error', emitError);
  req.end();

  return { close };
}

function stopJarvis(child, timeoutMs = 8000) {
  if (!child || exited(child)) return Promise.resolve('already-stopped');
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish('killed');
    }, timeoutMs);
    child.once('exit', () => finish('clean'));
    sendCommand(child, { cmd: 'shutdown' });
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {
      // Input already closed: the exit event or timer settles it.
    }
  });
}

module.exports = {
  readBridgeToken,
  parseJarvisLine,
  jarvisArgs,
  startJarvis,
  sendCommand,
  fetchBootstrapUrl,
  fetchOverview,
  subscribeNotifications,
  stopJarvis,
};
