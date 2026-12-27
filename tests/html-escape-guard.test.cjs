// Error and server text must be escaped before it reaches innerHTML. Run: node tests/html-escape-guard.test.cjs
// Scans app/web for template-literal interpolations of error/message/detail values that are not wrapped in an
// escape helper. Each one is either escaped, or listed below because its string goes to a sink that escapes
// (textContent, message(), toast descriptions, storyIndicatorBadge, escHtml'd note lists). A new unlisted one
// fails: escape it, or add it here with the sink that makes it safe.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'app', 'web');
const SKIP = /vendor|rto-|msg-worker|basket-plan-change/;
const ESCAPED = /^(esc|escape|escHtml|escapeHtml|escapeHTML|h|e|enc|encodeURIComponent)\(/;
const RISKY = /\b(error|err|message|detail)\b/i;
const CONDITION_ONLY = /^[^?]*\?\s*['"`][^'"`]*['"`]\s*:\s*['"`][^'"`]*['"`]$/;  // state.error ? 'alert' : 'status'

const SAFE = new Set([
  "access-admin.js|detail('Roles added', diff.roles.added)",        // detail() escapes its items
  "access-admin.js|detail('Roles changed', diff.roles.changed)",
  "access-admin.js|detail('Roles removed', diff.roles.removed)",
  "access-admin.js|detail('People added', diff.people.added)",
  "access-admin.js|detail('People changed', diff.people.changed)",
  "access-admin.js|detail('People removed', diff.people.removed)",
  'batch-creator.js|f[label].error',                                 // state.notes, rendered with escHtml
  'batch-creator.js|service.error',
  'bug-mode.js|result.message',                                     // notices go to message() as text
  'bug-mode.js|e.error',                                            // entry.error is escaped at render time
  "batch-creator.js|service?.error || 'choose a Business Service.'", // state.problems, rendered with escHtml
  'combiner.js|message',                                             // textContent
  "community-viewers.js|item.status === 'error' ? ' cm-bad' : ''",
  "epic-cleaner.js|row.message ? ' · ' + esc(row.message) : ''",
  'field-edits.js|result.message',                                   // app.js message() escapes
  // dashboardText escapes the whole value or every isolated Persian/Latin segment.
  'mover.js|dashboardText(r.message)',
  'mover.js|dashboardText(c.error)',
  'mover.js|dashboardText(error)',
  'mover.js|changeCard(state.change, muted(plural(state.rows.filter(r => !r.error).length, \'story\', \'stories\')))',
  "mover.js|plural(state.rows.filter(r => !r.error).length, 'story', 'stories')",
  'planning-flow.js|f.error',                                        // toast description, textContent
  "sprint-view.js|state.error ? esc(state.error) : state.loading ? 'Reading actual work from Jira…' : 'Actual work is unavailable. Check sprint dates and reload.'",
  "meeting-notes.js|error.message || 'the server did not answer'",   // setStatus(): textContent, or esc() on redraw
  'sprint-view.js|detail',                                           // markup built from escaped parts
  'stage-sync.js|sentence(failed.message)',                          // app.js message() escapes
  'stage-sync.js|result.message',
  'stage-sync.js|error.message',                                     // app.js message() escapes
  'meeting-notes.js|[n.attendees, n.notes, n.decisions, n.questions].some(text) ? \'<span class="mn-detail-dot" aria-label="Has content"> •</span>\' : \'\'',
  'sprint-bugs.js|e.error || e.result.allocationError?\'<small class="sprint-allocation-warning">Refresh failed; previous values shown.</small>\':\'\'',
  "story-indicators.js|state.conflicts.map(c=>c.message).join('; ')", // storyIndicatorBadge escapes the tooltip
  "story-view.js|view.body.error || 'Jira did not answer.'",         // toast(), textContent
  "trending.js|icon(state.error ? 'alert' : 'check', 17)",
  "ai-agents.js|e.status === 'ok' ? plural(e.records, 'result') : '<span class=\"ag-bad\">Error</span>'", // a number, or fixed markup
  'ai-agents.js|said(n.detail)',                                     // only a fixed dir/lang attribute
  'ai-agents.js|plain(n.detail)',                                    // plain() escapes through fa() -> esc()
]);

function files(dir) {
  return fs.readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    if (SKIP.test(full)) return [];
    if (fs.statSync(full).isDirectory()) return files(full);
    return full.endsWith('.js') ? [full] : [];
  });
}

const found = [];
for (const file of files(ROOT)) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    for (const match of line.matchAll(/\$\{([^{}]*)\}/g)) {
      const expr = match[1].trim();
      if (!RISKY.test(expr) || ESCAPED.test(expr) || CONDITION_ONLY.test(expr)) continue;
      if (/^String\(error\?\.message/.test(expr)) continue;  // tutorial/tour.js escapes inline
      const key = `${rel}|${expr}`;
      if (!SAFE.has(key) && !SAFE.has(key.slice(0, key.indexOf('|') + 1) + expr.slice(0, 120))) found.push(`${rel}:${i + 1}  \${${expr}}`);
    }
  });
}
assert.deepStrictEqual(found, [], 'Unescaped error/message text in a template literal:\n' + found.join('\n'));

// The two places that used to insert server/exception text raw now escape it.
const storyView = fs.readFileSync(path.join(ROOT, 'story-view.js'), 'utf8');
assert.ok(storyView.includes("esc(detail || 'Jira did not answer.')"), 'story page escapes the unavailable detail');
assert.ok(storyView.includes("isn’t reachable', esc(detail)"), 'story page escapes the offline detail');
const tour = fs.readFileSync(path.join(ROOT, 'tutorial', 'tour.js'), 'utf8');
assert.ok(!tour.includes('${error.message}'), 'tutorial escapes the load error');
console.log('html-escape-guard: ok');
