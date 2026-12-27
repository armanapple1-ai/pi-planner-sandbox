/* Email reader for Outlook results on the story page (OutlookEmailDetail): reads an email inside Story
 * Planner, laid out like Outlook's reading pane, so it never has to be opened in Outlook.
 *
 * The email's HTML is cleaned (scripts, frames, forms, event handlers and javascript: links removed) and
 * shown in a sandboxed frame that can't run script and has its own origin, under a Content-Security-Policy
 * that allows only embedded images and inline styles. Remote images stay blocked until the user asks, as
 * in Outlook. Attachments are fetched from the server when clicked; only PDFs, pictures and plain text open
 * in a tab, everything else downloads. Nothing is stored.
 */
class OutlookEmailReader {
  static VIEWABLE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp', 'text/plain']);
  static STRIP = 'script,iframe,frame,frameset,object,embed,applet,form,input,button,select,textarea,meta,link,base,noscript,template,portal';
  static URL_ATTRS = ['href', 'src', 'action', 'formaction', 'background', 'poster', 'xlink:href', 'srcset', 'lowsrc', 'dynsrc'];

  /** {html, blocked}: the email as a self-contained, inert document for an <iframe srcdoc>. Search terms are
   *  marked. Pictures on the internet stay out unless allowed; blocked counts the visible ones. */
  static emailDocument(source, { remoteImages = false, terms = [] } = {}) {
    const doc = new DOMParser().parseFromString(String(source || ''), 'text/html');
    doc.querySelectorAll(OutlookEmailReader.STRIP).forEach(node => node.remove());
    const remote = value => /^(https?:)?\/\//i.test(value);
    for (const element of doc.querySelectorAll('*')) {
      for (const attribute of [...element.attributes]) {
        const name = attribute.name.toLowerCase(), value = attribute.value.replace(/[\u0000- ]/g, '');
        if (name.startsWith('on')) element.removeAttribute(attribute.name);
        else if (OutlookEmailReader.URL_ATTRS.includes(name) && /^(javascript|vbscript|data:(?!image\/(png|jpe?g|gif|bmp|webp)[;,]))/i.test(value)) {
          element.removeAttribute(attribute.name);
          // A link that would run code stays readable as plain text.
          if (element.tagName === 'A') element.setAttribute('title', 'Link removed by PI Planner: it would run code.');
        } else if (!remoteImages && element.tagName !== 'IMG' && ['background', 'srcset', 'poster'].includes(name) && remote(value)) element.removeAttribute(attribute.name);
      }
      if (element.tagName === 'A' && element.hasAttribute('href')) { element.setAttribute('target', '_blank'); element.setAttribute('rel', 'noopener noreferrer'); }
    }
    // Pictures that can't be shown never appear as broken-image icons: tracking pixels (3px or less) go,
    // the rest become a quiet placeholder with their caption.
    let blocked = 0;
    for (const image of doc.querySelectorAll('img')) {
      const src = (image.getAttribute('src') || '').trim();
      if (/^data:image\//i.test(src) || (remoteImages && remote(src))) continue;
      const width = parseInt(image.getAttribute('width'), 10), height = parseInt(image.getAttribute('height'), 10);
      if (width <= 3 || height <= 3) { image.remove(); continue; }
      const internet = remote(src);
      if (internet) blocked++;
      const box = doc.createElement('span');
      box.className = 'sp-picture';
      box.textContent = image.getAttribute('alt')?.trim() || (internet ? 'Picture not loaded' : 'Picture unavailable');
      box.title = internet ? 'This picture is on the internet. Use Show pictures to load it.' : 'This picture is not part of the email.';
      if (width > 0) box.style.width = Math.min(width, 640) + 'px';
      if (height > 0) box.style.height = Math.min(height, 400) + 'px';
      image.replaceWith(box);
    }
    OutlookEmailReader.markTerms(doc, terms);
    const head = doc.head;
    const add = (tag, attributes, text) => { const node = doc.createElement(tag); for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v); if (text) node.textContent = text; head.prepend(node); };
    add('style', {}, 'html{color-scheme:light}body{margin:16px 20px;font:14px/1.6 "Segoe UI",Tahoma,Arial,sans-serif;color:#172b4d;overflow-wrap:anywhere;background:#fff}img{max-width:100%;height:auto}table{max-width:100%}mark.sp-term{background:#fff1b8;color:inherit;border-radius:2px}.sp-picture{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;max-width:100%;min-width:72px;min-height:26px;padding:4px 10px;border:1px dashed #c1c7d0;border-radius:4px;background:#f4f5f7;color:#6b778c;font:12px/1.3 "Segoe UI",Tahoma,sans-serif;vertical-align:middle;overflow:hidden;text-align:center}');
    add('base', { target: '_blank' });
    add('meta', { name: 'referrer', content: 'no-referrer' });
    add('meta', { 'http-equiv': 'Content-Security-Policy', content: `default-src 'none'; img-src data:${remoteImages ? ' https: http:' : ''}; style-src 'unsafe-inline'; font-src data:` });
    add('meta', { charset: 'utf-8' });
    return { html: '<!doctype html>' + doc.documentElement.outerHTML, blocked };
  }

