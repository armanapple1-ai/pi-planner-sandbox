'use strict';
// The right-click menu the old Edge window had: spelling, editing, copy, links and navigation.
// Items carry an id; main.js turns them into an Electron Menu and runs the chosen one.
const { classify } = require('./urls');

const SEPARATOR = { type: 'separator' };

function linkItems(url, origin) {
  const kind = classify(url, origin);
  if (kind === 'blocked') return [];
  let label = 'Open link in browser';
  if (kind === 'local') label = 'Open link in new window';
  else if (String(url).startsWith('mailto:')) label = 'Send email';
  return [{ id: 'openLink', label, enabled: true }, { id: 'copyLink', label: 'Copy link address', enabled: true }];
}

function menuItems(params, origin, nav) {
  const flags = params.editFlags || {};
  const groups = [];
  if (params.isEditable && params.misspelledWord) {
    const suggestions = (params.dictionarySuggestions || []).slice(0, 5);
    groups.push(suggestions.length
      ? suggestions.map((word) => ({ id: `replace:${word}`, label: word, enabled: true }))
      : [{ id: 'noSuggestions', label: 'No spelling suggestions', enabled: false }]);
  }
  if (params.isEditable) {
    groups.push([
      { id: 'undo', label: 'Undo', enabled: Boolean(flags.canUndo) },
      { id: 'redo', label: 'Redo', enabled: Boolean(flags.canRedo) },
    ]);
    groups.push([
      { id: 'cut', label: 'Cut', enabled: Boolean(flags.canCut) },
      { id: 'copy', label: 'Copy', enabled: Boolean(flags.canCopy) },
      { id: 'paste', label: 'Paste', enabled: Boolean(flags.canPaste) },
    ]);
    groups.push([{ id: 'selectAll', label: 'Select all', enabled: Boolean(flags.canSelectAll) }]);
  } else {
    const links = params.linkURL ? linkItems(params.linkURL, origin) : [];
    if (links.length) groups.push(links);
    if (params.selectionText) groups.push([{ id: 'copy', label: 'Copy', enabled: true }]);
  }
  if (!groups.length) {
    groups.push([
      { id: 'back', label: 'Back', enabled: Boolean(nav && nav.canGoBack) },
      { id: 'forward', label: 'Forward', enabled: Boolean(nav && nav.canGoForward) },
    ]);
    groups.push([{ id: 'reload', label: 'Reload', enabled: true }]);
  }
  return groups.flatMap((group, index) => (index ? [SEPARATOR, ...group] : group));
}

module.exports = { menuItems };
