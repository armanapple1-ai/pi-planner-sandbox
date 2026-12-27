/* Pure Jira adapter. No planner APIs, credentials, storage or DOM access. */
(function(root) {
  'use strict';
  const KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
  const PINNED = {
    'Related Teams':'customfield_10101', 'Basket':'customfield_10102', 'Business Service':'customfield_10103',
    'Dev Time':'customfield_10104', 'Dev Stage':'customfield_10105', 'Analysis Stage':'customfield_10106',
    'Test Stage':'customfield_10107', 'Candidate':'customfield_10117', 'ProductionGroup':'customfield_10118',
    'Acceptance Criteria':'customfield_10119'
  };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const plain = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  function issueLocation(href) {
    try {
      const url = new URL(href);
      // Board dialogs use selectedIssue; the issue navigator uses /issues/?jql=…&selectedIssue=… .
      const match = /^(.*?)\/browse\/([^/]+)\/?$/.exec(url.pathname);
      const raw = url.searchParams.get('selectedIssue') || (match ? decodeURIComponent(match[2]) : '');
      const key = raw.trim().toUpperCase();
      const base = match ? match[1] : (/^(.*?)\/(?:plugins|secure|issues)(?:\/|$)/.exec(url.pathname)?.[1] || '');
      return KEY.test(key) ? { key, base } : null;
    } catch { return null; }
  }
  function display(value) {
    if (value == null) return '';
    if (Array.isArray(value)) return value.map(display).filter(Boolean).join(', ');
    if (typeof value === 'object') return String(value.displayName ?? value.value ?? value.label ?? value.name ?? value.key ?? '');
    return String(value);
  }
  // Jira Server wiki text, with a plain-text fallback for Atlassian Document Format.
  function text(value) {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    if (value.type === 'text') return value.text || '';
    if (value.type === 'hardBreak') return '\n';
    if (value.type === 'mention') return value.attrs?.text || '';
    return (value.content || []).map(text).join('') + (['paragraph','heading','listItem','codeBlock'].includes(value.type) ? '\n' : '');
  }
  function resolveFields(fields) {
    const mapping = {}, warnings = [];
    for (const [label, pinned] of Object.entries(PINNED)) {
      const exact = fields.find(field => field.id === pinned);
      const matches = fields.filter(field => plain(field.name) === plain(label));
      if (exact) mapping[label] = exact.id;
      else if (matches.length === 1) mapping[label] = matches[0].id;
      else warnings.push(`${label}: ${matches.length ? 'multiple Jira fields have this name' : 'field unavailable'}.`);
    }
    return { mapping, warnings };
  }
  function brief(issue) {
    if (!issue || !KEY.test(issue.key || '')) return null;
    const f = issue.fields || {};
    return {key:issue.key, summary:display(f.summary), status:display(f.status), type:display(f.issuetype)};
  }
  function adapt(issue, mapping) {
    if (!brief(issue) || !issue.fields || typeof issue.fields !== 'object') throw new Error('Jira returned an invalid issue.');
    const f = issue.fields, planning = {};
    for (const [label, id] of Object.entries(mapping)) planning[label] = display(f[id]);
    const links = (f.issuelinks || []).flatMap(link => {
      const direction = link.outwardIssue ? 'outward' : 'inward';
      const item = brief(link[direction + 'Issue']);
      return item ? [{ ...item, relation:link.type?.[direction] || link.type?.name || 'Linked issue' }] : [];
    });
    return { ...brief(issue), planning, description:text(f.description), acceptance:text(f[mapping['Acceptance Criteria']]),
      category:f.status?.statusCategory?.key || '', priority:display(f.priority), assignee:display(f.assignee),
      reporter:display(f.reporter), created:f.created || '', updated:f.updated || '', labels:f.labels || [],
      parent:brief(f.parent), children:(f.subtasks || []).map(brief).filter(Boolean), links,
      comments:f.comment?.comments || [], commentTotal:f.comment?.total ?? 0 };
  }
  const api = { KEY, PINNED, esc, issueLocation, display, text, resolveFields, brief, adapt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PIStoryCore = api;
})(globalThis);
