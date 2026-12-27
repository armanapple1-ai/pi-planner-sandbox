/* Jira wiki markup → safe HTML for the story page (descriptions, acceptance criteria, comments) and plain
 * text → HTML for Outlook email bodies. Every piece of text is escaped first; only the tags below are
 * produced, links must be http(s) or mailto, and Jira issue keys link to their own story page.
 * Supported: h1.–h6., bq., ----, * # - lists (nested), || tables |, {code} {noformat} {quote} {panel},
 * *bold* _italic_ -strike- +underline+ ??cite?? {{mono}}, [alias|url] [url] [~user], bare URLs, \\ breaks.
 * Colours are dropped and images show as their file name. */
(function (root) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ISSUE = /(^|[^A-Za-z0-9_/\-])([A-Z][A-Z0-9_]+-\d+)(?![\w-])/g;
  const SAFE_URL = /^(https?:\/\/|mailto:)[^\s"'<>]+$/i;
  const storyLink = (key, label = key) => `<a class="jm-issue" href="/story/${encodeURIComponent(key)}" title="Open ${esc(key)} in PI Planner" dir="ltr">${esc(label)}</a>`;
  const urlLink = (url, label = url) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" dir="auto">${esc(label)}</a>`;

  // Bare URLs and issue keys in already-held text; shared by markup and plain email text.
  function linkify(text, hold) {
    return text
      .replace(/\bhttps?:\/\/[^\s<>"'\[\]|]+/g, url => {
        const trail = /[.,;:!?)]+$/.exec(url)?.[0] || '';
        const clean = url.slice(0, url.length - trail.length);
        return SAFE_URL.test(clean) ? hold(urlLink(clean)) + trail : url;
      });
  }
  function keys(html, hold) { return html.replace(ISSUE, (_, before, key) => before + hold(storyLink(key))); }

  function inline(raw) {
    const slots = [];
    const hold = html => `\u0000${slots.push(html) - 1}\u0000`;
    let text = String(raw ?? '').replace(/[\u0000\u0001]/g, '');
    text = text.replace(/\{\{([\s\S]*?)\}\}/g, (_, code) => hold(`<code>${esc(code)}</code>`));
    text = text.replace(/\[([^\[\]\n]+?)\]/g, (whole, inside) => {
      const parts = inside.split('|').map(x => x.trim());
      const [first, second] = parts;
      if (parts.length === 1) {
        if (first.startsWith('~')) return hold(`<span class="jm-mention">@${esc(first.slice(1))}</span>`);
        if (SAFE_URL.test(first)) return hold(urlLink(first));
        if (/^[A-Z][A-Z0-9_]+-\d+$/.test(first)) return hold(storyLink(first));
        return whole;
      }
      if (SAFE_URL.test(second)) return hold(urlLink(second, first || second));
      if (/^[A-Z][A-Z0-9_]+-\d+$/.test(second)) return hold(storyLink(second, first || second));
      return first;
    });
    text = linkify(text, hold);
    text = text.replace(/!([^!\s|][^!\n|]*?)(?:\|[^!\n]*)?!/g, (whole, name) => /\.\w{2,5}$/.test(name) ? hold(`<span class="jm-image">[${esc(name)}]</span>`) : whole);
    let html = esc(text).replace(/\{color(?::[^}]*)?\}/g, '');
    html = keys(html, hold);
    html = html
      .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1<strong>$2</strong>')
      .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?![\w])/g, '$1<em>$2</em>')
      .replace(/(^|\s)-(?=\S)([^\-\n]*?\S)-(?=$|[\s.,;:!?])/g, '$1<del>$2</del>')
      .replace(/(^|[^\w+])\+(?=\S)([^+\n]*?\S)\+(?![\w+])/g, '$1<u>$2</u>')
      .replace(/\?\?(?=\S)([^?\n]*?\S)\?\?/g, '<cite>$1</cite>')
      .replace(/\\\\/g, '<br>');
    // Slots can hold slots (a link inside a code span never does, but a key inside an alias may).
    for (let i = 0; i < 3 && /\u0000\d+\u0000/.test(html); i++) html = html.replace(/\u0000(\d+)\u0000/g, (_, n) => slots[n] ?? '');
    return html;
  }

  function cells(line) {
    // Split | cells, keeping pipes inside [alias|url] links.
    const out = []; let cell = '', depth = 0;
    for (const ch of line) {
      if (ch === '[') depth++;
      if (ch === ']') depth = Math.max(0, depth - 1);
      if (ch === '|' && depth === 0) { out.push(cell); cell = ''; } else cell += ch;
    }
    out.push(cell);
    return out;
  }
  function table(rows) {
    const body = rows.map(line => {
      const header = line.trimStart().startsWith('||');
      const parts = cells(line.trim().replace(/^\|\|?/, '').replace(/\|\|?$/, '')).filter((_, i, all) => !(header && all[i] === '' && i % 2 === 1));
      const tag = header ? 'th' : 'td';
      return `<tr>${parts.map(p => `<${tag} dir="auto">${inline(p.trim())}</${tag}>`).join('')}</tr>`;
    }).join('');
    return `<div class="jm-table"><table>${body}</table></div>`;
  }

  function render(raw) {
    const blocks = [];
    const hold = html => `\n\u0001${blocks.push(html) - 1}\u0001\n`;
    let text = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000\u0001]/g, '');
    text = text.replace(/\{(code|noformat)(?::[^}\n]*)?\}([\s\S]*?)\{\1\}/g, (_, kind, body) =>
      hold(`<pre class="jm-code" dir="ltr"><code>${esc(body.replace(/^\n+|\n+$/g, ''))}</code></pre>`));
    text = text.replace(/\{quote\}([\s\S]*?)\{quote\}/g, (_, body) => hold(`<blockquote>${render(body)}</blockquote>`));
    text = text.replace(/\{panel(?::[^}\n]*)?\}([\s\S]*?)\{panel\}/g, (_, body) => hold(`<div class="jm-panel">${render(body)}</div>`));
    const out = []; let paragraph = [], list = [], rows = [];
    const flushParagraph = () => { if (paragraph.length) out.push(`<p dir="auto">${paragraph.map(inline).join('<br>')}</p>`); paragraph = []; };
    const flushRows = () => { if (rows.length) out.push(table(rows)); rows = []; };
    const flushList = () => {
      if (!list.length) return;
      let html = '', open = [];
      for (const { marker, content } of list) {
        const depth = marker.length, kinds = [...marker].map(m => m === '#' ? 'ol' : 'ul');
        while (open.length > depth || (open.length && open[open.length - 1] !== kinds[open.length - 1])) html += `</li></${open.pop()}>`;
        if (open.length === depth) html += '</li>';
        while (open.length < depth) { const kind = kinds[open.length]; html += `<${kind}>`; open.push(kind); }
        html += `<li dir="auto">${inline(content)}`;
      }
      while (open.length) html += `</li></${open.pop()}>`;
      out.push(html); list = [];
    };
    const flush = () => { flushParagraph(); flushList(); flushRows(); };
    for (const line of text.split('\n')) {
      const block = /^\u0001(\d+)\u0001$/.exec(line.trim());
      const heading = /^\s*h([1-6])\.\s+(.*)$/.exec(line);
      const item = /^\s*([*#-]+)\s+(.*)$/.exec(line);
      if (block) { flush(); out.push(blocks[block[1]]); }
      else if (!line.trim()) flush();
      else if (heading) { flush(); out.push(`<h${Number(heading[1]) <= 2 ? 4 : 5} class="jm-heading" dir="auto">${inline(heading[2])}</h${Number(heading[1]) <= 2 ? 4 : 5}>`); }
      else if (/^\s*-{4,}\s*$/.test(line)) { flush(); out.push('<hr>'); }
      else if (/^\s*bq\.\s+/.test(line)) { flush(); out.push(`<blockquote><p dir="auto">${inline(line.replace(/^\s*bq\.\s+/, ''))}</p></blockquote>`); }
      else if (/^\s*\|/.test(line)) { flushParagraph(); flushList(); rows.push(line); }
      else if (item && !/^\s*-{2,}\s/.test(line) || item && /^\s*[*#]/.test(line)) { flushParagraph(); flushRows(); list.push({ marker: item[1], content: item[2] }); }
      else { flushList(); flushRows(); paragraph.push(line); }
    }
    flush();
    return out.join('');
  }

  // Plain text (an email body): escaped, URLs and issue keys linked, line breaks kept.
  function plain(raw) {
    const slots = [];
    const hold = html => `\u0000${slots.push(html) - 1}\u0000`;
    let html = esc(linkify(String(raw ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, ''), hold));
    html = keys(html, hold).replace(/\n/g, '<br>');
    return html.replace(/\u0000(\d+)\u0000/g, (_, n) => slots[n] ?? '');
  }

  const api = { render, inline, plain };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.JiraMarkup = api;
})(typeof window !== 'undefined' ? window : globalThis);
