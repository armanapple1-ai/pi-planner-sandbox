/* PI Planner Desktop title bar: the words and colours it shows (no DOM here, so Node tests can load it).
   Browser global: PIDesktopTitlebar. */
(function (root) {
  'use strict';

  function screenName(title, pathname) {
    if (pathname === '/' || pathname === '/index.html') return 'Welcome';
    let text = String(title || '').trim().replace(/^\(\d+\)\s*/, '');
    text = text.replace(/\s*·\s*Sandbox mode$/, '').replace(/\s*·\s*PI Planner$/, '').trim();
    if (text === 'PI Planner') return 'Planning';
    return text;
  }

  function refreshedText(iso, now) {
    const at = Date.parse(iso || '');
    if (!Number.isFinite(at)) return 'not refreshed yet';
    const minutes = Math.floor(Math.max(0, now - at) / 60000);
    if (minutes < 1) return 'refreshed just now';
    if (minutes < 60) return `refreshed ${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `refreshed ${hours} h ago`;
    const days = Math.floor(hours / 24);
    return `refreshed ${days} ${days === 1 ? 'day' : 'days'} ago`;
  }

  function latestRefresh(refreshed, team) {
    const entries = Object.entries(refreshed || {}).filter(([, iso]) => Number.isFinite(Date.parse(iso)));
    const mine = team ? entries.filter(([key]) => key.startsWith(`${team}|`)) : [];
    const pool = mine.length ? mine : entries;
    if (!pool.length) return null;
    return pool.reduce((best, item) => (Date.parse(item[1]) > Date.parse(best[1]) ? item : best))[1];
  }

  // The planner's themes (themes.css): surface, ink, muted, line and primary colours.
  const LIGHT = { background: '#FFFFFF', text: '#0A0A0A', muted: '#737373', border: '#E5E5E5', symbol: '#0A0A0A', accent: '#0A66E0' };
  const CHROME = {
    dark: { background: '#1C2834', text: '#E5EDF5', muted: '#B0C0D0', border: '#425467', symbol: '#E5EDF5', accent: '#91C1FF' },
    green: { background: '#FFFFFF', text: '#233231', muted: '#596854', border: '#DCE3D5', symbol: '#233231', accent: '#334E3B' },
    ocean: { background: '#FFFFFF', text: '#183B4B', muted: '#4C6C7B', border: '#C4DFE8', symbol: '#183B4B', accent: '#086B85' },
    sunset: { background: '#FFFCF8', text: '#50352E', muted: '#7E5E51', border: '#ECD5C5', symbol: '#50352E', accent: '#A34428' },
  };

  function themeChrome(theme) {
    return { ...(CHROME[theme] || LIGHT) };
  }

  function unappliedText(count) {
    const n = Number(count) || 0;
    if (n <= 0) return '';
    return n === 1 ? '1 unapplied edit' : `${n} unapplied edits`;
  }

  // The taskbar and tray badge text (the same rule as desktop/electron/main/tray-menu.js badgeLabel).
  function badgeLabel(count) {
    const n = Math.floor(Number(count) || 0);
    if (n <= 0) return '';
    return n > 9 ? '9+' : String(n);
  }

  function nonNegativeInt(value) {
    const n = Math.floor(Number(value) || 0);
    return n > 0 ? n : 0;
  }

  function jarvisBadgeCount(jarvis) {
    if (!jarvis || typeof jarvis !== 'object' || jarvis.enabled === false) return 0;
    return nonNegativeInt(jarvis.pendingApprovals) + nonNegativeInt(jarvis.unreadInbox);
  }

  function combinedBadgeCount(unapplied, pendingApprovals) {
    return nonNegativeInt(unapplied) + nonNegativeInt(pendingApprovals);
  }

  function jarvisStatusSummary(jarvis) {
    if (!jarvis || typeof jarvis !== 'object' || jarvis.enabled === false) return 'Off';
    const state = String(jarvis.state || 'stopped');
    if (state === 'starting') return 'Starting';
    if (state === 'unavailable' || state === 'error') return 'Unavailable';
    if (state !== 'ready' && state !== 'running') return 'Stopped';
    const mode = jarvis.mode === 'production' ? 'Production' : jarvis.mode === 'simulation' ? 'Simulation' : 'Ready';
    const parts = [mode];
    if (jarvis.automationPaused) parts.push('Paused');
    if (jarvis.pipeOk === true) parts.push('Pipe OK');
    else if (jarvis.pipeOk === false) parts.push('Pipe unavailable');
    return parts.join(' · ');
  }

  // A presenter window following live edits: when it last reloaded (desktop/electron/main/presenter.js
  // updatedText says the same).
  function updatedText(at, now) {
    if (!at) return 'not updated yet';
    const seconds = Math.max(0, Math.floor((now - at) / 1000));
    if (seconds < 5) return 'updated just now';
    if (seconds < 60) return `updated ${seconds} s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `updated ${minutes} min ago`;
    return `updated ${Math.floor(minutes / 60)} h ago`;
  }

  const api = {
    screenName, refreshedText, latestRefresh, themeChrome, unappliedText, badgeLabel,
    jarvisBadgeCount, combinedBadgeCount, jarvisStatusSummary, updatedText,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PIDesktopTitlebar = api;
})(typeof window === 'object' ? window : globalThis);
