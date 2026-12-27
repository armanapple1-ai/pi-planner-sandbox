'use strict';
// Where the main window was: saved on close, restored on start when that place is still on a
// connected display (at least 100 x 100 px of it), else the default size, centred by Electron.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT = { width: 1440, height: 900 };
const MIN = { width: 1024, height: 640 };
const VISIBLE = 100;

function loadState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && typeof state === 'object' ? state : null;
  } catch {
    return null;
  }
}

function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch {
    // A window position is not worth an error.
  }
}

function overlap(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width >= VISIBLE && height >= VISIBLE;
}

function restoreBounds(state, displays) {
  const saved = state && state.bounds;
  const valid = saved && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(saved[key]));
  if (!valid || !(displays || []).some((display) => display && display.workArea && overlap(saved, display.workArea))) {
    return { bounds: { ...DEFAULT }, maximized: false };
  }
  return {
    bounds: { x: saved.x, y: saved.y, width: Math.max(saved.width, MIN.width), height: Math.max(saved.height, MIN.height) },
    maximized: state.maximized === true,
  };
}

// Which displays are connected and where: pop-out windows are remembered per layout, so the room TV's
// window comes back on the TV, and a layout without the TV uses the default place.
function layoutKey(displays) {
  return [...(displays || [])]
    .sort((a, b) => a.id - b.id)
    .map((display) => `${display.id}:${display.bounds.x},${display.bounds.y},${display.bounds.width}x${display.bounds.height}`)
    .join('|');
}

module.exports = { DEFAULT, MIN, loadState, saveState, restoreBounds, layoutKey };