  static markTerms(doc, terms) {
    const words = [...new Set(terms.filter(t => t && t.length > 1))].sort((a, b) => b.length - a.length).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!words.length || !doc.body) return;
    const pattern = new RegExp(`(${words.join('|')})`, 'gi'), found = new RegExp(words.join('|'), 'i');
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, { acceptNode: node => /^(STYLE|TITLE)$/.test(node.parentNode?.nodeName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    const nodes = []; while (walker.nextNode()) if (found.test(walker.currentNode.nodeValue)) nodes.push(walker.currentNode);
    for (const node of nodes.slice(0, 500)) {
      const fragment = doc.createDocumentFragment();
      node.nodeValue.split(pattern).forEach((part, i) => {
        if (!part) return;
        if (i % 2) { const mark = doc.createElement('mark'); mark.className = 'sp-term'; mark.textContent = part; fragment.append(mark); }
        else fragment.append(doc.createTextNode(part));
      });
      node.replaceWith(fragment);
    }
  }

  constructor({ load, openInOutlook, tags = {} }) {
    this.load = load; this.openInOutlook = openInOutlook; this.tags = tags;
    this.results = []; this.index = 0; this.terms = []; this.issueKey = ''; this.remote = new Set(); this.generation = 0;
    this.dialog = document.createElement('dialog');
    this.dialog.className = 'ol-reader'; this.dialog.setAttribute('aria-labelledby', 'ol-reader-subject');
    this.dialog.innerHTML = `<div class="ol-reader-shell">
      <div class="ol-reader-bar"><div class="ol-reader-nav"><button type="button" data-reader="prev" aria-label="Previous email" title="Previous email">‹</button><span class="ol-reader-pos" aria-live="polite"></span><button type="button" data-reader="next" aria-label="Next email" title="Next email">›</button></div>
        <span class="ol-reader-gap"></span><button type="button" class="sv-tool" data-reader="outlook" title="Open the original email in desktop Outlook">Open in Outlook</button><button type="button" class="sv-tool" data-reader="close" aria-label="Close email">×</button></div>
      <div class="ol-reader-content"></div></div>`;
    document.body.append(this.dialog);
    this.content = this.dialog.querySelector('.ol-reader-content');
    this.dialog.addEventListener('click', event => {
      if (event.target === this.dialog) return this.close();
      const button = event.target.closest('[data-reader]'); if (!button) return;
      const action = button.dataset.reader;
      if (action === 'close') this.close();
      else if (action === 'prev') this.go(this.index - 1);
      else if (action === 'next') this.go(this.index + 1);
      else if (action === 'outlook') this.openInOutlook(this.current().id, button);
      else if (action === 'images') { this.remote.add(this.current().id); this.render(); }
      else if (action === 'attachment') this.attachment(Number(button.dataset.index), button.dataset.mode);
    });
    this.dialog.addEventListener('keydown', event => {
      if (event.target.closest('input,textarea')) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); this.go(this.index + (event.key === 'ArrowRight' ? 1 : -1)); }
    });
    this.dialog.addEventListener('close', () => this.closed());  // Esc, or any other way the dialog closes
  }
  closed() {
    this.generation++;
    // The result list redraws while reading, so return focus to the row of the email shown last.
    const row = this.current() && document.querySelector(`.ol-result-head[data-id="${CSS.escape(this.current().id)}"]`);
    (row || (this.opener?.isConnected ? this.opener : null))?.focus();
  }

  current() { return this.results[this.index]; }
  show(results, index, { issueKey, terms, opener } = {}) {
    this.results = results; this.issueKey = issueKey || ''; this.terms = terms || []; this.opener = opener;
    if (!this.dialog.open) this.dialog.showModal();
    this.go(index);
  }
  close() { if (this.dialog.open) { this.dialog.close(); this.closed(); } }
  async go(index) {
    if (index < 0 || index >= this.results.length) return;
    this.index = index; this.message = null; this.error = null;
    const generation = ++this.generation, result = this.current();
    this.render();
    this.dialog.querySelector('[data-reader="close"]').focus();
    try { this.message = await this.load(result.id); }
    catch (error) { this.error = error; }
    if (generation === this.generation) { this.render(); this.onRead?.(result.id); }
  }

  static when(value) {
    const d = new Date(value); if (!value || Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
  }
  static size(bytes) { return bytes == null ? '' : bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'; }
  static initials(name) { const parts = String(name || '?').trim().split(/\s+/); return ((parts[0]?.[0] || '?') + (parts.length > 1 ? parts.at(-1)[0] : '')).toUpperCase(); }

  render() {
    const result = this.current(), m = this.message;
    this.dialog.querySelector('.ol-reader-pos').textContent = `${this.index + 1} of ${this.results.length}`;
    this.dialog.querySelector('[data-reader="prev"]').disabled = this.index === 0;
    this.dialog.querySelector('[data-reader="next"]').disabled = this.index === this.results.length - 1;
    const [tag, tone] = this.tags[result.matchType] || ['Match', 'weak'];
    const subject = m?.subject || result.subject || '(no subject)';
    const sender = m?.from || result.senderName || 'Unknown sender';
    const head = `<div class="ol-reader-head">
      <div class="ol-reader-title"><h2 id="ol-reader-subject" dir="auto">${esc(subject)}</h2><span class="ol-tag tone-${tone}" title="Relevance ${result.relevance}">${tag}</span></div>
      <div class="ol-reader-from"><span class="sv-avatar sv-avatar-md" aria-hidden="true">${esc(OutlookEmailReader.initials(sender))}</span>
        <div><strong dir="auto">${esc(sender)}</strong>${m?.fromEmail ? ` <span class="ol-muted">&lt;${esc(m.fromEmail)}&gt;</span>` : ''}
        ${m?.to ? `<div class="ol-reader-line"><span>To</span><span dir="auto">${esc(m.to)}</span></div>` : ''}${m?.cc ? `<div class="ol-reader-line"><span>Cc</span><span dir="auto">${esc(m.cc)}</span></div>` : ''}</div>
        <time datetime="${esc(m?.date || result.date || '')}">${esc(OutlookEmailReader.when(m?.date || result.date))}</time></div>
      ${m ? this.extras(m) : ''}</div>`;
    let body;
    if (this.error) body = `<div class="ol-reader-state" role="alert"><strong>${this.error.unavailable ? 'Outlook is currently unavailable.' : 'This email couldn’t be opened.'}</strong><span>${esc(this.error.message)}</span></div>`;
    else if (!m) body = `<div class="ol-reader-state" aria-busy="true">${'<span class="sv-skeleton sv-line"></span>'.repeat(6)}</div>`;
    else if (m.html) {
      const built = OutlookEmailReader.emailDocument(m.html, { remoteImages: this.remote.has(m.id), terms: this.terms });
      body = `${built.blocked ? `<div class="ol-reader-notice">${built.blocked} picture${built.blocked === 1 ? ' is' : 's are'} on the internet and ${built.blocked === 1 ? 'was' : 'were'} not loaded, to protect your privacy. <button type="button" data-reader="images">Show pictures</button></div>` : ''}<iframe class="ol-reader-frame" title="Email: ${esc(subject)}" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"></iframe>`;
      this.pendingHtml = built.html;
    } else body = `<div class="ol-reader-text" dir="auto">${JiraMarkup.plain(m.body) || '<span class="ol-muted">This email has no text.</span>'}${m.truncated ? '<p class="ol-muted">The email is longer; open it in Outlook to read the rest.</p>' : ''}</div>`;
    this.content.innerHTML = head + `<div class="ol-reader-body">${body}</div>`;
    const frame = this.content.querySelector('.ol-reader-frame');
    if (frame) frame.srcdoc = this.pendingHtml;
  }

  extras(m) {
    const files = m.attachments?.length ? `<div class="ol-reader-files"><span class="ol-reader-label">${m.attachments.length} attachment${m.attachments.length === 1 ? '' : 's'}</span>${m.attachments.map(a => {
      const view = a.viewable && OutlookEmailReader.VIEWABLE.has(a.type);
      return `<span class="ol-file"><button type="button" class="ol-file-open" data-reader="attachment" data-index="${a.index}" data-mode="${view ? 'view' : 'download'}" title="${view ? 'Open' : 'Download'} ${esc(a.name)}"><span aria-hidden="true">📎</span><span dir="auto">${esc(a.name)}</span><small>${OutlookEmailReader.size(a.size)}</small></button>${view ? `<button type="button" class="ol-file-save" data-reader="attachment" data-index="${a.index}" data-mode="download" aria-label="Download ${esc(a.name)}" title="Download">⤓</button>` : ''}</span>`;
    }).join('')}</div>` : '';
    const keys = m.jiraKeys?.length ? `<div class="ol-reader-keys"><span class="ol-reader-label">Jira issues</span>${m.jiraKeys.map(k => `<a class="ol-chip is-key ${k === this.issueKey ? 'is-current' : ''}" href="/story/${encodeURIComponent(k)}" target="_blank" rel="noopener" dir="ltr" title="Open ${esc(k)} in a new tab">${esc(k)}</a>`).join('')}</div>` : '';
    return files + keys;
  }

  async attachment(index, mode) {
    const m = this.message, file = m?.attachments.find(a => a.index === index); if (!file) return;
    // A tab opened during the click keeps the browser's popup blocker happy while the file loads.
    const tab = mode === 'view' ? window.open('', '_blank') : null;
    if (tab) tab.document.title = `Loading ${file.name}…`;
    try {
      const response = await fetch('/api/outlook/attachment', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: m.id, index }) });
      if (!response.ok) { let data = {}; try { data = await response.json(); } catch {} throw new Error(data.error || 'The attachment couldn’t be read from Outlook.'); }
      const bytes = await response.blob();
      const view = mode === 'view' && OutlookEmailReader.VIEWABLE.has(file.type);
      const url = URL.createObjectURL(new Blob([bytes], { type: view ? file.type : 'application/octet-stream' }));
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      if (view && tab) { tab.location.href = url; return; }
      tab?.close();
      const link = document.createElement('a'); link.href = url; link.download = file.name || 'attachment'; document.body.append(link); link.click(); link.remove();
    } catch (error) {
      tab?.close();
      window.StoryPage?.toast(error.message);
    }
  }
}
