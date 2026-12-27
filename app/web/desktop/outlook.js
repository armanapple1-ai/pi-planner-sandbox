/* PI Planner Desktop: the Outlook search pop-up (outlook.html?key=KEY), opened by right-clicking an issue key
 * and choosing "Search Outlook emails" (issue-preview.js → piDesktop.outlookSearch → main.js openOutlookPopup).
 * It is the story page's Outlook search (outlook-panel.js, outlook-reader.js) on its own: mail is searched
 * through the local server on this PC's desktop Outlook, read in memory and never stored.
 * The search starts by itself with the issue key; the summary keywords and related keys come from Jira
 * (/api/issues/KEY/view) when it answers within a few seconds, and can be switched on and searched again. */
(() => {
  'use strict';
  const KEY = /^[A-Z][A-Z0-9]{1,15}-\d{1,9}$/;
  const key = String(new URLSearchParams(location.search).get('key') || '').trim().toUpperCase();
  const panelNode = document.getElementById('ol-popup-panel');
  const heading = document.getElementById('ol-popup-key'), summary = document.getElementById('ol-popup-summary');
  const message = document.getElementById('ol-popup-message'), storyLink = document.getElementById('ol-popup-story');
  const toastNode = document.getElementById('ol-popup-toast');
  let toastTimer = 0;
  // outlook-panel.js reports "Opened in Outlook." and errors through the story page's toast.
  window.StoryPage = {
    toast(text) {
      clearTimeout(toastTimer); toastNode.textContent = String(text || ''); toastNode.classList.add('is-on');
      toastTimer = setTimeout(() => toastNode.classList.remove('is-on'), 3200);
    },
  };

  if (!KEY.test(key)) {
    message.hidden = false; message.textContent = 'Right-click an issue key in PI Planner and choose Search Outlook emails.';
    return;
  }
  document.title = `Outlook · ${key} · PI Planner`;
  heading.textContent = key;
  summary.textContent = 'Searching your Outlook mailbox for this issue…';
  // The story page link is hidden for now; set SHOW_STORY_LINK to true to bring it back.
  const SHOW_STORY_LINK = false;
  if (SHOW_STORY_LINK && !window.PIPlannerTemporary) { storyLink.hidden = false; storyLink.href = '/story/' + encodeURIComponent(key); storyLink.target = '_blank'; }

  const panel = new StoryOutlookPanel(panelNode, { onToggle: open => { if (!open) window.close(); } });
  panel.setContext({ issueKey: key, keywords: [], relatedKeys: [] });
  panel.toggle(true);

  async function issueContext() {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetch(`/api/issues/${encodeURIComponent(key)}/view`, { credentials: 'same-origin', signal: controller.signal });
      const body = await response.json().catch(() => ({}));
      return response.ok && body.success !== false && body.key ? body : null;
    } catch { return null; } finally { clearTimeout(timer); }
  }

  // The saved story's summary, team and status at once, from PI Planner's own database (no Jira call).
  async function savedStory() {
    try {
      const response = await fetch('/api/desktop/search?q=' + encodeURIComponent(key), { credentials: 'same-origin' });
      const body = await response.json().catch(() => ({}));
      return (body.results || []).find(row => row.key === key) || null;
    } catch { return null; }
  }

  (async () => {
    const saved = savedStory().then(row => {
      const teamPrefix = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
      if (row && summary.dataset.from !== 'jira') summary.textContent = [row.summary, row.team && teamPrefix + row.team, row.status].filter(Boolean).join(' · ');
      return row;
    });
    const view = await issueContext();
    if (view) {
      summary.dataset.from = 'jira'; summary.textContent = view.summary || '';
      panel.setContext({ issueKey: key, keywords: view.keywords || [], relatedKeys: view.relatedKeys || [] });
    } else if (!await saved) summary.textContent = '';
    panel.search(false);
  })();
})();
