/* A native handoff is claimed only through the signed-in browser. */
(() => {
  const status = document.getElementById('oi-status'), actions = document.getElementById('oi-actions');
  const pendingId = location.hash.slice(1);
  let records = [], busy = false;
  async function post(path, body) {
    const response = await fetch(path, { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'Could not import this email.'), { status: response.status });
    return result;
  }
  function button(label, action) {
    const node = document.createElement('button'); node.type = 'button'; node.textContent = label;
    node.addEventListener('click', action); return node;
  }
  function failure(error) {
    status.textContent = error.message; actions.replaceChildren();
    if (error.status === 401) {
      const link = document.createElement('a'); link.href = '/login.html'; link.target = '_blank'; link.rel = 'noopener';
      link.textContent = 'Sign in to PI Planner'; actions.append(link, ' ', button('Continue after signing in', start));
    } else if (error.status !== 403) actions.append(button('Retry', start));
  }
  async function claim(issueKey) {
    if (busy) return;
    busy = true; status.textContent = 'Linking email…'; actions.replaceChildren();
    try {
      const result = await post('/api/outlook/claim', { pendingId, issueKey });
      status.textContent = `Email linked to ${result.jiraKeys.join(', ')}.`;
      location.replace(result.openPath);
    } catch (error) { failure(error); } finally { busy = false; }
  }
  function matches() {
    const terms = document.getElementById('oi-search').value.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const scored = records.map(record => {
      const value = `${record['Issue Key']} ${record.Summary || ''}`.toLocaleLowerCase();
      return { record, score: terms.filter(term => value.includes(term)).length };
    }).filter(item => !terms.length || item.score).sort((a, b) => b.score - a.score).slice(0, 10);
    const root = document.getElementById('oi-matches'); root.replaceChildren();
    for (const { record } of scored) root.append(button(`${record['Issue Key']} · ${record.Summary || ''}`, () => {
      document.getElementById('oi-key').value = record['Issue Key'];
    }));
    if (!scored.length) root.textContent = 'No loaded issues match. Enter a Jira issue key below.';
  }
  async function start() {
    actions.replaceChildren(); status.textContent = 'Receiving email…';
    if (!pendingId) { status.textContent = 'Select an email in Classic Outlook and run Send to PI Planner.'; return; }
    try {
      const { email } = await post('/api/outlook/pending', { pendingId });
      document.getElementById('oi-content').hidden = false;
      document.getElementById('oi-subject').textContent = email.subject || '(No subject)';
      document.getElementById('oi-from').textContent = `From: ${email.senderName || email.sender} · ${email.receivedDate}`;
      document.getElementById('oi-body').textContent = email.body;
      document.getElementById('oi-linked').textContent = email.jiraKeys.length ? `Related issues: ${email.jiraKeys.join(', ')}` : '';
      if (email.jiraKeys.length) return claim();
      status.textContent = 'Choose an issue for this email.';
      document.getElementById('oi-picker').hidden = false;
      document.getElementById('oi-search').value = email.subject.replace(/^(re|fw|fwd):\s*/i, '');
      const response = await fetch('/api/data', { credentials: 'same-origin' });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
      records = [...new Map([...(data.stories || []), ...(data.dependencies || [])].map(r => [r['Issue Key'], r])).values()];
      matches();
    } catch (error) { failure(error); }
  }
  document.getElementById('oi-search').addEventListener('input', matches);
  document.getElementById('oi-picker').addEventListener('submit', event => { event.preventDefault(); claim(document.getElementById('oi-key').value); });
  start();
})();
