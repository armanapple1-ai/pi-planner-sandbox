/* Official Sheet renderer and standalone offline .html exporter for PI Planner AI Agent reports.
   Converts ISO-8601 dates to Persian Solar Hijri in code (never by AI agents), computes elapsed days
   between consecutive timeline events, obeys docs/persian-text.md typography and BiDi isolation,
   respects mail withholding and "Without email quotes", and keeps details behind .detail-btn icons. */
(() => {
  'use strict';

  const FA_CAL_SHORT = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { month: 'long', day: 'numeric', timeZone: 'UTC' });
  const FA_CAL_FULL = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const FA_CAL_NUMERIC = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' });
  const EN_CAL_SHORT = new Intl.DateTimeFormat('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' });
  const EN_CAL_LONG = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

  const SOURCE_NAMES = {
    jira: 'Jira',
    planner: 'PI Planner',
    outlook: 'Outlook',
    bitbucket: 'Bitbucket',
    bamboo: 'Bamboo',
    confluence: 'Confluence',
  };

  const LTR_TOKEN = /(?:8h\s*(?:\u2192|to)\s*16h|HTTP\s+\d{3}|PR\s+\d+|[A-Z]{2,}(?:-[A-Z0-9]+)*-\d+(?:-[A-Z0-9]+)*|[a-z]{2}-[A-Z]{2}|[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.(?:txt|py|js|cjs|json|md|yaml|yml|ts|tsx|java|go|cs|sql)|[a-f0-9]{10,40}|\b\d+(?:\.\d+){1,3}\b|\b\d+[hm]\b|\b[A-Za-z][A-Za-z0-9_.-]*(?:\s+[A-Za-z][A-Za-z0-9_.-]*){0,4})/g;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

  const faNum = (n, lang) => (lang === 'fa' ? Number(n).toLocaleString('fa-IR') : String(n));

  const UI = {
    fa: {
      docTitle: 'گزارش بررسی موضوع',
      verifiedBadge: 'بازبینی‌شده',
      unverifiedBadge: 'بازبینی‌نشده',
      demoBadge: 'داده‌ی نمایشی',
      liveBadge: 'داده‌ی واقعی',
      quotesHiddenNote: 'بدون نقل‌قول مستقیم ایمیل',
      printBtn: 'چاپ / PDF',
      sections: { facts: 'واقعیت‌های کلیدی', timeline: 'روند زمانی', gaps: 'موارد بررسی‌نشده' },
      metaLabels: {
        status: 'وضعیت',
        basket: 'برنامه',
        owner: 'مسئول',
        reporter: 'ثبت‌کننده',
        generated: 'تاریخ',
        review: 'وضعیت بازبینی',
        scope: 'نوع داده',
        sources: 'منابع',
      },
      sourceLegend: { ok: 'بررسی کامل شد', partial: 'بررسی ناقص', error: 'در دسترس نبود' },
      labels: {
        via: 'مسیر کشف',
        id: 'شناسه',
        source: 'منبع',
        record: 'شرح سند',
        date: 'تاریخ',
        link: 'پیوند',
        open: 'مشاهده ↗',
        noLink: '—',
        close: 'بستن',
        pinned: 'سنجاق‌شده',
        startDay: 'شروع',
        sameDay: 'همان روز',
        dayAfterSuffix: 'روز بعد',
        daysAfterPrev: 'روز پس از رویداد قبل',
        noGaps: 'مورد بررسی‌نشده‌ای ثبت نشده است',
        showDetails: 'مشاهده‌ی جزئیات',
      },
      drawerTitle: (n) => `فهرست کامل شواهد (${faNum(n, 'fa')})`,
      sourcesChip: (ok, total) => `منابع ${faNum(ok, 'fa')}/${faNum(total, 'fa')}`,
      gapsChip: (n) => (n ? `${faNum(n, 'fa')} مورد بررسی‌نشده` : 'بدون شکاف بررسی'),
      factTag: (label, n) => `واقعیت ${faNum(n, 'fa')}`,
    },
    en: {
      docTitle: 'Issue Investigation Report',
      verifiedBadge: 'Reviewed',
      unverifiedBadge: 'Pending check',
      demoBadge: 'Fictional demo',
      liveBadge: 'Live data',
      quotesHiddenNote: 'Email quotes omitted',
      printBtn: 'Print / PDF',
      sections: { facts: 'Key Facts', timeline: 'Timeline', gaps: 'Unverified & Gaps' },
      metaLabels: {
        status: 'Status',
        basket: 'Basket',
        owner: 'Owner',
        reporter: 'Reporter',
        generated: 'Date',
        review: 'Verification',
        scope: 'Dataset',
        sources: 'Sources',
      },
      sourceLegend: { ok: 'Checked cleanly', partial: 'Partial coverage', error: 'Unavailable' },
      labels: {
        via: 'Discovery path',
        id: 'ID',
        source: 'Source',
        record: 'Record',
        date: 'Date',
        link: 'Link',
        open: 'Open ↗',
        noLink: '—',
        close: 'Close',
        pinned: 'Pinned',
        startDay: 'Start',
        sameDay: 'Same day',
        dayAfterSuffix: 'd later',
        daysAfterPrev: 'd after previous',
        noGaps: 'No gaps recorded',
        showDetails: 'Show details',
      },
      drawerTitle: (n) => `Evidence index (${n})`,
      sourcesChip: (ok, total) => `Sources ${ok}/${total}`,
      gapsChip: (n) => (n ? `${n} gap${n === 1 ? '' : 's'}` : '0 gaps'),
      factTag: (label, n) => `Fact ${n}`,
    },
  };

  function isoDateOnly(raw) {
    if (!raw) return '';
    const m = String(raw).match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  }

  function isoTimeUtc(raw) {
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '';
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm} UTC`;
  }

  function formatDate(rawIso, lang, style = 'short') {
    const iso = isoDateOnly(rawIso);
    if (!iso) return String(rawIso ?? '');
    const d = new Date(`${iso}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return String(rawIso ?? '');
    if (lang === 'fa') {
      if (style === 'full') return FA_CAL_FULL.format(d);
      if (style === 'numeric') return FA_CAL_NUMERIC.format(d);
      return FA_CAL_SHORT.format(d);
    }
    if (style === 'long') return EN_CAL_LONG.format(d);
    return style === 'short' ? EN_CAL_SHORT.format(d) : iso;
  }

  function convertDatesInProse(text, lang) {
    let s = String(text ?? '');
    s = s.replace(/\b(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})\b/g, (_, a, b) => (
      lang === 'fa'
        ? `${formatDate(a, 'fa', 'short')} تا ${formatDate(b, 'fa', 'short')}`
        : `${formatDate(a, 'en', 'short')}–${formatDate(b, 'en', 'short')}`
    ));
    s = s.replace(/\b(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?\b/g, (_, iso) => (
      formatDate(iso, lang, lang === 'fa' ? 'full' : 'long')
    ));
    s = s.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (_, iso) => (
      formatDate(iso, lang, lang === 'fa' ? 'full' : 'long')
    ));
    return s;
  }

  function formatRichText(text, lang) {
    const converted = convertDatesInProse(text, lang);
    if (lang !== 'fa') return esc(converted);
    let out = '';
    let last = 0;
    converted.replace(LTR_TOKEN, (match, offset) => {
      out += esc(converted.slice(last, offset));
      out += `<bdi dir="ltr" class="ltr-code">${esc(match)}</bdi>`;
      last = offset + match.length;
      return match;
    });
    out += esc(converted.slice(last));
    return out;
  }

  function daysBetween(prevIso, currIso) {
    const p = isoDateOnly(prevIso);
    const c = isoDateOnly(currIso);
    if (!p || !c) return null;
    const a = Date.parse(`${p}T12:00:00Z`);
    const b = Date.parse(`${c}T12:00:00Z`);
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return Math.round((b - a) / 86400000);
  }

  function formatDayDelta(days, lang) {
    const ui = UI[lang] || UI.fa;
    if (days === null || days === undefined) return ui.labels.startDay;
    if (days === 0) return ui.labels.sameDay;
    return lang === 'fa' ? `${faNum(days, 'fa')} ${ui.labels.dayAfterSuffix}` : `+${days}d`;
  }

  function timelineWithGaps(events) {
    const list = Array.isArray(events) ? events : [];
    return list.map((ev, idx) => {
      const currDate = ev.date || isoDateOnly(ev.when);
      const prevDate = idx > 0 ? (list[idx - 1].date || isoDateOnly(list[idx - 1].when)) : '';
      return {
        ...ev,
        date: currDate,
        time: ev.time || isoTimeUtc(ev.when),
        dayGap: idx === 0 ? null : daysBetween(prevDate, currDate),
      };
    });
  }

  function deriveFactTitle(fact, lang) {
    const explicit = String(fact?.title || '').trim();
    if (explicit) return explicit;
    if (fact?.withheld) return String(fact.text || '');
    const raw = String(fact?.quote_free_text || fact?.text || '').replace(/\s+/g, ' ').trim();
    if (!raw) return lang === 'fa' ? 'یافته‌ی ثبت‌شده' : 'Verified fact';
    const firstSentence = raw.split(/[.;؛:\n]/)[0].trim() || raw;
    return firstSentence.length <= 72 ? firstSentence : firstSentence.slice(0, 69).trimEnd() + '…';
  }

  function formatEvidenceRecord(ev, ui, lang) {
    if (ev.title) return ev.title;
    const opLabel = `${SOURCE_NAMES[ev.source] || ev.source} · ${ev.operation || ''}`.trim();
    return lang === 'fa' ? `ثبت ${opLabel}` : opLabel;
  }

  function formatGapRow(gap, idx, lang) {
    const text = String(gap.detail || '');
    const kind = gap.kind || 'gap';
    const mapTitle = {
      fa: {
        error: 'خطای دسترسی یا خواندن',
        truncated: 'نتیجه‌ی ناقص در جستجو',
        hidden_key: 'موضوع غیرقابل مشاهده',
        unread_attachment: 'پیوست خوانده‌نشده',
        budget_exhausted: 'پایان سقف جستجو',
        disabled_source: 'منبع غیرفعال',
        open_item: 'پرسش یا سرنخ بی‌پاسخ',
      },
      en: {
        error: 'Lookup failed or refused',
        truncated: 'Truncated search results',
        hidden_key: 'Hidden Jira issue',
        unread_attachment: 'Unread attachment',
        budget_exhausted: 'Search budget reached',
        disabled_source: 'Disabled source',
        open_item: 'Unanswered question or lead',
      },
    }[lang] || {};
    return {
      id: `GAP-${idx + 1}`,
      source: gap.source || 'jira',
      title: mapTitle[kind] || (lang === 'fa' ? 'مورد بررسی‌نشده' : 'Unchecked item'),
      body: text,
      evidence: gap.evidence || '',
    };
  }

  function buildSourcesSummary(report, nonSearchGaps, lang) {
    const enabled = Array.isArray(report.sources) && report.sources.length
      ? report.sources
      : Object.keys(SOURCE_NAMES);
    const evBySrc = new Map();
    for (const ev of report.evidence || []) {
      if (!evBySrc.has(ev.source)) evBySrc.set(ev.source, []);
      evBySrc.get(ev.source).push(ev.id);
    }
    const gapsBySrc = new Map();
    for (const g of nonSearchGaps) {
      const s = g.source || '';
      if (!gapsBySrc.has(s)) gapsBySrc.set(s, []);
      gapsBySrc.get(s).push(g);
    }
    return enabled.map((id) => {
      const srcGaps = gapsBySrc.get(id) || [];
      const disabled = srcGaps.find((g) => g.kind === 'disabled_source');
      const truncated = srcGaps.some((g) => g.kind === 'truncated');
      const errored = srcGaps.some((g) => g.kind === 'error' || g.kind === 'hidden_key');
      const state = disabled ? 'error' : (truncated || errored ? 'partial' : 'ok');
      const count = (evBySrc.get(id) || []).length;
      let summaryText;
      if (disabled) summaryText = disabled.detail;
      else if (srcGaps.length) summaryText = srcGaps.map((g) => g.detail).join(' · ');
      else if (lang === 'fa') summaryText = `${faNum(count, 'fa')} سند بدون خطا بررسی شد.`;
      else summaryText = `${count} lookup${count === 1 ? '' : 's'} checked cleanly.`;
      return {
        id,
        name: SOURCE_NAMES[id] || id,
        state,
        summaryText,
        cites: (evBySrc.get(id) || []).slice(0, 6),
      };
    });
  }

  function buildModel(runData, options = {}) {
    const report = runData?.report;
    if (!report) throw new Error('No finalized report is available for this investigation.');
    const brief = runData?.brief || {};
    const lang = options.lang === 'en' || options.lang === 'fa' ? options.lang : (report.language === 'en' ? 'en' : 'fa');
    const quoteFree = Boolean(options.quoteFree);
    const ui = UI[lang] || UI.fa;
    const statusLine = report.status_line || {};

    const eventDateByEv = new Map();
    for (const q of runData?.events || []) {
      if (q?.type === 'query' && q.id && q.t) eventDateByEv.set(q.id, isoDateOnly(q.t));
    }
    for (const t of report.timeline || []) {
      if (t?.evidence && t.when) eventDateByEv.set(t.evidence, isoDateOnly(t.when));
    }

    const nonSearchGapsRaw = (report.not_checked || []).filter((g) => g.kind !== 'search_log');
    const gaps = nonSearchGapsRaw.map((g, idx) => formatGapRow(g, idx, lang));
    const sources = buildSourcesSummary(report, nonSearchGapsRaw, lang);
    const okCount = sources.filter((s) => s.state === 'ok').length;

    const facts = (report.facts || []).map((f, idx) => {
      const bodyText = quoteFree
        ? String(f.quote_free_text || f.text || '')
        : String(f.text || f.quote_free_text || '');
      const titleText = quoteFree && f.withheld ? String(f.quote_free_text || f.text || '') : deriveFactTitle(f, lang);
      return {
        id: f.label || `F${idx + 1}`,
        tag: ui.factTag(f.label, idx + 1),
        title: titleText,
        body: bodyText,
        withheld: Boolean(f.withheld),
        cites: Array.isArray(f.cites) ? [...f.cites] : [],
      };
    });

    const timeline = timelineWithGaps(report.timeline || []).map((t, idx) => ({
      id: `TL-${idx + 1}`,
      date: t.date,
      time: t.time,
      dayGap: t.dayGap,
      source: t.source || 'jira',
      actor: t.actor || '',
      title: String(t.what || ''),
      body: String(t.what || ''),
      evidence: t.evidence || '',
      via: Array.isArray(t.via) ? [...t.via] : [],
    }));

    const evidence = (report.evidence || []).map((ev) => ({
      id: ev.id,
      source: ev.source || 'jira',
      operation: ev.operation || '',
      recordText: formatEvidenceRecord(ev, ui, lang),
      date: ev.date || eventDateByEv.get(ev.id) || isoDateOnly(report.generated_utc),
      url: /^https?:\/\//i.test(ev.url || '') ? ev.url : '',
    }));

    const metaPairs = [
      statusLine.status || brief.status || '',
      statusLine.owner || brief.assignee || '',
    ].filter(Boolean);

    return {
      lang,
      quoteFree,
      meta: {
        key: report.key || brief.key || '',
        summary: report.summary || brief.summary || '',
        generatedDate: isoDateOnly(report.generated_utc),
        status: statusLine.status || brief.status || '—',
        sprint: statusLine.sprint || '—',
        owner: statusLine.owner || brief.assignee || '—',
        reporter: statusLine.reporter || '—',
        review: report.check_passed !== false ? ui.verifiedBadge : ui.unverifiedBadge,
        scope: report.fictional ? ui.demoBadge : ui.liveBadge,
        metaChip: metaPairs.join(' · ') || (report.key || ''),
        sourcesChip: ui.sourcesChip(okCount, sources.length),
        gapsChip: ui.gapsChip(gaps.length),
        gapsCount: gaps.length,
        evidenceDrawerTitle: ui.drawerTitle(evidence.length),
      },
      sources,
      facts,
      timeline,
      gaps,
      evidence,
    };
  }

  let cachedFontPromise = null;
  function ensureFontDataUrl() {
    if (cachedFontPromise) return cachedFontPromise;
    cachedFontPromise = (async () => {
      if (typeof fetch !== 'function') return '';
      const candidates = ['/b-nazanin-bold.woff2', 'b-nazanin-bold.woff2'];
      for (const path of candidates) {
        try {
          const resp = await fetch(path);
          if (!resp.ok) continue;
          const buf = await resp.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return 'data:font/woff2;base64,' + btoa(binary);
        } catch {
          // Try next candidate or fall back cleanly.
        }
      }
      return '';
    })();
    return cachedFontPromise;
  }

  function safeJsonEmbed(data) {
    return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  }

  const SHEET_CSS = `
:root {
  --ink: #0f172a;
  --ink-2: #334155;
  --muted: #64748b;
  --line: #e2e8f0;
  --line-strong: #cbd5e1;
  --surface: #ffffff;
  --surface-alt: #f8fafc;
  --desk: #f1f5f9;
  --accent: #1d4ed8;
  --accent-soft: #eff6ff;
  --ok-ink: #0f766e;
  --warn-ink: #92400e;
  --warn-bg: #fffbeb;
  --warn-bd: #fde68a;
  --err-ink: #b91c1c;
  --src-jira: #1d4ed8;
  --src-planner: #0f766e;
  --src-outlook: #b45309;
  --src-bitbucket: #6d28d9;
  --src-bamboo: #c2410c;
  --src-confluence: #0369a1;
  --font-ui: Inter, "Planner Persian", "Segoe UI", Tahoma, sans-serif;
  --font-mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: var(--font-ui);
  color: var(--ink);
  background: var(--desk);
  font-size: 14px;
  line-height: 1.65;
  padding: 20px 16px 44px;
  -webkit-font-smoothing: antialiased;
}
html[lang="fa"] body { font-size: 15px; line-height: 1.9; }
:where([lang="fa"]) {
  font-family: var(--font-ui);
  letter-spacing: 0;
  text-transform: none;
  font-style: normal;
  font-synthesis: none;
  hyphens: manual;
  word-break: normal;
  text-align: start;
}
:where(p[lang="fa"], li[lang="fa"], dd[lang="fa"], td[lang="fa"], th[lang="fa"]) { line-height: 1.9; }
:where(ol[lang="fa"]) { list-style-type: persian; }
bdi[dir="ltr"], .ltr-code, .ev-chip, .doc-badge--key, .mono-num { font-family: var(--font-mono); }
bdi[dir="ltr"], .ltr-code { direction: ltr; unicode-bidi: isolate; white-space: nowrap; font-size: 0.88em; font-weight: 600; color: inherit; }
.ltr-inline { direction: ltr; unicode-bidi: isolate; font-family: Inter, "Segoe UI", Tahoma, sans-serif; }
.mono-num { font-variant-numeric: tabular-nums; }
button, a { font: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.sheet-actions { max-width: 740px; margin: 0 auto 10px; display: flex; justify-content: flex-end; gap: 8px; }
.sheet-btn {
  padding: 4px 12px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--ink-2);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.sheet-btn:hover { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.report-sheet {
  max-width: 740px;
  margin: 0 auto;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
  padding: 28px 34px 30px;
}
.ed-head { padding-bottom: 16px; border-bottom: 1px solid var(--line); display: grid; gap: 10px; }
.ed-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ed-title { margin: 0; font-size: 21px; font-weight: 700; line-height: 1.4; color: var(--ink); }
.doc-badge { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.doc-badge--key { background: var(--ink); color: #ffffff; direction: ltr; unicode-bidi: isolate; }
.doc-badge--quote { background: var(--warn-bg); color: var(--warn-ink); border: 1px solid var(--warn-bd); }
.summary-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.sum-chip {
  display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px;
  border: 1px solid var(--line); background: var(--surface-alt); color: var(--ink-2);
  font-family: var(--font-ui); font-size: 12.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
  transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
}
.sum-chip:hover, .sum-chip:focus-visible, .sum-chip.is-pop-active { border-color: var(--accent); background: var(--accent-soft); color: var(--ink); }
.sum-chip--gaps { background: var(--warn-bg); border-color: var(--warn-bd); color: var(--warn-ink); }
.sum-chip--gaps:hover, .sum-chip--gaps:focus-visible, .sum-chip--gaps.is-pop-active { border-color: #d97706; background: #fef3c7; color: #78350f; }
.sum-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; }
.sum-dot--warn { background: #d97706; }
.sum-dot--ok { background: var(--ok-ink); }
.sec-title { margin: 20px 0 8px; font-size: 14px; font-weight: 700; color: var(--muted); }
.ed-facts { margin: 0; padding-inline-start: 22px; display: grid; gap: 4px; }
.ed-facts li { padding-inline-start: 4px; }
.ed-fact-item { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 4px 6px; font-weight: 600; color: var(--ink); }
.ed-tl {
  margin: 4px 0 0; padding: 0; list-style: none; border-inline-start: 2px solid var(--line);
  padding-inline-start: 16px; margin-inline-start: 6px; display: grid; gap: 3px;
}
.ed-tl-item { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 10px; }
.ed-tl-item::before {
  content: ""; position: absolute; inset-inline-start: -22px; top: 50%; transform: translateY(-50%);
  width: 9px; height: 9px; border-radius: 50%; background: var(--src-color, var(--muted));
  border: 2px solid var(--surface); box-shadow: 0 0 0 1px var(--line-strong);
}
.src-jira { --src-color: var(--src-jira); }
.src-planner { --src-color: var(--src-planner); }
.src-outlook { --src-color: var(--src-outlook); }
.src-bitbucket { --src-color: var(--src-bitbucket); }
.src-bamboo { --src-color: var(--src-bamboo); }
.src-confluence { --src-color: var(--src-confluence); }
.ed-tl-main { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.ed-tl-date { font-size: 12.5px; font-weight: 700; color: var(--muted); white-space: nowrap; min-width: 62px; }
.ed-tl-date--repeat { opacity: 0.45; font-weight: 500; }
.ed-tl-title { font-weight: 600; color: var(--ink); }
.detail-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0;
  border: 1px solid transparent; border-radius: 6px; background: transparent; color: #94a3b8;
  cursor: pointer; flex: none; vertical-align: middle;
  transition: color 120ms ease, background-color 120ms ease, border-color 120ms ease;
}
.detail-btn:hover, .detail-btn:focus-visible, .detail-btn.is-pop-active { color: var(--accent); background: var(--accent-soft); border-color: #bfdbfe; }
.detail-btn svg { width: 14px; height: 14px; display: block; }
.day-gap {
  display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px;
  background: var(--surface-alt); border: 1px solid var(--line); color: var(--muted);
  font-size: 11.5px; font-weight: 600; white-space: nowrap;
}
.day-gap--long { background: var(--warn-bg); border-color: var(--warn-bd); color: var(--warn-ink); font-weight: 700; }
.day-gap--same { opacity: 0.72; }
.via-mark { display: inline-block; width: 6px; height: 6px; border-radius: 50%; border: 1.5px solid #d97706; background: #fef3c7; flex: none; }
.src-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--src-color, var(--muted)); flex: none; }
.src-badge {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px;
  font: 600 11.5px/1.45 Inter, "Segoe UI", sans-serif; direction: ltr; unicode-bidi: isolate; white-space: nowrap;
  background: var(--surface-alt); border: 1px solid var(--line); color: var(--ink-2);
}
.src-badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--src-color, var(--muted)); flex: none; }
.hover-pop {
  position: fixed; z-index: 120; width: min(410px, calc(100vw - 24px)); max-height: calc(100vh - 24px);
  overflow-y: auto; background: #ffffff; border: 1px solid var(--line-strong); border-radius: 10px;
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.06);
  padding: 13px 15px 14px; color: var(--ink); font-family: var(--font-ui); font-size: 13.5px;
}
.hover-pop[hidden] { display: none; }
.hover-pop.is-pinned { border-top: 3px solid var(--accent); }
.pop-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.pop-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
.pop-pin-tag { font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); }
.pop-close {
  border: 1px solid var(--line); background: var(--surface-alt); color: var(--muted);
  border-radius: 6px; width: 24px; height: 24px; display: inline-grid; place-items: center;
  cursor: pointer; line-height: 1; font-size: 15px; flex: none;
}
.pop-close:hover { color: var(--ink); border-color: var(--line-strong); }
.pop-title { margin: 0 0 6px; font-size: 14.5px; font-weight: 700; color: var(--ink); }
.pop-body { margin: 0 0 10px; font-size: 13.5px; color: var(--ink-2); }
.pop-kv { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 14px; margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--surface-alt); border: 1px solid var(--line); }
.pop-kv-row { display: grid; gap: 1px; }
.pop-kv-row dt { font-size: 11.5px; color: var(--muted); margin: 0; }
.pop-kv-row dd { font-size: 13px; font-weight: 600; color: var(--ink); margin: 0; }
.pop-stack { display: grid; gap: 7px; }
.pop-stack-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 6px 8px; border-radius: 7px; background: var(--surface-alt); border: 1px solid var(--line); font-size: 12.5px; }
.pop-stack-row--warn { background: var(--warn-bg); border-color: var(--warn-bd); }
.pop-stack-main { display: grid; gap: 2px; min-width: 0; flex: 1; }
.pop-stack-head { display: flex; align-items: center; gap: 6px; font-weight: 700; color: var(--ink); }
.pop-stack-sub { margin: 0; font-size: 12.5px; color: var(--ink-2); }
.pop-via { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px 10px; margin-bottom: 10px; border-radius: 7px; background: var(--warn-bg); border: 1px solid var(--warn-bd); font-size: 12px; color: var(--warn-ink); }
.pop-ev-list { display: grid; gap: 6px; padding-top: 8px; border-top: 1px solid var(--line); }
.pop-ev-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12.5px; }
.pop-ev-desc { flex: 1; color: var(--ink-2); margin: 0; }
.pop-tag { display: inline-flex; padding: 1px 7px; border-radius: 999px; background: var(--surface-alt); border: 1px solid var(--line); color: var(--muted); font-size: 11.5px; font-weight: 600; }
.ev-chip {
  display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 5px;
  border: 1px solid var(--line-strong); background: var(--surface-alt); color: var(--ink);
  font-size: 11px; font-weight: 600; line-height: 1.5; direction: ltr; unicode-bidi: isolate;
  white-space: nowrap; cursor: pointer;
}
.ev-chip:hover { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.ev-link { color: var(--accent); text-decoration: none; font-weight: 600; font-size: 12px; white-space: nowrap; }
.ev-link:hover { text-decoration: underline; }
.ev-drawer { margin-top: 18px; border-top: 1px solid var(--line); padding-top: 8px; }
.ev-drawer > summary { list-style: none; display: inline-flex; align-items: center; gap: 6px; padding: 4px 2px; cursor: pointer; font-size: 12.5px; font-weight: 600; color: var(--muted); user-select: none; }
.ev-drawer > summary::-webkit-details-marker { display: none; }
.ev-drawer > summary:hover { color: var(--accent); }
.ev-drawer-chev { font-size: 11px; transition: transform 140ms ease; }
.ev-drawer[open] .ev-drawer-chev { transform: rotate(180deg); }
.ev-table-wrap { margin-top: 8px; overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
.ev-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.ev-table th, .ev-table td { padding: 7px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; }
.ev-table tr:last-child td { border-bottom: 0; }
.ev-table th { background: var(--surface-alt); color: var(--muted); font-size: 11.5px; font-weight: 700; white-space: nowrap; }
tr.is-hit td { background: #fef9c3 !important; transition: background-color 220ms ease; }
@media (max-width: 640px) {
  body { padding: 10px; }
  .report-sheet { padding: 18px 16px; }
  .ed-tl-item { flex-wrap: wrap; }
}
@media print {
  @page { size: A4 portrait; margin: 14mm 12mm; }
  body { background: #ffffff !important; font-size: 11pt; padding: 0 !important; }
  .sheet-actions, .hover-pop, .detail-btn { display: none !important; }
  .report-sheet { box-shadow: none !important; border: 0 !important; margin: 0 !important; max-width: none !important; padding: 0 !important; }
  a { color: var(--ink) !important; text-decoration: none !important; }
}
@media (prefers-reduced-motion: reduce) {
  * { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
}`;

  function buildStandaloneHtml(runData, options = {}, fontDataUrl = '') {
    const model = buildModel(runData, options);
    const ui = UI[model.lang] || UI.fa;
    const dir = model.lang === 'fa' ? 'rtl' : 'ltr';
    const fontFace = fontDataUrl
      ? `@font-face { font-family: "Planner Persian"; src: url("${fontDataUrl}") format("woff2"); font-style: normal; font-weight: 100 900; font-display: swap; size-adjust: 115%; unicode-range: U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF; }\n`
      : '';
    const jsonData = safeJsonEmbed(model);
    const scriptBody = `(${buildStandaloneBoot.toString()})(${jsonData});`;
    return `<!doctype html>
<html lang="${esc(model.lang)}" dir="${dir}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(model.meta.key)} · ${esc(ui.docTitle)}</title>
  <style>${fontFace}${SHEET_CSS}</style>
</head>
<body dir="${dir}" lang="${esc(model.lang)}">
  <div class="sheet-actions no-print">
    <button type="button" id="print-btn" class="sheet-btn" dir="${dir}" lang="${esc(model.lang)}">${esc(ui.printBtn)}</button>
  </div>
  <main id="app" class="report-sheet" aria-live="polite"></main>
  <script>${scriptBody}</script>
</body>
</html>`;
  }

  // Self-contained initializer serialized verbatim into exported standalone HTML files.
  const buildStandaloneBoot = function (MODEL) {
    const lang = MODEL.lang === 'en' ? 'en' : 'fa';
    const dir = lang === 'fa' ? 'rtl' : 'ltr';
    const FA_SHORT = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { month: 'long', day: 'numeric', timeZone: 'UTC' });
    const FA_FULL = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
    const FA_NUM = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' });
    const EN_SHORT = new Intl.DateTimeFormat('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' });
    const EN_LONG = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const SOURCES = { jira: 'Jira', planner: 'PI Planner', outlook: 'Outlook', bitbucket: 'Bitbucket', bamboo: 'Bamboo', confluence: 'Confluence' };
    const LTR = /(?:8h\s*(?:\u2192|to)\s*16h|HTTP\s+\d{3}|PR\s+\d+|[A-Z]{2,}(?:-[A-Z0-9]+)*-\d+(?:-[A-Z0-9]+)*|[a-z]{2}-[A-Z]{2}|[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.(?:txt|py|js|cjs|json|md|yaml|yml|ts|tsx|java|go|cs|sql)|[a-f0-9]{10,40}|\b\d+(?:\.\d+){1,3}\b|\b\d+[hm]\b|\b[A-Za-z][A-Za-z0-9_.-]*(?:\s+[A-Za-z][A-Za-z0-9_.-]*){0,4})/g;
    const ui = {
      fa: {
        verified: 'بازبینی‌شده', pending: 'بازبینی‌نشده', quotesHidden: 'بدون نقل‌قول مستقیم ایمیل', print: 'چاپ / PDF',
        docTitle: 'گزارش بررسی موضوع', facts: 'واقعیت‌های کلیدی', timeline: 'روند زمانی', gaps: 'موارد بررسی‌نشده',
        meta: { status: 'وضعیت', basket: 'برنامه', owner: 'مسئول', reporter: 'ثبت‌کننده', generated: 'تاریخ', review: 'وضعیت بازبینی', scope: 'نوع داده', sources: 'منابع' },
        legend: { ok: 'بررسی کامل شد', partial: 'بررسی ناقص', error: 'در دسترس نبود' },
        labels: { via: 'مسیر کشف', id: 'شناسه', source: 'منبع', record: 'شرح سند', date: 'تاریخ', link: 'پیوند', open: 'مشاهده ↗', noLink: '—', close: 'بستن', pinned: 'سنجاق‌شده', startDay: 'شروع', sameDay: 'همان روز', dayAfter: 'روز بعد', daysAfterPrev: 'روز پس از رویداد قبل', noGaps: 'مورد بررسی‌نشده‌ای ثبت نشده است', details: 'مشاهده‌ی جزئیات' },
      },
      en: {
        verified: 'Reviewed', pending: 'Pending check', quotesHidden: 'Email quotes omitted', print: 'Print / PDF',
        docTitle: 'Issue Investigation Report', facts: 'Key Facts', timeline: 'Timeline', gaps: 'Unverified & Gaps',
        meta: { status: 'Status', basket: 'Basket', owner: 'Owner', reporter: 'Reporter', generated: 'Date', review: 'Verification', scope: 'Dataset', sources: 'Sources' },
        legend: { ok: 'Checked cleanly', partial: 'Partial coverage', error: 'Unavailable' },
        labels: { via: 'Discovery path', id: 'ID', source: 'Source', record: 'Record', date: 'Date', link: 'Link', open: 'Open ↗', noLink: '—', close: 'Close', pinned: 'Pinned', startDay: 'Start', sameDay: 'Same day', dayAfter: 'd later', daysAfterPrev: 'd after previous', noGaps: 'No gaps recorded', details: 'Show details' },
      },
    }[lang];
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const faNum = (n) => (lang === 'fa' ? Number(n).toLocaleString('fa-IR') : String(n));
    const fmtDate = (iso, style) => {
      if (!iso) return '—';
      const d = new Date(`${iso}T12:00:00Z`);
      if (Number.isNaN(d.getTime())) return String(iso);
      if (lang === 'fa') return style === 'full' ? FA_FULL.format(d) : style === 'numeric' ? FA_NUM.format(d) : FA_SHORT.format(d);
      return style === 'long' ? EN_LONG.format(d) : style === 'short' ? EN_SHORT.format(d) : String(iso);
    };
    const convProse = (text) => String(text ?? '')
      .replace(/\b(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})\b/g, (_, a, b) => (lang === 'fa' ? `${fmtDate(a, 'short')} تا ${fmtDate(b, 'short')}` : `${fmtDate(a, 'short')}–${fmtDate(b, 'short')}`))
      .replace(/\b(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?\b/g, (_, iso) => fmtDate(iso, lang === 'fa' ? 'full' : 'long'))
      .replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (_, iso) => fmtDate(iso, lang === 'fa' ? 'full' : 'long'));
    const fmtText = (text) => {
      const s = convProse(text);
      if (lang !== 'fa') return esc(s);
      let out = '';
      let last = 0;
      s.replace(LTR, (m, off) => {
        out += esc(s.slice(last, off)) + `<bdi dir="ltr" class="ltr-code">${esc(m)}</bdi>`;
        last = off + m.length;
        return m;
      });
      return out + esc(s.slice(last));
    };
    const fmtActor = (a) => (a ? `<bdi dir="ltr" class="ltr-inline">${esc(a)}</bdi>` : '');
    const srcBadge = (id) => `<span class="src-badge src-${esc(id)}" dir="ltr">${esc(SOURCES[id] || id)}</span>`;
    const evChip = (id) => `<button type="button" class="ev-chip" dir="ltr" data-jump-ev="${esc(id)}">${esc(id)}</button>`;
    const evById = Object.fromEntries((MODEL.evidence || []).map((e) => [e.id, e]));
    const factById = Object.fromEntries((MODEL.facts || []).map((f) => [f.id, f]));
    const tlById = Object.fromEntries((MODEL.timeline || []).map((t) => [t.id, t]));
    const deltaLabel = (days) => (days === null || days === undefined ? ui.labels.startDay : days === 0 ? ui.labels.sameDay : (lang === 'fa' ? `${faNum(days)} ${ui.labels.dayAfter}` : `+${days}d`));
    const detailIcon = (kind, id) => `<button type="button" class="detail-btn" data-pop-kind="${esc(kind)}" data-pop-id="${esc(id)}" aria-label="${esc(ui.labels.details)}"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 7.25v3.5"/><circle cx="8" cy="4.75" r="0.6" fill="currentColor" stroke="none"/></svg></button>`;

    const renderPopEv = (cites) => {
      if (!cites || !cites.length) return '';
      const items = cites.map((id) => {
        const ev = evById[id];
        if (!ev) return '';
        return `<div class="pop-ev-row">${evChip(id)}<p class="pop-ev-desc" dir="${dir}" lang="${lang}">${fmtText(ev.recordText)}</p>${ev.url ? `<a class="ev-link" href="${esc(ev.url)}" target="_blank" rel="noopener">${esc(ui.labels.open)}</a>` : ''}</div>`;
      }).join('');
      return items ? `<div class="pop-ev-list">${items}</div>` : '';
    };

    const buildPayload = (kind, id) => {
      const m = MODEL.meta;
      if (kind === 'meta') {
        const pairs = [
          [ui.meta.status, fmtText(m.status)], [ui.meta.basket, fmtText(m.sprint)],
          [ui.meta.owner, fmtActor(m.owner)], [ui.meta.reporter, fmtActor(m.reporter)],
          [ui.meta.generated, esc(fmtDate(m.generatedDate, lang === 'fa' ? 'full' : 'long'))],
          [ui.meta.review, esc(m.review)], [ui.meta.scope, esc(m.scope)],
        ];
        return {
          meta: `<bdi dir="ltr" class="ltr-code">${esc(m.key)}</bdi> <span dir="${dir}" lang="${lang}">· ${esc(ui.docTitle)}</span>`,
          title: fmtText(m.summary),
          bodyHtml: `<dl class="pop-kv" dir="${dir}" lang="${lang}">${pairs.map(([k, v]) => `<div class="pop-kv-row"><dt dir="${dir}" lang="${lang}">${esc(k)}</dt><dd dir="${dir}" lang="${lang}">${v}</dd></div>`).join('')}</dl>`,
          cites: [],
        };
      }
      if (kind === 'sources') {
        const dotColor = { ok: 'var(--ok-ink)', partial: '#d97706', error: 'var(--err-ink)' };
        return {
          meta: `<span dir="${dir}" lang="${lang}">${esc(ui.meta.sources)}</span>`,
          title: fmtText(m.sourcesChip),
          bodyHtml: `<div class="pop-stack">${(MODEL.sources || []).map((s) => `<div class="pop-stack-row" dir="${dir}" lang="${lang}"><div class="pop-stack-main"><div class="pop-stack-head"><span class="src-dot" style="background:${dotColor[s.state] || 'var(--muted)'}"></span><bdi dir="ltr">${esc(s.name)}</bdi><span class="pop-tag" dir="${dir}" lang="${lang}">${esc(ui.legend[s.state] || '')}</span></div><p class="pop-stack-sub" dir="${dir}" lang="${lang}">${fmtText(s.summaryText)}</p></div></div>`).join('')}</div>`,
          cites: [],
        };
      }
      if (kind === 'gaps') {
        const gapRows = (MODEL.gaps || []).map((g) => `<div class="pop-stack-row pop-stack-row--warn" dir="${dir}" lang="${lang}"><div class="pop-stack-main"><div class="pop-stack-head">${srcBadge(g.source)}<span dir="${dir}" lang="${lang}">${fmtText(g.title)}</span></div><p class="pop-stack-sub" dir="${dir}" lang="${lang}">${fmtText(g.body)}</p></div>${g.evidence ? evChip(g.evidence) : ''}</div>`).join('');
        return {
          meta: `<span dir="${dir}" lang="${lang}">${esc(ui.gaps)}</span>`,
          title: fmtText(m.gapsChip),
          bodyHtml: `<div class="pop-stack">${gapRows || `<p class="pop-stack-sub">${esc(ui.labels.noGaps)}</p>`}</div>`,
          cites: [],
        };
      }
      if (kind === 'fact') {
        const f = factById[id];
        if (!f) return null;
        return { meta: `<span class="pop-tag" dir="${dir}" lang="${lang}">${fmtText(f.tag)}</span>`, title: fmtText(f.title), body: fmtText(f.body), cites: f.cites };
      }
      if (kind === 'timeline') {
        const t = tlById[id];
        if (!t) return null;
        const gapCls = t.dayGap === null || t.dayGap === 0 ? 'day-gap day-gap--same' : t.dayGap >= 3 ? 'day-gap day-gap--long' : 'day-gap';
        const gapTxt = t.dayGap === null ? ui.labels.startDay : t.dayGap === 0 ? ui.labels.sameDay : (lang === 'fa' ? `${faNum(t.dayGap)} ${ui.labels.daysAfterPrev}` : `+${t.dayGap}${ui.labels.daysAfterPrev}`);
        const via = t.via && t.via.length ? `<div class="pop-via" dir="${dir}" lang="${lang}"><span>${esc(ui.labels.via)}:</span><span dir="ltr" style="display:inline-flex;align-items:center;gap:4px">${t.via.map(evChip).join('<span>→</span>')}</span></div>` : '';
        return {
          meta: `${srcBadge(t.source)} <span dir="${dir}" lang="${lang}">${esc(fmtDate(t.date, 'full'))}</span>${t.time ? ` · <bdi dir="ltr" class="mono-num">${esc(t.time)}</bdi>` : ''} <span class="${gapCls}" dir="${dir}" lang="${lang}">${esc(gapTxt)}</span>${t.actor ? ` · ${fmtActor(t.actor)}` : ''}`,
          title: fmtText(t.title), body: fmtText(t.body), extra: via, cites: t.evidence ? [t.evidence] : [],
        };
      }
      return null;
    };

    const factsHtml = (MODEL.facts || []).map((f) => {
      const titleEl = `<span class="ed-fact-title">${fmtText(f.title)}</span>`;
      const iconEl = detailIcon('fact', f.id);
      return `<li dir="${dir}" lang="${lang}"><span class="ed-fact-item">${lang === 'fa' ? `${iconEl}${titleEl}` : `${titleEl}${iconEl}`}</span></li>`;
    }).join('');

    let lastDate = '';
    const tlHtml = (MODEL.timeline || []).map((ev) => {
      const isNew = ev.date !== lastDate;
      lastDate = ev.date;
      const gapCls = ev.dayGap === null || ev.dayGap === 0 ? 'day-gap day-gap--same' : ev.dayGap >= 3 ? 'day-gap day-gap--long' : 'day-gap';
      const titleEl = `<span class="ed-tl-title" dir="${dir}" lang="${lang}">${fmtText(ev.title)}</span>`;
      const viaEl = ev.via && ev.via.length ? '<span class="via-mark" aria-hidden="true"></span>' : '';
      const iconEl = detailIcon('timeline', ev.id);
      return `<li class="ed-tl-item src-${esc(ev.source)}"><div class="ed-tl-main"><span class="ed-tl-date ${isNew ? '' : 'ed-tl-date--repeat'}" dir="${dir}" lang="${lang}">${esc(fmtDate(ev.date, 'short'))}</span>${lang === 'fa' ? `${iconEl}${titleEl}${viaEl}` : `${titleEl}${viaEl}${iconEl}`}</div><span class="${gapCls}" dir="${dir}" lang="${lang}">${esc(deltaLabel(ev.dayGap))}</span></li>`;
    }).join('');

    const evRows = (MODEL.evidence || []).map((ev) => `<tr id="ev-${esc(ev.id)}" class="ev-row"><td dir="ltr" style="white-space:nowrap"><bdi dir="ltr" class="ltr-code">${esc(ev.id)}</bdi></td><td>${srcBadge(ev.source)}</td><td dir="${dir}" lang="${lang}">${fmtText(ev.recordText)}</td><td dir="${dir}" lang="${lang}" style="white-space:nowrap">${esc(fmtDate(ev.date, 'numeric'))}</td><td dir="${dir}" lang="${lang}">${ev.url ? `<a class="ev-link" href="${esc(ev.url)}" target="_blank" rel="noopener">${esc(ui.labels.open)}</a>` : `<span style="color:var(--muted)">${esc(ui.labels.noLink)}</span>`}</td></tr>`).join('');

    const m = MODEL.meta;
    document.getElementById('app').innerHTML = `
      <header class="ed-head">
        <div class="ed-title-row">
          <span class="doc-badge doc-badge--key" dir="ltr">${esc(m.key)}</span>
          <h1 class="ed-title" dir="${dir}" lang="${lang}">${fmtText(m.summary)}</h1>
          ${MODEL.quoteFree ? `<span class="doc-badge doc-badge--quote" dir="${dir}" lang="${lang}">${esc(ui.quotesHidden)}</span>` : ''}
        </div>
        <div class="summary-chips">
          <button type="button" class="sum-chip" dir="${dir}" lang="${lang}" data-pop-kind="meta" data-pop-id="meta"><span>${fmtText(m.metaChip)}</span></button>
          <button type="button" class="sum-chip" dir="${dir}" lang="${lang}" data-pop-kind="sources" data-pop-id="sources"><span class="sum-dot sum-dot--ok" aria-hidden="true"></span><span>${fmtText(m.sourcesChip)}</span></button>
          <button type="button" class="sum-chip sum-chip--gaps" dir="${dir}" lang="${lang}" data-pop-kind="gaps" data-pop-id="gaps"><span class="sum-dot ${m.gapsCount ? 'sum-dot--warn' : 'sum-dot--ok'}" aria-hidden="true"></span><span>${fmtText(m.gapsChip)}</span></button>
        </div>
      </header>
      <section aria-labelledby="sec-facts"><h2 id="sec-facts" class="sec-title" dir="${dir}" lang="${lang}">${esc(ui.facts)}</h2><ol class="ed-facts" dir="${dir}" lang="${lang}">${factsHtml}</ol></section>
      <section aria-labelledby="sec-tl"><h2 id="sec-tl" class="sec-title" dir="${dir}" lang="${lang}">${esc(ui.timeline)}</h2><ol class="ed-tl">${tlHtml}</ol></section>
      <details class="ev-drawer" id="ev-drawer"><summary dir="${dir}" lang="${lang}"><span>${esc(m.evidenceDrawerTitle)}</span><span class="ev-drawer-chev" aria-hidden="true">▾</span></summary><div class="ev-table-wrap"><table class="ev-table"><thead><tr><th dir="${dir}" lang="${lang}">${esc(ui.labels.id)}</th><th dir="${dir}" lang="${lang}">${esc(ui.labels.source)}</th><th dir="${dir}" lang="${lang}">${esc(ui.labels.record)}</th><th dir="${dir}" lang="${lang}">${esc(ui.labels.date)}</th><th dir="${dir}" lang="${lang}">${esc(ui.labels.link)}</th></tr></thead><tbody>${evRows}</tbody></table></div></details>`;

    document.getElementById('print-btn')?.addEventListener('click', () => window.print());
    window.addEventListener('beforeprint', () => {
      const drawer = document.getElementById('ev-drawer');
      if (drawer) drawer.open = true;
    });

    const pop = document.createElement('aside');
    pop.id = 'hover-pop';
    pop.className = 'hover-pop';
    pop.setAttribute('role', 'dialog');
    pop.hidden = true;
    document.body.appendChild(pop);

    let activeTrigger = null;
    let isPinned = false;
    let hideTimer = null;
    const clearTimer = () => { if (hideTimer) { window.clearTimeout(hideTimer); hideTimer = null; } };
    const closePop = () => {
      clearTimer(); isPinned = false; pop.hidden = true; pop.classList.remove('is-pinned');
      if (activeTrigger) activeTrigger.classList.remove('is-pop-active');
      activeTrigger = null;
    };
    const positionPop = (trigger) => {
      const pad = 12, gap = 8, rect = trigger.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight, pw = pop.offsetWidth, ph = pop.offsetHeight;
      let left = lang === 'fa' ? rect.right - pw : rect.left;
      if (left + pw > vw - pad) left = vw - pw - pad;
      if (left < pad) left = pad;
      let top = rect.bottom + gap;
      if (top + ph > vh - pad) { const above = rect.top - ph - gap; top = above >= pad ? above : Math.max(pad, vh - ph - pad); }
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    };
    const openPop = (trigger, pin) => {
      clearTimer();
      const payload = buildPayload(trigger.dataset.popKind, trigger.dataset.popId);
      if (!payload) return;
      if (activeTrigger && activeTrigger !== trigger) activeTrigger.classList.remove('is-pop-active');
      activeTrigger = trigger; activeTrigger.classList.add('is-pop-active');
      isPinned = Boolean(pin); pop.classList.toggle('is-pinned', isPinned);
      pop.dir = dir; pop.lang = lang;
      pop.innerHTML = `<div class="pop-head"><div class="pop-meta">${payload.meta}${isPinned ? `<span class="pop-pin-tag" dir="${dir}" lang="${lang}">${esc(ui.labels.pinned)}</span>` : ''}</div><button type="button" class="pop-close" aria-label="${esc(ui.labels.close)}">×</button></div><h3 class="pop-title" dir="${dir}" lang="${lang}">${payload.title}</h3>${payload.bodyHtml ? payload.bodyHtml : `<p class="pop-body" dir="${dir}" lang="${lang}">${payload.body}</p>`}${payload.extra || ''}${renderPopEv(payload.cites)}`;
      pop.hidden = false;
      positionPop(trigger);
    };
    document.addEventListener('pointerover', (e) => {
      if (e.target.closest('#hover-pop')) { clearTimer(); return; }
      if (isPinned) return;
      const trigger = e.target.closest('[data-pop-kind]');
      if (trigger) openPop(trigger, false);
    });
    document.addEventListener('pointerout', (e) => {
      if (isPinned) return;
      const fromT = e.target.closest('[data-pop-kind]');
      const fromP = e.target.closest('#hover-pop');
      if (!fromT && !fromP) return;
      const rel = e.relatedTarget;
      if (rel && (rel.closest('#hover-pop') || rel.closest('[data-pop-kind]') === activeTrigger)) return;
      clearTimer();
      hideTimer = window.setTimeout(() => { if (!isPinned) closePop(); }, 150);
    });
    document.addEventListener('focusin', (e) => {
      if (isPinned) return;
      const trigger = e.target.closest('[data-pop-kind]');
      if (trigger) openPop(trigger, false);
    });
    document.addEventListener('click', (e) => {
      const evc = e.target.closest('[data-jump-ev]');
      if (evc) {
        closePop();
        const drawer = document.getElementById('ev-drawer');
        if (drawer && !drawer.open) drawer.open = true;
        const row = document.getElementById(`ev-${evc.dataset.jumpEv}`);
        if (row) {
          document.querySelectorAll('tr.is-hit').forEach((el) => el.classList.remove('is-hit'));
          row.scrollIntoView({ behavior: 'smooth', block: 'center' });
          row.classList.add('is-hit');
          window.setTimeout(() => row.classList.remove('is-hit'), 2000);
        }
        return;
      }
      if (e.target.closest('.pop-close')) return closePop();
      if (e.target.closest('#hover-pop')) return;
      const trigger = e.target.closest('[data-pop-kind]');
      if (trigger) return (isPinned && activeTrigger === trigger) ? closePop() : openPop(trigger, true);
      if (isPinned || !pop.hidden) closePop();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });
  };

  async function resolveFont() {
    return Promise.race([
      ensureFontDataUrl(),
      new Promise((resolve) => setTimeout(() => resolve(''), 1500)),
    ]);
  }

  async function download(runData, options = {}) {
    const fontDataUrl = await resolveFont();
    const html = buildStandaloneHtml(runData, options, fontDataUrl);
    const key = String(runData?.report?.key || runData?.brief?.key || 'issue-report').replace(/[^A-Za-z0-9_-]/g, '');
    const suffix = options.quoteFree ? '-quote-free' : '';
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${key}-official-sheet${suffix}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function openWindow(runData, options = {}) {
    const fontDataUrl = await resolveFont();
    const html = buildStandaloneHtml(runData, options, fontDataUrl);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank', 'noopener');
    if (!win) return download(runData, options);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  window.PIPlannerOfficialReport = {
    formatDate,
    convertDatesInProse,
    formatRichText,
    daysBetween,
    formatDayDelta,
    timelineWithGaps,
    deriveFactTitle,
    buildModel,
    buildStandaloneHtml,
    download,
    openWindow,
  };
})();
