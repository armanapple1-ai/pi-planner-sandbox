'use strict';
// Where an address may go. 'local': this planner's own server (exact origin), its in-memory files
// (blob: addresses it created) and about:blank (a new window before it is filled), shown in the app.
// 'external': any other http(s) address, opened in the default browser. 'blocked': everything else
// (file:, javascript:, data:, other sites' blob:, custom schemes, unparsable text), which goes nowhere.

const PAGE_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
const JARVIS_PERMISSIONS = new Set(['clipboard-sanitized-write']);

function classify(url, origin) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return 'blocked';
  }
  if (parsed.href === 'about:blank') return 'local';
  if (parsed.protocol === 'blob:') return parsed.origin === origin ? 'local' : 'blocked';
  if (parsed.protocol === 'mailto:') return 'external';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'blocked';
  return parsed.origin === origin ? 'local' : 'external';
}

// How an outside address is opened: through Windows Explorer, which hands it to the default browser or
// mail app outside PI Planner's process group (the launcher menu ends that whole group when it stops).
// Explorer splits its command line at commas, so they are percent-encoded.
function externalLaunch(url) {
  return { command: 'explorer.exe', args: [String(url).replace(/,/g, '%2C')] };
}

function allowPermission(permission, requestingUrl, origin, allowedSet = PAGE_PERMISSIONS) {
  return Boolean(allowedSet) && allowedSet.has(permission) && classify(requestingUrl, origin) === 'local';
}

module.exports = { classify, allowPermission, externalLaunch, PAGE_PERMISSIONS, JARVIS_PERMISSIONS };
