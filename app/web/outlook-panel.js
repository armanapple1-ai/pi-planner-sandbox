/* Outlook search on the story page (OutlookSearch: controls and results; emails open in outlook-reader.js). Searches only when
 * the user presses Search; Jira refresh never runs it. Results stay in this page's memory, per set of
 * options, until the tab closes. Nothing is stored. The server talks to desktop Outlook
 * (outlook_search.py). */
class StoryOutlookPanel {
  constructor(root, { onToggle } = {}) {
    this.root = root; this.onToggle = onToggle || (() => {});
    this.open = false; this.issueKey = ''; this.keywords = []; this.relatedKeys = []; this.touched = false;
    this.useKey = true; this.useKeywords = true; this.useRelated = false;
    this.cache = new Map(); this.result = null; this.error = null; this.loading = false; this.controller = null;
    this.shown = 20; this.details = new Map(); this.read = new Set(); this.availability = null; this.word = '';
    this.reader = new OutlookEmailReader({ load: id => this.loadMessage(id), openInOutlook: (id, button) => this.openInOutlook(id, button), tags: StoryOutlookPanel.TAGS });
    this.reader.onRead = id => { this.read.add(id); this.render(); };
    root.addEventListener('click', event => this.click(event));
    root.addEventListener('change', event => this.change(event));
    root.addEventListener('keydown', event => this.keydown(event));
    root.addEventListener('input', event => { if (event.target.name === 'keyword') this.word = event.target.value; });
  }
  isOpen() { return this.open; }

  /** New issue data after a load or refresh. Keeps results; keeps keywords the user edited. */
  setContext({ issueKey, keywords, relatedKeys }) {
    if (issueKey !== this.issueKey) { this.cache.clear(); this.result = null; this.error = null; this.touched = false; this.details.clear(); this.read.clear(); }
    this.issueKey = issueKey; this.relatedKeys = [...relatedKeys];
    if (!this.touched) this.keywords = [...keywords];
    if (this.open) this.render();
  }
  toggle(force) {
    this.open = force ?? !this.open; this.root.hidden = !this.open; this.onToggle(this.open);
    if (this.open) { this.render(); this.checkAvailability(); this.root.querySelector('[data-act="search"]')?.focus(); }
  }

