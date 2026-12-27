// Safe Markdown for Community posts and comments: paragraphs, **bold**, *italic*, `code`, fenced code
// blocks, lists, quotes, headings, links and Jira/EXP keys. Everything typed is escaped; links allow only
// http(s) and mailto. render(text, {highlight, label}) returns HTML; highlight(code, lang) → HTML lines.
(function (root) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const attr = s => esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
  const LINK = { target: '_blank', rel: 'noopener noreferrer' };
  const safeUrl = url => /^(https?:\/\/|mailto:)[^\s"'<>`]+$/i.test(url);
  const anchor = (href, inner) => `<a href="${attr(href)}" target="${LINK.target}" rel="${LINK.rel}">${inner}</a>`;
  const expNumber = text => 'EXP-' + String(parseInt(text.slice(4), 10)).padStart(4, '0');

  function emphasis(html) {
    return html
      .replace(/\*\*(?=\S)([^]*?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/__(?=\S)([^]*?\S)__/g, '<strong>$1</strong>')
      .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, '$1<em>$2</em>');
  }

  // Inline text: pieces that must not be touched again (code, links, keys) are set aside as numbered
  // slots, the rest is escaped and formatted, then the slots are put back.
  function inline(text) {
    const slots = [];
    const put = html => `\u0000${slots.push(html) - 1}\u0000`;
    let s = String(text).replace(/\u0000/g, '');
    s = s.replace(/(`+)([^`]|[^`][^]*?[^`])\1(?!`)/g, (_, ticks, code) => put(`<code>${esc(code)}</code>`));
    s = s.replace(/\[([^\]\n]{1,300})\]\(((?:[^()\s]|\([^()\s]*\)){1,2000})\)/g, (all, label, url) =>
      put(safeUrl(url) ? anchor(url, emphasis(esc(label))) : emphasis(esc(label))));
    s = s.replace(/\b(https?:\/\/[^\s<>"'`\u0000]+)/g, url => {
      const trail = /[.,;:!?)\]]+$/.exec(url);
      const clean = trail ? url.slice(0, -trail[0].length) : url;
      return put(anchor(clean, esc(clean))) + (trail ? trail[0] : '');
    });
    s = s.replace(/\bEXP-\d{1,9}\b/gi, key => put(`<a class="cm-exp" href="/community/${expNumber(key.toUpperCase())}">${esc(key)}</a>`));
    // Jira issue numbers never start with 0, so error codes such as ORA-00060 stay plain text.
    s = s.replace(/\b[A-Z][A-Z0-9]+-[1-9]\d*\b/g, key => put(`<a class="cm-issue" href="/story/${attr(key)}">${key}</a>`));
    s = emphasis(esc(s));
    return s.replace(/\u0000(\d+)\u0000/g, (_, n) => slots[Number(n)]);
  }

  function codeBlock(lines, lang, opts) {
    const code = lines.join('\n');
    const highlighted = opts.highlight ? opts.highlight(code, lang) : null;
    const html = Array.isArray(highlighted) && highlighted.length === lines.length ? highlighted : lines.map(esc);
    const name = opts.label ? opts.label(lang) : (lang ? lang.toUpperCase() : 'Code');
    return `<figure class="cm-code" data-lang="${attr(lang)}" dir="ltr"><figcaption><span>${esc(name)}</span>` +
      '<button type="button" class="cm-copy">Copy</button></figcaption><pre><code>' +
      html.map(line => `<span class="cm-line">${line}</span>`).join('\n') + '</code></pre></figure>';
  }

  function render(text, opts = {}) {
    const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    const isBlank = line => !line.trim();
    const listItem = line => /^\s{0,3}([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line);
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) { i++; continue; }
      const fence = FENCE.exec(line);
      if (fence) {
        const marker = fence[1], lang = fence[2].toLowerCase(), body = [];
        i++;
        while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) body.push(lines[i++]);
        i++;
        out.push(codeBlock(body, lang, opts));
        continue;
      }
      const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) {
        const level = Math.min(6, heading[1].length + 2);
        out.push(`<h${level} dir="auto">${inline(heading[2])}</h${level}>`); i++; continue;
      }
      if (/^\s{0,3}>/.test(line)) {
        const quoted = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) quoted.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
        out.push(`<blockquote dir="auto">${quoted.map(inline).join('<br>')}</blockquote>`); continue;
      }
      const item = listItem(line);
      if (item) {
        const ordered = /\d/.test(item[1]), items = [];
        while (i < lines.length) {
          const next = listItem(lines[i]);
          if (next && /\d/.test(next[1]) === ordered) { items.push(next[2]); i++; }
          else if (items.length && !isBlank(lines[i]) && /^\s{2,}/.test(lines[i]) && !FENCE.test(lines[i])) { items[items.length - 1] += '\n' + lines[i].trim(); i++; }
          else break;
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push(`<${tag}>${items.map(t => `<li dir="auto">${t.split('\n').map(inline).join('<br>')}</li>`).join('')}</${tag}>`);
        continue;
      }
      const para = [];
      while (i < lines.length && !isBlank(lines[i]) && !FENCE.test(lines[i]) && !/^\s{0,3}(#{1,6}\s|>)/.test(lines[i]) &&
             !(para.length && listItem(lines[i]))) para.push(lines[i++]);
      out.push(`<p dir="auto">${para.map(l => inline(l.trim())).join('<br>')}</p>`);
    }
    return out.join('');
  }

  function languages(text) {
    const found = [];
    let open = false;  // fence lines alternate: an opening fence carries the language, the next one closes
    for (const line of String(text || '').split('\n')) {
      const fence = FENCE.exec(line);
      if (!fence) continue;
      open = !open;
      const lang = (fence[2] || 'code').toLowerCase();
      if (open && !found.includes(lang)) found.push(lang);
    }
    return found;
  }

  function strip(text) {
    let s = String(text || '').replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[^]*?^ {0,3}\1\s*$/gm, ' ');
    s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '');
    s = s.replace(/(\*\*|__|`+|~~)/g, '').replace(/(^|[^\w])[*_](?=\S)(.+?)(?<=\S)[*_](?!\w)/g, '$1$2');
    return s.replace(/\s+/g, ' ').trim();
  }

  const api = { render, inline, strip, languages, escape: esc };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CommunityMarkdown = api;
})(typeof window !== 'undefined' ? window : globalThis);
