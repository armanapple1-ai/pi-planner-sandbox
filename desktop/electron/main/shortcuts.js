'use strict';
// The window's own keyboard shortcuts. Matched on the physical key (input.code), not the character,
// so they work on any keyboard layout (on the Persian layout the R key types a Persian letter).
// Ctrl+Alt combinations are left alone: on many layouts that is AltGr, used for typing.

const CONTROL = {
  KeyR: 'reload',
  KeyP: 'print',
  KeyF: 'find',
  Equal: 'zoomIn',
  NumpadAdd: 'zoomIn',
  Minus: 'zoomOut',
  NumpadSubtract: 'zoomOut',
  Digit0: 'zoomReset',
  Numpad0: 'zoomReset',
};
const ALT = { ArrowLeft: 'back', ArrowRight: 'forward' };
const PLAIN = { F5: 'reload', BrowserBack: 'back', BrowserForward: 'forward' };
const ZOOM_WITH_SHIFT = new Set(['Equal']);

function shortcutFor(input) {
  if (!input || (input.type !== 'keyDown' && input.type !== 'rawKeyDown') || input.meta) return null;
  if (input.alt) return !input.control && !input.shift ? ALT[input.code] || null : null;
  if (!input.control) return !input.shift ? PLAIN[input.code] || null : null;
  if (input.shift) {
    if (input.code === 'KeyI') return 'devtools';
    return ZOOM_WITH_SHIFT.has(input.code) ? CONTROL[input.code] : null;
  }
  return CONTROL[input.code] || null;
}

// The quick find shortcut from Settings ("Ctrl+Alt+P") as an Electron global accelerator, or null.
// Shift alone is not enough with a letter or digit: it would take a capital letter from every app.
const GLOBAL_KEY = /^([A-Z]|[0-9]|F[1-9]|F1[0-2]|Space)$/;
function globalAccelerator(text) {
  const parts = String(text || '').split('+');
  const key = parts.pop();
  const modifiers = new Set(parts);
  if (!GLOBAL_KEY.test(key || '') || parts.length !== modifiers.size || ![...modifiers].every((m) => ['Ctrl', 'Alt', 'Shift'].includes(m))) return null;
  if (!modifiers.has('Ctrl') && !modifiers.has('Alt') && !/^F\d/.test(key)) return null;
  return [...['Ctrl', 'Alt', 'Shift'].filter((m) => modifiers.has(m)), key].join('+');
}

module.exports = { shortcutFor, globalAccelerator };
