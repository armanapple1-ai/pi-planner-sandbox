'use strict';
// PI Planner Desktop's own command-line options. Electron and Chromium flags (--inspect, --enable-*)
// pass through process.argv too; anything not listed here is ignored.

function intOption(value, max) {
  const number = /^\d+$/.test(value || '') ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number > 0 && number <= max ? number : 0;
}

// --quit: asks the running app to quit (delivered through the single-instance lock).
// --parent-pid: quit when that process (the launcher) is gone.
function parseArgs(argv) {
  const options = { check: false, quit: false, parentPid: 0, python: '', port: 0, screenshot: '', hidden: false, open: '', link: '', checkLink: '' };
  for (const arg of argv || []) {
    // A pi-planner:// link Windows hands over (deep-links.js decides what it may do).
    if (/^pi-planner:\/\//i.test(String(arg))) {
      options.link = String(arg).slice(0, 300);
      continue;
    }
    const [name, ...rest] = String(arg).split('=');
    const value = rest.join('=');
    if (name === '--check') options.check = true;
    else if (name === '--quit') options.quit = true;
    else if (name === '--parent-pid') options.parentPid = intOption(value, 2 ** 32 - 1);
    else if (name === '--python') options.python = value;
    else if (name === '--screenshot') options.screenshot = value; // --check only: save the views as PNG here
    else if (name === '--hidden') options.hidden = true; // start in the tray (start with Windows)
    else if (name === '--check-link') options.checkLink = value.slice(0, 300); // --check only: follow this link
    else if (name === '--open') options.open = /^[a-z][a-z-]{0,30}$/.test(value) ? value : ''; // jump list, tray
    else if (name === '--port') options.port = intOption(value, 65535);
  }
  return options;
}

module.exports = { parseArgs };
