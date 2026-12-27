# PI Planner · Jira Story View (standalone preview)

See Jira issues in the planner's story-page layout, directly at their Jira URL.
Uses your existing Jira browser session; PI Planner does not need to be running.

## Install in Chrome

1. Keep this folder somewhere permanent. If you received a ZIP, extract it first.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** at the top right.
4. Click **Load unpacked** and select the folder containing this `manifest.json`.
5. Sign in to `https://jira.example.com` normally, then open or reload an
   issue such as `https://jira.example.com/browse/DEV-1001`.
   (To target your own Jira host, update `content_scripts[0].matches` in `manifest.json`.)
6. Optional: pin **PI Planner · Jira Story View** from Chrome's Extensions menu.

The planner-style story appears automatically. **Normal Jira** restores the original
page so you can edit, transition, attach files or reply. **Planner story view** at the
bottom right brings it back. The extension toolbar button also toggles the view on an
open Jira issue. Escape returns to normal Jira.

Untick **Automatically use this view** to start in normal Jira on subsequent issue
navigation or reloads. Your choice is saved locally. The floating button and extension
toolbar button still open the story view manually.

After updating the extension files, click its **Reload** button in `chrome://extensions`
and reload open Jira tabs. No planner server restart is needed. Remove the extension
from that same Chrome page to uninstall it. Managed work computers may require IT to
allow unpacked extensions.

## What is included

- The planner's bundled story styles and safe Jira wiki renderer, inside an isolated
  shadow root so Jira's existing layout and styles are preserved underneath.
- Summary, status, people, dates, labels, planning fields, description and acceptance criteria.
- Parent, children and linked issues. Direct dependency links surround the current issue.
- Chat-style comments, 50 at a time, with **Load more comments**.
- Full issue URLs and board/navigator dialogs using `selectedIssue`, including browser history navigation.
- Desktop and narrow-screen layouts; comments move below the issue on narrow screens.

## Access and privacy

The extension runs only on `https://jira.example.com/*` by default (customizable in
`manifest.json`). Chrome asks for access
to that Jira site. Its only additional permission is `storage`, used for the automatic
view preference. It reads `/rest/api/2/field`, `/rest/api/2/issue/KEY` and the issue's
comment endpoint with your existing browser session. It never asks for your password,
reads cookie values, stores issue content, sends data to a third party, or writes to Jira.
Jira's own account permissions determine what you can see. Data remains in tab memory.

Field IDs follow the planner's pinned Jira mappings in `app/org-config.json`. If a pinned field disappears,
a unique matching live field name is used. Missing or ambiguous fields are reported in
**Unavailable fields or data**, rather than guessing. This extension does not use the
planner's separately saved custom field or dependency settings.

## Limitations and verification

This is an unpacked development preview, not a Chrome Web Store release. It targets the
company Jira Server/Data Center REST API v2. Other Jira sites are not enabled. To test
another trusted deployment, change the exact host in `manifest.json` and reload the extension;
do not replace the match pattern with access to all sites. Jira Cloud is unverified;
Atlassian Document Format falls back to plain text.

Outlook, related email imports, Company AI, field history, planner drafts and stage calculations
require the planner server and are not available here. Dependencies show direct links only;
custom dependency relation names remain in Linked issues. Editing and replying use normal Jira.
There is no background refresh: use **Refresh**. Jira itself continues running underneath.

Verified with adapter tests, the existing wiki-renderer tests, and the real unpacked extension
in headless Microsoft Edge (Chromium) against intercepted fictional Jira responses: session-cookie
requests, zero Jira writes, safe markup, comment pagination, native restoration, saved preference,
board navigation, unavailable-issue errors and mobile width. Desktop and mobile screenshots were
visually inspected. Real company Jira/SSO, Chrome installation, corporate browser policy and live
field values still need checking on the work machine.

## Development

From the repository root:

```text
node chrome-extension/build.cjs
node tests/chrome-extension.test.cjs
node tests/jira-markup.test.cjs
node tests/chrome-extension.browser.cjs
```

The browser check requires Playwright available on `NODE_PATH` and Microsoft Edge installed.
It creates a temporary browser profile and intercepts all network traffic. It never opens
the user's browser profile or contacts real Jira. `build.cjs` refreshes the checked-in
`vendor/` copies from `app/web/story-view.css`, `app/web/jira-markup.js` and `extension.css`;
rerun it when those sources change. No npm install or server is needed to use the built folder.
