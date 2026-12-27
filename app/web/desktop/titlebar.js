/* PI Planner Desktop title bar. Shows the screen, the Jira account and last refresh, and the count of
   your unapplied edits (GET /api/desktop/status: SQLite only, no Jira call, no draft values). Main
   (desktop/electron/main/main.js) tells it the page's screen, team and path through window.piDesktop. */
(() => {
  'use strict';
  const M = window.PIDesktopTitlebar;
  const bridge = window.piDesktop && window.piDesktop.titlebar;
  const $ = (id) => document.getElementById(id);
  let page = { screen: '', team: '', path: '', sandbox: false, kind: '', activeWorkspace: 'planner', jarvis: null, jarvisColorScheme: '' };
  let status;
  let chromeKey = '';

  const themeKey = () => `${page.sandbox ? 'sandbox:' : ''}pi-planner-theme`;
  function readTheme() {
    try { return localStorage.getItem(themeKey()) || 'modern'; } catch { return 'modern'; }
  }
  function effectiveTheme() {
    if (page.activeWorkspace === 'jarvis' && !page.presenter) {
      const scheme = page.jarvisColorScheme === 'dark' || page.jarvisColorScheme === 'light'
        ? page.jarvisColorScheme
        : (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      return scheme === 'dark' ? 'dark' : 'modern';
    }
    return readTheme();
  }
  function applyTheme(force) {
    const next = effectiveTheme();
    const key = `${page.activeWorkspace === 'jarvis' ? 'jarvis' : 'planner'}:${next}`;
    if (key === chromeKey && !force) return;
    chromeKey = key;
    const c = M.themeChrome(next);
    const style = document.documentElement.style;
    style.setProperty('--tb-bg', c.background);
    style.setProperty('--tb-text', c.text);
    style.setProperty('--tb-muted', c.muted);
    style.setProperty('--tb-border', c.border);
    style.setProperty('--tb-accent', c.accent);
    style.colorScheme = next === 'dark' ? 'dark' : 'light';
    if (bridge) bridge.setChrome({ color: c.background, symbolColor: c.symbol });
  }

  function jarvisDotClass(jarvis) {
    if (!jarvis || jarvis.enabled === false || jarvis.state === 'stopped') return 'tb-dot-muted';
    if (jarvis.state === 'unavailable' || jarvis.state === 'error') return 'tb-dot-err';
    if (jarvis.state === 'starting' || jarvis.automationPaused || jarvis.pipeOk === false) return 'tb-dot-warn';
    return 'tb-dot-ok';
  }

  function render() {
    $('tb-screen').textContent = page.screen;
    $('tb-quick-key').hidden = !page.shortcut;
    $('tb-quick-key').textContent = (page.shortcut || '').replace(/\+/g, ' ');
    // A presenter window shows its own controls instead of the account, edits and quick find.
    const presenter = Boolean(page.presenter);
    const isMain = page.kind === 'main' && !presenter;
    const onJarvis = isMain && page.activeWorkspace === 'jarvis';
    document.body.classList.toggle('tb-presenter', presenter);
    $('tb-switcher').hidden = !isMain;
    $('tb-name').hidden = isMain;
    $('tb-sep').hidden = onJarvis;
    $('tb-screen').hidden = onJarvis;
    $('tb-switch-planner').setAttribute('aria-selected', String(!onJarvis));
    $('tb-switch-jarvis').setAttribute('aria-selected', String(onJarvis));
    $('tb-switch-planner').tabIndex = onJarvis ? -1 : 0;
    $('tb-switch-jarvis').tabIndex = onJarvis ? 0 : -1;

    const jBadge = M.badgeLabel(M.jarvisBadgeCount(page.jarvis));
    $('tb-jarvis-badge').hidden = !jBadge;
    $('tb-jarvis-badge').textContent = jBadge;

    $('tb-jarvis-status').hidden = !onJarvis;
    if (onJarvis) {
      $('tb-jarvis-summary').textContent = M.jarvisStatusSummary(page.jarvis);
      const dot = $('tb-jarvis-dot');
      dot.className = `tb-dot ${jarvisDotClass(page.jarvis)}`;
    }

    $('tb-presenter-badge').hidden = !presenter;
    $('tb-follow').hidden = !presenter;
    $('tb-follow').setAttribute('aria-pressed', String(Boolean(page.following)));
    $('tb-follow-text').textContent = page.following ? `Following live · ${M.updatedText(page.updatedAt, Date.now())}` : 'Not following edits';
    $('tb-display').hidden = !presenter;
    $('tb-display-text').textContent = page.display ? `Show on: ${page.display}` : 'Show on…';
    $('tb-zoom').hidden = !presenter;
    $('tb-zoom-value').textContent = page.zoom || '';
    $('tb-quick').hidden = presenter;
    $('tb-popout').hidden = presenter;
    $('tb-popout').title = onJarvis ? 'Pop out Jarvis' : 'Pop out this screen';
    $('tb-popout').setAttribute('aria-label', onJarvis ? 'Pop out Jarvis' : 'Pop out this screen');
    $('tb-pin').hidden = !bridge || page.kind !== 'popout' || !bridge.togglePin;
    $('tb-pin').setAttribute('aria-pressed', String(Boolean(page.pinned)));
    $('tb-presenter').hidden = presenter || onJarvis;
    $('tb-presenter').setAttribute('aria-pressed', String(presenter));
    const signedIn = Boolean(status) && !presenter && !onJarvis;
    $('tb-jira').hidden = !signedIn;
    $('tb-signin').hidden = Boolean(status) || presenter || onJarvis || page.path === '/login.html';
    const edits = signedIn ? M.unappliedText(status.unapplied) : '';
    $('tb-edits').hidden = !edits;
    $('tb-edits-text').textContent = edits;
    if (signedIn) {
      $('tb-account').textContent = status.displayName || status.account || '';
      $('tb-refreshed').textContent = M.refreshedText(M.latestRefresh(status.refreshed, page.team), Date.now());
    }
  }

  // The tray and taskbar badge: drawn here, where a canvas is at hand, and handed to main as PNG.
  function tile(context) {
    context.fillStyle = '#0A66E0';
    context.beginPath();
    context.roundRect(2, 2, 28, 28, 7);
    context.fill();
    context.strokeStyle = '#FFFFFF';
    context.lineWidth = 3;
    context.lineJoin = 'round';
    context.beginPath();
    context.moveTo(16, 8); context.lineTo(24, 16); context.lineTo(16, 24); context.lineTo(8, 16); context.closePath();
    context.stroke();
  }
  function badge(context, x, y, radius, label) {
    context.fillStyle = '#DC2626';
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#FFFFFF';
    context.font = `700 ${label.length > 1 ? radius : radius * 1.3}px "Segoe UI", sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(label, x, y + 1);
  }
  function images(count) {
    const label = M.badgeLabel(count);
    const draw = (paint) => {
      const canvas = document.createElement('canvas');
      canvas.width = 32; canvas.height = 32;
      paint(canvas.getContext('2d'));
      return canvas.toDataURL('image/png');
    };
    return {
      count: Math.max(0, Math.min(999, Math.floor(Number(count) || 0))),
      overlay: label ? draw((context) => badge(context, 16, 16, 15, label)) : '',
      tray: draw((context) => { tile(context); if (label) badge(context, 23, 9, 9, label); }),
    };
  }
  let publishedStatus = '';
  let publishedBadge = -1;
  function publish() {
    if (!bridge || !bridge.reportStatus) return;
    const summary = status
      ? { connected: true, displayName: String(status.displayName || status.account || ''), unapplied: Number(status.unapplied) || 0,
          unappliedSince: status.unappliedSince || null, lastRefresh: status.lastRefresh || null,
          temporary: status.edition === 'temporary',
          refreshedText: M.refreshedText(M.latestRefresh(status.refreshed, page.team), Date.now()) }
      : { connected: false, unapplied: 0 };
    const statusKey = JSON.stringify(summary);
    if (statusKey !== publishedStatus) {
      publishedStatus = statusKey;
      bridge.reportStatus(summary);
    }
    const jarvisPending = page.jarvis && page.jarvis.enabled !== false ? page.jarvis.pendingApprovals : 0;
    const combined = M.combinedBadgeCount(summary.unapplied, jarvisPending);
    if (combined !== publishedBadge) {
      publishedBadge = combined;
      bridge.setBadge(images(combined));
    }
  }

  async function refresh() {
    try {
      const response = await fetch('/api/desktop/status', { credentials: 'same-origin', cache: 'no-store' });
      if (response.status === 401 || response.status === 403) status = null;
      else if (response.ok) status = await response.json();
    } catch {
      // The server is restarting or stopped: keep what is shown.
    }
    render();
    publish();
  }

  if (bridge) {
    bridge.onState((next) => {
      page = { ...page, ...next };
      applyTheme();
      if (next.refresh) refresh();
      else {
        render();
        if (status !== undefined) publish();
      }
    });
  }
  // Find on page (Ctrl+F in the window): the box lives here, the search runs in the planner page.
  const findBox = $('tb-find');
  const findText = $('tb-find-text');
  function closeFind() {
    findBox.hidden = true;
    $('tb-find-count').textContent = '';
    if (bridge) bridge.stopFind();
  }
  function findAgain(forward) {
    if (bridge && findText.value) bridge.find(findText.value, forward, true);
  }
  if (bridge && bridge.onFind) {
    bridge.onFind((message) => {
      if (message.open) {
        findBox.hidden = false;
        findText.focus();
        findText.select();
      }
      if (message.result) {
        const { active, matches } = message.result;
        $('tb-find-count').textContent = !findText.value ? '' : matches ? `${active} of ${matches}` : 'No matches';
      }
    });
  }
  findText.addEventListener('input', () => {
    if (!bridge) return;
    if (findText.value) bridge.find(findText.value, true, false);
    else { $('tb-find-count').textContent = ''; bridge.stopFind(true); }
  });
  findText.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); findAgain(!event.shiftKey); }
    else if (event.key === 'Escape') { event.preventDefault(); closeFind(); }
  });
  findBox.addEventListener('submit', (event) => event.preventDefault());
  $('tb-find-next').addEventListener('click', () => findAgain(true));
  $('tb-find-prev').addEventListener('click', () => findAgain(false));
  $('tb-find-close').addEventListener('click', closeFind);

  window.addEventListener('storage', (event) => { if (event.key === themeKey()) applyTheme(); });
  if (window.matchMedia) {
    const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');
    if (darkMedia.addEventListener) darkMedia.addEventListener('change', () => { if (page.activeWorkspace === 'jarvis') applyTheme(); });
  }
  $('tb-switch-planner').addEventListener('click', () => bridge && bridge.switchWorkspace && bridge.switchWorkspace('planner'));
  $('tb-switch-jarvis').addEventListener('click', () => bridge && bridge.switchWorkspace && bridge.switchWorkspace('jarvis'));
  $('tb-switcher').addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = event.key === 'ArrowRight' ? 'jarvis' : 'planner';
    $(next === 'jarvis' ? 'tb-switch-jarvis' : 'tb-switch-planner').focus();
    if (bridge && bridge.switchWorkspace) bridge.switchWorkspace(next);
  });
  $('tb-edits').addEventListener('click', () => bridge && bridge.openDrafts());
  $('tb-signin').addEventListener('click', () => bridge && bridge.signIn());
  $('tb-quick').addEventListener('click', () => bridge && bridge.quickFind && bridge.quickFind());
  const call = (name, ...args) => () => bridge && bridge[name] && bridge[name](...args);
  $('tb-popout').addEventListener('click', () => {
    if (!bridge) return;
    if (page.kind === 'main' && !page.presenter && page.activeWorkspace === 'jarvis' && bridge.openJarvisWindow) bridge.openJarvisWindow();
    else if (bridge.popOut) bridge.popOut();
  });
  $('tb-pin').addEventListener('click', call('togglePin'));
  $('tb-presenter').addEventListener('click', call('presenter'));
  $('tb-follow').addEventListener('click', call('toggleFollow'));
  $('tb-display').addEventListener('click', call('chooseDisplay'));
  $('tb-zoom-in').addEventListener('click', call('zoom', 1));
  $('tb-zoom-out').addEventListener('click', call('zoom', -1));
  setInterval(() => { if (page.presenter) render(); }, 5000); // "updated N s ago" keeps counting
  setInterval(refresh, 60000);
  setInterval(render, 30000); // "refreshed N min ago" keeps counting between status checks
  applyTheme(true);
  refresh();
})();
