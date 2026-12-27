/* Isolated read-only context menu and drawer. Existing click/save handlers are untouched.
   The drawer steps through the rows of the table it was opened from (Previous/Next buttons, J/K or ↑/↓ on them),
   and window.PIPlannerIssuePreview.open(key, anchor) opens it from the keyboard (P on a story row). */
(() => {
  const JIRA = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const issueUrl = key => `${JIRA}/browse/${encodeURIComponent(key)}`;
  const storyUrl = key => `/story/${encodeURIComponent(key)}`;
  const element = (tag, className, text) => {
    const node = document.createElement(tag); if (className) node.className = className;
    if (text !== undefined) node.textContent = text; return node;
  };
  // Outlook search needs the desktop app (its bridge), the full edition and the Mail permission.
  function outlookSearchAllowed() {
    return typeof window.piDesktop?.outlookSearch === 'function' && !window.PIPlannerTemporary && window.PIPlannerAccess?.can?.('mail') !== false;
  }
  function issueLink(event) {
    const anchor = event.composedPath().find(node => node?.tagName === 'A');
    if (!anchor) return null;
    try {
      const url = new URL(anchor.href);
      const match = /^\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)\/?$/.exec(url.pathname);
      return url.origin === JIRA && match ? { key: match[1], anchor } : null;
    } catch { return null; }
  }
  const announcement = element('div', 'jira-preview-toast');
  announcement.setAttribute('role', 'status'); document.body.append(announcement);
  let toastTimer;
  function announce(text) { clearTimeout(toastTimer); announcement.textContent = text; toastTimer = setTimeout(() => { announcement.textContent = ''; }, 3000); }
  async function copy(text, host) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
    } catch {
      const field = element('textarea'); field.value = text; field.className = 'jira-copy-field';
      host.append(field); field.select(); const ok = document.execCommand?.('copy'); field.remove();
      if (!ok) throw new Error('Copy failed. Use Open Jira to access the link.');
    }
  }
  class JiraIssuePreviewPanel {
    constructor() {
      this.generation = 0;
      this.dialog = element('dialog', 'jira-issue-preview');
      this.dialog.setAttribute('aria-labelledby', 'jira-preview-key');
      const shell = element('div', 'jira-preview-shell');
      const header = element('div', 'jira-preview-header');
      this.heading = element('h2'); this.heading.id = 'jira-preview-key';
      this.closeButton = element('button', 'jira-preview-close', '×'); this.closeButton.type = 'button';
      this.closeButton.setAttribute('aria-label', 'Close issue preview'); this.closeButton.autofocus = true;
      const stepper = element('div', 'jira-preview-steps');
      stepper.setAttribute('role', 'group'); stepper.setAttribute('aria-label', 'Step through the table');
      this.prevButton = element('button', 'jira-preview-step', '↑'); this.prevButton.type = 'button';
      this.prevButton.setAttribute('aria-label', 'Previous issue in the table'); this.prevButton.title = 'Previous issue (K)';
      this.nextButton = element('button', 'jira-preview-step', '↓'); this.nextButton.type = 'button';
      this.nextButton.setAttribute('aria-label', 'Next issue in the table'); this.nextButton.title = 'Next issue (J)';
      this.position = element('span', 'jira-preview-position');
      stepper.append(this.prevButton, this.position, this.nextButton);
      this.prevButton.onclick = () => this.step(-1);
      this.nextButton.onclick = () => this.step(1);
      header.append(this.heading, stepper, this.closeButton);
      this.body = element('div', 'jira-preview-body'); this.body.setAttribute('aria-live', 'polite');
      const footer = element('div', 'jira-preview-footer');
      this.link = element('a', '', 'Open Jira →'); this.link.target = '_blank'; this.link.rel = 'noopener noreferrer';
      this.storyLink = element('a', 'jira-preview-story', 'Open story page');
      if (!window.PIPlannerTemporary) footer.append(this.storyLink);
      footer.append(this.link); shell.append(header, this.body, footer); this.dialog.append(shell); document.body.append(this.dialog);
      this.closeButton.onclick = () => this.close();
      this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
      this.dialog.addEventListener('keydown', event => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.target.closest('input, textarea, select')) return;
        const step = event.code === 'KeyJ' ? 1 : event.code === 'KeyK' ? -1 : 0;
        if (step) { event.preventDefault(); this.step(step); }
      });
      this.dialog.addEventListener('click', event => { if (event.target === this.dialog) this.close(); });
      this.dialog.addEventListener('close', () => {
        this.controller?.abort(); this.generation++;
        if (this.origin?.isConnected) this.origin.focus();
      });
    }
    close() { this.controller?.abort(); this.dialog.close(); }
    // The issue keys of the visible rows of the table the drawer was opened from, in order, one entry per key.
    sequence() {
      const table = this.origin?.isConnected ? this.origin.closest('table') : null;
      if (!table) return [];
      const seen = new Set(), out = [];
      table.querySelectorAll('tbody tr').forEach(row => {
        if (row.hidden || !row.getClientRects().length || row.closest('[aria-hidden="true"],[inert]')) return;
        const link = row.querySelector('a.issue-link'), key = (link?.dataset.issueKey || link?.textContent || '').trim();
        if (!link || !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key) || seen.has(key)) return;
        seen.add(key); out.push({ key, anchor: link });
      });
      return out;
    }
    syncSteps() {
      const list = this.sequence(), at = list.findIndex(item => item.key === this.key);
      const usable = list.length > 1 && at >= 0;
      this.prevButton.hidden = this.nextButton.hidden = this.position.hidden = !usable;
      if (!usable) return;
      this.prevButton.disabled = at === 0; this.nextButton.disabled = at === list.length - 1;
      this.position.textContent = `${at + 1} of ${list.length}`;
    }
    step(by) {
      const list = this.sequence(), at = list.findIndex(item => item.key === this.key), next = list[at + by];
      if (at < 0 || !next) return;
      const focusNext = this.dialog.contains(document.activeElement) && document.activeElement.classList.contains('jira-preview-step');
      next.anchor.scrollIntoView?.({ block: 'nearest' });
      this.open(next.key, next.anchor);
      if (focusNext) (by > 0 && !this.nextButton.disabled ? this.nextButton : !this.prevButton.disabled ? this.prevButton : this.closeButton).focus();
    }
    async open(key, origin) {
      this.controller?.abort(); this.controller = new AbortController();
      const generation = ++this.generation;
      this.key = key; this.origin = origin; this.heading.textContent = key; this.link.href = issueUrl(key); this.storyLink.href = storyUrl(key);
      this.syncSteps();
      this.body.replaceChildren(element('p', 'jira-preview-loading', 'Loading Jira issue…'));
      this.body.setAttribute('aria-busy', 'true');
      if (!this.dialog.open) this.dialog.showModal();
      this.closeButton.focus();
      try {
        const response = await fetch(`/api/issues/${encodeURIComponent(key)}/preview`, { signal: this.controller.signal, credentials: 'same-origin' });
        const data = await response.json();
        window.PIPlannerJira?.syncConnection(data);
        if (!response.ok) throw new Error(data.error || 'Could not load this Jira issue.');
        if (generation !== this.generation || !this.dialog.open) return;
        this.render(data);
      } catch (error) {
        if (generation !== this.generation || !this.dialog.open || error.name === 'AbortError') return;
        const message = element('p', 'jira-preview-error', error.message || 'Could not load Jira.'); message.setAttribute('role', 'alert');
        const retry = element('button', '', 'Retry'); retry.type = 'button'; retry.onclick = () => this.open(key, origin);
        this.body.replaceChildren(message, retry);
      } finally {
        if (generation === this.generation) this.body.setAttribute('aria-busy', 'false');
      }
    }
    render(data) {
      const summary = element('h3', 'jira-preview-summary', data.summary || 'No summary'); summary.dir = 'auto';
      const list = element('dl', 'jira-preview-fields');
      const date = value => { const d = new Date(value); return !value ? '—' : Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString(); };
      for (const [label, value] of [
        ['Status', data.status], ['Assignee', data.assignee], ['Reporter', data.reporter],
        ['Sprint / Dev stage', data.sprint], ['Business Service', data.businessService],
        ['Development Time', data.devTime == null ? null : `${data.devTime}h`],
        ['Labels', (data.labels || []).join(', ')], ['Created Date', date(data.created)], ['Updated Date', date(data.updated)]
      ]) {
        const dt = element('dt', '', label), dd = element('dd', '', value == null || value === '' ? '—' : String(value));
        dd.dir = 'auto'; list.append(dt, dd);
      }
      const title = element('h3', '', 'Description');
      const description = element('div', 'jira-preview-description', data.description || 'No Jira description.'); description.dir = 'auto';
      this.body.replaceChildren(summary, list, title, description);
    }
  }
  class JiraIssueContextMenu {
    constructor(preview) {
      this.preview = preview;
      document.addEventListener('contextmenu', event => {
        const issue = issueLink(event); if (!issue) return;
        event.preventDefault(); event.stopPropagation();
        this.open(issue, event.clientX, event.clientY);
      }, true);
      document.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          const issue = issueLink(event); if (!issue) return;
          event.preventDefault(); event.stopPropagation(); this.open(issue);
        }
      }, true);
      document.addEventListener('pointerdown', event => { if (this.menu && !this.menu.contains(event.target)) this.close(); }, true);
      document.addEventListener('focusin', event => { if (this.menu && !this.menu.contains(event.target)) this.close(); });
      window.addEventListener('resize', () => this.close());
      document.addEventListener('scroll', event => { if (this.menu && !this.menu.contains(event.target)) this.close(); }, true);
    }
    close(restore = false) {
      this.menu?.remove(); this.menu = null;
      if (restore && this.origin?.isConnected) this.origin.focus();
    }
    open(issue, x, y) {
      this.close(); window.PIPlannerUI?.closeMenu(); this.origin = issue.anchor;
      const menu = element('div', 'jira-issue-context-menu'); this.menu = menu;
      menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', `Actions for ${issue.key}`);
      const items = [];
      const host = issue.anchor.closest('dialog') || document.body;
      const history = window.PIPlannerFieldHistory?.resolve(issue.anchor);
      for (const [label, action] of [
        // Sample issues in the sandbox exist only in this tab, so there is no Jira page to open.
        ...(window.PIPlannerSandbox ? [] : [['Open Jira', () => window.open(issueUrl(issue.key), '_blank', 'noopener,noreferrer')]]),
        ...(window.PIPlannerTemporary ? [] : [['Open story page', () => window.open(storyUrl(issue.key), '_blank', 'noopener')]]),
        ['Preview', () => this.preview.open(issue.key, issue.anchor)],
        // The AI agents' answer for this issue, in place of the sidebar menu (ai-rail.js).
        ...(window.PIPlannerAIRail ? [['AI', () => window.PIPlannerAIRail.open(issue.key)]] : []),
        // PI Planner Desktop only: search this PC's Outlook for the issue in a pop-up window (desktop/outlook.html).
        ...(outlookSearchAllowed() ? [['Search Outlook emails', () => window.piDesktop.outlookSearch(issue.key)]] : []),
         ['Copy Issue Key', () => copy(issue.key, host)],
         ['Copy Link', () => copy(issueUrl(issue.key), host)],
         ...(window.PIPlannerCanAddStoryToCtoApproval?.(issue.anchor, issue.key) ? [
           ['Add to CTO approval · ورود', () => window.PIPlannerAddStoryToCtoApproval(issue.key, 'in', issue.anchor)],
           ['Add to CTO approval · خروج', () => window.PIPlannerAddStoryToCtoApproval(issue.key, 'out', issue.anchor)]
         ] : []),
         ...(history ? [['History', () => window.PIPlannerFieldHistory.open(history)]] : [])
      ]) {
        const item = element('button', '', ''); item.type = 'button'; item.tabIndex = -1; item.setAttribute('role', 'menuitem');
        if (label.startsWith('Add to CTO approval')) {
          const [english, persian] = label.split(' · ');
          item.setAttribute('aria-label', `${english} — ${persian}`);
          item.append(element('span', '', english), element('span', '', persian));
          item.lastElementChild.dir = 'rtl'; item.lastElementChild.lang = 'fa';
          item.lastElementChild.style.fontFamily = '"Planner Persian", "Segoe UI", Tahoma, sans-serif';
          item.lastElementChild.style.lineHeight = '1.8'; item.lastElementChild.style.marginInlineStart = '0.4em';
        } else item.textContent = label;
        item.onclick = async event => {
          event.stopPropagation(); this.close(true);
          try { await action(); if (label.startsWith('Copy')) announce(label === 'Copy Link' ? 'Link copied.' : 'Issue key copied.'); }
          catch (error) { announce(error.message); }
        };
        menu.append(item); items.push(item);
      }
      host.append(menu);
      const rect = issue.anchor.getBoundingClientRect();
      if (!x && !y) { x = rect.left; y = rect.bottom; }
      menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
      menu.addEventListener('keydown', event => {
        const index = items.indexOf(document.activeElement);
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.close(true); }
        else if (event.key === 'Tab') this.close(true);
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); event.stopPropagation();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next].focus();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
          const item = items.find(item => item.textContent.toLowerCase().startsWith(event.key.toLowerCase())); if (item) item.focus();
        }
      });
      items[0].focus();
    }
  }
  const preview = new JiraIssuePreviewPanel();
  new JiraIssueContextMenu(preview);
  window.PIPlannerIssuePreview = { open: (key, anchor) => preview.open(key, anchor), close: () => preview.close(), announce };
})();
