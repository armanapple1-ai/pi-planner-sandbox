/* PI Planner Desktop quick find (Ctrl+Alt+P from any app). Searches the saved stories through
   GET /api/desktop/search (SQLite only, shared values, no Jira call); actions go to main through
   window.piDesktop.quickfind, which opens them in the main window. */
(() => {
  'use strict';
  const M = window.PIDesktopQuickFind;
  const bridge = window.piDesktop && window.piDesktop.quickfind;
  const $ = (id) => document.getElementById(id);
  const input = $('qf-text');
  let results = [];
  let index = -1;
  let storyPage = true;
  let temporary = false;
  let signedOut = false;
  let ticket = 0;
  let timer = 0;
  let note = '';

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (label, action, primary, hint) => {
    const node = el('button', `qf-button${primary ? ' qf-primary' : ''}`, label);
    node.type = 'button';
    if (hint) node.append(el('kbd', '', hint));
    node.addEventListener('click', () => act(action));
    return node;
  };

  function act(action) {
    const story = results[index];
    if (!bridge) return;
    if (action === 'copyKey' || action === 'copyLink') {
      if (!story) return;
      bridge.action(action, story.key);
      note = action === 'copyKey' ? `${story.key} copied` : 'Jira link copied';
      renderPreview();
      return;
    }
    if (action === 'note' && story) bridge.action('note', story.key);
    else if (['planning', 'story'].includes(action) && story) bridge.action(action, story.key);
    else if (action === 'newStory' || action === 'signIn') bridge.action(action, '');
  }

  function renderList() {
    const list = $('qf-list');
    list.replaceChildren();
    if (signedOut) return;
    if (!input.value.trim()) { list.append(el('div', 'qf-empty', 'Type a story key or words from its summary.')); return; }
    if (!results.length) { list.append(el('div', 'qf-empty', 'No saved story matches. Refresh the team in Planning to bring in new stories.')); return; }
    results.forEach((story, position) => {
      const item = el('button', 'qf-item');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(position === index));
      const top = el('div', 'qf-item-top');
      top.append(el('span', '', story.key), el('span', 'qf-item-status', story.status));
      const summary = el('div', 'qf-item-summary', story.summary);
      summary.dir = 'auto';
      item.append(top, summary);
      item.addEventListener('click', () => { index = position; note = ''; render(); });
      item.addEventListener('dblclick', () => act('planning'));
      list.append(item);
    });
  }

  function renderPreview() {
    const preview = $('qf-preview');
    preview.replaceChildren();
    if (signedOut) {
      preview.append(el('div', 'qf-summary', 'Sign in to search your stories.'),
        el('div', 'qf-scope', 'Quick find searches the stories saved in PI Planner for your Jira account.'));
      const actions = el('div', 'qf-actions');
      const signIn = button('Sign in', 'signIn', true);
      signIn.id = 'qf-signin';
      actions.append(signIn);
      preview.append(actions);
      return;
    }
    const story = results[index];
    if (!story) return;
    const head = el('div', 'qf-head');
    head.append(el('span', 'qf-key', story.key));
    if (story.type) head.append(el('span', 'qf-type', story.type));
    const scope = [story.team, story.basket].filter(Boolean).join(' · ');
    if (scope) head.append(el('span', 'qf-scope', scope));
    const summary = el('div', 'qf-summary', story.summary);
    summary.dir = 'auto';
    const pills = el('div', 'qf-pills');
    if (story.status) pills.append(el('span', 'qf-pill', story.status));
    if (story.devStage) pills.append(el('span', 'qf-pill', `Dev stage ${story.devStage}`));
    if (story.devTime !== null && story.devTime !== undefined) pills.append(el('span', 'qf-pill', `Dev time ${story.devTime} h`));
    const actions = el('div', 'qf-actions');
    actions.append(button('Open in Planning', 'planning', true, 'Enter'));
    if (storyPage) actions.append(button('Story page', 'story'));
    // The temporary version has no Meeting notes or Batch Issue Creator.
    if (!temporary) actions.append(button('Add to meeting note', 'note'));
    actions.append(button('Copy key', 'copyKey'), button('Copy Jira link', 'copyLink'));
    preview.append(head, summary, pills, actions);
    if (note) preview.append(el('div', 'qf-note', note));
  }

  function render() {
    renderList();
    renderPreview();
  }

  async function search(text) {
    const mine = ++ticket;
    if (!text.trim()) { results = []; index = -1; render(); return; }
    try {
      const response = await fetch(`/api/desktop/search?q=${encodeURIComponent(text)}`, { credentials: 'same-origin', cache: 'no-store' });
      if (mine !== ticket) return;
      signedOut = response.status === 401 || response.status === 403;
      if (response.ok) {
        const body = await response.json();
        if (mine !== ticket) return;
        results = Array.isArray(body.results) ? body.results : [];
        storyPage = body.storyPage !== false;
        temporary = body.temporary === true;
        $('qf-new').hidden = temporary;
        index = results.length ? 0 : -1;
      } else {
        results = [];
        index = -1;
      }
    } catch {
      results = [];
      index = -1;
    }
    note = '';
    render();
  }

  input.addEventListener('input', () => {
    $('qf-clipboard').hidden = true;
    clearTimeout(timer);
    timer = setTimeout(() => search(input.value), 150);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); if (bridge) bridge.close(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      index = M.move(index, event.key === 'ArrowDown' ? 1 : -1, results.length);
      note = '';
      render();
      document.querySelector('.qf-item[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && document.activeElement === input) {
      event.preventDefault();
      act('planning');
    }
  });
  $('qf-new').addEventListener('click', () => act('newStory'));

  if (bridge) {
    bridge.onOpen((message) => {
      const prefill = message && typeof message.prefill === 'string' ? message.prefill : '';
      if (prefill) input.value = prefill;
      $('qf-clipboard').hidden = !prefill;
      input.focus();
      input.select();
      search(input.value);
    });
  }
  render();
  input.focus();
})();
