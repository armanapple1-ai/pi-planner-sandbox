/* Sign-in UI. Windows protects the saved password outside the page. */
(() => {
  const accountKeyName = 'pi-planner-local-jira-account';

  async function post(path, body) {
    let response;
    try {
      response = await fetch('/api/jira/' + path, {
        method: 'POST', credentials: 'same-origin',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
        cache: 'no-store',
      });
    } catch {
      throw new Error('Could not reach PI Planner. Make sure the local server is running, then try again.');
    } finally {
      if ('password' in body) body.password = '';
    }
    let data;
    try { data = await response.json(); }
    catch { throw new Error('The server returned an unexpected response. Please try again.'); }
    if (!response.ok) {
      const error = new Error(data.error || 'Could not complete Jira sign-in. Please try again.');
      error.code = data.code;
      throw error;
    }
    return data;
  }

  function accountKey(create = false) {
    try {
      const existing = localStorage.getItem(accountKeyName);
      if (existing || !create) return existing;
      const key = Array.from(crypto.getRandomValues(new Uint8Array(32)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(accountKeyName, key);
      return key;
    } catch {
      return null;
    }
  }

  async function openWorkspace() {
    const target = await window.PIPlannerEntry?.destination() ?? 'choose-team.html';
    if (window.PIPlannerNavigation) window.PIPlannerNavigation.go(target);
    else window.location.assign(target);
  }

  const cfg = window.PIPlannerConfig || {};
  const sandboxOnly = cfg.sandboxOnly !== false;
  const jiraHost = (() => {
    try { return new URL(cfg.jiraBaseUrl || 'https://jira.example.com').host; }
    catch { return 'jira.example.com'; }
  })();
  const DEFAULT_PERSONAS = ['alex.morgan', 'jordan.lee', 'sam.taylor', 'maya.patel', 'liam.chen', 'nina.brooks'];
  const personaLabel = id => String(id || '').split(/[._-]+/).filter(Boolean).map(p => p[0].toUpperCase() + p.slice(1)).join(' ');
  const SANDBOX_USER_KEY = 'pi-planner-sandbox-user';

  function mountSandbox(root) {
    const find = (selector) => root.querySelector(selector);
    const serverLabel = find('#entry-server-label');
    if (serverLabel) serverLabel.textContent = `${jiraHost} · Sandbox mode`;
    const eyebrow = find('.entry-eyebrow');
    if (eyebrow) eyebrow.textContent = 'SANDBOX WORKSPACE';
    const heading = find('.entry-heading h1');
    if (heading) heading.textContent = 'Explore PI Planner.';
    const form = find('.entry-form');
    const sandboxWrap = find('.entry-sandbox');
    if (sandboxWrap) sandboxWrap.hidden = true;

    const users = Array.isArray(cfg.sampleUsers) && cfg.sampleUsers.length ? cfg.sampleUsers : DEFAULT_PERSONAS;
    let chosen = users[0];
    try {
      const saved = localStorage.getItem(SANDBOX_USER_KEY);
      if (saved && users.includes(saved)) chosen = saved;
    } catch {}

    const wrap = document.createElement('div');
    wrap.className = 'entry-field';
    const label = document.createElement('label');
    label.textContent = 'Choose a sample persona';
    const list = document.createElement('div');
    list.setAttribute('role', 'radiogroup');
    list.setAttribute('aria-label', 'Sample personas');
    list.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(145px,1fr));gap:8px;margin-bottom:4px';

    const buttons = users.map(id => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'entry-secondary';
      btn.style.cssText = 'min-height:42px;padding:8px 12px;margin:0;font-size:.9em;justify-content:flex-start';
      btn.setAttribute('role', 'radio');
      btn.dataset.persona = id;
      btn.textContent = personaLabel(id);
      btn.addEventListener('click', () => {
        chosen = id;
        try { localStorage.setItem(SANDBOX_USER_KEY, id); } catch {}
        paintPersonas();
      });
      list.append(btn);
      return btn;
    });

    function paintPersonas() {
      for (const btn of buttons) {
        const selected = btn.dataset.persona === chosen;
        btn.setAttribute('aria-checked', String(selected));
        btn.style.borderColor = selected ? 'var(--entry-accent)' : '';
        btn.style.background = selected ? 'var(--entry-selected)' : '';
        btn.style.color = selected ? 'var(--entry-accent)' : '';
      }
    }
    paintPersonas();

    const enter = document.createElement('button');
    enter.type = 'button';
    enter.className = 'entry-primary';
    enter.id = 'enter-sandbox';
    enter.innerHTML = '<span>Enter Sandbox</span><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14m-7-7 7 7-7 7"/></svg>';
    enter.addEventListener('click', () => {
      enter.disabled = true;
      try { localStorage.setItem(SANDBOX_USER_KEY, chosen); } catch {}
      const target = 'choose-team.html?sandbox=1';
      if (window.PIPlannerNavigation) window.PIPlannerNavigation.go(target);
      else window.location.assign(target);
    });

    const note = document.createElement('p');
    note.className = 'entry-footnote';
    note.style.marginTop = '4px';
    note.textContent = 'No password or Jira server needed. Sample data stays in your browser.';

    wrap.append(label, list);
    form.replaceChildren(wrap, enter, note);
    form.addEventListener('submit', event => { event.preventDefault(); enter.click(); });
  }

  function mount() {
    const root = document.getElementById('login-root');
    root.replaceChildren(document.getElementById('login-template').content.cloneNode(true));
    if (sandboxOnly) { mountSandbox(root); return; }
    const find = (selector) => root.querySelector(selector);
    const serverLabel = find('#entry-server-label');
    if (serverLabel) serverLabel.textContent = jiraHost;
    const form = find('.entry-form');
    const username = find('#jira-username');
    const password = find('#jira-password');
    const toggle = find('.entry-password-toggle');
    const options = find('.entry-remember');
    const remember = find('#jira-remember');
    const forget = find('#jira-forget');
    const alert = find('.entry-error');
    const submit = find('.entry-primary');
    const label = find('#jira-submit-label');
    const status = find('#jira-login-status');
    let saved = null;
    let busy = false;
    let signedIn = false;
    let edited = false;

    function savedSelected() {
      return !!saved?.canUseSaved && username.value.trim() === saved.username && !password.value;
    }

    function paint() {
      const useSaved = savedSelected();
      const locked = busy || signedIn;
      for (const control of [username, password, remember, forget]) control.disabled = locked;
      submit.disabled = busy;
      toggle.disabled = locked || useSaved;
      form.setAttribute('aria-busy', String(busy));
      forget.hidden = !saved;
      password.required = !useSaved;
      password.placeholder = useSaved ? 'Saved password ••••••••' : 'Enter your Jira password';
      if (signedIn) label.textContent = 'Continue to your workspace';
      else if (!busy) label.textContent = useSaved && saved.hello ? 'Sign in with Windows Hello' : 'Sign in with Jira';
    }

    function setPasswordVisible(visible) {
      password.type = visible ? 'text' : 'password';
      toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
      toggle.setAttribute('aria-pressed', String(visible));
      find('#password-visible-mark').toggleAttribute('hidden', !visible);
    }

    function feedback(message = '') {
      alert.textContent = message;
      alert.hidden = !message;
      if (message) alert.focus();
    }

    function onEdit() {
      edited = true;
      if (savedSelected()) setPasswordVisible(false);
      paint();
    }
    username.addEventListener('input', onEdit);
    password.addEventListener('input', onEdit);
    toggle.addEventListener('click', () => setPasswordVisible(password.type === 'password'));

    forget.addEventListener('click', async () => {
      if (busy) return;
      feedback();
      busy = true;
      paint();
      try {
        await post('remembered-login', {action: 'forget', localAccountKey: accountKey()});
        saved = null;
        remember.checked = false;
        status.textContent = 'Saved Jira login removed.';
      } catch (error) {
        feedback(error.message);
      } finally {
        busy = false;
        paint();
        if (alert.hidden) password.focus();
      }
    });

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      if (signedIn) {
        submit.disabled = true;
        await openWorkspace();
        return;
      }

      feedback();
      const useSaved = savedSelected();
      const wantRemembered = !options.hidden && remember.checked;
      const key = accountKey(wantRemembered && !useSaved);
      const body = {username: username.value.trim()};
      if (useSaved) {
        Object.assign(body, {useRemembered: true, localAccountKey: key});
        if (!wantRemembered) body.rememberMe = false;
      } else {
        body.password = password.value;
        if (!options.hidden && key) Object.assign(body, {rememberMe: wantRemembered, localAccountKey: key});
      }
      busy = true;
      label.textContent = useSaved && saved.hello ? 'Waiting for Windows Hello…' : 'Connecting to Jira…';
      status.textContent = label.textContent;
      paint();
      try {
        const result = await post('connect', body);
        if (!result.connected) throw new Error('Jira could not verify your account. Check your credentials and try again.');
        signedIn = true;
        const warning = result.rememberedLoginWarning ||
          (wantRemembered && !key ? 'Signed in, but this browser did not allow saving the Jira account.' : '');
        status.textContent = 'Sign-in successful.';
        if (warning) feedback(warning);
        else {
          status.textContent = 'Sign-in successful. Opening your workspace.';
          label.textContent = 'Opening your workspace…';
          await openWorkspace();
          return;
        }
      } catch (error) {
        if (useSaved && error.code !== 'WINDOWS_HELLO_NOT_VERIFIED') saved.canUseSaved = false;
        status.textContent = '';
        feedback(error.message);
      } finally {
        password.value = '';
        setPasswordVisible(false);
        busy = false;
        paint();
      }
    });

    post('remembered-login', {action: 'status', localAccountKey: accountKey()}).then(info => {
      options.hidden = !info.available;
      if (info.username) {
        saved = info;
        remember.checked = true;
        if (!edited && !busy && !username.value) username.value = info.username;
      }
      paint();
    }).catch(() => { /* Manual Jira sign-in remains available. */ });
  }

  (window.PIPlannerLoginReady ?? Promise.resolve(true)).then(ready => { if (ready) mount(); });
})();
