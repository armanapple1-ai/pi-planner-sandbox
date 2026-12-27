// Community attachments in the page: file chips, an inline viewer per file type, and uploading from the
// share form and comments (drop, browse or paste a screenshot). Text is always escaped before display;
// only images, SVG (as a picture), PDF, video and audio are shown from the server's inline responses.
(function (root) {
  const H = root.CommunityHighlight || (typeof require === 'function' ? require('./community-highlight.js') : null);
  const M = root.CommunityMarkdown || (typeof require === 'function' ? require('./community-markdown.js') : null);
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const MAX_CHARS = 1024 * 1024, MAX_LINES = 2000, MAX_LINE = 5000, MAX_FILE = 10 * 1024 * 1024, JSON_ITEMS = 200;
  const TEXT_VIEWERS = new Set(['code', 'log', 'json', 'xml', 'yaml', 'diff', 'markdown']);
  const LANGS = { sql: 'sql', java: 'java', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript',
    tsx: 'typescript', cs: 'csharp', py: 'python', go: 'go', kt: 'kotlin', kts: 'kotlin', sh: 'bash', bash: 'bash', zsh: 'bash',
    ps1: 'powershell', psm1: 'powershell', yml: 'yaml', yaml: 'yaml', json: 'json', jsonl: 'json', xml: 'xml', xsd: 'xml', wsdl: 'xml',
    config: 'xml', csproj: 'xml', pom: 'xml', bpmn: 'xml', html: 'xml', htm: 'xml', svg: 'xml', css: 'css', scss: 'css',
    properties: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', env: 'ini', toml: 'ini', gradle: 'groovy', groovy: 'groovy', rb: 'ruby',
    php: 'php', rs: 'rust', swift: 'swift', scala: 'scala', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', graphql: 'graphql',
    gql: 'graphql', proto: 'proto', diff: 'diff', patch: 'diff', tf: 'ini' };

  // ---------------------------------------------------------------- pure helpers (tested in Node)
  function limitText(text) {
    let value = String(text || '');
    const truncatedSize = value.length > MAX_CHARS;
    if (truncatedSize) value = value.slice(0, MAX_CHARS);
    let lines = value.split('\n');
    const truncatedLines = lines.length > MAX_LINES;
    if (truncatedLines) lines = lines.slice(0, MAX_LINES);
    lines = lines.map(line => line.length > MAX_LINE ? line.slice(0, MAX_LINE) + '… line truncated' : line);
    return { text: lines.join('\n'), truncatedLines, truncatedSize };
  }

  function size(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
  }

  function badge(file) {
    const match = /\.([A-Za-z0-9]{1,5})$/.exec(file.name || '');
    return match ? match[1].toUpperCase() : String(file.viewer || 'file').toUpperCase();
  }

  const url = (file, download) => `/api/community/files/${encodeURIComponent(file.id)}${download ? '?download=1' : ''}`;

  function chipHtml(file) {
    return `<button type="button" class="cm-file" data-file="${esc(file.id)}" aria-expanded="false"><b>${esc(badge(file))}</b>` +
      `<span dir="auto">${esc(file.name)}</span><small>${size(file.size)}</small></button>`;
  }

  function thumbHtml(file) {
    return `<button type="button" class="cm-file cm-thumb" data-file="${esc(file.id)}" aria-expanded="false" title="${esc(file.name)}">` +
      `<img src="${url(file)}" alt="${esc(file.name)}" loading="lazy"></button>`;
  }

  const programWarning = author => `Program file shared by ${esc(author)}. Only run it if you trust where it came from.`;

  function langFromName(name) {
    const lower = String(name || '').toLowerCase();
    if (/(^|[\\/])dockerfile(\.|$)/.test(lower)) return 'dockerfile';
    const match = /\.([a-z0-9]+)$/.exec(lower);
    return match ? LANGS[match[1]] || '' : '';
  }

  const codeView = lines => `<div class="cm-view-code"><pre><code>${lines.map(l => `<span class="cm-line">${l}</span>`).join('\n')}</code></pre></div>`;

  function code(text, { lang, name } = {}) {
    const language = lang || langFromName(name);
    return codeView(H ? H.highlight(text, language || 'auto') : String(text).split('\n').map(esc));
  }

  function level(line) {
    if (/\b(ERROR|ERR|FATAL|SEVERE|CRITICAL)\b|Traceback \(most recent|\b\w*Exception\b|^\s+at [\w.$<>]+\(/.test(line)) return 'error';
    if (/\b(WARN|WARNING)\b/.test(line)) return 'warn';
    if (/\b(DEBUG|TRACE|VERBOSE)\b/.test(line)) return 'debug';
    if (/\b(INFO|NOTICE)\b/.test(line)) return 'info';
    return '';
  }

  function log(text) {
    const lines = String(text).split('\n').map(line => {
      const kind = level(line);
      return `<span class="cm-line${kind ? ' cm-l-' + kind : ''}">${esc(line)}</span>`;
    });
    return `<div class="cm-view-code cm-view-log"><pre><code>${lines.join('\n')}</code></pre></div>`;
  }

  function jsonValue(value, depth) {
    if (value === null || typeof value === 'boolean') return `<span class="cm-k">${String(value)}</span>`;
    if (typeof value === 'number') return `<span class="cm-n">${value}</span>`;
    if (typeof value === 'string') return `<span class="cm-s">${esc(JSON.stringify(value))}</span>`;
    const isArray = Array.isArray(value);
    const entries = isArray ? value.map((v, i) => [i, v]) : Object.entries(value);
    const label = isArray ? `[ ${entries.length} item${entries.length === 1 ? '' : 's'} ]` : `{ ${entries.length} key${entries.length === 1 ? '' : 's'} }`;
    const shown = entries.slice(0, JSON_ITEMS).map(([key, item]) => `<div class="cm-json-row">` +
      (isArray ? '' : `<span class="cm-a">${esc(JSON.stringify(key))}</span>: `) + jsonValue(item, depth + 1) + '</div>').join('');
    const more = entries.length > JSON_ITEMS ? `<div class="cm-json-more">… ${entries.length - JSON_ITEMS} more</div>` : '';
    return `<details${depth < 2 ? ' open' : ''}><summary>${label}</summary><div class="cm-json-body">${shown}${more}</div></details>`;
  }

  function json(text) {
    try { return `<div class="cm-view-json" dir="ltr">${jsonValue(JSON.parse(text), 0)}</div>`; }
    catch (_) { return code(text, { lang: 'json' }); }
  }

  function prettyXml(text) {
    const tokens = String(text).match(/<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>|<[^>]+>|[^<]+/g) || [];
    const out = [];
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i].trim();
      if (!token) continue;
      const pad = '  '.repeat(Math.max(0, depth));
      if (/^<\//.test(token)) { depth--; out.push('  '.repeat(Math.max(0, depth)) + token); continue; }
      const opening = /^<[^!?/]/.test(token) && !/\/>$/.test(token);
      const text = tokens[i + 1], close = tokens[i + 2];
      if (opening && text && !text.startsWith('<') && close && /^<\//.test(close.trim())) {
        out.push(pad + token + text.trim() + close.trim()); i += 2; continue;
      }
      out.push(pad + token);
      if (opening) depth++;
    }
    return out.join('\n');
  }

  const xml = text => code(prettyXml(text), { lang: 'xml' });

  function diff(text) {
    const lines = String(text).split('\n');
    const sections = [];
    for (const line of lines) {
      if (/^diff --git /.test(line) || (/^--- /.test(line) && !(sections.length && /^diff --git /.test(sections[sections.length - 1][0]) && sections[sections.length - 1].length < 4)))
        sections.push([line]);
      else if (sections.length) sections[sections.length - 1].push(line);
      else sections.push([line]);
    }
    return sections.map(section => {
      const header = section.find(l => /^diff --git /.test(l)) || section.find(l => /^\+\+\+ /.test(l));
      const name = header ? header.replace(/^diff --git a\/\S+ b\//, '').replace(/^\+\+\+ (b\/)?/, '') : '';
      return `<section class="cm-diff-file">${name ? `<h4 dir="ltr">${esc(name)}</h4>` : ''}${codeView(H.highlight(section.join('\n'), 'diff'))}</section>`;
    }).join('');
  }

  const markdown = text => `<div class="cm-md">${M.render(text, { highlight: H && H.highlight, label: H && H.label })}</div>`;

  function decode(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    return new TextDecoder('utf-8').decode(bytes);
  }

  // Server-built previews (tables, documents, slides…): viewer → (data, file) → HTML. Everything is escaped;
  // pictures come only from the data:image addresses the server made from the file itself.
  const picture = src => /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=\s]*$/.test(String(src)) ? `<img class="cm-pv-img" src="${esc(src)}" alt="" loading="lazy">` : '';
  const multiline = text => esc(text).replace(/\n/g, '<br>');
  const note = text => `<p class="cm-view-note">${esc(text)}</p>`;

  function sortRows(rows, column, descending = false) {
    const values = rows.map(r => String(r[column] ?? '').trim()).filter(Boolean);
    const numeric = values.length > 0 && values.every(v => /^-?[\d,]*\.?\d+(e[+-]?\d+)?%?$/i.test(v));
    const key = r => { const v = String(r[column] ?? '').trim(); return numeric ? parseFloat(v.replace(/[,%]/g, '')) || 0 : v.toLowerCase(); };
    return [...rows].sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * (descending ? -1 : 1); });
  }

  function sheetTable(rows) {
    if (!rows.length) return note('This sheet is empty.');
    const width = Math.max(...rows.map(r => r.length));
    const cells = (row, tag) => Array.from({ length: width }, (_, i) => tag === 'th'
      ? `<th data-col="${i}">${esc(row[i] || '')}</th>` : `<td dir="auto">${esc(row[i] || '')}</td>`).join('');
    return `<table><thead><tr>${cells(rows[0], 'th')}</tr></thead><tbody>${rows.slice(1).map(r => `<tr>${cells(r, 'td')}</tr>`).join('')}</tbody></table>`;
  }

  const previews = {
    table: data => `<div class="cm-view-table">` +
      (data.sheets.some(s => s.truncated) ? note('Showing the first 200 rows and 50 columns of each sheet. Download the file to see everything.') : '') +
      (data.sheets.length > 1 ? `<div class="cm-sheets">${data.sheets.map((s, i) =>
        `<button type="button" class="cm-sheet" data-sheet="${i}" aria-pressed="${i === 0}">${esc(s.name)}</button>`).join('')}</div>` : '') +
      data.sheets.map((s, i) => `<div class="cm-sheet-body" data-sheet-body="${i}"${i ? ' hidden' : ''}>${sheetTable(s.rows)}</div>`).join('') + '</div>',
    document: data => '<div class="cm-view-doc">' + note('Layout simplified. Download the file to see the original.') + data.blocks.map(block => {
      if (block.type === 'heading') { const n = Math.min(6, (block.level || 1) + 2); return `<h${n} dir="auto">${esc(block.text)}</h${n}>`; }
      if (block.type === 'paragraph') return `<p dir="auto">${block.runs.map(run => {
        let html = multiline(run.text);
        if (run.italic) html = `<em>${html}</em>`;
        if (run.bold) html = `<strong>${html}</strong>`;
        return html;
      }).join('')}</p>`;
      if (block.type === 'list') return `<ul>${block.items.map(i => `<li dir="auto">${multiline(i)}</li>`).join('')}</ul>`;
      if (block.type === 'table') return sheetTable(block.rows);
      if (block.type === 'image') return picture(block.src);
      return '';
    }).join('') + '</div>',
    slides: data => `<div class="cm-slides">${data.slides.map(slide => `<section class="cm-slide"><div class="cm-slide-head">` +
      `<span class="cm-slide-no">${slide.number}</span><b dir="auto">${esc(slide.title)}</b></div>` +
      (slide.text.length ? `<ul>${slide.text.map(t => `<li dir="auto">${esc(t)}</li>`).join('')}</ul>` : '') +
      slide.images.map(picture).join('') +
      (slide.notes.length ? `<details><summary>Speaker notes</summary>${slide.notes.map(n => `<p dir="auto">${esc(n)}</p>`).join('')}</details>` : '') +
      '</section>').join('')}</div>`,
    notebook: data => `<div class="cm-notebook">${data.cells.map(cell => {
      if (cell.type === 'markdown') return `<div class="cm-nb-md">${markdown(cell.source)}</div>`;
      if (cell.type === 'raw') return `<pre class="cm-nb-out">${esc(cell.source)}</pre>`;
      return `<div class="cm-nb-cell">${code(cell.source, { lang: 'python' })}${cell.outputs.map(out =>
        out.type === 'image' ? picture(out.src)
          : out.type === 'source' ? `<div class="cm-nb-source"><small>${esc(out.mime)} output, shown as text</small><pre>${esc(out.text)}</pre></div>`
            : `<pre class="cm-nb-out">${esc(out.text)}</pre>`).join('')}</div>`;
    }).join('')}</div>`,
    email: data => '<div class="cm-view-mail"><table class="cm-mail-head">' +
      [['From', data.from], ['To', data.to], ['Cc', data.cc], ['Date', data.date], ['Subject', data.subject]].filter(([, v]) => v)
        .map(([k, v]) => `<tr><th>${k}</th><td dir="auto">${esc(v)}</td></tr>`).join('') + '</table>' +
      `<pre class="cm-mail-body" dir="auto">${esc(data.body)}</pre>` +
      (data.attachments.length ? `<p class="cm-view-note">Attachments in the email: ${data.attachments.map(a => `${esc(a.name)} (${size(a.size)})`).join(', ')}</p>` : '') + '</div>',
    archive: data => '<div class="cm-view-archive">' +
      (data.truncated ? note('Showing the first 2,000 entries.') : '') +
      `<ul class="cm-archive">${data.entries.map(e => e.dir ? `<li class="cm-dir">📁 ${esc(e.path)}</li>` :
        `<li><button type="button" class="cm-entry" data-entry="${esc(e.path)}">${esc(e.path)}</button><small>${size(e.size)}${e.modified ? ' · ' + esc(e.modified) : ''}</small></li>`).join('')}</ul>` +
      '<div class="cm-entry-view"></div></div>',
    har: data => '<div class="cm-view-har"><table><thead><tr><th>Method</th><th>Address</th><th>Status</th><th>Time</th><th>Size</th></tr></thead><tbody>' +
      data.entries.map((e, i) => `<tr class="cm-har-row" data-har="${i}"><td>${esc(e.method)}</td><td dir="ltr">${esc(e.url)}</td>` +
        `<td${e.status >= 400 ? ' class="cm-bad-status"' : ''}>${esc(e.status)}</td><td>${esc(e.timeMs)} ms</td><td>${typeof e.size === 'number' && e.size >= 0 ? size(e.size) : '—'}</td></tr>` +
        `<tr class="cm-har-detail" hidden><td colspan="5">${['request', 'response'].map(side => `<h5>${side === 'request' ? 'Request' : 'Response'}</h5>` +
          `<table class="cm-har-headers">${e[side].headers.map(([n, v]) => `<tr><th>${esc(n)}</th><td dir="ltr">${esc(v)}</td></tr>`).join('')}</table>` +
          (e[side].body ? `<pre>${esc(e[side].body)}</pre>` : '')).join('')}</td></tr>`).join('') +
      '</tbody></table></div>',
  };

  // ---------------------------------------------------------------- viewer panel (browser)
  function frame(file, author, body, tools = '') {
    const kind = { code: 'Text', log: 'Log', json: 'JSON', xml: 'XML', yaml: 'YAML', diff: 'Diff', markdown: 'Markdown', image: 'Picture',
      svg: 'SVG picture', pdf: 'PDF', video: 'Video', audio: 'Audio', program: 'Program', download: 'File', table: 'Table',
      document: 'Document', slides: 'Slides', notebook: 'Notebook', email: 'Email', archive: 'Archive', har: 'Network capture' }[file.viewer] || 'File';
    return `<div class="cm-viewer" data-viewer-for="${esc(file.id)}"><div class="cm-viewer-head"><b dir="auto">${esc(file.name)}</b>` +
      `<small>${kind} · ${size(file.size)}</small><span class="cm-grow"></span>${tools}` +
      `<a class="cm-ghost" href="${url(file, true)}" download>⤓ Download</a>` +
      '<button type="button" class="cm-ghost" data-viewer-close aria-label="Close">✕</button></div>' +
      `<div class="cm-viewer-body">${body}</div></div>`;
  }

  const textTools = log => '<input type="search" class="cm-find" placeholder="Find" aria-label="Find in file"><small class="cm-find-count"></small>' +
    (log ? '<button type="button" class="cm-ghost" data-next-error>Next error</button>' : '') +
    '<button type="button" class="cm-ghost" data-wrap aria-pressed="false">Wrap</button>';

  async function fetchText(file) {
    const response = await fetch(url(file, true));
    if (!response.ok) throw new Error(response.status === 404 ? 'This file is not available.' : 'Could not open this file.');
    return decode(await response.arrayBuffer());
  }

  async function mount(slot, file, author) {
    const notice = msg => `<p class="cm-view-note">${esc(msg)}</p>`;
    const downloadOnly = msg => `<div class="cm-view-download">${msg}<br><a class="primary-link" href="${url(file, true)}" download>⤓ Download ${esc(file.name)}</a></div>`;
    const show = (body, tools) => { slot.innerHTML = frame(file, author, body, tools); };
    show('<p class="cm-muted">Opening…</p>');
    try {
      if (TEXT_VIEWERS.has(file.viewer)) {
        const limited = limitText(await fetchText(file));
        const body = { code: () => code(limited.text, { name: file.name }), log: () => log(limited.text), json: () => json(limited.text),
          xml: () => xml(limited.text), yaml: () => code(limited.text, { lang: 'yaml' }), diff: () => diff(limited.text),
          markdown: () => markdown(limited.text) }[file.viewer]();
        const cut = limited.truncatedLines || limited.truncatedSize ? notice('Showing the first part of this file. Download it to see everything.') : '';
        return show(cut + body, textTools(file.viewer === 'log'));
      }
      if (file.viewer === 'image') return show(`<img class="cm-view-image" src="${url(file)}" alt="${esc(file.name)}">`);
      if (file.viewer === 'svg') return show(`<img class="cm-view-image" src="${url(file)}" alt="${esc(file.name)}"><div class="cm-svg-source" hidden></div>`,
        '<button type="button" class="cm-ghost" data-svg-source aria-pressed="false">View source</button>');
      if (file.viewer === 'pdf') return show(`<iframe class="cm-view-pdf" src="${url(file)}" title="${esc(file.name)}"></iframe>` +
        `<p class="cm-view-note"><a href="${url(file)}" target="_blank" rel="noopener">Open the PDF in a new tab</a></p>`);
      if (file.viewer === 'video') return show(`<video class="cm-view-media" controls preload="metadata" src="${url(file)}"></video>`);
      if (file.viewer === 'audio') return show(`<audio class="cm-view-audio" controls preload="metadata" src="${url(file)}"></audio>`);
      if (file.viewer === 'program') return show(downloadOnly(`<p class="cm-warning" role="note">⚠ ${programWarning(author)}</p>`));
      if (previews[file.viewer]) {
        const response = await fetch(url(file).replace(/$/, '/preview'));
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not open this file.');
        if (data.viewer === 'download') return show(downloadOnly(notice(data.notice || 'Preview not available.')));
        return show(previews[data.viewer](data, file));
      }
      return show(downloadOnly(notice('There is no preview for this kind of file.')));
    } catch (error) {
      show(downloadOnly(notice(error.message)));
    }
  }

  function bindViewers(host, filesById, author) {
    if (host.dataset.viewers) return;
    host.dataset.viewers = '1';
    host.addEventListener('click', async event => {
      const chip = event.target.closest('.cm-file');
      const slot = host.querySelector('.cm-viewer-slot');
      if (chip) {
        const open = chip.getAttribute('aria-expanded') === 'true';
        host.querySelectorAll('.cm-file').forEach(c => c.setAttribute('aria-expanded', 'false'));
        if (open) { slot.innerHTML = ''; return; }
        chip.setAttribute('aria-expanded', 'true');
        return mount(slot, filesById[chip.dataset.file], author);
      }
      if (event.target.closest('[data-viewer-close]')) {
        slot.innerHTML = ''; host.querySelectorAll('.cm-file').forEach(c => c.setAttribute('aria-expanded', 'false'));
        return;
      }
      const viewer = event.target.closest('.cm-viewer');
      if (!viewer) return;
      const sheet = event.target.closest('.cm-sheet');
      if (sheet) {
        viewer.querySelectorAll('.cm-sheet').forEach(b => b.setAttribute('aria-pressed', String(b === sheet)));
        viewer.querySelectorAll('[data-sheet-body]').forEach(b => { b.hidden = b.dataset.sheetBody !== sheet.dataset.sheet; });
        return;
      }
      const heading = event.target.closest('.cm-view-table th[data-col]');
      if (heading) {
        const body = heading.closest('table').tBodies[0], column = Number(heading.dataset.col);
        const descending = heading.getAttribute('aria-sort') === 'ascending';
        heading.closest('tr').querySelectorAll('th').forEach(th => th.removeAttribute('aria-sort'));
        heading.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
        const rows = [...body.rows].map(tr => ({ tr, cells: [...tr.cells].map(td => td.textContent) }));
        const order = sortRows(rows.map(r => r.cells), column, descending);
        const used = new Set();
        order.forEach(cells => { const match = rows.find(r => !used.has(r) && r.cells === cells); used.add(match); body.append(match.tr); });
        return;
      }
      const entryButton = event.target.closest('.cm-entry');
      if (entryButton) {
        const box = viewer.querySelector('.cm-entry-view'), file = filesById[viewer.dataset.viewerFor];
        box.innerHTML = '<p class="cm-muted">Opening…</p>';
        try {
          const response = await fetch(`${url(file)}/entry?path=${encodeURIComponent(entryButton.dataset.entry)}`);
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'This file cannot be shown here.');
          box.innerHTML = `<h5 dir="ltr">${esc(entryButton.dataset.entry)}</h5>` + code(limitText(data.text).text, { name: data.name });
        } catch (error) { box.innerHTML = `<p class="cm-view-note">${esc(error.message)}</p>`; }
        return;
      }
      const harRow = event.target.closest('.cm-har-row');
      if (harRow) { const detail = harRow.nextElementSibling; detail.hidden = !detail.hidden; return; }
      const wrap = event.target.closest('[data-wrap]');
      if (wrap) { const on = viewer.classList.toggle('cm-wrap'); wrap.setAttribute('aria-pressed', String(on)); return; }
      if (event.target.closest('[data-next-error]')) return jump(viewer, '.cm-l-error');
      const source = event.target.closest('[data-svg-source]');
      if (source) {
        const box = viewer.querySelector('.cm-svg-source');
        if (!box.innerHTML) box.innerHTML = code(limitText(await fetchText(filesById[viewer.dataset.viewerFor])).text, { lang: 'xml' });
        box.hidden = !box.hidden; source.setAttribute('aria-pressed', String(!box.hidden));
      }
      if (event.target.closest('.cm-view-image')) event.target.classList.toggle('cm-zoom');
    });
    host.addEventListener('input', event => { if (event.target.matches('.cm-find')) find(event.target.closest('.cm-viewer'), event.target.value); });
    host.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target.matches('.cm-find')) { event.preventDefault(); jump(event.target.closest('.cm-viewer'), '.cm-hit'); }
    });
  }

  function find(viewer, query) {
    const q = query.trim().toLowerCase();
    let count = 0;
    viewer.querySelectorAll('.cm-line').forEach(line => {
      const hit = !!q && line.textContent.toLowerCase().includes(q);
      line.classList.toggle('cm-hit', hit); line.classList.remove('cm-current');
      if (hit) count++;
    });
    viewer.querySelector('.cm-find-count').textContent = q ? `${count} line${count === 1 ? '' : 's'}` : '';
    if (count) jump(viewer, '.cm-hit');
  }

  function jump(viewer, selector) {
    const lines = [...viewer.querySelectorAll(selector)];
    if (!lines.length) return;
    const current = viewer.querySelector('.cm-current');
    const next = lines[(lines.indexOf(current) + 1) % lines.length];
    if (current) current.classList.remove('cm-current');
    next.classList.add('cm-current');
    next.scrollIntoView({ block: 'center' });
  }

  function fill(box, files, author) {
    if (!box || !files || !files.length) return;
    const pictures = files.filter(f => f.viewer === 'image'), others = files.filter(f => f.viewer !== 'image');
    box.innerHTML = (pictures.length ? `<div class="cm-thumbs">${pictures.map(thumbHtml).join('')}</div>` : '') +
      (others.length ? `<div class="cm-chips-row">${others.map(chipHtml).join('')}</div>` : '') + '<div class="cm-viewer-slot"></div>';
    bindViewers(box, Object.fromEntries(files.map(f => [f.id, f])), author);
  }

  function mountAll(rootEl, post) {
    fill(rootEl.querySelector('.cm-post > .cm-files'), post.files, post.author.name);
    for (const comment of post.comments) {
      const el = rootEl.querySelector(`#comment-${comment.id} .cm-files`);
      if (el && !el.dataset.viewers) fill(el, comment.files, comment.author.name);
    }
  }

  // ---------------------------------------------------------------- uploading (share form and comments)
  function formFiles(holder, existing = [], options = {}) {
    const limit = options.limit || 10, compact = !!options.compact;
    const items = existing.map(f => ({ ...f, status: 'done' }));
    let queue = Promise.resolve();
    holder.innerHTML = (compact
      ? '<button type="button" class="cm-ghost cm-attach" data-browse title="Attach files or paste a screenshot">📎 Attach</button>'
      : `<div class="cm-drop" data-drop>📎 Drop files here, paste a screenshot, or <button type="button" class="cm-link-btn" data-browse>browse</button>` +
        `<small> · up to ${limit} files, 10 MB each</small></div>`) +
      '<input type="file" multiple hidden><div class="cm-uploads"></div>';
    const input = holder.querySelector('input[type=file]');

    function paint() {
      holder.querySelector('.cm-uploads').innerHTML = items.map((item, i) => `<span class="cm-upload${item.status === 'error' ? ' cm-bad' : ''}">` +
        `<b>${esc(badge(item))}</b><span dir="auto">${esc(item.name)}</span><small>${item.status === 'done' ? size(item.size) :
          item.status === 'uploading' ? 'Uploading…' : esc(item.error)}</small>` +
        `<button type="button" data-remove-file="${i}" aria-label="Remove ${esc(item.name)}">✕</button></span>`).join('');
    }

    async function upload(item, file) {
      try {
        const response = await fetch('/api/community/files', { method: 'POST', body: file,
          headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(item.name) } });
        let data = {};
        try { data = await response.json(); } catch (_) { /* not JSON */ }
        if (!response.ok) throw new Error(response.status === 401 ? 'Sign in again' : data.error || 'Upload failed');
        Object.assign(item, data, { status: 'done' });
      } catch (error) {
        Object.assign(item, { status: 'error', error: error.message });
      }
      paint();
      holder.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function add(fileList) {
      for (const file of fileList) {
        const item = { name: file.name || 'file', size: file.size, viewer: '', status: 'uploading' };
        if (file.size > MAX_FILE) Object.assign(item, { status: 'error', error: 'Larger than 10 MB' });
        else if (!file.size) Object.assign(item, { status: 'error', error: 'Empty file' });
        else if (items.filter(i => i.status !== 'error').length >= limit) Object.assign(item, { status: 'error', error: `Up to ${limit} files` });
        items.push(item);
        if (item.status === 'uploading') queue = queue.then(() => upload(item, file));
      }
      paint();
    }

    const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    function pasted(event) {
      const pictures = [...(event.clipboardData?.items || [])].filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean);
      if (!pictures.length) return;
      event.preventDefault();
      add(pictures.map(f => new File([f], `screenshot-${stamp()}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: f.type })));
    }

    holder.addEventListener('click', event => {
      if (event.target.closest('[data-browse]')) input.click();
      const remove = event.target.closest('[data-remove-file]');
      if (remove) { items.splice(Number(remove.dataset.removeFile), 1); paint(); holder.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    input.addEventListener('change', () => { add(input.files); input.value = ''; });
    const drop = holder.querySelector('[data-drop]') || holder;
    drop.addEventListener('dragover', event => { event.preventDefault(); drop.classList.add('cm-over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('cm-over'));
    drop.addEventListener('drop', event => { event.preventDefault(); drop.classList.remove('cm-over'); add(event.dataTransfer.files); });
    (options.pasteTarget || holder.closest('dialog, form') || holder).addEventListener('paste', pasted);
    paint();
    return {
      ids: () => items.filter(i => i.status === 'done').map(i => i.id),
      busy: () => items.some(i => i.status === 'uploading'),
      reset: () => { items.length = 0; paint(); },
      add,
    };
  }

  const api = { limitText, size, badge, chipHtml, thumbHtml, programWarning, langFromName, code, log, json, xml, prettyXml, diff, markdown, sortRows,
    decode, previews, mount, mountAll, formFiles, url };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CommunityViewers = api;
})(typeof window !== 'undefined' ? window : globalThis);
