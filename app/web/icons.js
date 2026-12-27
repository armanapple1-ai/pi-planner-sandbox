/* PI Planner icon set.
 * One drawing style for every glyph: 24px grid, 1.8 stroke, round caps and joins,
 * no fills, colored by currentColor. Sizes and status tones live in icons.css.
 * Usage: spIcon('check') or spIcon('alert', {size: 'sm', label: 'Warning'}).
 */
const SP_ICON_PATHS = {
  // Document workspaces
  document: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 6 9 7 9-7"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 5a3 3 0 0 1 0 6M21 21v-3a6 6 0 0 0-3-5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 11h18M8 15h2M14 15h2"/>',
  search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  // Dependency states
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L12 5.6"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/>',
  hourglass: '<path d="M6.5 3h11M6.5 21h11"/><path d="M7.5 3v2.6a4.5 4.5 0 0 0 1.6 3.4L12 12l2.9-3a4.5 4.5 0 0 0 1.6-3.4V3"/><path d="M7.5 21v-2.6a4.5 4.5 0 0 1 1.6-3.4L12 12l2.9 3a4.5 4.5 0 0 1 1.6 3.4V21"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="m8.2 12.3 2.7 2.7 5-5.2"/>',
  alert: '<path d="M10.3 4.2 2.8 17.3A2 2 0 0 0 4.5 20.3h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  reopen: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9"/><path d="M4.5 4.5V9H9"/>',
  forward: '<path d="M4 12h15"/><path d="m13 6 6 6-6 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  // Severity and Priority (status-tags.js)
  flame: '<path d="M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2.2 1-3.6 2.2-4.8.3 1.6 1.1 2.6 2.3 3C11 9.5 11 6 12 3z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  dot: '<circle cx="12" cy="12" r="2.5"/>',
  'chevron-up': '<path d="m6 15 6-6 6 6"/>',
  'chevrons-up': '<path d="m7 11 5-5 5 5M7 18l5-5 5 5"/>',
  'chevrons-down': '<path d="m7 6 5 5 5-5M7 13l5 5 5-5"/>',
  equal: '<path d="M5 9.5h14M5 14.5h14"/>',
  // Table actions
  'sort-rank': '<path d="M7 20V4M3.5 7.5 7 4l3.5 3.5"/><path d="M14 6h7M14 12h5M14 18h3"/>',
  // Stage suggestions on or off (stage-plan-hints.js)
  lightbulb: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.4.3.6.8.6 1.2h6c0-.4.2-.9.6-1.2A6 6 0 0 0 12 3z"/>',
  'collapse-all': '<path d="m7 11 5-5 5 5M7 18l5-5 5 5"/>',
  'expand-all': '<path d="m7 6 5 5 5-5M7 13l5 5 5-5"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  columns: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 4v16"/>',
  filter: '<path d="M4 5h16l-6.2 7.4V19l-3.6-1.8v-4.8z"/>',
  'sort-up': '<path d="M12 19V5M6.5 10.5 12 5l5.5 5.5"/>',
  'sort-down': '<path d="M12 5v14M6.5 13.5 12 19l5.5-5.5"/>',
  // Bugs → Alpha (found in testing: a test tube) and Beta Live (found live: a broadcast signal), bug-mode.js
  'test-tube': '<path d="M14.5 2.5v15.8a2.6 2.6 0 0 1-5.2 0V2.5"/><path d="M8 2.5h8M9.3 14h5.2"/>',
  live: '<circle cx="12" cy="12" r="2"/><path d="M8.2 15.8a5.4 5.4 0 0 1 0-7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.3 18.7a9.5 9.5 0 0 1 0-13.4M18.7 5.3a9.5 9.5 0 0 1 0 13.4"/>'
};
function spIcon(name, { size = 'md', label = '', className = '' } = {}) {
  const body = SP_ICON_PATHS[name] || '';
  const a11y = label ? `role="img" aria-label="${String(label).replace(/"/g, '&quot;')}"` : 'aria-hidden="true" focusable="false"';
  return `<svg class="sp-icon sp-icon-${size} ${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${a11y}>${body}</svg>`;
}
