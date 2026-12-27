'use strict';
// npm run build: a standalone PI Planner 5 Desktop folder, made from the Electron runtime that
// npm install already downloaded (nothing else is downloaded). Layout, beside app/ in the project or a
// release package:
//   desktop/PI Planner 5 Desktop/PI Planner 5 Desktop.exe
//   desktop/PI Planner 5 Desktop/resources/app/{package.json, main/, preload/}
// The app finds app/ three levels above resources/ (main.js). Python is still needed on the PC.
const fs = require('node:fs');
const path = require('node:path');

const EXE_NAME = 'PI Planner 5 Desktop.exe';
const APP_PARTS = ['main', 'preload'];
// Chromium's own UI strings. PI Planner runs in English and Persian; any other system language falls
// back to en-US, so the other ~50 locale files (about 46 MB) are left out.
const KEEP_LOCALES = new Set(['en-US.pak', 'fa.pak']);

function buildPortable({ electronDist, appSource, out }) {
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) {
    throw new Error(`Electron is not installed at ${electronDist}. Run npm install in desktop\\electron first.`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(electronDist, out, { recursive: true });
  fs.renameSync(path.join(out, 'electron.exe'), path.join(out, EXE_NAME));
  fs.rmSync(path.join(out, 'resources', 'default_app.asar'), { force: true });
  const locales = path.join(out, 'locales');
  if (fs.existsSync(locales)) {
    for (const name of fs.readdirSync(locales)) if (!KEEP_LOCALES.has(name)) fs.rmSync(path.join(locales, name), { force: true });
  }
  const app = path.join(out, 'resources', 'app');
  fs.mkdirSync(app, { recursive: true });
  for (const part of APP_PARTS) fs.cpSync(path.join(appSource, part), path.join(app, part), { recursive: true });
  const source = JSON.parse(fs.readFileSync(path.join(appSource, 'package.json'), 'utf8'));
  const runtime = { name: source.name, private: true, version: source.version, description: source.description, main: source.main };
  fs.writeFileSync(path.join(app, 'package.json'), `${JSON.stringify(runtime, null, 2)}\n`);
  return path.join(out, EXE_NAME);
}

if (require.main === module) {
  const here = __dirname;
  const out = path.resolve(here, '..', 'PI Planner 5 Desktop');
  const exe = buildPortable({ electronDist: path.join(here, 'node_modules', 'electron', 'dist'), appSource: here, out });
  process.stdout.write(`Built ${exe}\nLauncher choice 2 now starts it. Run it with --check to test it.\n`);
}

module.exports = { buildPortable, EXE_NAME };