  async post(path, body, signal, timeout) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeout);
    signal?.addEventListener('abort', () => controller.abort(), { once: true });
    try {
      const response = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal });
      let data = {}; try { data = await response.json(); } catch { data = { error: 'The local server returned an unexpected response.' }; }
      if (!response.ok || data.success === false) { const error = new Error(data.error || 'Outlook search failed.'); error.code = data.code; error.unavailable = !!data.outlookUnavailable; throw error; }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') { const e = new Error(signal?.aborted ? 'Search cancelled.' : 'Outlook took too long. Try fewer keywords, or check whether Outlook is showing a dialog.'); e.code = signal?.aborted ? 'CANCELLED' : 'OUTLOOK_TIMEOUT'; e.unavailable = !signal?.aborted; throw e; }
      if (error instanceof TypeError) { const e = new Error('PI Planner’s local server can’t be reached.'); e.unavailable = true; throw e; }
      throw error;
    } finally { clearTimeout(timer); }
  }
  async checkAvailability() {
    if (this.availability) return;
    try { this.availability = await this.post('/api/outlook/status', {}, null, 10000); }
    catch { this.availability = { available: true }; }
    if (this.open) this.render();
  }

  criteria() {
    return { issueKey: this.issueKey, keywords: this.keywords, relatedKeys: this.relatedKeys, useKey: this.useKey, useKeywords: this.useKeywords && this.keywords.length > 0, useRelated: this.useRelated && this.relatedKeys.length > 0 };
  }
  canSearch() { const c = this.criteria(); return c.useKey || c.useKeywords || c.useRelated; }

  async search(force = false) {
    if (!this.canSearch() || this.loading) return;
    const criteria = this.criteria(), id = JSON.stringify(criteria);
    if (!force && this.cache.has(id)) { this.result = this.cache.get(id); this.error = null; this.shown = 20; return this.render(); }
    this.controller = new AbortController(); this.loading = true; this.error = null; this.render();
    try {
      const result = await this.post('/api/outlook/search', criteria, this.controller.signal, 60000);
      result.searchedAt = Date.now(); this.cache.set(id, result); this.result = result; this.shown = 20;
    } catch (error) {
      // Cancelled by the user (or replaced by a newer search): keep whatever was shown before.
      this.error = error.code === 'CANCELLED' || error.code === 'OUTLOOK_CANCELLED' ? null : error;
    } finally { this.loading = false; this.controller = null; this.render(); }
  }
  cancel() { this.controller?.abort(); }

  /** One email for the reader, asked once per page view and kept in memory only. */
  loadMessage(id) {
    if (!this.details.has(id)) this.details.set(id, this.post('/api/outlook/message', { id }, null, 30000).catch(error => { this.details.delete(id); throw error; }));
    return this.details.get(id);
  }
  readResult(index, opener) {
    this.reader.show(this.result.results, index, { issueKey: this.issueKey, terms: [this.issueKey, ...this.keywords, ...this.relatedKeys], opener });
  }
  async openInOutlook(id, button) {
    button.disabled = true;
    try { await this.post('/api/outlook/open', { id }, null, 30000); window.StoryPage?.toast('Opened in Outlook.'); }
    catch (error) { window.StoryPage?.toast(error.message); }
    finally { button.disabled = false; }
  }

  addKeyword(value) {
    const word = String(value || '').trim();
    const hint = this.root.querySelector('.ol-keyword-hint');
    if (!/^[\p{L}\p{N}_.\-]{2,40}$/u.test(word)) { if (hint) hint.textContent = 'One word of 2–40 letters or digits.'; return; }
    if (this.keywords.length >= 8) { if (hint) hint.textContent = 'Up to 8 keywords.'; return; }
    if (!this.keywords.some(k => k.toLowerCase() === word.toLowerCase())) this.keywords.push(word);
    this.touched = true; this.useKeywords = true; this.word = ''; this.render();
    this.root.querySelector('[name="keyword"]')?.focus();
  }

  click(event) {
    const target = event.target.closest('[data-act]'); if (!target) return;
    const act = target.dataset.act;
    if (act === 'close') return this.toggle(false);
    if (act === 'search') return this.search(false);
    if (act === 'refresh') return this.search(true);
    if (act === 'cancel') return this.cancel();
    if (act === 'remove-keyword') { this.keywords = this.keywords.filter(k => k !== target.dataset.keyword); this.touched = true; return this.render(); }
    if (act === 'add-keyword') return this.addKeyword(this.root.querySelector('[name="keyword"]')?.value);
    if (act === 'more') { this.shown += 20; return this.render(); }
    if (act === 'read') return this.readResult(Number(target.dataset.index), target);
  }
  change(event) {
    const name = event.target.name;
    if (name === 'useKey') this.useKey = event.target.checked;
    if (name === 'useKeywords') this.useKeywords = event.target.checked;
    if (name === 'useRelated') this.useRelated = event.target.checked;
    if (['useKey', 'useKeywords', 'useRelated'].includes(name)) this.render();
  }
  keydown(event) {
    if (event.target.name === 'keyword' && event.key === 'Enter') { event.preventDefault(); this.addKeyword(event.target.value); }
  }

  // ---------------------------------------------------------------- views
  static when(value) {
    const d = new Date(value); if (!value || Number.isNaN(d.getTime())) return '';
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit' }).format(d);
  }
  static mark(text, terms) {
    const words = [...new Set(terms.filter(Boolean))].sort((a, b) => b.length - a.length).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!words.length) return esc(text);
    return String(text || '').split(new RegExp(`(${words.join('|')})`, 'gi')).map((part, i) => i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)).join('');
  }
  static TAGS = { issueKey: ['Key in subject', 'strong'], issueKeyBody: ['Key in body', 'strong'], relatedKey: ['Related issue', 'medium'], keywords: ['Keywords in subject', 'medium'], keywordsBody: ['Keywords', 'weak'], keyword: ['1 keyword', 'weak'] };

  controls() {
    const checkbox = (name, checked, label, extra = '') => `<label class="ol-option"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''} ${extra}><span>${label}</span></label>`;
    const chips = this.keywords.map(k => `<span class="ol-chip" dir="auto">${esc(k)}<button type="button" data-act="remove-keyword" data-keyword="${esc(k)}" aria-label="Remove keyword ${esc(k)}">×</button></span>`).join('');
    const related = this.relatedKeys.map(k => `<span class="ol-chip is-key" dir="ltr">${esc(k)}</span>`).join('');
    const unavailable = this.availability && this.availability.available === false;
    return `<div class="ol-controls" role="group" aria-label="Search Outlook using">
      <p class="ol-controls-label">Search Outlook using</p>
      <div class="ol-option-row">${checkbox('useKey', this.useKey, `Issue key <code>${esc(this.issueKey)}</code>`)}</div>
      <div class="ol-option-row">${checkbox('useKeywords', this.useKeywords, 'Summary keywords', this.keywords.length ? '' : 'disabled')}<div class="ol-chips" ${this.useKeywords ? '' : 'data-off'}>${chips || '<span class="ol-muted">No meaningful words found in the summary.</span>'}<span class="ol-add"><input name="keyword" placeholder="Add keyword" aria-label="Add keyword" maxlength="40" dir="auto" value="${esc(this.word)}"><button type="button" data-act="add-keyword" aria-label="Add keyword">＋</button></span><small class="ol-keyword-hint" aria-live="polite"></small></div></div>
      <div class="ol-option-row">${checkbox('useRelated', this.useRelated, `Related issue keys <b>${this.relatedKeys.length}</b>`, this.relatedKeys.length ? '' : 'disabled')}${this.useRelated && related ? `<div class="ol-chips">${related}</div>` : ''}</div>
      <div class="ol-actions">${this.loading
        ? '<span class="ol-searching" role="status"><span class="ol-spinner" aria-hidden="true"></span>Searching your mailbox…</span><button type="button" data-act="cancel">Cancel</button>'
        : `<button type="button" class="primary" data-act="search" data-needs="mail" ${this.canSearch() && !unavailable ? '' : 'disabled'}>Search</button>`}
        ${unavailable ? `<span class="ol-unavailable-inline">${esc(this.availability.reason || 'Outlook search isn’t available on this computer.')}</span>` : ''}</div>
    </div>`;
  }

  results() {
    if (this.loading && !this.result) return '';
    if (this.error) {
      const unavailable = this.error.unavailable;
      return `<div class="ol-state ${unavailable ? 'is-unavailable' : 'is-error'}" role="alert">${unavailable ? '<strong>Outlook is currently unavailable.</strong><span>PI Planner and Jira functionality are unaffected.</span>' : ''}<span>${esc(this.error.message)}</span><button type="button" data-act="refresh">Try again</button></div>`;
    }
    const result = this.result; if (!result) return '';
    const terms = [this.issueKey, ...this.keywords, ...this.relatedKeys];
    const items = result.results.slice(0, this.shown).map((r, index) => {
      const [tag, tone] = StoryOutlookPanel.TAGS[r.matchType] || ['Match', 'weak'];
      return `<li class="ol-result ${this.read.has(r.id) ? 'is-read' : ''}"><button type="button" class="ol-result-head" data-act="read" data-index="${index}" data-id="${esc(r.id)}" aria-haspopup="dialog" title="Read this email">
          <span class="ol-result-icon" aria-hidden="true">✉</span>
          <span class="ol-result-main"><span class="ol-subject" dir="auto">${StoryOutlookPanel.mark(r.subject || '(no subject)', terms)}</span>
          <span class="ol-meta"><span dir="auto">${esc(r.senderName || 'Unknown sender')}</span><span aria-hidden="true">·</span><time datetime="${esc(r.date || '')}">${esc(StoryOutlookPanel.when(r.date))}</time></span>
          ${r.preview ? `<span class="ol-preview" dir="auto">${StoryOutlookPanel.mark(r.preview, terms)}</span>` : ''}</span>
          <span class="ol-tag tone-${tone}" title="Relevance ${r.relevance}">${tag}</span></button></li>`;
    }).join('');
    const notes = [result.partial ? 'Outlook stopped early, so some folders were not searched.' : '', result.total > result.results.length ? `Showing the ${result.results.length} most relevant of ${result.total}.` : ''].filter(Boolean);
    return `<div class="ol-results-head"><h3>Outlook results <b class="sv-count">${result.total}</b></h3><span class="ol-muted">${result.folders} folders · ${(result.elapsedMs / 1000).toFixed(1)} s · ${esc(StoryOutlookPanel.when(new Date(result.searchedAt).toISOString()))}</span><button type="button" data-act="refresh" ${this.loading ? 'disabled' : ''}>↻ Refresh</button></div>
      ${notes.map(n => `<p class="ol-muted">${esc(n)}</p>`).join('')}
      ${items ? `<ol class="ol-results">${items}</ol>` : '<p class="ol-state is-empty">No related Outlook emails found.</p>'}
      ${result.results.length > this.shown ? `<button type="button" class="ol-more" data-act="more">Show more (${result.results.length - this.shown} left)</button>` : ''}`;
  }

  render() {
    if (!this.open) return;
    const focused = document.activeElement && this.root.contains(document.activeElement) ? (document.activeElement.dataset.act ? `[data-act="${document.activeElement.dataset.act}"]${document.activeElement.dataset.id ? `[data-id="${CSS.escape(document.activeElement.dataset.id)}"]` : ''}` : document.activeElement.name ? `[name="${document.activeElement.name}"]` : '') : '';
    this.root.innerHTML = `<div class="ol-head"><h2 class="sv-section-title"><span aria-hidden="true">✉</span> Outlook</h2><button type="button" class="sv-icon-button" data-act="close" aria-label="Close Outlook search">×</button></div>${this.controls()}<div class="ol-results-area" aria-live="polite">${this.results()}</div>`;
    if (focused) this.root.querySelector(focused)?.focus();
  }
}
