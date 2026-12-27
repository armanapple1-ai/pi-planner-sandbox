/* Pure PI Plan model: rank order, capacity summary, customer split and tick storage.
 * No DOM access. The PI Plan screen supplies rows, hours and storage. */
var PIPlannerPIPlanModel = (() => {
  'use strict';
  const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});
  const keyOf = s => String((s && s['Issue Key']) || '');
  const rankOf = rows => {
    const hit = rows.find(s => s['Change BacklogRank'] != null && String(s['Change BacklogRank']).trim() !== '');
    return hit ? hit['Change BacklogRank'] : null;
  };
  function groupsByRank(stories, compareRanks) {
    const buckets = new Map();
    for (const s of stories || []) {
      const change = s.Change == null ? '' : String(s.Change);
      if (!buckets.has(change)) buckets.set(change, []);
      buckets.get(change).push(s);
    }
    const groups = [...buckets].map(([change, rows]) => ({
      change, rank: rankOf(rows), stories: rows.slice().sort((a, b) => collator.compare(keyOf(a), keyOf(b)))
    }));
    const named = groups.filter(g => g.change !== '').sort((a, b) => compareRanks(a.rank, b.rank));
    return named.concat(groups.filter(g => g.change === ''));
  }
  function total(rows, hours) {
    let sum = 0, unknown = 0;
    for (const r of rows || []) {
      const h = hours(r);
      if (typeof h === 'number' && Number.isFinite(h)) sum += h; else unknown++;
    }
    return {sum, unknown};
  }
  function summary({capacity, filled, picked, hours}) {
    const f = total(filled, hours), p = total(picked, hours);
    const cap = capacity == null ? null : capacity;
    const planned = f.sum + p.sum;
    const pct = n => (cap != null && cap > 0 ? Math.round(n / cap * 100) : null);
    return {
      capacity: cap, filledHours: f.sum, filledUnknown: f.unknown, pickedHours: p.sum, pickedUnknown: p.unknown,
      planned, remaining: cap === null ? null : cap - planned, over: cap === null ? null : planned > cap,
      filledPct: pct(f.sum), pickedPct: pct(p.sum), plannedPct: pct(planned)
    };
  }
  function capacityTone({capacity, planned, plannedPct}) {
    if (!(capacity > 0)) return 'missing';
    // Use hours before rounding the displayed percentage. Exactly 110% is still a warning.
    if (planned > capacity) return planned * 10 <= capacity * 11 ? 'warning' : 'over';
    return plannedPct >= 90 ? 'near' : 'healthy';
  }
  function customerNames(row) {
    const parts = String((row && row['Change Customer']) || '').split(/;\s*/).map(x => x.trim()).filter(Boolean);
    return parts.length ? [...new Set(parts)] : ['No customer'];
  }
  function customers(all, picked, hours) {
    const map = new Map();
    const add = (rows, slot) => {
      for (const r of rows || []) {
        const h = hours(r);
        for (const name of customerNames(r)) {
          if (!map.has(name)) map.set(name, {customer: name, all: {stories: 0, hours: 0}, picked: {stories: 0, hours: 0}});
          const e = map.get(name)[slot];
          e.stories++;
          if (typeof h === 'number' && Number.isFinite(h)) e.hours += h;
        }
      }
    };
    add(all, 'all');
    add(picked, 'picked');
    return [...map.values()].sort((a, b) => b.picked.hours - a.picked.hours || b.all.hours - a.all.hours);
  }
  const tickKey = (account, team, basket) => `sp-pi-plan:${String(account || '').toLowerCase()}:${team}:${basket}`;
  function readTicks(storage, key) {
    try {
      const v = JSON.parse(storage.getItem(key));
      return Array.isArray(v) ? new Set(v) : new Set();
    } catch (e) { return new Set(); }
  }
  function writeTicks(storage, key, set) { storage.setItem(key, JSON.stringify([...set].sort())); }
  function pruneTicks(set, keys) {
    const keep = new Set(keys);
    return new Set([...set].filter(k => keep.has(k)));
  }
  const CHANGE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
  const manualKey = (account, team, basket) => `sp-pi-plan-changes:${String(account || '').toLowerCase()}:${team}:${basket}`;
  function parseChangeInput(raw) {
    let text = String(raw || '').trim();
    const browse = text.indexOf('/browse/');
    if (browse >= 0) text = text.slice(browse + 8).split(/[?#/]/)[0].trim();
    const key = text.toUpperCase();
    return CHANGE_KEY_RE.test(key) ? key : '';
  }
  function readManualChanges(storage, key) {
    try {
      const v = JSON.parse(storage.getItem(key));
      if (!Array.isArray(v)) return [];
      const seen = new Set(), out = [];
      for (const item of v) {
        const k = parseChangeInput(item);
        if (k && !seen.has(k)) { seen.add(k); out.push(k); }
      }
      return out;
    } catch (e) { return []; }
  }
  function writeManualChanges(storage, key, list) {
    storage.setItem(key, JSON.stringify([...new Set(list)].sort()));
  }
  const isBasketedRow = row => Boolean(row && (row.Basket || row['Basket Label']));
  function changeProgress(stories, ticks, hours, isCancelled) {
    let basketed = 0, selected = 0, left = 0, unknown = 0;
    for (const row of stories || []) {
      if (isCancelled && isCancelled(row)) continue;
      const h = hours(row);
      if (typeof h !== 'number' || !Number.isFinite(h)) { unknown++; continue; }
      if (isBasketedRow(row)) basketed += h;
      else if (ticks && ticks.has(keyOf(row))) selected += h;
      else left += h;
    }
    const covered = basketed + selected;
    const total = covered + left;
    const basketedPct = total > 0 ? Math.min(100, Math.max(0, basketed / total * 100)) : 0;
    const selectedPct = total > 0 ? Math.min(100 - basketedPct, Math.max(0, selected / total * 100)) : 0;
    const coveredPct = total > 0 ? Math.round(covered / total * 100) : null;
    return {total, basketed, selected, covered, left, basketedPct, selectedPct, coveredPct, unknown};
  }
  return {groupsByRank, summary, capacityTone, changeProgress, customers, tickKey, readTicks, writeTicks, pruneTicks,
    manualKey, parseChangeInput, readManualChanges, writeManualChanges};
})();
if (typeof window !== 'undefined') window.PIPlannerPIPlanModel = PIPlannerPIPlanModel;
if (typeof module !== 'undefined' && module.exports) module.exports = PIPlannerPIPlanModel;
