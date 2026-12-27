/* Capacity vs planned line chart (8 November 2026). Replaces the sprint bar chart on Planning.
 * app.js capacity() renders <div class="cap-line" data-cap-line="{json}">; this file draws it as inline SVG,
 * redraws on resize, and adds a Sprint capacity / Basket capacity toggle and a hover crosshair with a tooltip.
 * Data shape: { stages: ["2603-01", ...], unit: "h", series: [{ key, name, slot, planned: [n], capacity: [n|null] }] }
 * capacity null = unknown for that sprint (the line breaks there). The table under the chart keeps exact values. */
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const MODE_KEY = 'pi-planner-capacity-line-mode';
  const normalizeMode = value => value === 'basket' || value === 'cumulative' ? 'basket' : 'sprint';
  let mode = 'sprint';
  try { mode = normalizeMode(localStorage.getItem(MODE_KEY)); } catch {}

  const el = (name, attrs = {}, parent) => {
    const node = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    if (parent) parent.append(node);
    return node;
  };
  const fmt = v => v == null ? '—' : (Math.round(v * 10) / 10).toLocaleString();
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Running total; once a sprint's value is unknown (null) the total is unknown from there on.
  const running = values => { let sum = 0, known = true; return values.map(v => { if (v == null) known = false; else sum += v; return known ? sum : null; }); };
  function niceMax(value) {
    if (value <= 0) return 10;
    const step = Math.pow(10, Math.floor(Math.log10(value)));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * step >= value) return m * step;
    return 10 * step;
  }
  function view(data) {
    return data.series.map(s => mode === 'basket'
      ? { ...s, planned: running(s.planned), capacity: running(s.capacity) }
      : s);
  }

  function draw(host) {
    if (!host.isConnected) return;
    let data;
    try { data = JSON.parse(host.dataset.capLine); } catch { return; }
    const plot = host.querySelector('.cap-line-plot');
    const width = Math.max(data.stages.length * 84 + 68, Math.round(plot.clientWidth));
    const height = 260, m = { top: 14, right: 16, bottom: 44, left: 52 };
    const series = view(data);
    const summary = series.map(s => `${s.name}: planned ${s.planned.map(fmt).join(', ')}; capacity ${s.capacity.map(fmt).join(', ')} ${data.unit}`).join('. ');
    plot.setAttribute('aria-label', `${mode === 'basket' ? 'Basket capacity, running totals' : 'Sprint capacity'}, stages ${data.stages.join(', ')}. ${summary}.`);
    const all = series.flatMap(s => [...s.planned, ...s.capacity]).filter(v => v != null);
    const yMax = niceMax(Math.max(1, ...all) * 1.08);
    const n = data.stages.length, band = (width - m.left - m.right) / n;
    const x = i => m.left + band * (i + .5);
    const y = v => m.top + (height - m.top - m.bottom) * (1 - v / yMax);

    const svg = el('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'cap-line-svg', 'aria-hidden': 'true', focusable: 'false' });
    const ticks = 4;
    for (let t = 0; t <= ticks; t++) {
      const v = yMax / ticks * t, yy = Math.round(y(v)) + .5;
      el('line', { x1: m.left, x2: width - m.right, y1: yy, y2: yy, class: t ? 'cap-line-grid' : 'cap-line-base' }, svg);
      el('text', { x: m.left - 8, y: yy + 4, class: 'cap-line-tick', 'text-anchor': 'end' }, svg).textContent = `${fmt(v)} ${data.unit}`;
    }
    data.stages.forEach((stage, i) => {
      el('text', { x: x(i), y: height - m.bottom + 18, class: 'cap-line-xlabel', 'text-anchor': 'middle' }, svg).textContent = `Sprint ${i + 1}`;
      el('text', { x: x(i), y: height - m.bottom + 33, class: 'cap-line-xsub', 'text-anchor': 'middle' }, svg).textContent = stage;
    });
    const cross = el('line', { y1: m.top, y2: height - m.bottom, class: 'cap-line-cross', visibility: 'hidden' }, svg);

    const path = values => {
      let d = '', pen = false;
      values.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; pen = true; });
      return d;
    };
    for (const s of series) {
      const color = `var(--cl-s${s.slot})`;
      el('path', { d: path(s.capacity), class: 'cap-line-capacity', style: `stroke:${color}` }, svg);
      el('path', { d: path(s.planned), class: 'cap-line-planned', style: `stroke:${color}` }, svg);
    }
    for (const s of series) {
      const color = `var(--cl-s${s.slot})`;
      s.planned.forEach((v, i) => {
        const over = s.capacity[i] != null && v > s.capacity[i] + 1e-9;
        if (over) el('circle', { cx: x(i), cy: y(v), r: 8, class: 'cap-line-over' }, svg);
        el('circle', { cx: x(i), cy: y(v), r: 4.5, class: 'cap-line-dot', style: `fill:${color}` }, svg);
      });
    }

    const tip = host.querySelector('.cap-line-tip');
    const hit = el('rect', { x: m.left, y: m.top, width: width - m.left - m.right, height: height - m.top - m.bottom, class: 'cap-line-hit' }, svg);
    const show = i => {
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      const rows = series.map(s => {
        const p = s.planned[i], c = s.capacity[i];
        const diff = c == null ? '' : p > c ? `<span class="cap-line-tip-over">${fmt(p - c)} ${data.unit} over</span>` : `<span class="cap-line-tip-spare">${fmt(c - p)} ${data.unit} spare</span>`;
        return `<div class="cap-line-tip-row"><i style="background:var(--cl-s${Number(s.slot) || 1})" aria-hidden="true"></i><strong>${esc(s.name)}</strong><span>${fmt(p)} / ${c == null ? 'unknown' : fmt(c)} ${esc(data.unit)}</span>${diff}</div>`;
      }).join('');
      tip.innerHTML = `<div class="cap-line-tip-head">Sprint ${i + 1} · ${esc(data.stages[i])}${mode === 'basket' ? ' · running total' : ''}</div>${rows}`;
      tip.hidden = false;
      const minLeft = plot.scrollLeft + 8, maxLeft = Math.max(minLeft, plot.scrollLeft + plot.clientWidth - tip.offsetWidth - 8);
      const preferred = x(i) + 14 + tip.offsetWidth > plot.scrollLeft + plot.clientWidth - 8 ? x(i) - tip.offsetWidth - 14 : x(i) + 14;
      tip.style.left = `${Math.max(minLeft, Math.min(preferred, maxLeft))}px`;
      tip.style.top = `${m.top}px`;
    };
    hit.addEventListener('pointermove', event => {
      const box = svg.getBoundingClientRect();
      show(Math.max(0, Math.min(n - 1, Math.floor((event.clientX - box.left - m.left) / band))));
    });
    hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });
    plot.querySelector('svg')?.remove();
    plot.prepend(svg);
    host.dataset.drawnWidth = String(Math.round(plot.clientWidth));
    host.querySelectorAll('[data-cap-line-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.capLineMode === mode)));
  }

  const sized = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
    for (const entry of entries) {
      const host = entry.target.closest('.cap-line');
      if (host && Math.round(entry.contentRect.width) !== Number(host.dataset.drawnWidth)) draw(host);
    }
  }) : null;
  const observedPlots = new Set();
  function prune() {
    for (const plot of observedPlots) if (!plot.isConnected) { sized?.unobserve(plot); observedPlots.delete(plot); }
  }
  function mount(root = document) {
    prune();
    root.querySelectorAll('.cap-line:not([data-mounted])').forEach(host => {
      host.dataset.mounted = '1';
      host.querySelectorAll('[data-cap-line-mode]').forEach(button => button.addEventListener('click', () => {
        mode = normalizeMode(button.dataset.capLineMode);
        try { localStorage.setItem(MODE_KEY, mode); } catch {}
        document.querySelectorAll('.cap-line[data-mounted]').forEach(draw);
      }));
      draw(host);
      const plot = host.querySelector('.cap-line-plot');
      sized?.observe(plot); observedPlots.add(plot);
    });
  }
  // Planning redraws #content often; mount new charts as they appear.
  const start = () => {
    mount();
    const content = document.getElementById('content') || document.body;
    new MutationObserver(() => { prune(); if (content.querySelector('.cap-line:not([data-mounted])')) mount(content); }).observe(content, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();

  // Markup for app.js: legend, toggle, plot and tooltip. Values stay in the JSON; nothing here is user HTML.
  function html(data) {
    const legend = data.series.map(s => `<span><i class="cap-line-key-solid" style="background:var(--cl-s${s.slot})" aria-hidden="true"></i>${esc(s.name)} planned</span><span><i class="cap-line-key-dash" style="border-color:var(--cl-s${s.slot})" aria-hidden="true"></i>${esc(s.name)} capacity</span>`).join('');
    const summary = data.series.map(s => `${s.name}: planned ${s.planned.map(fmt).join(', ')}; capacity ${s.capacity.map(fmt).join(', ')} ${data.unit}`).join('. ');
    return `<div class="cap-line" data-cap-line="${esc(JSON.stringify(data))}">
      <div class="cap-line-top">
        <div class="cap-line-tabs" role="group" aria-label="Capacity chart view"><button type="button" data-cap-line-mode="sprint" aria-pressed="${mode === 'sprint'}">Sprint capacity</button><button type="button" data-cap-line-mode="basket" aria-pressed="${mode === 'basket'}">Basket capacity</button></div>
        <div class="cap-line-legend">${legend}<span><i class="cap-line-key-over" aria-hidden="true"></i>Over capacity</span></div>
      </div>
      <div class="cap-line-plot" role="img" aria-label="${esc(`Planned against capacity by sprint. ${summary}. Exact values in the table below.`)}"><div class="cap-line-tip" hidden></div></div>
    </div>`;
  }
  window.PIPlannerCapacityLine = { html, mount };
})();
