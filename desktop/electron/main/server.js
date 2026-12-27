'use strict';
// The local PI Planner server behind the desktop window: reuse one that an earlier launch left
// running (its port is in <state>\last-port.txt), or start app/server.py with --exit-with-parent so
// it stops cleanly when this app closes its input, ends or crashes.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const READY = /^PI Planner: (http:\/\/127\.0\.0\.1:\d+)/;
const KEEP_LINES = 20;

function stateDir(env) {
  if (env.PI_PLANNER_DESKTOP_STATE) return env.PI_PLANNER_DESKTOP_STATE;
  const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'PI Planner 5 Desktop');
}

function pythonCommand({ python, env }) {
  if (python) return { command: python, prefix: [] };
  if (env.PI_PLANNER_PYTHON) return { command: env.PI_PLANNER_PYTHON, prefix: [] };
  return { command: 'py', prefix: ['-3'] };
}

function serverArgs({ prefix, appDir, port }) {
  return [...prefix, '-B', path.join(appDir, 'server.py'), '--edition', 'sandbox', '--port', String(port || 0), '--exit-with-parent'];
}

function parseServerUrl(line) {
  const match = READY.exec(String(line));
  return match ? match[1] : null;
}

function healthOk(body) {
  return Boolean(body) && body.ok === true && body.database === 'ok' && Boolean(body.version);
}

function checkHealth(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const request = http.get(url + '/api/health', { timeout: timeoutMs }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        try { resolve(healthOk(JSON.parse(text))); } catch { resolve(false); }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

function portFile(dir) {
  return path.join(dir, 'last-port.txt');
}

// Resolve existing ancestors via native realpath so Windows 8.3 short paths (e.g. C:\Users\SAMPLE~1\...)
// and directory junctions match Python's Path(path).resolve() even before the database file exists.
function resolveRealPath(targetPath) {
  let current = path.resolve(targetPath);
  const missing = [];
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(targetPath);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

// Which database a server uses, as app/server.py reports databaseId in /api/health (the same value as
// desktop/desktop_state.py database_id): a hash of the resolved path, lower-cased.
function databaseId(dbPath) {
  const resolved = resolveRealPath(dbPath);
  return require('node:crypto').createHash('sha256').update(resolved.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
}

function healthBody(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const request = http.get(url + '/api/health', { timeout: timeoutMs }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => { try { resolve(JSON.parse(text)); } catch { resolve(null); } });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}

// A healthy server on the same database: the port this app last used, then `ports` (the release's
// default port, where launcher choice 1 runs). Never a server on another database.
async function reuseServer(dir, { databaseId: wanted, ports = [] } = {}) {
  const candidates = [];
  try { candidates.push(Number(fs.readFileSync(portFile(dir), 'utf8').trim())); } catch { /* no port file */ }
  candidates.push(...ports);
  for (const port of [...new Set(candidates)]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    // A server bound to localhost only (IPv6, as dev previews often are) doesn't answer on 127.0.0.1.
    for (const host of ['127.0.0.1', 'localhost']) {
      const url = `http://${host}:${port}`;
      const body = await healthBody(url, 1500);
      if (healthOk(body) && wanted && body.databaseId === wanted) return url;
      if (body) break; // a server answered on this port: it is on another database
    }
  }
  return null;
}

function rememberPort(dir, url) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(portFile(dir), String(new URL(url).port));
  } catch {
    // Without it the next launch starts its own server; nothing breaks.
  }
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function startServer({ command, args, cwd, env, onLine, onSpawn, readyTimeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const lines = [];
    let settled = false;
    let polling = null;
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    if (onSpawn) onSpawn(child);
    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(polling);
      const error = new Error(message);
      error.lines = lines.slice(-KEEP_LINES);
      reject(error);
    };
    const take = (line) => {
      lines.push(line);
      if (lines.length > KEEP_LINES * 5) lines.splice(0, lines.length - KEEP_LINES);
      if (onLine) onLine(line);
      const url = parseServerUrl(line);
      if (url && !polling && !settled) {
        polling = setInterval(async () => {
          if (settled || !(await checkHealth(url))) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(polling);
          resolve({ url, child });
        }, 250);
      }
    };
    readline.createInterface({ input: child.stdout }).on('line', take);
    readline.createInterface({ input: child.stderr }).on('line', take);
    child.on('error', (error) => {
      lines.push(`Could not run ${command}: ${error.message}`);
      fail(`Could not run ${command}: ${error.message}`);
    });
    // 'close' comes after the output pipes have drained, so the last lines are in `lines`.
    child.on('close', () => fail('PI Planner could not start.'));
    const timer = setTimeout(() => {
      if (!exited(child)) child.kill();
      fail(`PI Planner did not start within ${Math.round(readyTimeoutMs / 1000)} seconds.`);
    }, readyTimeoutMs);
  });
}

function stopServer(child, graceMs = 10000) {
  if (!child || exited(child)) return Promise.resolve('gone');
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve('forced');
    }, graceMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve('clean');
    });
    try {
      child.stdin.end();
    } catch {
      // Input already closed: the exit (or the timer) settles it.
    }
  });
}

module.exports = {
  stateDir, pythonCommand, serverArgs, parseServerUrl, healthOk, checkHealth, databaseId,
  reuseServer, rememberPort, startServer, stopServer,
};
