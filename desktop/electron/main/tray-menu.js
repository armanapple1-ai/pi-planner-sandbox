'use strict';
// The tray: status rows and actions, the tooltip, the badge text and the quit warning. Status here is
// names and counts only (from the title bar's /api/desktop/status), never draft values.

const SEPARATOR = { type: 'separator' };
const edits = (n) => (n === 1 ? '1 unapplied edit' : `${n} unapplied edits`);
const countOf = (value) => Math.max(0, Math.floor(Number(value) || 0));

function isJarvisReady(jarvis) {
  const state = jarvis && jarvis.state;
  return Boolean(jarvis) && jarvis.enabled !== false && (state === 'ready' || state === 'running');
}

function jarvisStatusLabel(jarvis) {
  if (jarvis.enabled === false) return 'Jarvis · off';
  const state = jarvis.state || 'stopped';
  if (state === 'ready' || state === 'running') {
    const parts = ['Jarvis', jarvis.mode || 'ready'];
    if (jarvis.automationPaused) parts.push('paused');
    if (jarvis.pipeOk === false) parts.push('pipe unavailable');
    const unread = countOf(jarvis.unreadInbox);
    if (unread > 0) parts.push(`${unread} unread`);
    return parts.join(' · ');
  }
  if (state === 'starting') return 'Jarvis · starting';
  if (state === 'unavailable') return 'Jarvis · unavailable';
  if (state === 'error') return 'Jarvis · error';
  return 'Jarvis · stopped';
}

function trayItems({ status, server, paused, shortcut, jarvis }) {
  const signedIn = Boolean(status && status.connected);
  const port = server && server.url ? new URL(server.url).port : '';
  const hasJarvis = Boolean(jarvis);
  const jarvisEnabled = hasJarvis && jarvis.enabled !== false;
  const pendingApprovals = jarvisEnabled ? countOf(jarvis.pendingApprovals) : 0;
  const rows = [
    { id: 'server', label: server && server.owned ? 'Server · on this PC' : `Server · shared on this PC (port ${port})`, enabled: false },
    { id: 'jira', label: signedIn ? `Jira · ${status.displayName || ''} · ${status.refreshedText || ''}`.replace(/ · $/, '') : 'Jira · signed out', enabled: false },
  ];
  if (signedIn && status.unapplied > 0) rows.push({ id: 'unapplied', label: `Unapplied edits · ${status.unapplied} in your drafts`, enabled: false });
  if (hasJarvis) {
    rows.push({ id: 'jarvisStatus', label: jarvisStatusLabel(jarvis), enabled: false });
    if (pendingApprovals > 0) {
      rows.push({ id: 'jarvisApprovalsStatus', label: `Jarvis approvals · ${pendingApprovals} pending`, enabled: false });
    }
  }
  const actions = [
    { id: 'open', label: 'Open PI Planner', enabled: true },
    { id: 'planning', label: 'Planning', enabled: true },
    ...(status && status.temporary ? [] : [{ id: 'sprint', label: 'Sprint view', enabled: true }]), // full version only
    { id: 'quickFind', label: shortcut ? `Quick find (${shortcut})` : 'Quick find', enabled: true },
    { id: 'newWindow', label: 'New window', enabled: true },
    { id: 'openBrowser', label: 'Open in browser', enabled: true },
  ];
  const jarvisActions = jarvisEnabled ? [
    SEPARATOR,
    { id: 'openJarvis', label: 'Open Jarvis', enabled: true },
    { id: 'jarvisQuickCapture', label: 'Quick capture', enabled: true },
    ...(pendingApprovals > 0 ? [{ id: 'jarvisApprovals', label: `Approvals (${pendingApprovals})`, enabled: true }] : []),
    { id: 'jarvisNewWindow', label: 'New Jarvis window', enabled: true },
    { id: 'jarvisToggleAutomation', label: jarvis.automationPaused ? 'Resume Jarvis automation' : 'Pause Jarvis automation', enabled: isJarvisReady(jarvis) },
    { id: 'jarvisDiagnostics', label: 'Jarvis diagnostics', enabled: true },
  ] : [];
  const more = [
    paused
      ? { id: 'resume', label: 'Resume notifications', enabled: true }
      : { id: 'pause', label: 'Pause notifications', enabled: true, submenu: [
        { id: 'pauseHour', label: 'For 1 hour', enabled: true },
        { id: 'pauseTomorrow', label: 'Until tomorrow', enabled: true },
      ] },
    { id: 'settings', label: 'Settings', enabled: true },
    { id: 'restart', label: 'Restart server', enabled: Boolean(server && server.owned) },
    ...(jarvisEnabled ? [{ id: 'restartJarvis', label: 'Restart Jarvis', enabled: true }] : []),
  ];
  return [...rows, SEPARATOR, ...actions, ...jarvisActions, SEPARATOR, ...more, SEPARATOR, { id: 'quit', label: 'Quit PI Planner', enabled: true }];
}

function tooltip(status, jarvis) {
  const count = status && status.connected ? countOf(status.unapplied) : 0;
  if (!jarvis || jarvis.enabled === false) {
    return count > 0 ? `PI Planner — ${edits(count)}` : 'PI Planner';
  }
  const parts = [];
  if (count > 0) parts.push(edits(count));
  const approvals = countOf(jarvis.pendingApprovals);
  if (approvals > 0) parts.push(approvals === 1 ? '1 Jarvis approval' : `${approvals} Jarvis approvals`);
  const unread = countOf(jarvis.unreadInbox);
  if (unread > 0) parts.push(`${unread} Jarvis unread`);
  if (!parts.length) {
    if (jarvis.state === 'error') parts.push('Jarvis error');
    else if (jarvis.state === 'unavailable') parts.push('Jarvis unavailable');
    else if (jarvis.automationPaused) parts.push('Jarvis paused');
  }
  return parts.length ? `PI Planner — ${parts.join(' · ')}` : 'PI Planner';
}

function badgeLabel(count) {
  const n = Math.floor(Number(count) || 0);
  if (n <= 0) return '';
  return n > 9 ? '9+' : String(n);
}

function quitWarning(count) {
  const n = Math.floor(Number(count) || 0);
  if (n <= 0) return null;
  return {
    message: `${n === 1 ? '1 edit' : `${n} edits`} not applied to Jira yet`,
    detail: 'They stay saved in your drafts after you quit, and only you can see them.',
    buttons: ['Quit PI Planner', 'Open drafts', 'Cancel'],
    defaultId: 2,
    cancelId: 2,
  };
}

module.exports = { trayItems, tooltip, badgeLabel, quitWarning };
