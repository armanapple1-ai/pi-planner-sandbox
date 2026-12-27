/* Icons for the three kinds of team (the catalog Type): Analysis, Development and Test.
 * Shared by the planner's Team / Basket picker and the Choose team page. Decorative only:
 * the group name stays as text next to the icon, so the icon is hidden from assistive technology.
 *   Analysis    – a magnifier with a rising trend inside the lens (looking into the work)
 *   Development – code brackets (building the work)
 *   Test        – a lab flask with liquid (trying the work)
 */
(() => {
  'use strict';
  const PATHS = {
    Analysis: '<circle cx="7" cy="7" r="4.6"/><path d="m10.4 10.4 3.4 3.4"/><path d="m4.7 8.4 1.6-1.6 1.3 1.1 1.8-2.1"/>',
    Development: '<path d="M5.2 4.4 1.8 8l3.4 3.6"/><path d="M10.8 4.4 14.2 8l-3.4 3.6"/><path d="M9.2 3 6.8 13"/>',
    Test: '<path d="M5.8 1.9h4.4"/><path d="M6.7 2v4.2L3 12.5A1.1 1.1 0 0 0 4 14.1h8a1.1 1.1 0 0 0 1-1.6L9.3 6.2V2"/><path class="team-group-liquid" d="M4.7 9.8h6.6L13 12.5a1.1 1.1 0 0 1-1 1.6H4a1.1 1.1 0 0 1-1-1.6Z"/>'
  };
  const kind = group => (Object.hasOwn(PATHS, group) ? group : 'Development');
  function markup(group, { compact = false } = {}) {
    const name = kind(group);
    const cls = compact ? 'team-group-icon is-compact' : 'team-group-icon';
    const title = compact ? ` title="${name}"` : '';
    return `<span class="${cls}" data-group="${name}"${title} aria-hidden="true"><svg viewBox="0 0 16 16" focusable="false">${PATHS[name]}</svg></span>`;
  }
  function element(group, options) {
    const template = document.createElement('template');
    template.innerHTML = markup(group, options);
    return template.content.firstElementChild;
  }
  window.PITeamGroupIcons = { markup, element, groups: Object.keys(PATHS) };

  /* Delivery lines: canonical order, accent colors, and grouping helpers shared across all team pickers. */
  const cfg = (typeof window === 'object' && window.PIPlannerConfig) || {};
  const DEFAULT_LINES = ['Platform', 'Payments', 'Channels', 'Data'];
  const DEFAULT_COLORS = {
    Platform: '#0d9488',
    Payments: '#2563eb',
    Channels: '#059669',
    Data: '#7c3aed'
  };
  const LINE_ORDER = Array.isArray(cfg.lineOrder) && cfg.lineOrder.length ? cfg.lineOrder.slice() : DEFAULT_LINES;
  const LINE_COLORS = cfg.lineColors && typeof cfg.lineColors === 'object' && Object.keys(cfg.lineColors).length
    ? { ...cfg.lineColors }
    : DEFAULT_COLORS;
  const lineColor = line => LINE_COLORS[line] || '#64748b';
  const lineOf = (team, map) => (map && Object.hasOwn(map, team) && map[team]) ? String(map[team]) : 'Other';
  function dotMarkup(line) {
    return `<span class="team-line-dot" data-line="${String(line || '').replace(/[&<>"']/g, '')}" style="--team-line:${lineColor(line)}" aria-hidden="true"></span>`;
  }
  function dotElement(line) {
    const template = document.createElement('template');
    template.innerHTML = dotMarkup(line);
    return template.content.firstElementChild;
  }
  function orderedLines(teams, map, preferredOrder) {
    const base = Array.isArray(preferredOrder) && preferredOrder.length ? preferredOrder : LINE_ORDER;
    const seen = new Set();
    for (const t of teams || []) seen.add(lineOf(t, map));
    const rank = name => {
      if (name === 'Other') return 1e6;
      const idx = base.indexOf(name);
      return idx >= 0 ? idx : base.length + 100;
    };
    return [...seen].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }
  function groupTeams(teams, map, preferredOrder) {
    const byLine = new Map();
    for (const t of teams || []) {
      const l = lineOf(t, map);
      if (!byLine.has(l)) byLine.set(l, []);
      byLine.get(l).push(t);
    }
    return orderedLines(teams, map, preferredOrder).map(line => ({
      line,
      teams: (byLine.get(line) || []).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    }));
  }
  window.PITeamLines = { order: LINE_ORDER, colors: LINE_COLORS, color: lineColor, lineOf, dotMarkup, dotElement, orderedLines, groupTeams };
})();
