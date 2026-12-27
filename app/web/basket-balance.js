/* Basket balance (admins only): a treemap of every dev team in the basket. Each tile is one team, sized by its
 * basket capacity (or by its Dev Time when that is larger), green when the team's basket stories fit its capacity
 * and red when they are over it; the further from balance, the brighter. Teams with no basket stories are grey.
 * The data comes from the saved copy (GET /api/basket-balance); only the slow refresh asks Jira (basket_balance.py).
 */
(() => {
  'use strict';
  // The reference treemap's own colours: three greens, three reds and its grey.
  const TONES = {
    under3: { color: '#30cc5a', label: '30% or more capacity left' },
    under2: { color: '#2f9e4f', label: '10–30% capacity left' },
    under1: { color: '#35764e', label: 'Balanced: up to 10% left' },
    over1: { color: '#8b444e', label: 'Up to 10% over capacity' },
    over2: { color: '#bf4045', label: '10–30% over capacity' },
    over3: { color: '#d2464b', label: 'More than 30% over capacity' },
    empty: { color: '#414554', label: 'No basket stories' },
    unknown: { color: '#414554', label: 'Capacity unknown' }
  };
  const LEGEND = ['over3', 'over2', 'over1', 'under1', 'under2', 'under3', 'empty', 'unknown'];
  let host = null, context = null, state = {}, generation = 0, observer = null, timer = null;

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const num = v => Number(v || 0).toLocaleString(undefined, { maximumFractionDigits: 0 });

  /** Which colour a team gets, and its Dev Time as a share of capacity (null when it can't be said). */
  function tone(t) {
    if (!t.storyCount) return { key: 'empty', pct: null };
    if (t.capacityHours == null) return { key: 'unknown', pct: null };
    if (!t.capacityHours) return { key: 'over3', pct: null };
    const pct = t.devTimeHours / t.capacityHours * 100;
    if (pct <= 100) { const left = 100 - pct; return { key: left >= 30 ? 'under3' : left >= 10 ? 'under2' : 'under1', pct }; }
    const over = pct - 100;
    return { key: over > 30 ? 'over3' : over > 10 ? 'over2' : 'over1', pct };
  }

  const weight = t => Math.max(Number(t.capacityHours) || 0, Number(t.devTimeHours) || 0);

  function worst(row, side) {
    const sum = row.reduce((a, r) => a + r.area, 0), max = Math.max(...row.map(r => r.area)), min = Math.min(...row.map(r => r.area));
    return Math.max(side * side * max / (sum * sum), sum * sum / (side * side * min));
  }

  /** Squarified treemap (Bruls, Huizing, van Wijk): items with a positive value, laid out in a w × h box. */
  function squarify(items, w, h) {
    const total = items.reduce((a, i) => a + i.value, 0);
    if (!total || w <= 0 || h <= 0) return [];
    let rest = items.filter(i => i.value > 0).sort((a, b) => b.value - a.value).map(item => ({ item, area: item.value * w * h / total }));
    let x = 0, y = 0;
    const out = [];
    while (rest.length) {
      const side = Math.min(w, h), row = [rest[0]];
      let i = 1;
      while (i < rest.length && worst([...row, rest[i]], side) <= worst(row, side)) row.push(rest[i++]);
      const area = row.reduce((a, r) => a + r.area, 0);
      if (w >= h) {
        const cw = area / h; let cy = y;
        for (const r of row) { const rh = r.area / cw; out.push({ item: r.item, x, y: cy, w: cw, h: rh }); cy += rh; }
        x += cw; w -= cw;
      } else {
        const rh = area / w; let cx = x;
        for (const r of row) { const rw = r.area / rh; out.push({ item: r.item, x: cx, y, w: rw, h: rh }); cx += rw; }
        y += rh; h -= rh;
      }
      rest = rest.slice(row.length);
    }
    return out;
  }

  function describe(t, kind) {
    const cap = t.capacityHours == null ? 'capacity unknown' : `${num(t.capacityHours)} h capacity`;
    const state = kind.key === 'empty' ? 'no basket stories' : kind.key === 'unknown' ? 'balance unknown'
      : kind.pct == null ? 'stories but no capacity' : kind.pct > 100 ? `${num(kind.pct - 100)}% over capacity` : `${num(100 - kind.pct)}% capacity left`;
    const TEAM_PREFIX = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  return `${t.name || TEAM_PREFIX + t.team}: ${num(t.devTimeHours)} h Dev Time of ${cap}, ${t.storyCount} ${t.storyCount === 1 ? 'story' : 'stories'}` +
      `${t.missingDevTime ? `, ${t.missingDevTime} without Dev Time` : ''}; ${state}.${t.warning ? ' ' + t.warning : ''}`;
  }

  function tile(rect) {
    const t = rect.item.team, kind = tone(t), name = t.team;
    const size = Math.max(7, Math.min(26, rect.w / (name.length * 0.62 + 1), rect.h / 2.4));
    const figure = kind.key === 'empty' ? 'No stories' : kind.key === 'unknown' ? 'Capacity ?' : kind.pct == null ? 'No capacity'
      : `${kind.pct > 100 ? '+' : '−'}${num(Math.abs(kind.pct - 100))}%`;
    const second = rect.h >= size * 2.7 && rect.w >= 44, third = rect.h >= size * 4.2 && rect.w >= 90;
    return `<div class="bb-tile bb-${kind.key}" role="listitem" tabindex="0" style="left:${rect.x}px;top:${rect.y}px;width:${rect.w}px;height:${rect.h}px;--bb-tone:${TONES[kind.key].color};font-size:${size.toFixed(1)}px" title="${esc(describe(t, kind))}" aria-label="${esc(describe(t, kind))}">` +
      `<span class="bb-name">${esc(name)}</span>${second ? `<span class="bb-figure">${esc(figure)}</span>` : ''}` +
      `${third ? `<span class="bb-hours">${num(t.devTimeHours)} / ${t.capacityHours == null ? '?' : num(t.capacityHours)} h</span>` : ''}</div>`;
  }

  function chart(snapshot) {
    const hidden = (snapshot.teams || []).filter(t => weight(t) <= 0);
    return `<div class="bb-map" role="group" aria-label="Basket ${esc(snapshot.basket)} balance by line and team"></div>` +
      `<ul class="bb-legend" aria-label="Colours">${LEGEND.map(k => `<li><span class="bb-swatch bb-${k}" style="--bb-tone:${TONES[k].color}"></span>${esc(TONES[k].label)}</li>`).join('')}</ul>` +
      (hidden.length ? `<p class="muted bb-hidden">Not drawn (no capacity and no basket stories): ${hidden.map(t => esc(t.team)).join(', ')}.</p>` : '');
  }

  /** Teams grouped by their line (Trending → lines, where each team belongs to one line), biggest line first.
   *  Teams in no line share an "Other teams" box. */
  function groupTeams(teams, lines) {
    const groups = (lines || []).map(line => ({ name: line.name, teams: teams.filter(t => (line.teams || []).includes(t.team)) }));
    const placed = new Set(groups.flatMap(g => g.teams.map(t => t.team)));
    const rest = teams.filter(t => !placed.has(t.team));
    if (rest.length) groups.push({ name: groups.length ? 'Other teams' : 'All dev teams', teams: rest });
    return groups.filter(g => g.teams.length);
  }

  const LINE_HEAD = 18, LINE_PAD = 3, LINE_GAP = 2;

  /** One separate box per line, with its name on top and its teams' tiles inside. */
  function lineBox(rect) {
    const g = rect.item.group;
    const x = rect.x + LINE_GAP, y = rect.y + LINE_GAP, w = rect.w - 2 * LINE_GAP, h = rect.h - 2 * LINE_GAP;
    const head = w > 50 && h > 50 ? LINE_HEAD : 0;
    const tiles = squarify(g.teams.map(team => ({ team, value: weight(team) })), w - 2 * LINE_PAD, h - head - 2 * LINE_PAD)
      .map(r => tile({ ...r, x: r.x + LINE_PAD, y: r.y + head + LINE_PAD }));
    return `<div class="bb-line" role="list" aria-label="${esc(g.name)}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px">` +
      `${head ? `<div class="bb-line-name" title="${esc(g.name)}">${esc(g.name)}</div>` : ''}${tiles.join('')}</div>`;
  }

  /** Line boxes for the map's own width, so the layout always fills it exactly. */
  function layout() {
    const map = host?.querySelector('.bb-map');
    if (!map || !state.snapshot) return;
    // Wide screens get the reference's landscape map; phones a taller one so names still fit.
    const width = Math.max(120, map.clientWidth), height = Math.round(width < 600 ? Math.max(360, width * 1.5) : Math.min(680, Math.max(360, width * 0.58)));
    map.style.height = height + 'px';
    const shown = (state.snapshot.teams || []).filter(t => weight(t) > 0);
    const groups = groupTeams(shown, state.lines);
    map.innerHTML = squarify(groups.map(group => ({ group, value: group.teams.reduce((a, t) => a + weight(t), 0) })), width, height).map(lineBox).join('');
  }

  function elapsed() {
    const s = Math.round((Date.now() - state.startedAt) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function draw() {
    if (!host) return;
    const snap = state.snapshot, b = esc(context.basket);
    const facts = snap ? `Refreshed ${esc(new Date(snap.refreshedAt).toLocaleString())} by ${esc(snap.refreshedBy)} · ${num(snap.storyCount)} Stories · ` +
      `${num(snap.jiraRequests)} Jira requests in ${num(snap.seconds)} s${snap.cancelled ? ` · ${snap.cancelled} cancelled left out` : ''}` : '';
    const status = state.running ? `Reading Jira slowly to keep its load low: ${snap?.pageSize || 100} issues per request with a pause between requests. This can take a few minutes. ${elapsed()}`
      : state.error || state.message || '';
    const warnings = (snap?.teams || []).filter(t => t.warning && (t.storyCount || t.capacityHours));
    host.innerHTML = `<section class="panel settings bb-head"><div class="panel-heading"><h2>Basket ${b} balance</h2>` +
      `<button type="button" data-bb-refresh ${state.running || state.loading ? 'disabled' : ''}>${state.running ? 'Refreshing slowly…' : 'Slow refresh from Jira'}</button></div>` +
      `<p>Every dev team's Dev Time on its basket ${b} Stories against its basket capacity. Each line's teams sit in their own box; tiles are sized by capacity (or by Dev Time when that is larger). ` +
      `<strong class="bb-word-over">Red</strong> is over capacity, <strong class="bb-word-under">green</strong> is within it, and grey means no basket stories. Admins only.</p>` +
      (facts ? `<p class="muted">${facts}</p>` : '') +
      `<p class="bb-status" role="${state.error ? 'alert' : 'status'}">${esc(status)}</p></section>` +
      `<section class="panel bb-chart">${state.loading ? '<p role="status">Loading saved balance…</p>' : snap ? chart(snap)
        : `<p>No balance saved for basket ${b} yet. Press <strong>Slow refresh from Jira</strong> to read it.</p>`}</section>` +
      (warnings.length ? `<section class="panel settings"><details><summary>${warnings.length} team${warnings.length === 1 ? '' : 's'} with capacity notes</summary><ul>${warnings.map(t => `<li><strong>${esc(t.team)}</strong>: ${esc(t.warning)}</li>`).join('')}</ul></details></section>` : '');
    host.querySelector('[data-bb-refresh]').onclick = refresh;
    layout();
  }

  async function load() {
    const version = generation;
    state = { loading: true }; draw();
    try {
      const result = await api('/api/basket-balance?basket=' + encodeURIComponent(context.basket));
      if (version !== generation) return;
      state = { snapshot: result.snapshot, lines: result.lines || [] };
    } catch (error) {
      if (version !== generation) return;
      state = { error: error.message };
    }
    draw();
  }

  async function refresh() {
    const version = generation;
    state = { ...state, running: true, error: '', message: '', startedAt: Date.now() };
    clearInterval(timer); timer = setInterval(() => { const s = host?.querySelector('.bb-status'); if (s && state.running) s.textContent = s.textContent.replace(/\d+:\d\d$/, elapsed()); }, 1000);
    draw();
    try {
      const result = await api('/api/jira/basket-balance', { basket: context.basket, basketLabel: context.basketLabel || '' });
      if (version !== generation) return;
      state = { snapshot: result.snapshot, lines: result.lines || state.lines, message: result.message };
    } catch (error) {
      if (version !== generation) return;
      state = { snapshot: state.snapshot, lines: state.lines, error: error.message };
    } finally {
      if (version === generation) clearInterval(timer);
    }
    draw();
  }

  function unmount() {
    generation++;
    observer?.disconnect(); observer = null;
    clearInterval(timer); timer = null;
    host = null;
  }

  function mount(element, options) {
    unmount();
    host = element; context = { ...options };
    let width = 0;
    observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      const next = host?.clientWidth || 0;
      if (Math.abs(next - width) > 4 && state.snapshot) { width = next; layout(); }
      else width = next;
    }) : null;
    observer?.observe(host);
    load();
  }

  const exported = { mount, unmount, tone, squarify, weight, groupTeams, TONES };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else window.PIPlannerBasketBalance = exported;
})();
