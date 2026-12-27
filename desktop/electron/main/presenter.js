'use strict';
// Pop-out and presenter windows: page zoom, which windows follow live edits, display names, and the
// "updated" text in a following window's title bar.

const MIN = 1;
const MAX = 2.5;
const round = (value) => Math.round(value * 10) / 10;

function zoomFactor(percentValue) {
  const value = Number(percentValue);
  if (!Number.isFinite(value)) return 1.5;
  return round(Math.min(MAX, Math.max(MIN, value / 100)));
}

function stepZoom(factor, direction) {
  return round(Math.min(MAX, Math.max(MIN, Number(factor) + (direction > 0 ? 0.1 : -0.1))));
}

function percent(factor) {
  return `${Math.round(Number(factor) * 100)}%`;
}

// Requests that save planning data, the only ones that make following windows reload. The planner also
// POSTs to read (its Jira status check every minute, basket lists, performance samples): those must
// not, or two following windows would reload each other for ever.
const SAVES = new Set([
  '/api/stage', '/api/field-edit', '/api/description', '/api/story', '/api/stages/clear', '/api/pending/discard',
  '/api/jira/apply-stage', '/api/jira/apply-fields', '/api/jira/apply-review', '/api/jira/apply-issue',
  '/api/jira/refresh', '/api/jira/import', '/api/import', '/api/jira/resources', '/api/jira/refresh-all-teams',
  '/api/jira/cto-approval/apply', '/api/resource-config', '/api/stage-plan-settings', '/api/stage-plan-ranges',
]);

function savesData(method, pathname) {
  return ['POST', 'PUT', 'DELETE'].includes(method) && SAVES.has(pathname);
}

// Ctrl+= / Ctrl+- in an ordinary window (a style on its page, as in presenter mode): 50% to 300%.
function stepPageZoom(factor, direction) {
  return round(Math.min(3, Math.max(0.5, Number(factor) + (direction > 0 ? 0.1 : -0.1))));
}

// Every following window except the one whose page saved (a story window's save counts for all).
function followTargets(views, sourceId) {
  return views.filter((view) => view.following && view.id !== sourceId).map((view) => view.id);
}

function displayLabel(display, index) {
  const size = display.size ? ` (${display.size.width} × ${display.size.height})` : '';
  return `Display ${index + 1}${display.label ? ` · ${display.label}` : ''}${size}`;
}

function shortDisplay(display, index) {
  return display.label || `Display ${index + 1}`;
}

function updatedText(at, now) {
  if (!at) return 'not updated yet';
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 5) return 'updated just now';
  if (seconds < 60) return `updated ${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `updated ${minutes} min ago`;
  return `updated ${Math.floor(minutes / 60)} h ago`;
}

module.exports = { zoomFactor, stepZoom, stepPageZoom, percent, savesData, followTargets, displayLabel, shortDisplay, updatedText };
