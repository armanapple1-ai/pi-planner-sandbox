/* PI Planner Desktop quick find: an issue key in copied text, the Jira link, moving through results.
   No DOM here, so Node tests (and the Electron main process) can load it. Browser global: PIDesktopQuickFind. */
(function (root) {
  'use strict';
  // The same Jira address the planner's issue preview links to (app/web/issue-preview.js).
  const jiraBase = () => ((root && root.PIPlannerConfig && root.PIPlannerConfig.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const KEY = /\b[A-Z][A-Z0-9]{1,15}-\d{1,9}\b/;

  function issueKeyIn(text) {
    const match = KEY.exec(String(text || ''));
    return match ? match[0] : '';
  }

  function jiraLink(key) {
    return `${jiraBase()}/browse/${encodeURIComponent(key)}`;
  }

  function move(index, delta, length) {
    if (!length) return -1;
    return (((index + delta) % length) + length) % length;
  }

  const api = { issueKeyIn, jiraLink, move, KEY };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PIDesktopQuickFind = api;
})(typeof window === 'object' ? window : globalThis);
