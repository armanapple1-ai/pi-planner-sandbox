'use strict';
// The main window's own chrome: a 40 px title bar view above the planner page view, the Windows title
// (taskbar, Alt+Tab) and the colours the title bar may give the native window buttons.

const BAR_HEIGHT = 40;
const PRESENTER_BAR_HEIGHT = 48; // a presenter window's taller title bar
const HEX = /^#[0-9A-Fa-f]{6}$/;

function size(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function layout({ width, height }, barHeight = BAR_HEIGHT) {
  const w = size(width);
  const h = size(height);
  return {
    bar: { x: 0, y: 0, width: w, height: barHeight },
    page: { x: 0, y: barHeight, width: w, height: Math.max(0, h - barHeight) },
  };
}

function windowTitle(screen, team) {
  if (!screen) return 'PI Planner';
  return team ? `PI Planner — ${screen} · ${team}` : `PI Planner — ${screen}`;
}

function overlayColors(colors, height = BAR_HEIGHT) {
  if (!colors || !HEX.test(colors.color || '') || !HEX.test(colors.symbolColor || '')) return null;
  return { color: colors.color, symbolColor: colors.symbolColor, height };
}

module.exports = { BAR_HEIGHT, PRESENTER_BAR_HEIGHT, layout, windowTitle, overlayColors };
