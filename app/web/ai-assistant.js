/* Ask AI: questions to the company's own AI, from the planner and the story page.
 *
 * The server (ai_assistant.py) holds the address, model and API key, and relays each question; this page
 * never sees the key. GET /api/ai/status says whether Ask AI is offered. Conversations live only in this
 * tab: nothing is saved, and closing or reloading the page forgets them.
 *
 *   PIPlannerAI.ready            the company AI is on and set up
 *   PIPlannerAI.open({context, suggestions, opener})
 *       context: {issueKey, text} details the person may choose to include (when the admin allows it)
 *   PIPlannerAI.contextText([[label, value], …])  "Label: value" lines, empty values left out, trimmed
 *   PIPlannerAI.refresh()        read the status again (after an admin changes the settings)
 *   window event 'piplanner:ai'  the status changed
 */
(() => {
  'use strict';
  const CONTEXT_LIMIT = 19000;
  const MESSAGE_LIMIT = 8000;
  const KEEP_MESSAGES = 20;
  let status = null;
  let drawer = null;
  let opener = null;
  let context = null;
  let contextProvider = null;
  let includeContext = true;
  let suggestions = [];
  let messages = []; // {role, content, error?, model?}
  let pending = null; // AbortController of the question being answered

  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function answerMarkup(message, index) {
    const evidence=(message.evidence||[]).filter(e=>/^EV-[A-Z]+-\d+$/.test(e.id));
    const ids=new Set(evidence.map(e=>e.id));
    const text=escape(message.content).replace(/\[(EV-[A-Z]+-\d+)\]/g,(match,id)=>ids.has(id)
      ? `<a class="ai-evidence-link" href="#ai-evidence-${index}-${id}">${match}</a>` : match);
    const sources=evidence.length?`<details class="ai-evidence"><summary>${evidence.length} calculated evidence reference${evidence.length===1?'':'s'}</summary>${evidence.map(e=>
      `<div id="ai-evidence-${index}-${e.id}" class="ai-evidence-fact"><strong>[${e.id}]</strong><p dir="auto">${escape(e.fact)}</p>${e.scope?`<p class="muted">${escape(e.scope)}</p>`:''}<p>${(e.keys||[]).filter(k=>/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(k)).map(k=>`<a href="/story/${encodeURIComponent(k)}" target="_blank" rel="noopener noreferrer">${escape(k)}</a>`).join(' · ')}${e.omittedKeys?` · ${escape(e.omittedKeys)} more contributing keys`:''}</p></div>`).join('')}</details>`:'';
    const warning=(message.evidenceCoverage==='uncited'?'<p class="ai-evidence-warning">No calculated evidence was cited. Verify numerical and risk claims against the plan.</p>':'')+
      (message.evidenceCoverage==='partial'?'<p class="ai-evidence-warning">Some evidence citations were not found. Verify those claims against the plan.</p>':'')+
      (message.retrieval?.limited?'<p class="ai-evidence-warning">Limited retrieval: this answer may omit relevant records. Check the evidence scope.</p>':'');
    return `<div class="ai-text" dir="auto">${text}</div>${sources}${warning}`;
  }

  async function refresh() {
    if(window.PIPlannerTemporary){status={enabled:false,ready:false};announce();return status;}
    // In the sandbox, demo.js forwards this to /api/sandbox/ai/status: ready only when the server's provider allows the sandbox.
    try {
      const response = await fetch('/api/ai/status');
      status = response.ok ? await response.json() : null;
      if (window.PIPlannerDemo) status = { ...(status || { enabled: false, ready: false }), sandbox: true };
    } catch {
      status = null;
    }
    announce();
    return status;
  }

  function announce() {
    for (const button of document.querySelectorAll('[data-ai-open]')) button.hidden = !!window.PIPlannerTemporary || (!status?.ready && !button.hasAttribute?.('data-ai-always'));
    if (drawer && !status?.ready && !drawer.hidden) render();
    window.dispatchEvent(new CustomEvent('piplanner:ai', { detail: status }));
  }

  function contextText(pairs) {
    const lines = [];
    for (const [label, value] of pairs) {
      const text = Array.isArray(value) ? value.filter(Boolean).join(', ') : String(value ?? '').trim();
      if (!text) continue;
      lines.push(text.includes('\n') ? `${label}:\n${text}` : `${label}: ${text}`);
    }
    const text = lines.join('\n');
    return text.length > CONTEXT_LIMIT ? text.slice(0, CONTEXT_LIMIT - 40) + '\n[… shortened for the AI]' : text;
  }

  // ------------------------------------------------------------------ the drawer
  function build() {
    drawer = document.createElement('aside');
    drawer.className = 'ai-drawer';
    drawer.id = 'ai-drawer';
    drawer.hidden = true;
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-labelledby', 'ai-drawer-title');
    drawer.innerHTML = `
      <div class="ai-head">
        <div class="ai-title"><h2 id="ai-drawer-title"><span class="ai-spark" aria-hidden="true">✦</span> Ask the company AI</h2><small class="ai-model"></small></div>
        <button type="button" class="ai-icon-button ai-new" title="Start a new conversation">New</button>
        <button type="button" class="ai-icon-button ai-close" aria-label="Close Ask AI" title="Close (Esc)">×</button>
      </div>
      <label class="ai-context" hidden><input type="checkbox" class="ai-context-toggle"><span></span></label>
      <details class="ai-context-preview" hidden><summary>Planning context · refreshed with each question</summary><pre dir="auto"></pre></details>
      <div class="ai-log" role="log" aria-live="polite" aria-relevant="additions"></div>
      <form class="ai-form">
        <label class="ai-visually-hidden" for="ai-question">Your question</label>
        <textarea id="ai-question" rows="3" maxlength="${MESSAGE_LIMIT}" dir="auto" placeholder="Ask about this story, the plan, or anything else…"></textarea>
        <div class="ai-form-row">
          <small class="ai-note">Answers come from your company’s AI and can be wrong. Nothing is saved.</small>
          <button type="button" class="ai-stop" hidden>Stop</button>
          <button type="submit" class="primary ai-send">Send</button>
        </div>
      </form>`;
    document.body.appendChild(drawer);
    drawer.querySelector('.ai-close').addEventListener('click', close);
    drawer.querySelector('.ai-new').addEventListener('click', () => { stop(); messages = []; render(); focusQuestion(); });
    drawer.querySelector('.ai-stop').addEventListener('click', stop);
    drawer.querySelector('.ai-context-toggle').addEventListener('change', event => { includeContext = event.target.checked; });
    drawer.querySelector('.ai-form').addEventListener('submit', event => { event.preventDefault(); ask(); });
    const question = drawer.querySelector('textarea');
    question.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); ask(); }
    });
    drawer.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });
    drawer.addEventListener('click', event => {
      if(event.target.closest('.ai-evidence-link')) {
        const details=event.target.closest('.ai-message')?.querySelector('.ai-evidence');
        if(details)details.open=true;
      }
      const suggestion = event.target.closest('[data-ai-suggestion]');
      if (suggestion) { ask(suggestion.dataset.aiSuggestion); return; }
      const copy = event.target.closest('[data-ai-copy]');
      if (copy) copyAnswer(copy, Number(copy.dataset.aiCopy));
      if (event.target.closest('[data-ai-retry]')) retry();
      if (event.target.closest('[data-ai-refresh]')) refresh().then(render);
    });
  }

  function open(options = {}) {
    if(window.PIPlannerTemporary)return;
    if (!drawer) build();
    const nextContext = options.context?.text ? options.context : null;
    // Another issue starts another conversation, so answers about one issue never mix with the next.
    if ((nextContext?.scopeKey || nextContext?.issueKey || '') !== (context?.scopeKey || context?.issueKey || '')) { stop(); messages = []; }
    context = nextContext;
    contextProvider = typeof options.contextProvider === 'function' ? options.contextProvider : null;
    includeContext = true;
    suggestions = Array.isArray(options.suggestions) ? options.suggestions : [];
    opener = options.opener || document.activeElement;
    drawer.hidden = false;
    document.body.classList.add('ai-drawer-open');
    document.body.classList.toggle('ai-planning-docked', !!options.docked);
    drawer.classList.toggle('is-planning', !!options.docked);
    options.opener?.setAttribute('aria-expanded', 'true');
    render();
    focusQuestion();
  }

  function close() {
    if (!drawer || drawer.hidden) return;
    drawer.hidden = true;
    document.body.classList.remove('ai-drawer-open');
    document.body.classList.remove('ai-planning-docked');
    opener?.setAttribute('aria-expanded', 'false');
    if (opener && document.contains(opener)) opener.focus();
  }

  function focusQuestion() { drawer?.querySelector('textarea')?.focus(); }

  function render() {
    if (!drawer) return;
    const shareable = !!(context && status?.shareIssueContext);
    drawer.querySelector('.ai-model').textContent = status?.ready ? status.model : '';
    const contextLabel = drawer.querySelector('.ai-context');
    contextLabel.hidden = !shareable;
    contextLabel.querySelector('input').checked = includeContext;
    contextLabel.querySelector('span').innerHTML = `Include <b>${escape(context?.label || context?.issueKey || 'this page')}</b> details in my questions`;
    contextLabel.title = shareable ? 'Sends the included page details to the connected company AI with your question' : '';
    const preview = drawer.querySelector('.ai-context-preview');
    preview.hidden = !shareable || !contextProvider;
    preview.querySelector('pre').textContent = shareable ? context.text + (context.snapshot ? `\n\n${context.snapshot.stories.length} visible story records available for read-only lookups.` : '') : '';
    const log = drawer.querySelector('.ai-log');
    let html = '';
    if (!status?.ready) {
      const explanation = status?.sandbox ? 'Ask AI is not set up for the sandbox on this server. Use the live planning page, or ask an admin to allow the sandbox for the AI provider.'
        : !status ? 'Could not check the AI connection. Check that PI Planner is running, then retry.'
        : 'Connect and enable your company AI in Settings → Company AI to chat about this plan. Ask an admin if you cannot change those settings.';
      html = `<div class="ai-welcome"><p class="ai-empty">${explanation}</p>${!status?.sandbox ? '<button type="button" data-ai-refresh>Check connection again</button>' : ''}${!status?.sandbox && window.PIPlannerAccess?.can('manage_access') ? '<a href="/planner.html?view=Settings&section=ai">Open Company AI settings</a>' : ''}</div>`;
    } else if (!messages.length) {
      html = `<div class="ai-welcome"><p>Ask a question${shareable ? ` about <b>${escape(context.label || context.issueKey || 'this page')}</b> or anything else` : ''}.</p>${suggestions.length ? `<div class="ai-suggestions">${suggestions.map(s => `<button type="button" data-ai-suggestion="${escape(s)}">${escape(s)}</button>`).join('')}</div>` : ''}</div>`;
    }
    html += messages.map((m, i) => m.error
      ? `<div class="ai-message is-error" role="alert"><p>${escape(m.content)}</p><button type="button" data-ai-retry>Try again</button></div>`
      : `<div class="ai-message is-${m.role}">${m.role==='assistant'?answerMarkup(m,i):`<div class="ai-text" dir="auto">${escape(m.content)}</div>`}${m.role === 'assistant' ? `<div class="ai-message-meta">${m.contextUsed ? `<span>Used ${escape(m.issueKey || 'issue')} details</span>` : ''}<button type="button" data-ai-copy="${i}">Copy</button></div>` : ''}</div>`).join('');
    if (pending) html += '<div class="ai-message is-assistant is-pending" aria-label="The company AI is answering"><span class="ai-dots" aria-hidden="true"><i></i><i></i><i></i></span> Thinking…</div>';
    log.innerHTML = html;
    log.scrollTop = log.scrollHeight;
    const busy = !!pending;
    drawer.querySelector('.ai-send').disabled = busy || !status?.ready;
    drawer.querySelector('.ai-stop').hidden = !busy;
    drawer.querySelector('textarea').disabled = !status?.ready;
  }

  async function ask(text) {
    if (pending || !status?.ready) return;
    const question = drawer.querySelector('textarea');
    const content = String(text ?? question.value).trim();
    if (!content) { focusQuestion(); return; }
    messages = messages.filter(m => !m.error);
    messages.push({ role: 'user', content: content.slice(0, MESSAGE_LIMIT) });
    if (text === undefined) question.value = '';
    await send();
  }

  function retry() {
    if (pending) return;
    messages = messages.filter(m => !m.error);
    if (messages.at(-1)?.role === 'user') send();
  }

  async function send() {
    if (contextProvider) {
      const nextContext = contextProvider();
      // A new team/basket gets a clean conversation before the newest question.
      if ((nextContext?.scopeKey || '') !== (context?.scopeKey || '')) messages = messages.slice(-1);
      context = nextContext;
    }
    const controller = new AbortController();
    pending = controller;
    render();
    const conversation = messages.slice(-KEEP_MESSAGES).map(({ role, content }) => ({ role, content }));
    while (conversation.length && conversation[0].role !== 'user') conversation.shift();
    const sharing = includeContext && context && status?.shareIssueContext;
    const body = { messages: conversation, ...(sharing ? { context: { issueKey: context.issueKey || '', text: context.text,
      ...(context.snapshot ? { snapshot: context.snapshot } : {}) } } : {}) };
    try {
      const response = await fetch('/api/ai/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal });
      const answer = await response.json().catch(() => ({}));
      if (pending !== controller) return;
      if (!response.ok) {
        messages.push({ role: 'assistant', error: true, content: answer.error || `The company AI could not answer (HTTP ${response.status}).` });
        if (answer.code === 'AI_NOT_CONFIGURED') refresh();
      } else {
        messages.push({ role: 'assistant', content: answer.reply, model: answer.model, contextUsed: answer.contextUsed, issueKey: context?.label || context?.issueKey || 'page', evidence:answer.evidence||[], evidenceCoverage:answer.evidenceCoverage, retrieval:answer.retrieval });
      }
    } catch (error) {
      if (pending !== controller) return;
      messages.push({ role: 'assistant', error: true, content: error.name === 'AbortError' ? 'Stopped. The answer was not shown.' : 'Unable to reach PI Planner. Check that the server is running.' });
    }
    pending = null;
    render();
    focusQuestion();
  }

  function stop() {
    if (!pending) return;
    // Only this page stops waiting; the company AI may still finish the answer on its side.
    const controller = pending;
    pending = null;
    controller.abort();
    messages.push({ role: 'assistant', error: true, content: 'Stopped. The answer was not shown.' });
    render();
  }

  async function copyAnswer(button, index) {
    try {
      await navigator.clipboard.writeText(messages[index]?.content || '');
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Copy failed';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1600);
  }

  window.PIPlannerAI = {
    open, close, refresh, contextText, answerMarkup,
    get ready() { return !!status?.ready; },
    get status() { return status; },
  };
  window.addEventListener('piplanner:access', refresh);
  refresh();
})();
