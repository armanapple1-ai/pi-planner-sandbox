'use strict';
// pi-planner:// links. Anything on the PC can start one (a web page, a mail, a chat message), so they are
// untrusted: only a few navigation actions are understood, and everything else is ignored.

const KEY = /^[A-Z][A-Z0-9]{1,15}-\d{1,9}$/;
const SCREENS = new Set(['planning', 'sprint', 'home']);
const JARVIS_ROUTES = new Set(['dashboard', 'quick-capture', 'approvals', 'conversations', 'objectives', 'diagnostics']);

function parseDeepLink(link) {
  if (typeof link !== 'string' || link.length > 300 || !/^pi-planner:\/\//i.test(link)) return null;
  const rawPath = link.replace(/^pi-planner:\/\/[^/?#]*/i, '').split(/[?#]/)[0];
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedPath)) return null;
  let parsed;
  try {
    parsed = new URL(link);
  } catch {
    return null;
  }
  const action = parsed.host.toLowerCase();
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (action === 'story') return parts.length === 1 && KEY.test(parts[0]) ? { action: 'story', key: parts[0] } : null;
  if (action === 'open') return parts.length === 1 && SCREENS.has(parts[0]) ? { action: 'open', screen: parts[0] } : null;
  if (action === 'jarvis') {
    if (parts.length === 0) return { action: 'jarvis', route: 'dashboard' };
    return parts.length === 1 && JARVIS_ROUTES.has(parts[0]) ? { action: 'jarvis', route: parts[0] } : null;
  }
  if (parts.length) return null;
  if (action === 'drafts') return { action: 'drafts' };
  if (action === 'refresh-preview') return { action: 'show' };
  if (action === 'restart-server') return { action: 'restart' };
  if (action === 'restart-jarvis') return { action: 'restart-jarvis' };
  return null;
}

module.exports = { parseDeepLink };
