// Only handle navigation to planner screens. API calls and downloads pass through.
const pages = new Set(['/', '/planner.html', '/login.html', '/index.html', '/choose-team.html',
  '/index-classic.html', '/story.html', '/spreadsheet.html', '/suggestions.html', '/polls.html',
  '/outlook-import.html', '/excel.html', '/confluence.html', '/community.html', '/combiner.html', '/capacity-calculator.html']);
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !pages.has(url.pathname) || request.method !== 'GET' ||
      request.mode !== 'navigate' || request.destination !== 'document') return;
  event.respondWith(fetch(request).catch(() => {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const instructions = local
      ? 'Open <strong>Open PI Planner 5.1.vbs</strong> in your PI Planner folder and keep its window open. If it shows a different address, use that address.'
      : 'Check your connection to the planner network. If the page still fails to load, ask your PI Planner administrator to check the shared server.';
    return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connection unavailable · PI Planner</title><style>
:root{color-scheme:light dark;font:16px/1.55 system-ui,sans-serif}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:light-dark(#f2f6fb,#111a28);color:light-dark(#16253d,#eff5ff)}
main{width:min(100%,32rem);padding:clamp(22px,5vw,40px);background:light-dark(white,#1c293a);border:1px solid light-dark(#dbe4ef,#35465c);border-radius:18px}
.brand{display:flex;gap:10px;align-items:center;font-weight:650}.mark{padding:3px 9px;border-radius:8px;color:white;background:#145eca}
h1{font-size:1.65rem;line-height:1.2;margin:28px 0 12px}p{margin:0 0 24px}button{font:inherit;font-weight:600;color:white;background:#145eca;border:0;border-radius:8px;padding:9px 16px;cursor:pointer}
</style></head><body><main><div class="brand"><span class="mark" aria-hidden="true">◇</span>PI Planner</div>
<h1>Planner is unreachable</h1><p>${instructions}</p><button onclick="location.reload()">Try again</button></main></body></html>`,
      {status:503, headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});
  }));
});
