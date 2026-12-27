'use strict';
// PI Planner Desktop settings, per Windows user in <state>\electron\settings.json. They hold no Jira data
// and no draft values. A missing, broken or out-of-range file falls back to the defaults, quietly.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  closeToTray: true,
  startWithWindows: false,
  protocolLinks: true,
  quickFindShortcut: 'Ctrl+Alt+P',
  notifications: Object.freeze({ refreshReady: true, dependencyWarnings: true, departures: true, sprintCalendar: true, unappliedReminder: false }),
  presenter: Object.freeze({ display: '', zoom: 150 }),
  trayNoticeShown: false,
  // What the notifications already said (so a restart does not repeat them) and a pause, if any.
  notices: Object.freeze({ notified: Object.freeze([]), reminderDay: '', pausedUntil: 0 }),
  jarvis: Object.freeze({ enabled: true, notifications: true }),
});

const plain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function pick(defaults, raw) {
  const result = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = plain(raw) ? raw[key] : undefined;
    if (Array.isArray(fallback)) result[key] = Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(-50) : [...fallback];
    else if (plain(fallback)) result[key] = pick(fallback, value);
    else result[key] = typeof value === typeof fallback ? value : fallback;
  }
  return result;
}

function normalize(raw) {
  const settings = pick(DEFAULTS, raw);
  if (!settings.quickFindShortcut.trim()) settings.quickFindShortcut = DEFAULTS.quickFindShortcut;
  const zoom = Math.round(settings.presenter.zoom);
  settings.presenter.zoom = Number.isFinite(zoom) ? Math.min(250, Math.max(100, zoom)) : DEFAULTS.presenter.zoom;
  settings.presenter.display = settings.presenter.display.slice(0, 40);
  settings.notices.reminderDay = settings.notices.reminderDay.slice(0, 10);
  if (!Number.isFinite(settings.notices.pausedUntil) || settings.notices.pausedUntil < 0) settings.notices.pausedUntil = 0;
  return settings;
}

function loadSettings(file) {
  try {
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return normalize(null);
  }
}

function saveSettings(file, settings) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(normalize(settings), null, 2));
  } catch {
    // Settings are a convenience: keep running with what is in memory.
  }
}

module.exports = { DEFAULTS, normalize, loadSettings, saveSettings };
