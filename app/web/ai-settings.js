/* Settings → Company AI (admins with Manage access). Address, model, API key and what may be sent.
 * The saved key is never sent back to the browser: the page only shows whether one is saved and its last
 * four characters. A typed or imported key goes to the server once, on Save, Test or Load models.
 */
(() => {
  'use strict';
  // In-app confirmation (ux-dialog.js) where it is loaded; the browser's confirm() otherwise (and in Node tests).
  const confirmThen = (o, yes) => window.PIPlannerDialog ? window.PIPlannerDialog.ask(o).then(ok => { if (ok) yes(); }) : (confirm([o.title, o.body, ...(o.items || [])].filter(Boolean).join('\n\n')) ? yes() : undefined);
  let config = null;
  let loadedAt = 0;
  let loading = null; // one request for the planner's renders in quick succession
  let host = null;
  // What the admin typed but has not saved: the planner re-renders Settings now and then, which must not lose it.
  let draft = {};

  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const head = (title, text) => (typeof settingsHead === 'function' ? settingsHead(title, text) : `<h2>${title}</h2><p>${text}</p>`);
  const group = (title, text, body) => (typeof settingsGroup === 'function' ? settingsGroup(title, text, body) : `<section><h3>${title}</h3>${body}</section>`);

  async function call(path, body) {
    const response = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(answer.error || `PI Planner answered with HTTP ${response.status}.`), { code: answer.code });
    return answer;
  }

  function statusLabel() {
    const status = window.PIPlannerAI?.status;
    if (!status) return 'Address, model and API key';
    return status.ready ? `On · ${status.model}` : 'Off';
  }

  async function mount(target) {
    host = target;
    if (window.PIPlannerDemo) {
      host.innerHTML = head('Company AI', 'Connect PI Planner to your company’s own AI.') +
        group('Not in the sandbox', '', '<p class="muted">The company AI can only be set up in the real planner. The sandbox chat uses it only when its provider allows the sandbox.</p>');
      return;
    }
    if (config && Date.now() - loadedAt < 30000) { render(); return; }
    host.innerHTML = head('Company AI', 'Loading…');
    try {
      loading ??= call('/api/ai/config').finally(() => { loading = null; });
      config = await loading;
      loadedAt = Date.now();
      if (host !== target) return;
      render();
    } catch (error) {
      host.innerHTML = head('Company AI', '') + group('Could not load', '', `<p class="ai-result is-error" role="alert">${escape(error.message)}</p>`);
    }
  }

  function keyState() {
    if (config.keySource === 'provider') return `<span class="ai-key-state is-set">Set on the server by provider ${escape(config.providerLabel || config.provider || '')} ${escape(config.keyHint)}</span>`;
    if (config.keySource === 'environment') return `<span class="ai-key-state is-set">Set on the server (PI_PLANNER_AI_API_KEY) ${escape(config.keyHint)}</span>`;
    return config.keySet ? `<span class="ai-key-state is-set">✓ Key saved ${escape(config.keyHint)}</span>` : '<span class="ai-key-state">No key saved</span>';
  }

  function render() {
    const fromEnvironment = config.keySource === 'environment' || config.keySource === 'provider';
    host.innerHTML = `<div class="ai-settings">` + head('Company AI', 'Let people ask your company’s own AI about stories and plans, from the planner and the story page. Questions go from this server to the AI; the API key never reaches anyone’s browser.') +
      `<div class="settings-status${config.ready ? ' is-on' : ''}"><div><strong>${config.ready ? `Ask AI is on · ${escape(config.model)}` : 'Ask AI is off'}</strong><small>${config.ready ? 'Everyone who can view the planner sees ✦ Ask AI.' : 'Nobody sees Ask AI until you turn it on.'}</small></div><div class="settings-status-actions"><label class="settings-check"><input type="checkbox" id="ai-enabled"${config.enabled ? ' checked' : ''}> Offer Ask AI to everyone</label></div></div>` +
      group('Connection', 'Any OpenAI-compatible address: vLLM, Ollama (http://server:11434/v1), LM Studio, LocalAI, llama.cpp, LiteLLM or your AI gateway.', `
        <div class="form-grid">
          <label class="ai-wide">Address<input id="ai-base-url" type="url" inputmode="url" spellcheck="false" autocomplete="off" placeholder="http://ai.company.local:8000/v1" value="${escape(config.baseUrl)}"><small>Usually ends with /v1. PI Planner adds /chat/completions.</small></label>
          <label class="ai-wide">Model<span class="ai-model-row"><input id="ai-model" list="ai-model-list" spellcheck="false" autocomplete="off" placeholder="for example qwen2.5:14b" value="${escape(config.model)}"><button type="button" id="ai-load-models">Load models</button></span><datalist id="ai-model-list"></datalist></label>
        </div>
        <details class="settings-details"><summary>Key header</summary><p>Most AI servers expect <code>Authorization: Bearer &lt;key&gt;</code>. Gateways such as Azure use another header, for example <code>api-key</code>, with the key alone.</p><label class="settings-field">Header name<input id="ai-key-header" spellcheck="false" value="${escape(config.keyHeader)}"></label></details>`) +
      group('API key', 'Kept in a file on the server (ai-api-key.secret next to the database), not in the database or its backups. Leave empty if your AI needs no key.', `
        ${keyState()}
        ${fromEnvironment ? '<p class="muted">Change or remove it where the server is started.</p>' : `
        <div class="ai-key-row">
          <label class="settings-field">New API key<input id="ai-api-key" type="password" autocomplete="new-password" spellcheck="false" placeholder="${config.keySet ? 'Leave empty to keep the saved key' : 'Paste the key'}"></label>
          <button type="button" id="ai-import-key">Import from file…</button>
          <input type="file" id="ai-key-file" accept=".txt,.key,.json,.env,text/plain,application/json" hidden>
          ${config.keySet ? '<button type="button" id="ai-clear-key">Remove saved key</button>' : ''}
        </div>
        <p class="muted">The saved key is only sent to the server it was entered for: changing the address to another server removes it.</p>`}`) +
      group('What may be sent', 'The AI is your company’s own, but issue text is still shared with it. Decide what people may include.', `
        <label class="settings-check"><input type="checkbox" id="ai-share"${config.shareIssueContext ? ' checked' : ''}> Let people include the visible planning page or open story’s details (stories, capacity, fields, description, recent comments)</label>
        <label class="settings-check"><input type="checkbox" id="ai-community"${config.communityContext ? ' checked' : ''}> Let Ask AI use community posts (titles, sections and accepted answers of the matching posts)</label>
        <label class="settings-field ai-wide" style="max-width:none">Instructions for the AI <small>(optional, added to every question)</small><textarea id="ai-instructions" rows="4" maxlength="4000" dir="auto" placeholder="For example: Answer in Persian. Our baskets have 8 two-week sprints.">${escape(config.instructions)}</textarea></label>`) +
      group('Answers', `At most ${config.maxAtOnce} questions are with the AI at once, for the whole server; more are turned away with “try again in a moment”.`, `
        <div class="form-grid">
          <label>Wait for an answer (seconds)<input id="ai-timeout" type="number" min="5" max="300" step="1" value="${config.timeoutSeconds}"></label>
          <label>Longest answer (tokens)<input id="ai-max-tokens" type="number" min="64" max="32768" step="1" value="${config.maxTokens}"></label>
          <label>Creativity (temperature)<input id="ai-temperature" type="number" min="0" max="2" step="0.1" value="${config.temperature}"><small>0 = most predictable</small></label>
          <label>Model thinking<select id="ai-thinking"><option value="server"${!config.thinkingMode || config.thinkingMode==='server'?' selected':''}>Server default</option><option value="qwen-off"${config.thinkingMode==='qwen-off'?' selected':''}>Disable thinking (Qwen / compatible server)</option><option value="reasoning-low"${config.thinkingMode==='reasoning-low'?' selected':''}>Low reasoning effort (supported models)</option></select><small>Choose a mode supported by your model and server.</small></label>
        </div>
        <label class="settings-check"><input type="checkbox" id="ai-planning-tools"${config.planningTools!==false?' checked':''}> Let the AI look up relevant visible planning stories</label>`) +
      `<div class="ai-actions"><button type="button" class="primary" id="ai-save">Save</button><button type="button" id="ai-test">Test connection</button></div>
       <p class="ai-result" id="ai-result" role="status"></p>
       ${config.updatedBy ? `<p class="ai-updated">Last changed by ${escape(config.updatedBy)} · ${escape(new Date(config.updatedAt).toLocaleString())}</p>` : ''}</div>`;
    for (const [id, value] of Object.entries(draft)) {
      const input = host.querySelector('#' + id);
      if (!input) continue;
      if (input.type === 'checkbox') input.checked = value; else input.value = value;
    }
    bind();
  }

  // The settings as sent to the server, from field values and checkbox states (no DOM: testable).
  function formBody(value, checked) {
    const number = id => { const raw = value(id).trim(); return raw === '' ? NaN : Number(raw); };
    const body = {
      enabled: checked('ai-enabled'), baseUrl: value('ai-base-url').trim(), model: value('ai-model').trim(),
      keyHeader: value('ai-key-header').trim() || 'Authorization', shareIssueContext: checked('ai-share'),
      communityContext: checked('ai-community'),
      instructions: value('ai-instructions'), timeoutSeconds: number('ai-timeout'), maxTokens: number('ai-max-tokens'),
      temperature: number('ai-temperature'),
      thinkingMode: value('ai-thinking') || 'server', planningTools: checked('ai-planning-tools'),
    };
    const key = value('ai-api-key').trim();
    if (key) body.apiKey = key;
    return body;
  }

  function form() {
    return formBody(id => host.querySelector('#' + id)?.value ?? '', id => !!host.querySelector('#' + id)?.checked);
  }

  function show(text, kind) {
    const result = host.querySelector('#ai-result');
    result.className = 'ai-result' + (kind ? ' is-' + kind : '');
    result.textContent = text;
  }

  async function busy(button, label, work) {
    const before = button.textContent;
    button.disabled = true; button.textContent = label;
    try { await work(); } finally { if (document.contains(button)) { button.disabled = false; button.textContent = before; } }
  }

  async function save(extra = {}) {
    const answer = await call('/api/ai/config', { ...form(), ...extra });
    config = answer.config;
    loadedAt = Date.now();
    draft = {};
    render();
    show(answer.message, 'ok');
    await window.PIPlannerAI?.refresh();
    const navStatus = document.querySelector('[data-settings-section="ai"] small');
    if (navStatus) navStatus.textContent = statusLabel();
  }

  function bind() {
    for (const input of host.querySelectorAll('.ai-settings input[id]:not([type=file]), .ai-settings textarea[id], .ai-settings select[id]')) {
      input.addEventListener(input.type === 'checkbox' ? 'change' : 'input', () => { draft[input.id] = input.type === 'checkbox' ? input.checked : input.value; });
    }
    host.querySelector('#ai-save').addEventListener('click', event => busy(event.currentTarget, 'Saving…', () => save().catch(error => show(error.message, 'error'))));
    host.querySelector('#ai-test').addEventListener('click', event => busy(event.currentTarget, 'Testing…', async () => {
      show('Asking the company AI to reply…');
      try { show((await call('/api/ai/test', form())).message, 'ok'); } catch (error) { show(error.message, 'error'); }
    }));
    host.querySelector('#ai-load-models').addEventListener('click', event => busy(event.currentTarget, 'Loading…', async () => {
      try {
        const { models } = await call('/api/ai/models', form());
        host.querySelector('#ai-model-list').innerHTML = models.map(m => `<option value="${escape(m)}"></option>`).join('');
        const model = host.querySelector('#ai-model');
        if (!model.value && models.length === 1) model.value = models[0];
        show(`The AI offers ${models.length} model${models.length === 1 ? '' : 's'}: ${models.slice(0, 8).join(', ')}${models.length > 8 ? ', …' : ''}. Pick one in Model.`, 'ok');
        model.focus();
      } catch (error) { show(error.message, 'error'); }
    }));
    host.querySelector('#ai-clear-key')?.addEventListener('click', event => {
      const button = event.currentTarget;
      confirmThen({ title: 'Remove the saved API key?', body: 'Ask AI stops working until a new key is saved, if your AI needs one.', confirmLabel: 'Remove key', tone: 'danger' },
        () => busy(button, 'Removing…', () => save({ clearKey: true }).catch(error => show(error.message, 'error'))));
    });
    const file = host.querySelector('#ai-key-file');
    host.querySelector('#ai-import-key')?.addEventListener('click', () => file.click());
    file?.addEventListener('change', async () => {
      const chosen = file.files?.[0];
      file.value = '';
      if (!chosen) return;
      if (chosen.size > 64 * 1024) { show('That file is too large to be an API key file.', 'error'); return; }
      const key = keyFromFile(await chosen.text());
      if (!key) { show('No API key found in that file. Paste the key instead.', 'error'); return; }
      host.querySelector('#ai-api-key').value = key;
      draft['ai-api-key'] = key;
      show(`Key read from ${chosen.name} (ending ${key.slice(-4)}). Press Save to keep it, or Test connection to try it first.`);
    });
  }

  /** A key file may be the key alone, KEY=value lines (.env) or JSON such as {"api_key": "…"}. */
  function keyFromFile(text) {
    const content = String(text || '').replace(/^﻿/, '').trim();
    if (!content) return '';
    try {
      const found = JSON.parse(content);
      if (typeof found === 'string') return found.trim();
      for (const name of ['api_key', 'apiKey', 'apikey', 'key', 'token', 'OPENAI_API_KEY', 'AI_API_KEY']) {
        if (typeof found?.[name] === 'string' && found[name].trim()) return found[name].trim();
      }
      return '';
    } catch { /* not JSON */ }
    const lines = content.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    const named = lines.map(line => line.match(/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN)[A-Za-z0-9_]*\s*=\s*(.+)$/i)).find(Boolean);
    if (named) return named[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    return lines.length === 1 ? lines[0] : '';
  }

  window.PIPlannerAISettings = { mount, statusLabel, keyFromFile, formBody };
})();
