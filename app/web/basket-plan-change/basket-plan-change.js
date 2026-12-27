// Framework-independent module. No router, Jira, or existing database mutations.
// The database name keeps the pre-rename "Story Planner" spelling so saved basket changes survive.
export function createBrowserStore(name = 'story-planner-basket-changes-v1') {
  const ready = new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('records');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Close other planner tabs and retry.'));
  });
  async function operation(key, value, write) {
    const db = await ready;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('records', write ? 'readwrite' : 'readonly');
      const store = tx.objectStore('records');
      const request = write ? store.put(value, key) : store.get(key);
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Storage failed'));
    });
  }
  return { get: key => operation(key), put: (key, value) => operation(key, value, true) };
}

export function parseMsg(file, workerURL = new URL('./msg-worker.js', import.meta.url)) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerURL, { type: 'module' });
    const finish = (error, data) => {
      clearTimeout(timer); worker.terminate();
      error ? reject(new Error(error)) : resolve(data);
    };
    const timer = setTimeout(() => finish('Email preview timed out.'), 15000);
    worker.onerror = () => finish('Email parser could not load or failed. Check the module build.');
    worker.onmessage = ({ data }) => finish(data.error, data.email);
    worker.postMessage(file);
  });
}

export async function mountBasketPlanChange(host, {
  stories, basketId = String((typeof window === 'object' && window.PIPlannerConfig?.defaultBasket) || '2603'), store = createBrowserStore(),
  readEmail = parseMsg, onCountChange = () => {}
}) {
  if (host.shadowRoot) throw new Error('Use a fresh host element when mounting.');
  const root = host.attachShadow({ mode: 'open' });
  root.addEventListener('contextmenu', event => window.PIPlannerFieldHistory?.contextMenu(event));
  let rows = [], page = 0, query = '', disposed = false, busy = false;
  const size = 50;
  const key = id => JSON.stringify([String(basketId), String(id)]);
  const node = (tag, text, parent) => {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (parent) parent.append(el);
    return el;
  };
  const css = node('style', `
    :host{display:block;color:var(--bpc-text,#e5eaf5);font:14px system-ui;background:var(--bpc-bg,#111827);padding:24px;border-radius:12px;color-scheme:dark}
    *{box-sizing:border-box}h2{margin-top:0}button,input,textarea,select{font:inherit;color:inherit;background:#1e293b;border:1px solid #475569;border-radius:6px;padding:8px}
    button{cursor:pointer}button:hover{border-color:#60a5fa}button:disabled{opacity:.5;cursor:default}:focus-visible{outline:2px solid #60a5fa;outline-offset:2px}
    input[type=search]{width:min(100%,420px)}input[type=file]{max-width:250px}textarea{width:100%;min-width:180px;min-height:70px;resize:vertical}
    .scroll{overflow:auto;margin:16px 0}table{width:100%;border-collapse:collapse}th,td{text-align:start;padding:12px;border-bottom:1px solid #334155;vertical-align:top}th{background:#1e293b}td:first-child{min-width:170px}td:nth-child(2){width:40%}
    .links{display:grid;gap:6px;margin-bottom:8px}.links button{color:#93c5fd;text-align:start;overflow-wrap:anywhere}footer,nav{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:12px}
    .notice{min-height:22px;color:#cbd5e1}dialog{color:#e5eaf5;background:#111827;border:1px solid #475569;border-radius:12px;width:min(850px,94vw);max-height:85vh;padding:24px}dialog::backdrop{background:#000a}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;line-height:1.6}dt{font-weight:bold;margin-top:10px}dd{margin:4px 0;overflow-wrap:anywhere}
  `, root);
  node('h2', 'Basket Plan Change', root);
  const search = node('input', undefined, root);
  search.type = 'search'; search.placeholder = 'Search story ID or name'; search.setAttribute('aria-label', search.placeholder);
  const notice = node('p', '', root); notice.className = 'notice'; notice.setAttribute('role', 'status');
  const scroll = node('div', undefined, root); scroll.className = 'scroll';
  const table = node('table', undefined, scroll);
  const head = node('tr', undefined, node('thead', undefined, table));
  ['Story ID / Name', 'Description', 'Action / Status', 'Attachments (.msg)'].forEach(t => { node('th', t, head).scope = 'col'; });
  const body = node('tbody', undefined, table);
  const nav = node('nav', undefined, root); nav.setAttribute('aria-label', 'Story pages');
  const previous = node('button', 'Previous', nav), info = node('span', '', nav), next = node('button', 'Next', nav);
  const footer = node('footer', '', root);
  const dialog = node('dialog', undefined, root); dialog.setAttribute('aria-label', 'Outlook email preview');
  const close = node('button', 'Close preview', dialog); close.onclick = () => dialog.close();
  const emailContent = node('div', undefined, dialog);
  const tell = error => { if (!disposed) notice.textContent = error instanceof Error ? error.message : String(error); };
  async function work(fn) {
    if (busy || disposed) return;
    busy = true;
    const controls = [...root.querySelectorAll('button,input,textarea,select')].filter(el => !dialog.contains(el));
    const states = controls.map(el => el.disabled);
    controls.forEach(el => el.disabled = true);
    try { await fn(); } catch (error) { tell(error); }
    finally { busy = false; controls.forEach((el, i) => el.disabled = states[i]); }
  }
  async function preview(file) {
    emailContent.replaceChildren(); node('p', 'Reading email…', emailContent); dialog.showModal();
    try {
      const email = await readEmail(file);
      if (disposed) return;
      emailContent.replaceChildren();
      node('h2', email.subject || '(No subject)', emailContent);
      const dl = node('dl', undefined, emailContent);
      for (const [label, value] of [['From', email.from], ['Date', email.date]]) {
        node('dt', label, dl); node('dd', value || 'Not available', dl);
      }
      // Deliberately render only text: no remote images, links, scripts or email HTML execution.
      let text = email.body;
      if (!text && email.html) {
        const template = document.createElement('template');
        template.innerHTML = email.html; // inert, never attached to the document
        const parsed = template.content;
        parsed.querySelectorAll('script,style,iframe,object,embed').forEach(el => el.remove());
        parsed.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
        parsed.querySelectorAll('p,div,tr').forEach(el => el.append('\n'));
        text = parsed.textContent;
      }
      const pre = node('pre', text || 'No readable text/HTML body. This message may use RTF-only content or encryption.', emailContent); pre.dir = 'auto';
    } catch (error) { emailContent.replaceChildren(); node('p', error.message, emailContent); }
  }
  async function draw() {
    const filtered = rows.filter(s => `${s.id} ${s.name}`.toLowerCase().includes(query));
    page = Math.max(0, Math.min(page, Math.ceil(filtered.length / size) - 1));
    const subset = filtered.slice(page * size, (page + 1) * size);
    const saved = await Promise.all(subset.map(s => store.get(key(s.id))));
    if (disposed) return;
    body.replaceChildren();
    subset.forEach((story, i) => {
      let record = saved[i] || { description: story.description || '', status: '', attachments: [] };
      const tr = node('tr', undefined, body), identity = node('td', undefined, tr);
      node('strong', story.id, identity); node('div', story.name, identity);
      const desc = node('td', undefined, tr), textarea = node('textarea', undefined, desc);
      desc.dataset.historyKey=String(story.id);desc.dataset.historyField='Description';
      textarea.value = record.description; textarea.dir = 'auto'; textarea.setAttribute('aria-label', `Description for ${story.id}`);
      const save = node('button', 'Save description', desc); save.dataset.needs = 'edit';
      save.onclick = () => work(async () => {
        const value = { ...record, description: textarea.value };
        await store.put(key(story.id), value); record = value; tell(`Description saved for ${story.id}.`);
      });
      const select = node('select', undefined, node('td', undefined, tr)); select.setAttribute('aria-label', `Status for ${story.id}`); select.dataset.needs = 'edit';
      select.dataset.historyKey=String(story.id);select.dataset.historyField='Basket Plan Status';
      for (const [v, label] of [['', 'Select…'], ['in', 'ورود'], ['out', 'خروج']]) {
        node('option', label, select).value = v;
      }
      select.value = record.status;
      select.onchange = () => work(async () => {
        const value = { ...record, status: select.value };
        try { await store.put(key(story.id), value); record = value; tell(`Status saved for ${story.id}.`); }
        catch (error) { select.value = record.status; throw error; }
      });
      const attachmentCell = node('td', undefined, tr), links = node('div', undefined, attachmentCell); links.className = 'links';
      const renderLinks = () => {
        links.replaceChildren();
        for (const file of record.attachments) {
          const link = node('button', file.name, links);
          link.onclick = () => work(() => preview(file));
        }
      };
      renderLinks();
      const upload = node('input', undefined, attachmentCell); upload.type = 'file'; upload.accept = '.msg'; upload.setAttribute('aria-label', `Attach Outlook email to ${story.id}`); upload.dataset.needs = 'edit';
      upload.onchange = () => work(async () => {
        const file = upload.files[0];
        try {
          if (!file) return;
          if (!/\.msg$/i.test(file.name) || file.size > 10 * 1024 * 1024) throw new Error('Choose a .msg file up to 10 MB.');
          tell('Validating email…'); await readEmail(file);
          const value = { ...record, attachments: [...record.attachments, file] };
          await store.put(key(story.id), value); record = value; renderLinks(); tell(`Email saved for ${story.id}.`);
        } finally { upload.value = ''; }
      });
    });
    if (!subset.length) node('td', 'No matching stories.', node('tr', undefined, body)).colSpan = 4;
    info.textContent = `${filtered.length} matching · Page ${page + 1} of ${Math.max(1, Math.ceil(filtered.length / size))}`;
    previous.disabled = page === 0; next.disabled = (page + 1) * size >= filtered.length;
    footer.textContent = `BASKET PLANNING · ${basketId} · ${rows.length} stories`;
    onCountChange({ basketId: String(basketId), total: rows.length, filtered: filtered.length });
  }
  // Navigation is serialized so delayed storage reads cannot replace a newer page.
  async function navigate(fn) { if (busy || disposed) return; busy = true; try { fn(); await draw(); } catch(e) { tell(e); } finally { busy = false; if (!disposed && query !== search.value.toLowerCase()) search.oninput(); } }
  previous.onclick = () => navigate(() => page--);
  next.onclick = () => navigate(() => page++);
  search.oninput = () => navigate(() => { query = search.value.toLowerCase(); page = 0; });
  function setRows(input) {
    const seen = new Set();
    const normalized = input.map(s => {
      if (s.id == null || !String(s.id).trim() || seen.has(String(s.id))) throw new Error('Stories require unique stable IDs.');
      seen.add(String(s.id)); return { id: String(s.id), name: String(s.name || ''), description: String(s.description || '') };
    });
    rows = normalized;
  }
  setRows(stories); await draw();
  return {
    async updateStories(nextStories) {
      if (busy) throw new Error('Wait for the current save before refreshing this view.');
      await navigate(() => { setRows(nextStories); });
    },
    destroy() { disposed = true; dialog.close(); root.replaceChildren(); }
  };
}
