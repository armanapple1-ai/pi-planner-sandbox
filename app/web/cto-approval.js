/* CTO Approval tab: the email that asks the CTO to approve Stories entering (ورود) or leaving (خروج)
 * the basket. You add issue keys and optionally write each reason; Summary, Dev Time, SRV, Customer, Dev Stage
 * and Team are read from Jira (cto_approval.py). The summary compares the basket after the change with
 * the team's TSR capacity. Copy for Outlook puts the email on the clipboard. Email rows are saved
 * as account-private drafts; this page focuses on preparing the approval email.
 */
(() => {
  'use strict';
  // In-app confirmation (ux-dialog.js) where it is loaded; the browser's confirm() otherwise (and in Node tests).
  const confirmThen = (o, yes) => window.PIPlannerDialog ? window.PIPlannerDialog.ask(o).then(ok => { if (ok) yes(); }) : (confirm([o.title, o.body, ...(o.items || [])].filter(Boolean).join('\n\n')) ? yes() : undefined);
  // Undo instead of "Are you sure?" for changes that only live on this screen until saved (ux-refresh.js toasts).
  const undoToast = (title, undo) => window.PIPlannerUX?.toast?.(title, { tone: 'info', duration: 8000, id: 'cta-undo', action: { label: 'Undo', run: undo } });
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const TEAM_PREFIX = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  const DIRECTIONS = { in: 'ورود', out: 'خروج' };
  const HEADS = ['IssueKey', 'Summary', 'Dev Time', 'SRV', 'Customer', 'DevStage', 'ورود/خروج', 'Team', 'علت ورود/خروج'];
  // Column widths (px) of the copied email: long text wraps instead of widening the table past the page.
  const WIDTHS = [70, 150, 40, 110, 65, 55, 50, 75, 130];
  const SUMMARY_WIDTH = 340;   // the summary box, as in the preview (.cta-summary-box)
  // Line icons for View mode (24 × 24, drawn with the text colour).
  const viewIcon = path => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const VIEW_ICONS = {
    expand: viewIcon('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>'),
    close: viewIcon('<path d="M18 6 6 18M6 6l12 12"/>'),
    copy: viewIcon('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>'),
    in: viewIcon('<path d="M12 5v14M5 12l7 7 7-7"/>'),
    out: viewIcon('<path d="M12 19V5M5 12l7-7 7 7"/>'),
    net: viewIcon('<path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4"/>'),
    gauge: viewIcon('<path d="M4 18a8 8 0 1 1 16 0"/><path d="m12 18 4-6"/>'),
    warn: viewIcon('<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>'),
  };
  const TEXT = {
    greeting: 'با سلام',
    request: 'لطفا در خصوص تایید ورود / خروج از سبد استوری زیر اعلام نظر بفرمایید.',
    entered: 'مجموع زمان وارد شده',
    exited: 'مجموع زمان خارج شده',
    difference: 'اختلاف نفر ساعت ورود/خروج با ظرفیت',
    before: 'قبل از تغییرات',
    after: 'بعد از تغییرات',
    tsr: 'میزان کل ظرفیت TSR',
    thanks: 'متشکرم.',
  };
  /** The request sentence for these rows: ورود به سبد or خروج از سبد when every story goes one way, and
   *  استوری for one story, استوری‌های for several. Mixed rows, or none yet, keep the general sentence. */
  function requestText(rows) {
    const directions = new Set(rows.map(r => r.direction));
    if (!rows.length || directions.size !== 1) return rows.length > 1 ? TEXT.request.replace('سبد استوری ', 'سبد استوری‌های ') : TEXT.request;
    const way = directions.has('in') ? 'ورود به سبد' : 'خروج از سبد';
    return `لطفا در خصوص تایید ${way} ${rows.length === 1 ? 'استوری' : 'استوری‌های'} زیر اعلام نظر بفرمایید.`;
  }
  const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const rtl = text => /[؀-ۿ]/.test(String(text || ''));

  // ---- Pure helpers (tested in tests/cto-approval.test.cjs) ------------------------------------

  /** Extract keys from prose, URLs and adjacent keys; surrounding text is ignored. */
  function parseKeys(text, existing = []) {
    const normalized = String(text || '').normalize('NFKC')
      .replace(/[۰-۹٠-٩]/g, digit => String(digit.charCodeAt(0) - (digit <= '٩' ? 0x660 : 0x6f0)))
      .replace(/[‐‑‒–—−]/g, '-');
    const known = new Set(existing.map(key => String(key).toUpperCase())), keys = [], duplicates = [];
    for (const [raw] of normalized.matchAll(/[A-Za-z][A-Za-z0-9_]*-\d+/g)) {
      // These story prefixes also work when glued to surrounding English prose.
      const key = (raw.match(/(?:DEV|CHG|DEMO)-\d+$/i)?.[0] || raw).toUpperCase();
      if (known.has(key)) { if (!duplicates.includes(key)) duplicates.push(key); }
      else { known.add(key); keys.push(key); }
    }
    return { keys, invalid: [], duplicates };
  }
  // Hours and percentages are shown as whole numbers (half rounds away from zero).
  const whole = n => Math.sign(n) * Math.round(Math.abs(n)) || 0;
  const hours = n => `${whole(Number(n)).toLocaleString('en-US')}h`;
  const devTimeText = n => (n === null || n === undefined || n === '' ? '-' : String(whole(Number(n))));
  const teamText = t => (t ? `${TEAM_PREFIX}${t}` : '');

  /** What the reader should know about a row before sending it. */
  function rowWarnings(row, { team, basket }) {
    const issue = row.issue;
    if (!issue) return [];
    const found = [];
    if (row.direction === 'out' && issue.basket !== basket)
      found.push(`Marked خروج, but Jira has it ${issue.basket ? 'in basket ' + issue.basket : 'in no basket'}, not ${basket}.`);
    if (row.direction === 'in' && issue.basket === basket)
      found.push(`Marked ورود, but Jira already has it in basket ${basket}, so its hours are already counted.`);
    if (issue.team && issue.team !== team) found.push(`Belongs to ${teamText(issue.team)}; the capacity lines are for ${teamText(team)}.`);
    if (!issue.team) found.push('Related Teams doesn’t name a planning team.');
    if (issue.devTime === null || issue.devTime === undefined) found.push('No Dev Time in Jira; counted as 0.');
    if (!issue.change) found.push('No parent Change (SRV) in Jira.');
    return found;
  }

  /** Summary box: entered and exited hours, and the basket after the change against TSR capacity.
   *  percent is the difference as a share of TSR capacity (null when TSR is unknown or zero). */
  function summarize(rows, { currentDevTime = 0, tsr = null } = {}) {
    const ready = rows.filter(r => r.status === 'ready');
    const sum = direction => ready.filter(r => r.direction === direction).reduce((n, r) => n + (Number(r.issue.devTime) || 0), 0);
    const entered = sum('in'), exited = sum('out');
    const after = currentDevTime + entered - exited;
    const known = tsr !== null && tsr !== undefined && Number.isFinite(Number(tsr));
    const difference = known ? after - Number(tsr) : null;
    // The basket as it is now, before the requested stories enter or leave.
    const beforeDifference = known ? currentDevTime - Number(tsr) : null;
    const share = value => known && Number(tsr) > 0 ? value / Number(tsr) * 100 : null;
    return { entered, exited, currentDevTime, after, tsr: known ? Number(tsr) : null, difference,
      percent: share(difference), beforeDifference, beforePercent: share(beforeDifference),
      missing: ready.filter(r => r.issue.devTime === null || r.issue.devTime === undefined).length };
  }
  /** "Over 10h (2%)", "Under 208h (37%)", "0h"; a share below 1% shows as "<1%"; the percentage is
   *  left out when TSR is unknown or zero. */
  function differenceText(difference, percent = null) {
    if (difference === null || difference === undefined) return '-';
    const rounded = whole(difference);
    if (!rounded) return hours(0);
    const share = percent === null || percent === undefined ? '' : ` (${whole(Math.abs(percent)) || '<1'}%)`;
    return `${rounded > 0 ? 'Over' : 'Under'} ${hours(Math.abs(rounded))}${share}`;
  }

  /** Can the email be copied yet? If not, what is missing. */
  function readiness(rows) {
    if (!rows.length) return { ok: false, reason: 'Add at least one story.' };
    if (rows.some(r => r.status === 'loading')) return { ok: false, reason: 'Still reading from Jira…' };
    const failed = rows.filter(r => r.status === 'error').map(r => r.key);
    if (failed.length) return { ok: false, reason: `Jira couldn’t read ${failed.join(', ')}. Read it again or remove the row.` };
    return { ok: true, reason: 'Ready. Copy it and paste it into your Outlook email.' };
  }

  /** [label, value, parts, tone]: the capacity difference is a heading over its before/after lines;
   *  tone colours the entered (ورود, green) and exited (خروج, red) lines. */
  const TONES = { in: '#15803D', out: '#B42318' };
  function summaryLines(totals) {
    return [[TEXT.entered, hours(totals.entered), null, 'in'], [TEXT.exited, hours(totals.exited), null, 'out'],
      [TEXT.difference, null, [[TEXT.before, differenceText(totals.beforeDifference, totals.beforePercent)],
        [TEXT.after, differenceText(totals.difference, totals.percent)]]],
      [TEXT.tsr, totals.tsr === null ? '-' : hours(totals.tsr)]];
  }
  const summaryPlain = totals => summaryLines(totals).flatMap(([label, value, parts]) =>
    parts ? [label, ...parts.map(([sub, v]) => `${sub}: ${v}`)] : [`${label}: ${value}`]);
  // SRV shows the parent Change's summary, linked to the Change; plain text adds the key after it.
  const srvLabel = issue => issue.changeSummary || issue.change || '';
  const srvText = issue => (issue.change && issue.changeSummary ? `${issue.changeSummary} (${issue.change})` : issue.change || '');
  const tableCells = r => [r.key, r.issue.summary, devTimeText(r.issue.devTime), srvText(r.issue), r.issue.customer,
    r.issue.devStage || '-', DIRECTIONS[r.direction], teamText(r.issue.team), String(r.reason || '').trim()];

  /** The email as HTML with inline styles (Outlook keeps them on paste) and as plain text.
   *  Outlook edits mail with Word, which reads direction differently from a browser: each Persian
   *  paragraph carries its own dir (a right-to-left wrapper would also mirror the table), and each
   *  summary value is fenced with left-to-right marks, or Word shows "64h" as "h64" and "%" as "٪". */
  function email(rows, totals) {
    const ready = rows.filter(r => r.status === 'ready');
    const font = 'font-family:Tahoma,Arial,sans-serif;font-size:10pt;color:#000000;';
    const persianFont = "font-family:'B Nazanin',Tahoma,Arial,sans-serif;mso-bidi-font-family:'B Nazanin';font-size:10pt;color:#000000;";
    const cell = 'border:1px solid #000000;padding:6px 8px;vertical-align:middle;';
    const link = (key, label = key) => key ? `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" title="${escHtml(key)}" style="color:#0B5CAD;">${escHtml(label)}</a>` : '';
    // Persian text reads right to left and aligns right; everything else is centred.
    const textCell = value => `style="${cell}text-align:${rtl(value) ? 'right' : 'center'};" dir="${rtl(value) ? 'rtl' : 'ltr'}"`;
    // Word needs paragraph-level direction inside cells when pasting HTML.
    const paragraph = (value, content = escHtml(value), color = '#000000', align = rtl(value) ? 'right' : 'center') => `<p dir="${rtl(value) ? 'rtl' : 'ltr'}" style="${rtl(value) ? persianFont : font}color:${color};margin:0;direction:${rtl(value) ? 'rtl' : 'ltr'};text-align:${align};">${content}</p>`;
    const text = value => `<td ${textCell(value)}>${paragraph(value)}</td>`;
    // Outlook pastes through Word, which keeps a width given both as an attribute and in pt.
    const pt = px => Math.round(px * 0.75);
    const head = HEADS.map((h, i) => `<th width="${WIDTHS[i]}" style="${cell}width:${pt(WIDTHS[i])}pt;background:#2E75B6;color:#FFFFFF;font-weight:bold;text-align:center;">${paragraph(h, `<font color="#FFFFFF">${escHtml(h)}</font>`, '#FFFFFF', 'center')}</th>`).join('');
    const body = ready.map(r => {
      const [key, summary, devTime, , customer, stage, direction, team, reason] = tableCells(r);
      return `<tr><td style="${cell}text-align:center;white-space:nowrap;">${link(key)}</td>${text(summary)}`
        + `<td style="${cell}text-align:center;">${escHtml(devTime)}</td><td ${textCell(srvLabel(r.issue))}>${paragraph(srvLabel(r.issue), link(r.issue.change, srvLabel(r.issue)))}</td>`
        + `${text(customer)}<td style="${cell}text-align:center;white-space:nowrap;">${escHtml(stage)}</td>${text(direction)}`
        + `<td style="${cell}text-align:center;white-space:nowrap;">${escHtml(team)}</td>${text(reason)}</tr>`;
    }).join('');
    const LRM = '‎';
    const ltr = (value, color = '#000000') => `<span dir="ltr" lang="EN-US" style="${font}color:${color};">${LRM}${escHtml(value)}${LRM}</span>`;
    const para = (value, margin) => `<p dir="rtl" style="${persianFont}direction:rtl;text-align:right;margin:${margin};">${escHtml(value)}</p>`;
    const line = (label, value, indent = 0, color = '#000000') => `<p dir="rtl" style="${persianFont}color:${color};margin:0;direction:rtl;text-align:right;${indent ? 'margin-right:' + indent + 'pt;' : ''}">${escHtml(label)}:${value === null ? '' : `&nbsp; <b>${ltr(value, color)}</b>`}</p>`;
    const summary = summaryLines(totals).map(([label, value, parts, tone]) =>
      `<tr><td dir="rtl" style="${font}border:1px solid #000000;padding:4px 8px;direction:rtl;text-align:right;">${line(label, value, 0, TONES[tone])}${(parts || []).map(([sub, v]) => line(sub, v, 12)).join('')}</td></tr>`).join('');
    const html = para(TEXT.greeting, '0 0 12px') + para(requestText(ready), '0 0 16px')
      + `<table border="1" cellspacing="0" cellpadding="6" dir="ltr" width="${WIDTHS.reduce((a, b) => a + b, 0)}" style="${font}border-collapse:collapse;direction:ltr;width:${pt(WIDTHS.reduce((a, b) => a + b, 0))}pt;table-layout:fixed;">`
      + `<tr>${head}</tr>${body}</table><br>`
      // The preview's width rather than across the whole message; a right-to-left table sits on the right.
      + `<table border="1" cellspacing="0" cellpadding="4" dir="rtl" width="${SUMMARY_WIDTH}" style="${font}border-collapse:collapse;direction:rtl;width:${pt(SUMMARY_WIDTH)}pt;margin-left:auto;">${summary}</table>`
      + para(TEXT.thanks, '12px 0 0');
    const plain = [TEXT.greeting, '', requestText(ready), '', [HEADS, ...ready.map(tableCells)].map(line => line.join('\t')).join('\r\n'), '',
      ...summaryPlain(totals), '', TEXT.thanks].join('\r\n');
    return { html, text: plain };
  }

  // ---- State and page ----------------------------------------------------------------------------

  const defaultDraftTitle = () => new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  const state = { host: null, rows: [], direction: 'in', input: '', notes: [], warnings: [], search: '' };
  // Whether the drafts sidebar is collapsed: a per-browser view choice, like other layout preferences.
  const DRAFTS_COLLAPSED = 'sp-cto-drafts-collapsed';
  const draftsCollapsed = () => { try { return localStorage.getItem(DRAFTS_COLLAPSED) === '1'; } catch { return false; } };
  function setDraftsCollapsed(on) { try { localStorage.setItem(DRAFTS_COLLAPSED, on ? '1' : '0'); } catch {} }
  const drafts = { scope: '', list: [], id: '', revision: 0, status: 'draft', title: defaultDraftTitle(), approvalNote: '', changes: {}, fields: {}, dirty: false, busy: false, error: '', actions: [] };
  let editorGeneration = 0;
  const scopeOf = () => (typeof jiraInfo !== 'undefined' ? jiraInfo?.username||'' : '') + '|' + String(team) + '|' + String(basket);
  const unsavedScopes = new Map();
  const draftBody = () => ({ team, basket, id: drafts.id, revision: drafts.revision });
  const draftEditable = () => !drafts.busy && !['applying','applied','partial'].includes(drafts.status);
  // Approval is separate from Jira application progress. Waiting means the saved email is ready;
  // it does not assert that an email has been sent or that the CTO has read it.
  function approvalStatus(draft) {
    if (draft.dirty || !draft.id) return { key: 'incomplete', label: 'Not completed' };
    if (['approved', 'applying', 'partial', 'applied'].includes(draft.status)) return { key: 'approved', label: 'Approved' };
    const rows = draft.rows || [];
    return rows.every(r => r.status === 'ready' && r.issue) && readiness(rows).ok
      ? { key: 'waiting', label: 'Waiting for CTO' } : { key: 'incomplete', label: 'Not completed' };
  }
  const currentDraft = () => ({ ...drafts, rows: state.rows });
  function statusBadge(draft) {
    const status = approvalStatus(draft);
    return `<span class="cta-draft-status is-${status.key}">${status.label}</span>`;
  }
  function draftCards() {
    const current = currentDraft();
    const list = drafts.id && drafts.list.some(d => d.id === drafts.id)
      ? drafts.list.map(d => d.id === drafts.id ? current : d) : [current, ...drafts.list];
    const query = state.search.trim().toLocaleLowerCase();
    return list.filter(d => `${d.title || 'Untitled request'} ${approvalStatus(d).label}`.toLocaleLowerCase().includes(query)).map(d =>
      `<button type="button" class="cta-draft-card ${d.id === drafts.id ? 'is-selected' : ''}" data-act="open-draft" data-id="${escHtml(d.id)}" aria-pressed="${d.id === drafts.id}" ${drafts.busy ? 'disabled' : ''}>
        <strong dir="auto">${escHtml(d.title || 'Untitled request')}</strong>${statusBadge(d)}
        ${d.id === drafts.id && drafts.dirty ? '<small>Unsaved changes</small>' : !d.id ? '<small>Not saved yet</small>' : ''}
        ${['applying','partial','applied'].includes(d.status) ? `<small>Jira: ${escHtml({applying:'Applying / check progress',partial:'Partially applied',applied:'Applied'}[d.status])}</small>` : ''}
      </button>`).join('') || '<p class="cta-draft-empty">No matching drafts.</p>';
  }
  const CHEVRON = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3 5 8l5 5"/></svg>';
  function draftSidebar() {
    if (draftsCollapsed()) {
      const count = drafts.list.length + (drafts.id && drafts.list.some(d => d.id === drafts.id) ? 0 : 1);
      return `<aside class="panel cta-sidebar is-collapsed" aria-label="CTO approval drafts">
        <button type="button" class="cta-drafts-toggle" data-act="toggle-drafts" aria-expanded="false" aria-label="Show approval drafts" title="Show approval drafts">${CHEVRON}</button>
        <span class="cta-rail-label">Approval drafts</span><span class="cta-rail-count" title="${count} ${count === 1 ? 'draft' : 'drafts'}">${count}</span>
      </aside>`;
    }
    return `<aside class="panel cta-sidebar" aria-label="CTO approval drafts">
      <div class="cta-sidebar-heading"><span class="cta-private">Private</span><h2>Approval drafts</h2>
        <button type="button" class="cta-drafts-toggle" data-act="toggle-drafts" aria-expanded="true" aria-label="Hide approval drafts" title="Hide approval drafts">${CHEVRON}</button></div>
      <button type="button" class="primary cta-new-draft" data-act="new-draft" ${drafts.busy ? 'disabled' : ''}>New draft <span aria-hidden="true">＋</span></button>
      <input type="search" data-draft-search aria-label="Search approval drafts" placeholder="Search drafts" value="${escHtml(state.search)}">
      <div class="cta-draft-list">${draftCards()}</div>
      <button type="button" data-act="list-drafts" ${drafts.busy ? 'disabled' : ''}>Refresh drafts</button>
    </aside>`;
  }
  function updateDraftSidebar() {
    const list = state.host?.querySelector('.cta-draft-list');
    if (list) list.innerHTML = draftCards();
    const badge = state.host?.querySelector('[data-current-draft-status]');
    if (badge) badge.innerHTML = statusBadge(currentDraft());
  }
  function captureSummary(parsed) {
    const count = parsed.keys.length, existing = parsed.duplicates.length;
    if (!count && !existing) return state.input.trim() ? 'No issue keys found' : '';
    return `${count} new ${count === 1 ? 'story' : 'stories'}${existing ? ` · ${existing} duplicate${existing === 1 ? '' : 's'} skipped` : ''}`;
  }
  function captureChips(parsed) {
    const found = [...parsed.keys.map(key => ({ key, existing: false })),
      ...parsed.duplicates.filter(key => !parsed.keys.includes(key)).map(key => ({ key, existing: true }))];
    return found.slice(0, 8).map(({ key, existing }) => `<span class="cta-key-chip${existing ? ' is-existing' : ''}"${existing ? ' title="Already in the email"' : ''}>${escHtml(key)}</span>`).join('')
      + (found.length > 8 ? `<span class="cta-key-more">+${found.length - 8} more</span>` : '');
  }
  function updateKeyCapture() {
    const host = state.host, parsed = parseKeys(state.input, state.rows.map(row => row.key));
    const detection = host?.querySelector('.cta-key-detection');
    if (detection) detection.hidden = !state.input.trim();
    const summary = host?.querySelector('[data-key-summary]');
    if (summary) summary.textContent = captureSummary(parsed);
    const chips = host?.querySelector('[data-key-chips]');
    if (chips) chips.innerHTML = captureChips(parsed);
    const count = host?.querySelector('[data-key-count]');
    if (count) { count.textContent = parsed.keys.length; count.hidden = !parsed.keys.length; }
    host?.querySelector('.cta-add-row')?.classList.toggle('has-keys', !!parsed.keys.length);
  }
  function dirty() {
    drafts.dirty = true;
    updateDraftSidebar();
    const host=state.host;if(!host)return;
    const apply=host.querySelector('[data-act="apply-draft"]');if(apply)apply.disabled=true;
    const status=host.querySelector('[data-draft-save-status]');if(status)status.textContent='Unsaved changes';
  }
  function groups() {
    const found = new Map();
    for (const row of state.rows) {
      const source = row.issue?.change;
      if (!source) continue;
      if (!found.has(source)) found.set(source, []);
      found.get(source).push(row);
    }
    return [...found].map(([source, rows]) => {
      const action = drafts.changes[source] ||= { source, target: '', keys: rows.filter(r => r.direction === 'out').map(r => r.key), fields: {} };
      action.keys = action.keys.filter(k => rows.some(r => r.key === k));
      return { source, rows, action };
    });
  }
  function draftToolbar() {
    return `<div class="cta-draft-toolbar">
      <label class="cta-draft-name"><span class="sr-only">Draft title</span><input data-draft-title aria-label="Draft title" value="${escHtml(drafts.title)}" ${draftEditable()?'':'disabled'} placeholder="${escHtml(defaultDraftTitle())}"></label>
      <div data-current-draft-status>${statusBadge(currentDraft())}</div>
    </div>
    <p class="cta-save-status sr-only" data-draft-save-status role="status">${drafts.busy?'Working…':drafts.dirty?'Unsaved changes':drafts.id?'Saved':'Not saved yet'}${!draftEditable()&&!drafts.busy?' · Read only':''}</p>
    ${drafts.error?`<p class="cta-error" role="alert">${escHtml(drafts.error)}</p>`:''}`;
  }
  function adopt(draft) {
    drafts.id=draft.id;drafts.revision=draft.revision;drafts.title=draft.title;drafts.status=draft.status;
    drafts.approvalNote=draft.approvalNote||'';drafts.actions=draft.actions||[];drafts.error=draft.error||'';
    drafts.changes=Object.fromEntries((draft.changes||[]).map(c=>[c.source,c]));drafts.dirty=false;
    state.rows=draft.rows||[];
    drafts.list=[JSON.parse(JSON.stringify(draft)),...drafts.list.filter(d=>d.id!==draft.id)];
  }
  async function listDrafts() {
    const scope=scopeOf();
    const result=await api('/api/jira/cto-approval/drafts',{...draftBody(),action:'list'});
    if(scope!==scopeOf())return;
    drafts.list=result.drafts||[];
  }
  async function saveDraft() {
    const scope=scopeOf();
    const result=await api('/api/jira/cto-approval/drafts',{...draftBody(),action:'save',draft:{title:drafts.title.trim()||defaultDraftTitle(),approvalNote:drafts.approvalNote,rows:state.rows,changes:groups().map(g=>({...g.action,keys:g.action.target?g.action.keys:[]}))}});
    if(scope!==scopeOf())throw new Error('The draft was saved in its original team and basket. Reopen it from Saved drafts.');
    adopt(result.draft);
  }
  async function draftAction(act,key) {
    if(drafts.busy)return;
    if(act==='apply-draft'&&drafts.dirty){drafts.error='Save changes and record CTO approval again before applying.';paint();return;}
    if(act==='apply-draft'){
      const items=drafts.actions.map(a=>a.kind==='move'?a.keys.join(', ')+' from '+a.source+' to '+a.target:a.source+': '+Object.entries(a.edits||a.fields||{}).map(([k,v])=>k+' = '+(v||'(clear)')).join(', '));
      const ok=window.PIPlannerDialog?await window.PIPlannerDialog.ask({title:'Apply this approved draft to Jira?',body:'These changes are sent to Jira now.',items,confirmLabel:'Apply to Jira'}):confirm('Apply this approved draft to Jira?\n'+items.join('\n'));
      if(!ok||drafts.busy||drafts.dirty)return;
    }
    const scope=scopeOf();
    drafts.busy=true;drafts.error='';paint();
    try {
      if(act==='list-drafts')await listDrafts();
      if(act==='change-fields') {const r=await api('/api/jira/cto-approval/fields',{...draftBody(),key});if(scope===scopeOf())drafts.fields[key]=r.fields||{};}
      if(act==='save-draft')await saveDraft();
      if(act==='approve-draft') {
        const note=drafts.approvalNote;
        if(drafts.dirty||!drafts.id)await saveDraft();
        const r=await api('/api/jira/cto-approval/drafts',{...draftBody(),action:'approve',approvalNote:note});if(scope===scopeOf())adopt(r.draft);
      }
      if(act==='apply-draft') {const r=await api('/api/jira/cto-approval/apply',{...draftBody(),apply:true});if(scope===scopeOf())adopt(r.draft);if(r.draft.status==='applied')say(window.PIPlannerSandbox?'Sandbox action simulation completed; no Jira changes were made.':'Approved actions applied and verified in Jira. Refresh Planning to update other Jira fields.');}
    } catch(error) {if(scope===scopeOf())drafts.error=error.message||String(error);}
    finally {if(scope===scopeOf()){drafts.busy=false;paint();}} 
  }
  const connected = () => !!window.PIPlannerSandbox || (typeof jiraInfo !== 'undefined' && !!jiraInfo);
  const say = text => (typeof message === 'function' ? message(text) : null);

  // The basket as PI Planner holds it: the Capacity sidebar's Basket total stories and the team's TSR.
  function planContext() {
    const stories = typeof teamStories === 'function' ? teamStories().filter(s => !isCancelledStory(s)) : [];
    const snapshot = (typeof data !== 'undefined' && data?.resources?.[basket]?.teams?.[team]) || null;
    const tsr = snapshot && snapshot.tsrCapacity !== null && snapshot.tsrCapacity !== undefined && snapshot.tsrCapacity !== '' ? Number(snapshot.tsrCapacity) : null;
    return { team, basket, currentDevTime: typeof knownHours === 'function' ? knownHours(stories) : 0, tsr: Number.isFinite(tsr) ? tsr : null, stories: stories.length };
  }

  function rowHtml(row, context) {
    const remove = `<td class="cta-remove"><button type="button" data-act="remove" data-key="${escHtml(row.key)}" aria-label="Remove ${escHtml(row.key)}" title="Remove">×</button></td>`;
    if (row.status === 'loading')
      return `<tr class="is-loading"><td class="cta-key">${escHtml(row.key)}</td><td colspan="8" class="cta-muted">Reading from Jira…</td>${remove}</tr>`;
    if (row.status === 'error')
      return `<tr class="is-error"><td class="cta-key">${escHtml(row.key)}</td><td colspan="8"><span class="cta-error">${escHtml(row.error)}</span>`
        + ` <button type="button" class="cta-link" data-act="retry" data-key="${escHtml(row.key)}">Read again</button></td>${remove}</tr>`;
    const [key, summary, devTime, , customer, stage, , teamName] = tableCells(row);
    const warnings = rowWarnings(row, context);
    const jira = (k, label = k) => k ? `<a class="issue-link" href="${JIRA_BASE}/browse/${encodeURIComponent(k)}" target="_blank" rel="noopener" title="${escHtml(k)}">${escHtml(label)}</a>` : '<span class="cta-muted">—</span>';
    const srv = srvLabel(row.issue);
    return `<tr class="${warnings.length ? 'has-warning' : ''}">
        <td class="cta-key">${jira(key)}</td>
        <td class="cta-summary" dir="${rtl(summary) ? 'rtl' : 'ltr'}">${escHtml(summary)}</td>
        <td class="cta-num">${escHtml(devTime)}</td>
        <td class="cta-srv" dir="${rtl(srv) ? 'rtl' : 'ltr'}">${jira(row.issue.change, srv)}</td>
        <td dir="auto">${escHtml(customer) || '<span class="cta-muted">—</span>'}</td>
        <td class="cta-num">${escHtml(stage)}</td>
        <td><select data-field="direction" data-key="${escHtml(key)}" aria-label="ورود or خروج for ${escHtml(key)}">
          ${Object.entries(DIRECTIONS).map(([value, label]) => `<option value="${value}" ${row.direction === value ? 'selected' : ''}>${label}</option>`).join('')}</select></td>
        <td class="cta-num">${escHtml(teamName)}</td>
        <td class="cta-reason"><textarea data-field="reason" data-key="${escHtml(key)}" dir="rtl" rows="2" aria-label="علت ورود/خروج for ${escHtml(key)}" placeholder="علت ورود/خروج (اختیاری)">${escHtml(row.reason)}</textarea></td>
        ${remove}
      </tr>${warnings.length ? `<tr class="cta-warnings"><td colspan="10"><ul>${warnings.map(w => `<li>${escHtml(w)}</li>`).join('')}</ul></td></tr>` : ''}`;
  }

  function summaryHtml(context) {
    const totals = summarize(state.rows, context);
    return `<table class="cta-summary-box" dir="rtl">${summaryLines(totals).map(([label, value, parts, tone]) =>
      `<tr><td${tone ? ` class="is-${tone}"` : ''}>${parts ? `<div class="cta-summary-heading">${escHtml(label)}:</div>${parts.map(([sub, v]) =>
        `<div class="cta-summary-sub">${escHtml(sub)}: <b dir="ltr">${escHtml(v)}</b></div>`).join('')}`
        : `${escHtml(label)}: <b dir="ltr">${escHtml(value)}</b>`}</td></tr>`).join('')}</table>`;
  }

  function paint() {
    const host = state.host;
    if (!host || !host.isConnected) return;
    const active = document.activeElement, focus = active?.dataset?.field && [active.dataset.field, active.dataset.key, active.selectionStart, active.selectionEnd];
    const keepAdd = active?.classList?.contains('cta-keys');
    const context = planContext(), ready = readiness(state.rows), captured = parseKeys(state.input, state.rows.map(row => row.key));
    // The temporary edition hides the saved-drafts panel; the current draft and Save draft remain.
    const sidebar = window.PIPlannerTemporary ? '' : draftSidebar();
    host.innerHTML = `<div class="cta cta-layout${sidebar ? draftsCollapsed() ? ' cta-drafts-collapsed' : '' : ' cta-no-sidebar'}">${sidebar}<div class="cta-main">
      <fieldset class="cta-editor" ${draftEditable()?'':'disabled'}>
      ${connected() ? '' : `<div class="cta-notice"><span>Connect Jira to read the stories. Rows you add are read from Jira.</span><button type="button" data-act="connect">Connect Jira</button></div>`}
      <section class="panel cta-add" aria-labelledby="cta-add-title">
        <div class="cta-add-heading">
          <span class="cta-capture-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M9 3 7 21M17 3l-2 18M3 9h18M2 15h18"/></svg></span>
          <div><h2 id="cta-add-title">Add stories</h2></div>
        </div>
        <div class="cta-add-row${captured.keys.length ? ' has-keys' : ''}">
          <label class="cta-key-entry"><span class="sr-only">Issue keys</span>
            <textarea class="cta-keys" rows="1" placeholder="Paste any text… DEV-101DEV-102 works too" aria-label="Issue keys" dir="auto" autocomplete="off" spellcheck="false">${escHtml(state.input)}</textarea>
          </label>
          <div class="cta-key-detection"${state.input.trim() ? '' : ' hidden'}><span class="cta-detection-label"><span aria-hidden="true"></span><span data-key-summary role="status" aria-live="polite">${captureSummary(captured)}</span></span><div class="cta-key-chips" data-key-chips>${captureChips(captured)}</div></div>
          <div class="cta-capture-actions"><label class="cta-direction"><span>Add as</span>
            <select data-add-direction aria-label="Add the keys as ورود or خروج">
              ${Object.entries(DIRECTIONS).map(([value, label]) => `<option value="${value}" ${state.direction === value ? 'selected' : ''}>${label}</option>`).join('')}
            </select></label>
            <button type="button" class="primary cta-add-submit" data-act="add" ${connected() ? '' : 'disabled'}><span class="cta-add-icon" aria-hidden="true">＋</span> Add stories <span class="cta-submit-count" data-key-count ${captured.keys.length ? '' : 'hidden'}>${captured.keys.length}</span></button>
          </div>
        </div>
        ${state.notes.length ? `<ul class="cta-notes" role="status">${state.notes.map(n => `<li>${escHtml(n)}</li>`).join('')}</ul>` : ''}
      </section>
      <section class="panel cta-email" aria-labelledby="cta-email-title">
        <div class="panel-heading">
          <h2 id="cta-email-title">Email to the CTO</h2>
          <div class="cta-actions">
            <button type="button" data-act="save-draft" hidden ${draftEditable()?'':'disabled'}>Save draft</button>
            <button type="button" class="cta-view-open" data-act="view" ${state.rows.length ? '' : 'disabled'} title="View the stories and totals full screen">${VIEW_ICONS.expand}<span>View</span></button>
            <button type="button" data-act="clear" ${state.rows.length ? '' : 'disabled'}>Clear</button>
            <button type="button" class="primary" data-act="copy" ${ready.ok ? '' : 'disabled'}>Copy for Outlook</button>
          </div>
        </div>
        ${draftToolbar()}
        <p class="cta-ready sr-only ${ready.ok ? 'is-ok' : ''}" role="status">${escHtml(ready.reason)}</p>
        ${state.warnings.length ? `<ul class="cta-notes">${state.warnings.map(w => `<li>${escHtml(w)}</li>`).join('')}</ul>` : ''}
        <div class="cta-paper" dir="rtl" lang="fa">
          <p>${escHtml(TEXT.greeting)}</p>
          <p data-request-text>${escHtml(requestText(state.rows))}</p>
          <div class="cta-table-scroll"><table class="cta-table" dir="ltr">
            <thead><tr>${HEADS.map(h => `<th>${escHtml(h)}</th>`).join('')}<th><span class="sr-only">Remove</span></th></tr></thead>
            <tbody>${state.rows.map(r => rowHtml(r, context)).join('') || '<tr><td colspan="10" class="cta-empty">Add stories above. They appear here as they will in the email.</td></tr>'}</tbody>
          </table></div>
          <div class="cta-summary-slot">${summaryHtml(context)}</div>
          <p>${escHtml(TEXT.thanks)}</p>
        </div>
      </section>
      </fieldset>
    </div></div>`;
    if (focus) {
      const again = [...host.querySelectorAll('[data-field]')].find(el => el.dataset.field === focus[0] && el.dataset.key === focus[1]);
      if (again) { again.focus(); if (focus[2] != null && again.setSelectionRange) again.setSelectionRange(focus[2], focus[3]); }
    } else if (keepAdd) host.querySelector('.cta-keys')?.focus();
    renderView();   // an open View follows the page
  }

  // Typing a reason only refreshes what depends on it, so the text box keeps focus.
  function paintStatus() {
    const host = state.host;
    if (!host) return;
    const ready = readiness(state.rows), status = host.querySelector('.cta-ready'), copy = host.querySelector('[data-act="copy"]');
    if (status) { status.textContent = ready.reason; status.classList.toggle('is-ok', ready.ok); }
    if (copy) copy.disabled = !ready.ok;
  }

  async function read(rows) {
    const scope=scopeOf(), generation=editorGeneration, capturedTeam=String(team), capturedBasket=String(basket);
    try {
      const result = await api('/api/jira/cto-approval/issues', { keys: rows.map(row=>row.key), team:capturedTeam });
      const found = new Map((result.issues || []).map(issue => [issue.key, issue]));
      var warnings = result.warnings || [];
      for (const row of rows) {
        const issue = found.get(row.key);
        if (!issue || issue.error) Object.assign(row, { status: 'error', error: issue?.error || 'Jira didn’t return this issue.', issue: null });
        else Object.assign(row, { status: 'ready', error: '', issue });
      }
    } catch (error) {
      for (const row of rows) if (row.status === 'loading') Object.assign(row, { status: 'error', error: error.message });
    }
    if(scope===scopeOf()&&capturedBasket===String(basket)&&generation===editorGeneration&&rows.every(row=>state.rows.includes(row))) { state.warnings=warnings||[];dirty();paint(); }
  }

  function add() {
    const { keys, duplicates } = parseKeys(state.input, state.rows.map(r => r.key));
    state.notes = [];
    if (duplicates.length) state.notes.push(`Duplicates skipped: ${duplicates.join(', ')}.`);
    if (!keys.length && !duplicates.length) state.notes.push('No issue keys found. Paste text containing a key such as DEV-101.');
    if (keys.length) {
      dirty();
      const added=keys.map(key => ({ key, direction: state.direction, reason: '', status: 'loading', issue: null, error: '' }));
      state.rows.push(...added);
      state.input = '';
      paint();
      read(added);
      return;
    }
    paint();
  }

  // ---- View mode: the email's stories and totals, full screen and read-only -----------------------
  // A modal <dialog> on the page body: Esc closes it and focus returns to the View button. It redraws
  // with paint(), so stories still being read from Jira fill in while it is open. Nothing here edits.

  let viewDialog = null, viewOrigin = null;
  function viewHtml() {
    const context = planContext(), totals = summarize(state.rows, context), ready = readiness(state.rows);
    const done = state.rows.filter(r => r.status === 'ready');
    const count = way => done.filter(r => r.direction === way).length;
    const stories = n => `${n} ${n === 1 ? 'story' : 'stories'}`;
    const signed = n => `${n > 0 ? '+' : n < 0 ? '−' : ''}${hours(Math.abs(n))}`;
    const net = totals.entered - totals.exited, status = approvalStatus(currentDraft());
    const jira = (k, label = k, cls = '') => k ? `<a class="ctv-link ${cls}" href="${JIRA_BASE}/browse/${encodeURIComponent(k)}" target="_blank" rel="noopener" title="Open ${escHtml(k)} in Jira">${escHtml(label)}</a>` : '<span class="ctv-none">—</span>';

    // Capacity: the basket now and after the change against TSR, on one track.
    let meter = '<p class="ctv-kpi-sub">No TSR capacity for this team and basket</p>';
    if (totals.tsr) {
      const top = Math.max(totals.tsr, totals.currentDevTime, totals.after) * 1.08, at = n => `${Math.max(0, Math.min(100, n / top * 100)).toFixed(2)}%`;
      const over = totals.after > totals.tsr;
      meter = `<div class="ctv-meter${over ? ' is-over' : ''}" role="img" aria-label="Basket ${hours(totals.currentDevTime)} now, ${hours(totals.after)} after the change, of ${hours(totals.tsr)} TSR">
          <span class="ctv-meter-fill" style="width:${at(totals.after)}"></span>
          <span class="ctv-meter-before" style="left:${at(totals.currentDevTime)}" title="Now: ${hours(totals.currentDevTime)}"></span>
          <span class="ctv-meter-tsr" style="left:${at(totals.tsr)}" title="TSR: ${hours(totals.tsr)}"></span>
        </div>
        <div class="ctv-meter-legend"><span><i class="is-after"></i>After ${hours(totals.after)}</span><span><i class="is-before"></i>Now ${hours(totals.currentDevTime)}</span><span><i class="is-tsr"></i>TSR ${hours(totals.tsr)}</span></div>`;
    }
    const kpi = (tone, icon, label, value, sub, extra = '') => `<section class="ctv-card ctv-kpi is-${tone}">
        <div class="ctv-kpi-head"><span class="ctv-kpi-icon" aria-hidden="true">${icon}</span><span class="ctv-kpi-label">${label}</span></div>
        <p class="ctv-kpi-value">${value}</p>${sub ? `<p class="ctv-kpi-sub">${sub}</p>` : ''}${extra}</section>`;
    const afterText = differenceText(totals.difference, totals.percent);

    const row = r => {
      if (r.status === 'loading') return `<tr class="is-loading"><td class="ctv-key">${escHtml(r.key)}</td><td colspan="8"><span class="ctv-shimmer"></span>Reading from Jira…</td></tr>`;
      if (r.status === 'error') return `<tr class="is-error"><td class="ctv-key">${escHtml(r.key)}</td><td colspan="8">${escHtml(r.error)}</td></tr>`;
      const [key, summary, devTime, , customer, stage, , teamName, reason] = tableCells(r), srv = srvLabel(r.issue), warnings = rowWarnings(r, context);
      const flag = warnings.length ? `<span class="ctv-warn" title="${escHtml(warnings.join('\n'))}" aria-label="${escHtml(warnings.join(' '))}">${VIEW_ICONS.warn}</span>` : '';
      return `<tr class="${warnings.length ? 'has-warning' : ''}">
          <td class="ctv-key">${jira(key, key, 'is-key')}${flag}</td>
          <td class="ctv-text" dir="${rtl(summary) ? 'rtl' : 'ltr'}">${escHtml(summary)}</td>
          <td><span class="ctv-pill is-${r.direction}">${r.direction === 'in' ? VIEW_ICONS.in : VIEW_ICONS.out}${DIRECTIONS[r.direction]}</span></td>
          <td class="ctv-num">${devTime === '-' ? '<span class="ctv-none">—</span>' : `${escHtml(devTime)}<small>h</small>`}</td>
          <td class="ctv-text" dir="${rtl(srv) ? 'rtl' : 'ltr'}">${jira(r.issue.change, srv)}</td>
          <td dir="auto">${escHtml(customer) || '<span class="ctv-none">—</span>'}</td>
          <td>${stage && stage !== '-' ? `<span class="ctv-chip">${escHtml(stage)}</span>` : '<span class="ctv-none">—</span>'}</td>
          <td class="ctv-team">${escHtml(teamName) || '<span class="ctv-none">—</span>'}</td>
          <td class="ctv-text ctv-reason" dir="rtl">${escHtml(reason) || '<span class="ctv-none">—</span>'}</td>
        </tr>`;
    };
    const table = state.rows.length ? `<div class="ctv-table-scroll"><table class="ctv-table">
        <thead><tr><th scope="col">Issue key</th><th scope="col">Summary</th><th scope="col">ورود/خروج</th><th scope="col" class="ctv-num">Dev time</th><th scope="col">SRV</th><th scope="col">Customer</th><th scope="col">Dev stage</th><th scope="col">Team</th><th scope="col">علت ورود/خروج</th></tr></thead>
        <tbody>${state.rows.map(row).join('')}</tbody>
        <tfoot><tr><th scope="row" colspan="3">Total</th><td class="ctv-num" colspan="1">${hours(totals.entered + totals.exited)}</td><td colspan="5"><span class="ctv-foot is-in">${VIEW_ICONS.in}${hours(totals.entered)} ورود</span><span class="ctv-foot is-out">${VIEW_ICONS.out}${hours(totals.exited)} خروج</span>${totals.missing ? `<span class="ctv-foot is-warn">${totals.missing} without Dev Time</span>` : ''}</td></tr></tfoot>
      </table></div>`
      : '<div class="ctv-empty"><p><strong>No stories yet</strong></p><p>Add issue keys in Add stories; they appear here with their totals.</p></div>';

    return `<header class="ctv-top">
        <div class="ctv-top-inner">
          <div class="ctv-heading">
            <p class="ctv-eyebrow">CTO approval<span aria-hidden="true">·</span>${escHtml(teamText(context.team))}<span aria-hidden="true">·</span>Basket ${escHtml(context.basket)}</p>
            <div class="ctv-title-row"><h2 id="ctv-title" dir="auto">${escHtml(drafts.title || defaultDraftTitle())}</h2><span class="ctv-status is-${status.key}">${status.label}</span></div>
            <p class="ctv-request" dir="rtl" lang="fa">${escHtml(requestText(done.length ? done : state.rows))}</p>
          </div>
          <div class="ctv-actions">
            ${ready.ok ? '' : `<span class="ctv-hint">${escHtml(ready.reason)}</span>`}
            <button type="button" class="ctv-btn is-primary" data-ctv="copy" ${ready.ok ? '' : 'disabled'}>${VIEW_ICONS.copy}<span>Copy for Outlook</span></button>
            <button type="button" class="ctv-btn is-icon" data-ctv="close" aria-label="Close view" title="Close (Esc)">${VIEW_ICONS.close}</button>
          </div>
        </div>
      </header>
      <div class="ctv-wrap">
        <div class="ctv-kpis">
          ${kpi('in', VIEW_ICONS.in, 'Entering · ورود', hours(totals.entered), stories(count('in')))}
          ${kpi('out', VIEW_ICONS.out, 'Leaving · خروج', hours(totals.exited), stories(count('out')))}
          ${kpi('net', VIEW_ICONS.net, 'Net change', signed(net), `Basket ${hours(totals.currentDevTime)} → ${hours(totals.after)}`)}
          ${kpi(totals.difference > 0 ? 'over' : 'cap', VIEW_ICONS.gauge, 'Against TSR capacity', escHtml(afterText), totals.tsr ? `Before the change: ${escHtml(differenceText(totals.beforeDifference, totals.beforePercent))}` : '', meter)}
        </div>
        <section class="ctv-card ctv-stories" aria-labelledby="ctv-stories-title">
          <div class="ctv-card-head"><h3 id="ctv-stories-title">Stories</h3>
            <span class="ctv-count">${stories(state.rows.length)}</span>
            ${count('in') ? `<span class="ctv-pill is-in is-small">${count('in')} ورود</span>` : ''}${count('out') ? `<span class="ctv-pill is-out is-small">${count('out')} خروج</span>` : ''}
          </div>
          ${table}
        </section>
        <p class="ctv-note">Read-only view of the email. Edit stories, directions and reasons on the page; this view follows.</p>
      </div>`;
  }
  function renderView() {
    if (!viewDialog?.open) return;
    const focused = document.activeElement?.dataset?.ctv, scroll = viewDialog.scrollTop;
    viewDialog.innerHTML = viewHtml();   // every value from Jira or the draft is escaped in viewHtml
    viewDialog.scrollTop = scroll;
    if (focused) viewDialog.querySelector(`[data-ctv="${focused}"]`)?.focus();
  }
  function openView(origin) {
    viewOrigin = origin || null;
    if (!viewDialog) {
      viewDialog = document.createElement('dialog');
      viewDialog.className = 'ctv';
      viewDialog.setAttribute('aria-labelledby', 'ctv-title');
      viewDialog.addEventListener('click', e => {
        const act = e.target.closest('[data-ctv]')?.dataset.ctv;
        if (act === 'close') viewDialog.close();
        else if (act === 'copy') copy();
      });
      viewDialog.addEventListener('close', () => {
        document.documentElement.classList.remove('ctv-open');
        (viewOrigin?.isConnected ? viewOrigin : state.host?.querySelector('[data-act="view"]'))?.focus();
      });
      document.body.append(viewDialog);
    }
    viewDialog.innerHTML = viewHtml();   // escaped in viewHtml
    document.documentElement.classList.add('ctv-open');
    viewDialog.showModal();
    viewDialog.scrollTop = 0;
    viewDialog.querySelector('[data-ctv="close"]')?.focus();
  }

  async function copy() {
    const { html, text } = email(state.rows, summarize(state.rows, planContext()));
    const done = 'Email copied. Paste it into Outlook with Ctrl+V.';
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
      say(done);
    } catch {
      // Older browsers: copy a selection of the rendered email instead.
      const holder = document.createElement('div');
      holder.contentEditable = 'true';
      holder.style.cssText = 'position:fixed;left:-9999px;top:0;';
      holder.innerHTML = html;
      document.body.append(holder);
      const range = document.createRange(); range.selectNodeContents(holder);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      const ok = document.execCommand('copy');
      selection.removeAllRanges(); holder.remove();
      say(ok ? done : 'The browser blocked copying. Select the email on the page and press Ctrl+C.');
    }
  }

  function bind(host) {
    host.addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button || !host.contains(button)) return;
      const act = button.dataset.act, key = button.dataset.key;
      if(act==='toggle-drafts') {   // a view choice only: allowed while a draft is busy or read-only
        setDraftsCollapsed(!draftsCollapsed());paint();
        host.querySelector('[data-act="toggle-drafts"]')?.focus();return;
      }
      if(act==='open-draft') {
        if(drafts.busy || button.dataset.id===drafts.id)return;
        const id=button.dataset.id;
        const open=()=>{if(drafts.busy||id===drafts.id)return;const draft=drafts.list.find(d=>d.id===id);
          if(draft){editorGeneration++;adopt(JSON.parse(JSON.stringify(draft)));drafts.fields={};state.input='';state.notes=[];state.warnings=[];paint();}};
        if(drafts.dirty)confirmThen({title:'Discard unsaved draft changes?',body:'Your edits to this draft since it was last saved are lost.',confirmLabel:'Discard changes',cancelLabel:'Keep editing',tone:'danger'},open);else open();
        return;
      }
      if(['save-draft','list-drafts','approve-draft','apply-draft','change-fields'].includes(act))return draftAction(act,key);
      if(act==='new-draft') {
        if(drafts.busy)return;
        const fresh=()=>{if(drafts.busy)return;editorGeneration++;Object.assign(drafts,{id:'',revision:0,status:'draft',title:defaultDraftTitle(),approvalNote:'',changes:{},fields:{},dirty:false,error:'',actions:[]});state.rows=[];state.search='';state.input='';state.notes=[];state.warnings=[];paint();};
        if(drafts.dirty)confirmThen({title:'Discard unsaved draft changes?',body:'Your edits to this draft since it was last saved are lost.',confirmLabel:'Discard changes',cancelLabel:'Keep editing',tone:'danger'},fresh);else fresh();
        return;
      }
      if(act==='view')return openView(button);
      if(!draftEditable())return;
      if (act === 'add') add();
      else if (act === 'remove') {
        const index = state.rows.findIndex(r => r.key === key), row = state.rows[index], draftId = drafts.id, wasDirty = drafts.dirty;
        state.rows = state.rows.filter(r => r.key !== key); dirty();paint();
        if (row) undoToast(`Removed ${key}`, () => {
          if (drafts.id !== draftId || !draftEditable() || state.rows.some(r => r.key === key)) return;
          state.rows.splice(Math.min(index, state.rows.length), 0, row);
          if (wasDirty) dirty(); else { drafts.dirty = false; }
          paint();
        });
      }
      else if (act === 'retry') { const row = state.rows.find(r => r.key === key); if (row) { Object.assign(row, { status: 'loading', error: '' }); paint(); read([row]); } }
      else if (act === 'clear') {
        const clear = () => { state.rows = []; state.notes = []; state.warnings = []; dirty();paint(); };
        if (!window.PIPlannerUX?.toast) { if (confirm('Remove every story from this email?')) clear(); }
        else if (state.rows.length) {
          const saved = { rows: state.rows, notes: state.notes, warnings: state.warnings }, draftId = drafts.id, wasDirty = drafts.dirty, count = state.rows.length;
          clear();
          undoToast(`Removed ${count} stor${count === 1 ? 'y' : 'ies'} from this email`, () => {
            if (drafts.id !== draftId || !draftEditable() || state.rows.length) return;
            Object.assign(state, saved);
            if (wasDirty) dirty(); else { drafts.dirty = false; }
            paint();
          });
        }
      }
      else if (act === 'copy') copy();
      else if (act === 'connect' && typeof jiraLogin === 'function') jiraLogin('CTO Approval');
    });
    host.addEventListener('input', e => {
      if(e.target.matches('[data-draft-search]')) {state.search=e.target.value;updateDraftSidebar();return;}
      if(e.target.matches('[data-draft-title],[data-approval-note],[data-move-target],[data-change-field]')) {
        if(!draftEditable())return;
        if(e.target.hasAttribute('data-draft-title'))drafts.title=e.target.value;
        if(e.target.hasAttribute('data-approval-note'))drafts.approvalNote=e.target.value;
        if(e.target.dataset.moveTarget)drafts.changes[e.target.dataset.moveTarget].target=e.target.value.trim().toUpperCase();
        if(e.target.dataset.changeField&&Object.hasOwn(drafts.changes[e.target.dataset.changeField].fields,e.target.dataset.label))drafts.changes[e.target.dataset.changeField].fields[e.target.dataset.label]=e.target.value;
        dirty();const status=host.querySelector('[data-draft-save-status]');if(status)status.textContent='Unsaved changes';
        const apply=host.querySelector('[data-act="apply-draft"]');if(apply)apply.disabled=true;
        return;
      }
      if (e.target.classList.contains('cta-keys')) { state.input = e.target.value; updateKeyCapture(); return; }
      if (e.target.dataset.field === 'reason') {
        const row = state.rows.find(r => r.key === e.target.dataset.key);
        if (row) { row.reason = e.target.value; dirty();paintStatus(); }
      }
    });
    host.addEventListener('change', e => {
      if(e.target.dataset.moveSource){const action=drafts.changes[e.target.dataset.moveSource];action.keys=e.target.checked?[...new Set([...action.keys,e.target.dataset.moveKey])]:action.keys.filter(k=>k!==e.target.dataset.moveKey);dirty();paint();return;}
      if(e.target.dataset.changeEnable){const action=drafts.changes[e.target.dataset.changeEnable],label=e.target.dataset.label;
        if(e.target.checked){const input=[...host.querySelectorAll('[data-change-field]')].find(el=>el.dataset.changeField===action.source&&el.dataset.label===label);action.fields[label]=input?.value||'';}else delete action.fields[label];dirty();paint();return;}
      if(e.target.matches('select[data-change-field]')){const action=drafts.changes[e.target.dataset.changeField];if(Object.hasOwn(action.fields,e.target.dataset.label))action.fields[e.target.dataset.label]=e.target.value;dirty();paint();return;}
      if (e.target.matches('[data-add-direction]')) { state.direction = e.target.value; return; }
      if (e.target.dataset.field !== 'direction') return;
      const row = state.rows.find(r => r.key === e.target.dataset.key);
      if (row) { row.direction = e.target.value; dirty();paint(); }
    });
    host.addEventListener('keydown', e => { if (!e.isComposing && !e.shiftKey && e.key === 'Enter' && e.target.classList.contains('cta-keys')) { e.preventDefault(); if(draftEditable()&&connected())add(); } });
  }

  function mount(host) {
    if (!host) return;
    if(drafts.scope!==scopeOf()) {
      editorGeneration++;
      state.search='';
       if(drafts.scope)unsavedScopes.set(drafts.scope,{drafts:JSON.parse(JSON.stringify(drafts)),rows:state.rows});
      const kept=unsavedScopes.get(scopeOf());
      Object.assign(drafts,{scope:scopeOf(),list:[],id:'',revision:0,status:'draft',title:defaultDraftTitle(),approvalNote:'',changes:{},fields:{},dirty:false,error:'',actions:[]});state.rows=[];
      state.input='';state.notes=[];state.warnings=[];state.direction='in';
      if(kept){Object.assign(drafts,kept.drafts,{busy:false});state.rows=kept.rows;}
      if(connected())listDrafts().then(paint).catch(e=>{drafts.error=e.message;paint();});
    }
    state.host = host;
    if (!host.dataset.ctaBound) { bind(host); host.dataset.ctaBound = '1'; }
    paint();
  }

  function addIssueFromContext(key, direction, expectedTeam, expectedBasket) {
    if (!state.host || !state.host.isConnected || String(team) !== String(expectedTeam) || String(basket) !== String(expectedBasket) || drafts.scope !== scopeOf()) throw new Error('The active CTO approval scope changed. Try again from the story.');
    if (!connected()) throw new Error('Connect to Jira before adding a story to CTO approval.');
    if (!draftEditable()) throw new Error('This CTO draft cannot be edited. Choose an editable draft first.');
    const normalized = String(key || '').trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(normalized)) throw new Error('This issue key cannot be added.');
    if (state.rows.some(row => row.key === normalized)) {
      state.notes = [`${normalized} is already in this draft; nothing was changed.`];
      paint();
      return false;
    }
    if (!['in', 'out'].includes(direction)) throw new Error('Choose ورود or خروج.');
    state.notes = [];
    const row={ key: normalized, direction, reason: '', status: 'loading', issue: null, error: '' };
    state.rows.push(row);
    dirty(); paint(); read([row]);
    return true;
  }
  window.PIPlannerCtoApproval = { mount, addIssueFromContext, parseKeys, rowWarnings, summarize, differenceText, readiness, email, approvalStatus, requestText };
})();
