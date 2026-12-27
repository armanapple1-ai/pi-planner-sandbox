'use strict';
// PI Planner 5 Desktop (Electron main process). Reuses or starts the local PI Planner server, shows it
// in a locked-down window with its own title bar, and stops a server it started when it quits. Lines
// printed here are read by desktop/pi-planner-menu.pyw (through desktop/pi-planner-desktop.py): keep
// their wording.
const { app, BaseWindow, BrowserWindow, WebContentsView, Menu, Notification, Tray, clipboard, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, screen, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('./args');
const { classify, allowPermission, externalLaunch, PAGE_PERMISSIONS, JARVIS_PERMISSIONS } = require('./urls');
const { shortcutFor, globalAccelerator } = require('./shortcuts');
const { menuItems } = require('./context-menu');
const { loadSettings, saveSettings, normalize } = require('./settings');
const { trayItems, tooltip, quitWarning } = require('./tray-menu');
const { openUrl, jumpTasks } = require('./targets');
const notices = require('./notices');
const { parseDeepLink } = require('./deep-links');
const { toastXml } = require('./toast');
const chrome = require('./chrome');
const windowState = require('./window-state');
const server = require('./server');
const jarvisServer = require('./jarvis-server');

const options = parseArgs(process.argv);
// The project (or release package) folder that holds app/: three levels above main/ when run from
// desktop/electron, three above resources/ in the standalone build (desktop/PI Planner 5 Desktop).
const REPO = app.isPackaged ? path.resolve(process.resourcesPath, '..', '..', '..') : path.resolve(__dirname, '../../..');
const APP_DIR = path.join(REPO, 'app');
const ICON = path.join(REPO, 'desktop', 'pi-planner.ico');
const PRELOAD = path.join(__dirname, '..', 'preload', 'preload.js');
const STATE = server.stateDir(process.env);
const WINDOW_STATE = path.join(STATE, 'electron', 'window-state.json');
const POPOUT_STATE = path.join(STATE, 'electron', 'popout-state.json');
// A copy moved away from the planner (for example the standalone build without app\ beside it) says so,
// instead of failing on the next line with a raw error.
if (!fs.existsSync(path.join(APP_DIR, 'server.py'))) {
  const message = `PI Planner 5 Desktop can't find the planner at ${APP_DIR}.\n\n`
    + 'Keep the "PI Planner 5 Desktop" folder inside desktop\\, beside the app folder, or start it from the project folder.';
  process.stdout.write(`${message}\n`);
  if (!options.check) dialog.showErrorBox('PI Planner 5 Desktop', message);
  process.exit(1);
}
const { screenName } = require(path.join(APP_DIR, 'web', 'desktop', 'titlebar-model.js'));
const quickFindModel = require(path.join(APP_DIR, 'web', 'desktop', 'quick-find-model.js'));
const presenterModel = require('./presenter');
const POPOUT_OK = 'Desktop check: pop-out window opens, presenter zoom stays in its window, it follows live edits, closing it keeps the main window.';
const LEAVE_OK = 'Desktop check: a page with unsaved changes asks before it is left.';
const REOPEN_OK = 'Desktop check: windows reopened after a server restart keep their title bar.';
const IDLE_OK = 'Desktop check: following windows stay put while nothing is saved.';
const ZOOM_OK = 'Desktop check: page zoom stays in its window; the title bar keeps its size.';
const QUICK_OK = 'Desktop check: quick find opens, searches and offers sign-in when signed out.';
const CHECK_OK = 'Desktop check OK: server started, window loaded, desktop bridge present, external navigation blocked, server stopped cleanly.';
const TITLE_BAR_OK = 'Desktop check: title bar loaded, its bridge is separate from the page, signed-out state shown.';
const TRAY_OK = 'Desktop check: tray icon present, closing the window keeps the app in the tray, settings window shows the defaults.';
const JARVIS_OK = 'Desktop check: Jarvis view loaded, session isolated, live PI Planner bridge verified, stopped cleanly.';
const LIGHT_CHROME = { color: '#FFFFFF', symbolColor: '#0A0A0A' };
const SETTINGS_FILE = path.join(STATE, 'electron', 'settings.json');

let origin = '';
let ownServer = null;
let activeDatabaseId = '';
let bridgeTokenFile = '';
let jarvisOrigin = '';
let ownJarvis = null;
let jarvisSessionToken = '';
let jarvisStartPromise = null;
let jarvisGeneration = 0;
let jarvisLoaded = false;
let pendingJarvisRoute = '';
let jarvisColorScheme = '';
let jarvisNotificationSub = null;
let jarvisNotificationCursor = 0;
let jarvisReconnectTimer = null;
let jarvisReconnectAttempts = 0;
let jarvisOverviewTimer = null;
let jarvisAutomationBusyGen = null;
let jarvisStopping = null;
let stoppingPromise = null;
const JARVIS_SAFE_ROUTES = new Set(['dashboard', 'quick-capture', 'approvals', 'conversations', 'objectives', 'diagnostics']);
const JARVIS_OVERVIEW_POLL_MS = 30000;
const JARVIS_SSE_MIN_BACKOFF_MS = 1000;
const JARVIS_SSE_MAX_BACKOFF_MS = 15000;
const jarvisPopouts = new Set();
const contentsOrigins = new Map(); // webContents id -> exact allowed origin (origin vs jarvisOrigin)
const jarvisContentsIds = new Set(); // webContents ids belonging to Jarvis views/pop-outs
const EMPTY_JARVIS_STATE = { enabled: true, state: 'stopped', mode: '', pipeOk: false, pendingApprovals: 0, unreadInbox: 0, automationPaused: false, code: '', reason: '', version: '' };
let jarvisState = { ...EMPTY_JARVIS_STATE };
let mainWindow = null; // { window: BaseWindow, bar: WebContentsView, page: WebContentsView, jarvis?: WebContentsView, jarvisStatus?: WebContentsView }
let quitting = false;
let settings = options.check ? normalize(null) : loadSettings(SETTINGS_FILE);
let tray = null;
let latestStatus = null; // names and counts from the title bar: never draft values
let settingsWindow = null;
let restarting = false;
let serverStopped = false; // the app's own server ended without being asked to
let lastRefreshSeen; // undefined until the first status: a preview from before the app started is not news
let refreshing = 0;
const shownNotices = new Set();
let jumpListTemporary = null;
let leaveRefused = false;
let quickFind = null;
// Ports where a planner on this database may already run (dev previews, .claude/launch.json): reused, never started.
const REUSE_PORTS = [31, 32, 33, 34, 35, 36];
let outlookPopup = null; // the Outlook search pop-up: one window, reused for each issue key
let registeredShortcut = '';
let shortcutProblem = '';
const externalOpens = [];
// Test and check runs change nothing on the PC: no protocol, Start Menu shortcut, jump list or login item.
const TEST_RUN = options.check || process.env.PI_PLANNER_DESKTOP_TEST === '1';
const LINKS_OK = 'Desktop check: pi-planner:// links open screens.';

// A closed output pipe (the launcher gone) reports EPIPE as an event, not as a throw: ignore it.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

function say(line) {
  try {
    process.stdout.write(`${line}\n`);
  } catch {
    // No console to write to: nothing to report it on either.
  }
}

// Outside addresses go through Explorer (urls.externalLaunch): a browser started from inside this
// process would join the launcher menu's process group and be closed along with PI Planner.
function openExternal(url) {
  if (options.check) {
    externalOpens.push(url);
    return;
  }
  if (process.platform !== 'win32') {
    shell.openExternal(url);
    return;
  }
  const launch = externalLaunch(url);
  try {
    spawn(launch.command, launch.args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    shell.openExternal(url);
  }
}

function openLocalWindow(url) {
  const window = new BrowserWindow({ width: 1280, height: 840, icon: ICON, backgroundColor: '#FAFAFA', webPreferences: webPreferences('page') });
  window.loadURL(url);
  return window;
}

function webPreferences(role = 'page') {
  return {
    preload: PRELOAD,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    additionalArguments: [`--pi-planner-origin=${origin}`, `--pi-planner-role=${role}`],
  };
}

function jarvisWebPreferences() {
  return {
    partition: 'jarvis',
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
  };
}

function isJarvisContents(contents) {
  return Boolean(contents && jarvisContentsIds.has(contents.id));
}

function allowedOriginFor(contents) {
  if (!contents) return origin;
  if (contentsOrigins.has(contents.id)) return contentsOrigins.get(contents.id);
  if (jarvisContentsIds.has(contents.id)) return jarvisOrigin;
  return origin;
}

function registerJarvisContents(contents) {
  if (!contents || contents.isDestroyed()) return;
  jarvisContentsIds.add(contents.id);
  contentsOrigins.set(contents.id, jarvisOrigin);
}

function setJarvisOrigin(nextOrigin) {
  jarvisOrigin = nextOrigin || '';
  for (const id of jarvisContentsIds) contentsOrigins.set(id, jarvisOrigin);
}

function setPlannerOrigin(nextOrigin) {
  origin = nextOrigin || '';
  for (const id of contentsOrigins.keys()) {
    if (!jarvisContentsIds.has(id)) contentsOrigins.set(id, origin);
  }
}

function alive(view) {
  return Boolean(view) && !view.window.isDestroyed() && !view.bar.webContents.isDestroyed() && !view.page.webContents.isDestroyed();
}

function activePageContents(view) {
  if (!view) return null;
  if (view.kind === 'main' && view.activeWorkspace === 'jarvis') {
    const live = view.jarvis && !view.jarvis.webContents.isDestroyed() && jarvisState.enabled && jarvisState.state === 'ready' && Boolean(jarvisOrigin);
    if (live) return view.jarvis.webContents;
    if (view.jarvisStatus && !view.jarvisStatus.webContents.isDestroyed()) return view.jarvisStatus.webContents;
  }
  return view.page && !view.page.webContents.isDestroyed() ? view.page.webContents : null;
}

// ---- Lockdown: every page, window and popup ------------------------------------------------
function interceptDeepLink(url) {
  if (!/^pi-planner:\/\//i.test(String(url || ''))) return false;
  if (parseDeepLink(url)) handleDeepLink(url);
  return true;
}

function oppositeOriginFor(contents) {
  return isJarvisContents(contents) ? origin : jarvisOrigin;
}

function isOppositeWorkspaceUrl(url, contents) {
  const other = oppositeOriginFor(contents);
  return Boolean(other) && classify(url, other) === 'local';
}

function guardNavigation(event, url, contents) {
  const target = (event && event.url) || url;
  if (interceptDeepLink(target)) {
    event.preventDefault();
    return;
  }
  const sender = contents || (event && event.sender);
  const kind = classify(target, allowedOriginFor(sender));
  if (kind === 'local') return;
  event.preventDefault();
  if (kind === 'external' && !isOppositeWorkspaceUrl(target, sender)) openExternal(target);
}

function isBar(contents) {
  const view = viewOf(contents);
  return Boolean(view) && view.bar.webContents === contents;
}

function runMenuItem(contents, id, params) {
  const history = contents.navigationHistory;
  if (id.startsWith('replace:')) contents.replaceMisspelling(id.slice('replace:'.length));
  else if (id === 'undo') contents.undo();
  else if (id === 'redo') contents.redo();
  else if (id === 'cut') contents.cut();
  else if (id === 'copy') contents.copy();
  else if (id === 'paste') contents.paste();
  else if (id === 'selectAll') contents.selectAll();
  else if (id === 'copyLink') clipboard.writeText(params.linkURL);
  else if (id === 'back' && history.canGoBack()) history.goBack();
  else if (id === 'forward' && history.canGoForward()) history.goForward();
  else if (id === 'reload') contents.reload();
  else if (id === 'openLink') {
    if (interceptDeepLink(params.linkURL)) return;
    const allowed = allowedOriginFor(contents);
    const kind = classify(params.linkURL, allowed);
    if (kind === 'external') {
      if (!isOppositeWorkspaceUrl(params.linkURL, contents)) openExternal(params.linkURL);
    } else if (kind === 'local') {
      if (isJarvisContents(contents)) openJarvisWindowAt(params.linkURL);
      else openLocalWindow(params.linkURL);
    }
  }
}

app.on('web-contents-created', (_event, contents) => {
  const onGuard = (event, url) => guardNavigation(event, url, contents);
  contents.on('will-navigate', onGuard);
  contents.on('will-redirect', onGuard);
  // Frames inside a page: an outside site (including the opposite workspace origin) is not loaded there.
  contents.on('will-frame-navigate', (event) => {
    if (/^pi-planner:\/\//i.test(String(event.url || ''))) {
      event.preventDefault();
      if (event.isMainFrame && parseDeepLink(event.url)) handleDeepLink(event.url);
      return;
    }
    if (!event.isMainFrame && classify(event.url, allowedOriginFor(contents)) !== 'local') event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // A new document drops inserted styles: put this page's zoom back.
  contents.on('dom-ready', () => {
    const entry = pageZoom.get(contents.id);
    if (entry && entry.factor !== 1) {
      entry.key = null;
      setPageZoom(contents, entry.factor);
    }
  });
  contents.on('destroyed', () => {
    pageZoom.delete(contents.id);
    contentsOrigins.delete(contents.id);
    jarvisContentsIds.delete(contents.id);
  });
  // A page with unsaved changes (Excel, Combiner) asks before it is left, as a browser does.
  contents.on('will-prevent-unload', (event) => {
    const owner = BrowserWindow.fromWebContents(contents) || (viewOf(contents) && viewOf(contents).window) || undefined;
    // --check answers Stay itself (no dialog), to prove the question is asked.
    const choice = options.check ? 1 : dialog.showMessageBoxSync(owner, {
      type: 'question', title: 'PI Planner', message: 'Leave this page?', detail: 'Changes you made may not be saved.',
      buttons: ['Leave', 'Stay'], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (choice === 0) event.preventDefault(); // leave
    else leaveRefused = true;
  });
  // Ctrl + mouse wheel: the same per-page zoom; Chromium's own zoom stays at 100%.
  contents.on('zoom-changed', (_event, direction) => {
    contents.setZoomLevel(0);
    runShortcut(contents, direction === 'in' ? 'zoomIn' : 'zoomOut');
  });
  contents.on('context-menu', (_menuEvent, params) => {
    if (isBar(contents) && !params.isEditable) return;
    const history = contents.navigationHistory;
    const items = menuItems(params, allowedOriginFor(contents), { canGoBack: history.canGoBack(), canGoForward: history.canGoForward() });
    Menu.buildFromTemplate(items.map((item) => (item.type === 'separator' ? item
      : { label: item.label, enabled: item.enabled, click: () => runMenuItem(contents, item.id, params) }))).popup();
  });
  contents.on('before-input-event', (event, input) => {
    const action = shortcutFor(input);
    if (!action) return;
    event.preventDefault();
    runShortcut(contents, action);
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (interceptDeepLink(url)) return { action: 'deny' };
    const allowed = allowedOriginFor(contents);
    const kind = classify(url, allowed);
    if (kind === 'local') {
      if (isJarvisContents(contents)) {
        openJarvisWindowAt(url);
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { width: 1280, height: 840, icon: ICON, backgroundColor: '#FAFAFA', webPreferences: webPreferences('page') },
      };
    }
    if (kind === 'external' && !isOppositeWorkspaceUrl(url, contents)) openExternal(url);
    return { action: 'deny' };
  });
});

function lockPermissions() {
  const requested = (contents, details) => (details && details.requestingUrl) || (contents && contents.getURL()) || '';
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (isJarvisContents(contents)) return callback(false);
    callback(allowPermission(permission, requested(contents, details), origin, PAGE_PERMISSIONS));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (isJarvisContents(contents)) return false;
    return allowPermission(permission, (details && details.requestingUrl) || requestingOrigin || '', origin, PAGE_PERMISSIONS);
  });
  const jarvisSession = session.fromPartition('jarvis');
  jarvisSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(Boolean(jarvisOrigin) && allowPermission(permission, requested(contents, details), jarvisOrigin, JARVIS_PERMISSIONS));
  });
  jarvisSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    return Boolean(jarvisOrigin) && allowPermission(permission, (details && details.requestingUrl) || requestingOrigin || '', jarvisOrigin, JARVIS_PERMISSIONS);
  });
}

// ---- Page zoom --------------------------------------------------------------------------------
// Zoom is a style on each page (html { zoom }), never Chromium's own zoom: that is shared by every
// window showing the same address, so it would also zoom the title bar, quick find and settings.
// Changes to one page run one after another, so quick clicks can't leave a style behind.
const pageZoom = new Map(); // webContents id -> { factor, key, chain }

function setPageZoom(contents, factor) {
  if (!contents || contents.isDestroyed()) return Promise.resolve();
  const entry = pageZoom.get(contents.id) || { factor: 1, key: null, chain: Promise.resolve() };
  pageZoom.set(contents.id, entry);
  entry.factor = factor;
  entry.chain = entry.chain.then(async () => {
    if (contents.isDestroyed()) return;
    if (entry.key) {
      const key = entry.key;
      entry.key = null;
      await contents.removeInsertedCSS(key).catch(() => {});
    }
    if (entry.factor !== 1) entry.key = await contents.insertCSS(`html { zoom: ${entry.factor}; }`).catch(() => null);
  });
  return entry.chain;
}

function zoomOf(contents) {
  return (pageZoom.get(contents.id) || { factor: 1 }).factor;
}

// ---- Keyboard shortcuts: no menu bar; every window handles them itself (shortcuts.js) ------------

function runShortcut(contents, action) {
  // In the main window the shortcuts act on the active workspace view, wherever the focus is.
  const view = viewOf(contents);
  const target = view ? activePageContents(view) : contents;
  if (!target || target.isDestroyed()) return;
  const history = target.navigationHistory;
  if (action === 'find') {
    if (view) {
      view.bar.webContents.focus();
      view.bar.webContents.send('titlebar:find', { open: true });
    }
  } else if (view && view.presenter && ['zoomIn', 'zoomOut', 'zoomReset'].includes(action)) {
    // A presenter window zooms only itself, between 100% and 250%.
    view.zoom = action === 'zoomReset' ? presenterModel.zoomFactor(settings.presenter.zoom) : presenterModel.stepZoom(view.zoom, action === 'zoomIn' ? 1 : -1);
    applyPresenterCss(view);
    pushState(view, false);
  } else if (['zoomIn', 'zoomOut', 'zoomReset'].includes(action)) {
    setPageZoom(target, action === 'zoomReset' ? 1 : presenterModel.stepPageZoom(zoomOf(target), action === 'zoomIn' ? 1 : -1));
  } else if (action === 'back') {
    if (history.canGoBack()) history.goBack();
  } else if (action === 'forward') {
    if (history.canGoForward()) history.goForward();
  } else if (action === 'print') target.print();
  else if (action === 'reload') target.reload();
  else if (action === 'devtools') target.toggleDevTools();
}

// ---- Title bar: what the page shows, sent to the bar view -------------------------------------
const READ_TEAM = "(()=>{try{return localStorage.getItem('sp-last-team')||''}catch(e){return ''}})()";
const READ_COLOR_SCHEME = "(()=>{try{return localStorage.getItem('color-scheme')||''}catch(e){return ''}})()";
const OPEN_PENDING = "(()=>{const menu=document.querySelector('#pending-review');if(!menu)return false;menu.open=true;menu.querySelector('summary')?.focus();return true})()";

function publicJarvisSummary() {
  return {
    enabled: Boolean(jarvisState.enabled),
    state: jarvisState.state,
    mode: jarvisState.mode,
    pipeOk: Boolean(jarvisState.pipeOk),
    pendingApprovals: jarvisState.pendingApprovals,
    unreadInbox: jarvisState.unreadInbox,
    automationPaused: Boolean(jarvisState.automationPaused),
  };
}

function publicJarvisStatus() {
  return {
    enabled: Boolean(jarvisState.enabled),
    state: jarvisState.state,
    mode: jarvisState.mode,
    code: jarvisState.code,
    reason: jarvisState.reason,
    pipeOk: Boolean(jarvisState.pipeOk),
    version: jarvisState.version,
  };
}

function sanitizedJarvisReason(code) {
  if (code === 'PIPE_IN_USE') return 'Another Jarvis instance already holds your Windows named pipe.';
  if (code === 'MISSING_DEPENDENCY') return 'A required Python package for Jarvis is not installed.';
  if (code === 'DISABLED') return 'Jarvis is disabled in Desktop settings.';
  if (code === 'STOPPED') return 'Jarvis stopped unexpectedly.';
  return 'Jarvis failed to start on this PC.';
}

async function readJarvisColorScheme(contents) {
  if (!contents || contents.isDestroyed()) return;
  const raw = await withTimeout(contents.executeJavaScript(READ_COLOR_SCHEME), 1000, '');
  const next = raw === 'dark' || raw === 'light' ? raw : (nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  if (next !== jarvisColorScheme) {
    jarvisColorScheme = next;
    if (alive(mainWindow) && mainWindow.activeWorkspace === 'jarvis') pushState(mainWindow, false);
  }
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([promise.catch(() => fallback), new Promise((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

async function pushState(view, refresh) {
  if (!alive(view)) return;
  const page = view.page.webContents;
  const team = await withTimeout(page.executeJavaScript(READ_TEAM), 1000, '');
  if (!alive(view)) return;
  let address = null;
  try { address = new URL(page.getURL()); } catch { address = null; }
  const params = address ? address.searchParams : new URLSearchParams();
  const activeWorkspace = view.kind === 'main' && view.activeWorkspace === 'jarvis' ? 'jarvis' : 'planner';
  const state = {
    screen: screenName(page.getTitle(), address ? address.pathname : ''),
    team: typeof team === 'string' ? team.slice(0, 80) : '',
    path: address ? address.pathname : '',
    sandbox: params.get('sandbox') === '1' || params.get('demo') === '1',
    shortcut: registeredShortcut ? settings.quickFindShortcut : '',
    refresh: Boolean(refresh),
    activeWorkspace,
    jarvis: publicJarvisSummary(),
    jarvisColorScheme: jarvisColorScheme || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'),
  };
  const displays = screen.getAllDisplays();
  const current = screen.getDisplayMatching(view.window.getBounds());
  Object.assign(state, {
    kind: view.kind, presenter: view.presenter, following: view.following, updatedAt: view.updatedAt,
    pinned: view.window.isAlwaysOnTop(),
    zoom: presenterModel.percent(view.zoom), display: presenterModel.shortDisplay(current, Math.max(0, displays.findIndex((d) => d.id === current.id))),
  });
  const title = activeWorkspace === 'jarvis'
    ? 'Jarvis — PI Planner'
    : chrome.windowTitle(state.screen, state.team) + (view.presenter ? ' · Presenter' : '');
  view.window.setTitle(title);
  view.bar.webContents.send('titlebar:state', state);
}

let refreshTimer = null;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { for (const view of appViews) pushState(view, true); }, 500);
}

function openDrafts(view) {
  const page = view.page.webContents;
  let address = null;
  try { address = new URL(page.getURL()); } catch { address = null; }
  const tries = (left) => page.executeJavaScript(OPEN_PENDING).then((opened) => {
    if (!opened && left > 0) setTimeout(() => tries(left - 1), 500);
  }).catch(() => {});
  if (address && address.pathname === '/planner.html' && address.searchParams.get('view') !== 'Sprint') {
    page.executeJavaScript(OPEN_PENDING).then((opened) => {
      if (opened) return;
      address.searchParams.set('view', 'Planning');
      page.once('did-finish-load', () => tries(20));
      page.loadURL(address.toString());
    }).catch(() => {});
    return;
  }
  const target = new URL('/planner.html', origin);
  target.searchParams.set('view', 'Planning');
  if (address && (address.searchParams.get('sandbox') === '1')) target.searchParams.set('sandbox', '1');
  page.once('did-finish-load', () => tries(20));
  page.loadURL(target.toString());
}

function barView(sender) {
  const view = viewOf(sender);
  return view && view.bar.webContents === sender ? view : null;
}

function listenToTitleBar() {
  ipcMain.on('titlebar:chrome', (event, colors) => {
    const view = barView(event.sender);
    const overlay = chrome.overlayColors(colors, view ? view.barHeight : chrome.BAR_HEIGHT);
    if (!view || !overlay) return;
    view.colors = { color: overlay.color, symbolColor: overlay.symbolColor };
    try {
      view.window.setTitleBarOverlay(overlay);
      view.window.setBackgroundColor(overlay.color);
    } catch {
      // Older Windows without the overlay: the colours are cosmetic.
    }
  });
  ipcMain.on('titlebar:open-drafts', (event) => {
    const view = barView(event.sender);
    if (!view) return;
    if (view.kind === 'main' && view.activeWorkspace === 'jarvis') switchWorkspace('planner');
    openDrafts(view);
  });
  ipcMain.on('titlebar:sign-in', (event) => {
    const view = barView(event.sender);
    if (!view) return;
    if (view.kind === 'main' && view.activeWorkspace === 'jarvis') switchWorkspace('planner');
    view.page.webContents.loadURL(`${origin}/login.html`);
  });
  ipcMain.on('titlebar:switch-workspace', (event, name) => {
    const view = barView(event.sender);
    if (!view || view.kind !== 'main') return;
    switchWorkspace(name === 'jarvis' ? 'jarvis' : 'planner');
  });
  ipcMain.on('titlebar:open-jarvis-window', (event) => {
    const view = barView(event.sender);
    if (!view || view.kind !== 'main') return;
    openJarvisPopout();
  });
  ipcMain.on('titlebar:status', (event, summary) => {
    const from = barView(event.sender);
    if (!from || from.kind !== 'main' || !summary || typeof summary !== 'object') return;
    const count = (value) => (Number.isInteger(value) && value >= 0 ? Math.min(value, 999) : 0);
    const text = (value, max) => String(value || '').slice(0, max);
    const preview = summary.lastRefresh && typeof summary.lastRefresh === 'object' && summary.lastRefresh.id ? {
      id: text(summary.lastRefresh.id, 64), team: text(summary.lastRefresh.team, 80), basket: text(summary.lastRefresh.basket, 20),
      label: text(summary.lastRefresh.label, 120), departures: count(summary.lastRefresh.departures),
      dependencyWarnings: count(summary.lastRefresh.dependencyWarnings),
    } : null;
    latestStatus = {
      connected: summary.connected === true,
      displayName: text(summary.displayName, 80),
      unapplied: count(summary.unapplied),
      unappliedSince: text(summary.unappliedSince, 40) || null,
      refreshedText: text(summary.refreshedText, 60),
      lastRefresh: preview,
      temporary: summary.temporary === true,
    };
    if (latestStatus.temporary !== jumpListTemporary) applyJumpList(latestStatus.temporary);
    updateTrayTooltip();
    // A refresh you started finished while you were in another app: say so once.
    if (preview && lastRefreshSeen !== undefined && preview.id !== lastRefreshSeen && !BaseWindow.getFocusedWindow()) {
      const notice = notices.refreshNotice(preview, settings.notifications);
      if (notice) {
        notify({ ...notice, link: 'pi-planner://refresh-preview',
          actions: [{ label: 'Review', link: 'pi-planner://refresh-preview' }, { label: 'Dismiss', link: '' }] });
      }
    }
    lastRefreshSeen = preview ? preview.id : null;
  });
  ipcMain.on('titlebar:badge', (event, images) => {
    const view = barView(event.sender);
    if (!view || view.kind !== 'main' || !images || typeof images !== 'object') return;
    const png = (value) => (typeof value === 'string' && value.startsWith('data:image/png;base64,') && value.length <= 200000
      ? nativeImage.createFromDataURL(value) : null);
    const count = Number.isInteger(images.count) ? images.count : 0;
    const overlay = png(images.overlay);
    const badgeDesc = count > 0 ? (tooltip(latestStatus, publicJarvisSummary()) || 'PI Planner') : '';
    view.window.setOverlayIcon(count > 0 && overlay ? overlay : null, badgeDesc);
    const trayImage = png(images.tray);
    if (tray && trayImage) tray.setImage(trayImage);
  });
  ipcMain.on('titlebar:pop-out', (event) => { const view = barView(event.sender); if (view) popOut(view); });
  ipcMain.on('titlebar:pin', (event) => {
    const view = barView(event.sender);
    if (!view || view.kind !== 'popout') return;
    const next = !view.window.isAlwaysOnTop();
    // Electron 45.4.1 on Windows leaves WS_EX_TOPMOST unset for default/'floating' on BaseWindow;
    // 'normal' toggles WS_EX_TOPMOST cleanly (re-verify when upgrading Electron).
    if (next && process.platform === 'win32') view.window.setAlwaysOnTop(true, 'normal');
    else view.window.setAlwaysOnTop(next);
    pushState(view, false);
  });
  ipcMain.on('titlebar:presenter', (event) => {
    const view = barView(event.sender);
    if (!view) return;
    // From the main window it opens a presenter window; in a pop-out it switches presenter mode.
    if (view.kind === 'main') popOut(view, { presenter: true });
    else setPresenter(view, !view.presenter);
  });
  ipcMain.on('titlebar:follow', (event) => {
    const view = barView(event.sender);
    if (!view) return;
    view.following = !view.following;
    pushState(view, false);
  });
  ipcMain.on('titlebar:display', (event) => { const view = barView(event.sender); if (view) chooseDisplay(view); });
  ipcMain.on('titlebar:zoom', (event, direction) => {
    const view = barView(event.sender);
    if (!view || !view.presenter) return;
    view.zoom = presenterModel.stepZoom(view.zoom, direction > 0 ? 1 : -1);
    applyPresenterCss(view);
    pushState(view, false);
  });
  ipcMain.on('titlebar:find', (event, request) => {
    const view = barView(event.sender);
    const target = activePageContents(view);
    const text = request && typeof request.text === 'string' ? request.text.slice(0, 200) : '';
    if (!target || !text) return;
    target.findInPage(text, { forward: request.forward !== false, findNext: Boolean(request.findNext) });
  });
  ipcMain.on('titlebar:stop-find', (event, keepOpen) => {
    const view = barView(event.sender);
    const target = activePageContents(view);
    if (!target) return;
    target.stopFindInPage('clearSelection');
    if (!keepOpen) target.focus();
  });
}

function listenToJarvisStatus() {
  const fromJarvisStatus = (event) => alive(mainWindow) && mainWindow.jarvisStatus && !mainWindow.jarvisStatus.webContents.isDestroyed()
    && event.sender === mainWindow.jarvisStatus.webContents;
  ipcMain.handle('jarvis-status:get', (event) => (fromJarvisStatus(event) ? publicJarvisStatus() : null));
  ipcMain.handle('jarvis-status:retry', async (event) => {
    if (!fromJarvisStatus(event)) return null;
    await restartJarvisCompanion();
    return publicJarvisStatus();
  });
  ipcMain.on('jarvis-status:open-settings', (event) => {
    if (fromJarvisStatus(event)) openSettings();
  });
}

// Writes from the planner page (stage edits, applies, refreshes) can change the title bar's counts, and
// a Jira refresh shows progress on the taskbar button while it runs.
const REFRESH = /^\/api\/jira\/(refresh|preview)$/;
function fromMainPage(details) {
  return alive(mainWindow) && details.webContentsId === mainWindow.page.webContents.id;
}
function isRefresh(details) {
  try { return details.method === 'POST' && REFRESH.test(new URL(details.url).pathname); } catch { return false; }
}
function setRefreshing(change) {
  refreshing = Math.max(0, refreshing + change);
  if (alive(mainWindow)) mainWindow.window.setProgressBar(refreshing ? 2 : -1); // 2: indeterminate
}
function watchWrites() {
  const filter = { urls: [`${origin}/api/*`] };
  session.defaultSession.webRequest.onBeforeRequest(filter, (details, callback) => {
    if (fromMainPage(details) && isRefresh(details)) setRefreshing(+1);
    callback({});
  });
  session.defaultSession.webRequest.onCompleted(filter, (details) => {
    if (fromMainPage(details) && isRefresh(details)) setRefreshing(-1);
    let route = '';
    try { route = new URL(details.url).pathname; } catch { route = ''; }
    if (details.statusCode >= 400 || !presenterModel.savesData(details.method, route)) return;
    // A change saved from any PI Planner window (the main one, a pop-out or a story window).
    if (jarvisContentsIds.has(details.webContentsId)) return;
    const fromApp = [...appViews].some((view) => alive(view) && view.page.webContents.id === details.webContentsId)
      || BrowserWindow.getAllWindows().some((window) => window.webContents.id === details.webContentsId);
    if (!fromApp) return;
    refreshSoon();
    followUp(details.webContentsId);
  });
  session.defaultSession.webRequest.onErrorOccurred(filter, (details) => {
    if (fromMainPage(details) && isRefresh(details)) setRefreshing(-1);
  });
}

// ---- Tray, quitting, restarting, settings ------------------------------------------------------
function showMain(url) {
  if (!origin) return;
  if (!alive(mainWindow)) {
    mainWindow = createMainWindow(url || `${origin}/`);
    return;
  }
  if (url) {
    if (mainWindow.activeWorkspace === 'jarvis') {
      mainWindow.activeWorkspace = 'planner';
      syncWorkspaceVisibility(mainWindow);
      pushState(mainWindow, false);
    }
    mainWindow.page.webContents.loadURL(url);
  }
  if (mainWindow.window.isMinimized()) mainWindow.window.restore();
  mainWindow.window.show();
  mainWindow.window.focus();
}

// ---- Quick find (global shortcut, from any app) --------------------------------------------------
const QUICK_SIZE = { width: 680, height: 440 };

function quickFindWindow() {
  if (quickFind && !quickFind.isDestroyed()) return quickFind;
  quickFind = new BrowserWindow({
    ...QUICK_SIZE, frame: false, resizable: false, minimizable: false, maximizable: false, alwaysOnTop: true,
    skipTaskbar: true, show: false, backgroundColor: '#FFFFFF', title: 'Quick find · PI Planner', webPreferences: webPreferences('quickfind'),
  });
  quickFind.on('blur', () => { if (!options.check && quickFind && !quickFind.isDestroyed()) quickFind.hide(); });
  quickFind.on('closed', () => { quickFind = null; });
  quickFind.loadURL(`${origin}/desktop/quick-find.html`);
  return quickFind;
}

function openQuickFind() {
  if (!origin) return null;
  const window = quickFindWindow();
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  window.setPosition(Math.round(area.x + (area.width - QUICK_SIZE.width) / 2), Math.round(area.y + area.height * 0.18));
  // Only an issue key leaves the clipboard, never the rest of what was copied.
  let copied = '';
  try { copied = String(clipboard.readText() || ''); } catch { copied = ''; }
  const prefill = quickFindModel.issueKeyIn(copied.slice(0, 2000));
  const send = () => { if (!window.isDestroyed()) window.webContents.send('quickfind:open', { prefill }); };
  if (window.webContents.isLoading()) window.webContents.once('did-finish-load', send);
  else send();
  if (options.check) window.showInactive();
  else {
    window.show();
    window.focus();
  }
  return window;
}

// Planning with the story in its search box (the box appears once the workspace has loaded).
function openInPlanning(key) {
  showMain(openUrl('planning', origin));
  if (!alive(mainWindow)) return;
  const page = mainWindow.page.webContents;
  const fill = `(()=>{const f=document.getElementById('search');if(!f)return false;f.value=${JSON.stringify(key)};`
    + "f.dispatchEvent(new Event('input',{bubbles:true}));f.focus();return true})()";
  const tries = (left) => page.executeJavaScript(fill).then((done) => {
    if (!done && left > 0) setTimeout(() => tries(left - 1), 500);
  }).catch(() => {});
  page.once('did-finish-load', () => tries(30));
}

function listenToQuickFind() {
  const fromQuickFind = (event) => quickFind && !quickFind.isDestroyed() && event.sender === quickFind.webContents;
  ipcMain.on('quickfind:close', (event) => { if (fromQuickFind(event)) quickFind.hide(); });
  ipcMain.on('quickfind:action', (event, request) => {
    if (!fromQuickFind(event) || !request || typeof request !== 'object') return;
    const key = typeof request.key === 'string' && new RegExp(`^${quickFindModel.KEY.source.replace(/\\b/g, '')}$`).test(request.key) ? request.key : '';
    const name = request.name;
    if (name === 'copyKey' && key) return clipboard.writeText(key);
    if (name === 'copyLink' && key) return clipboard.writeText(quickFindModel.jiraLink(key));
    if (name === 'planning' && key) openInPlanning(key);
    else if (name === 'story' && key) showMain(`${origin}/story/${encodeURIComponent(key)}`);
    else if (name === 'note' && key) {
      clipboard.writeText(key);
      showMain(`${origin}/planner.html?view=${encodeURIComponent('Meeting notes')}`);
    } else if (name === 'newStory') showMain(`${origin}/planner.html?view=${encodeURIComponent('Batch Issue Creator')}`);
    else if (name === 'signIn') showMain(`${origin}/login.html`);
    else return;
    quickFind.hide();
  });
  ipcMain.on('titlebar:quick-find', (event) => { if (barView(event.sender)) openQuickFind(); });
}

// ---- Outlook search pop-up (right-click an issue key → Search Outlook emails) ----------------------
// One small window beside the planner, reused for every key: a new key replaces the old search. It shows
// /desktop/outlook.html, the story page's Outlook search on its own. Mail is read through the local server
// (outlook_search.py), never stored, and only on this PC's desktop Outlook.
const OUTLOOK_SIZE = { width: 640, height: 780 };
const ISSUE_KEY = new RegExp(`^${quickFindModel.KEY.source.replace(/\b/g, '')}$`);

function openOutlookPopup(key) {
  if (!origin || !ISSUE_KEY.test(key)) return null;
  const url = `${origin}/desktop/outlook.html?key=${encodeURIComponent(key)}`;
  if (!outlookPopup || outlookPopup.isDestroyed()) {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = Math.min(OUTLOOK_SIZE.width, area.width), height = Math.min(OUTLOOK_SIZE.height, area.height - 40);
    outlookPopup = new BrowserWindow({
      width, height, x: Math.round(area.x + area.width - width - 24), y: Math.round(area.y + 24),
      minWidth: 420, minHeight: 460, icon: ICON, title: `Outlook · ${key} · PI Planner`, backgroundColor: '#FAFAFA',
      autoHideMenuBar: true, show: false, webPreferences: webPreferences('outlook'),
    });
    outlookPopup.once('ready-to-show', () => {
      if (!outlookPopup || outlookPopup.isDestroyed()) return;
      if (options.check) outlookPopup.showInactive(); else outlookPopup.show();
    });
    outlookPopup.on('closed', () => { outlookPopup = null; });
    outlookPopup.loadURL(url);
    return outlookPopup;
  }
  outlookPopup.loadURL(url);
  if (outlookPopup.isMinimized()) outlookPopup.restore();
  outlookPopup.show();
  outlookPopup.focus();
  return outlookPopup;
}

function listenToOutlookPopup() {
  ipcMain.on('outlook:popup', (event, key) => {
    // Only this app's own planner pages may ask; the preload gives the call to no other page.
    let from = '';
    try { from = new URL(event.senderFrame ? event.senderFrame.url : event.sender.getURL()).origin; } catch { from = ''; }
    if (from !== origin || typeof key !== 'string') return;
    openOutlookPopup(key.trim().toUpperCase());
  });
}

// The global shortcut from Settings. Test and check runs never take a key from the whole PC.
function registerQuickFind() {
  if (TEST_RUN) return;
  if (registeredShortcut) globalShortcut.unregister(registeredShortcut);
  registeredShortcut = '';
  const accelerator = globalAccelerator(settings.quickFindShortcut);
  if (!accelerator) {
    shortcutProblem = "That shortcut can't be used. Choose Ctrl or Alt with a letter, digit, F-key or Space.";
  } else {
    let taken = false;
    try { taken = globalShortcut.register(accelerator, openQuickFind); } catch { taken = false; }
    if (taken) {
      registeredShortcut = accelerator;
      shortcutProblem = '';
    } else {
      shortcutProblem = `${settings.quickFindShortcut.replace(/\+/g, ' + ')} is already used by another app. Choose another shortcut.`;
    }
  }
  if (alive(mainWindow)) pushState(mainWindow, false);
}

// ---- Notifications and pi-planner:// links ----------------------------------------------------
function notify({ title, body, link, actions }) {
  if (options.check || notices.isPaused(settings.notices.pausedUntil, Date.now()) || !Notification.isSupported()) return false;
  // Toast buttons open pi-planner:// links, which need the protocol registered (Settings › links).
  const xml = process.platform === 'win32' && settings.protocolLinks && !TEST_RUN;
  const toast = xml ? new Notification({ toastXml: toastXml({ title, body, launch: link, actions }) }) : new Notification({ title, body, silent: true });
  shownNotices.add(toast);
  toast.on('click', () => { shownNotices.delete(toast); if (link) handleDeepLink(link); });
  toast.on('close', () => shownNotices.delete(toast));
  toast.show();
  if (alive(mainWindow) && !mainWindow.window.isFocused()) mainWindow.window.flashFrame(true);
  return true;
}

function handleDeepLink(link) {
  const asked = parseDeepLink(link);
  if (!asked || !origin) return false;
  if (asked.action === 'jarvis') {
    showMain();
    switchWorkspace('jarvis', asked.route);
    return true;
  }
  if (asked.action === 'restart-jarvis') {
    if (settings.jarvis.enabled && jarvisState.state !== 'ready' && jarvisState.state !== 'starting') {
      restartJarvisCompanion();
    }
    return true;
  }
  if (asked.action === 'show') {
    showMain();
    if (alive(mainWindow) && mainWindow.activeWorkspace === 'jarvis') switchWorkspace('planner');
  } else if (asked.action === 'open') showMain(openUrl(asked.screen === 'sprint' && temporaryVersion() ? 'planning' : asked.screen, origin));
  else if (asked.action === 'story' && temporaryVersion()) openInPlanning(asked.key);
  else if (asked.action === 'story') showMain(`${origin}/story/${encodeURIComponent(asked.key)}`);
  else if (asked.action === 'drafts') {
    showMain();
    if (alive(mainWindow)) {
      if (mainWindow.activeWorkspace === 'jarvis') switchWorkspace('planner');
      openDrafts(mainWindow);
    }
  } else if (asked.action === 'restart' && serverStopped) restartServer();
  return true;
}

// The taskbar jump list; the temporary version gets no Sprint view task.
function applyJumpList(temporary) {
  jumpListTemporary = temporary;
  if (TEST_RUN) return;
  app.setUserTasks(jumpTasks({ exe: process.execPath, appPath: app.isPackaged ? '' : app.getAppPath(), icon: ICON, temporary }));
}

const temporaryVersion = () => Boolean(latestStatus && latestStatus.temporary);

function applyProtocol() {
  if (TEST_RUN) return;
  const args = app.isPackaged ? [] : [app.getAppPath()];
  if (settings.protocolLinks) app.setAsDefaultProtocolClient('pi-planner', process.execPath, args);
  else app.removeAsDefaultProtocolClient('pi-planner', process.execPath, args);
}

// Windows shows a desktop app's notifications only when a Start Menu shortcut carries its app id. There
// is no installer, so the app keeps "PI Planner 5 Desktop" in the Start Menu pointing at itself.
function ensureStartMenuShortcut() {
  if (TEST_RUN || process.platform !== 'win32') return;
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'PI Planner 5 Desktop.lnk');
  try {
    shell.writeShortcutLink(link, fs.existsSync(link) ? 'update' : 'create', {
      target: process.execPath, args: app.isPackaged ? '' : `"${app.getAppPath()}"`, appUserModelId: 'PIPlanner5.Desktop',
      icon: ICON, iconIndex: 0, description: 'PI Planner 5 Desktop',
    });
  } catch {
    // Without it, Windows may not show the notifications; everything else works.
  }
}

// Once a day after 09:00: sprint start and end (basket 2603 calendar) and the unapplied-edits reminder.
function dailyChecks() {
  if (options.check) return;
  const now = Date.now();
  if (new Date(now).getHours() < 9) return;
  let schedule = [];
  try { schedule = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'basket_schedule.json'), 'utf8')); } catch { schedule = []; }
  for (const notice of notices.calendarNotices(schedule, notices.localDay(now), settings.notifications, settings.notices.notified)) {
    const screen = notice.open === 'sprint' && temporaryVersion() ? 'planning' : notice.open;
    const link = `pi-planner://open/${screen}`;
    const body = screen === 'planning' && notice.open === 'sprint' ? notice.body.replace('Sprint view', 'Planning') : notice.body;
    notify({ title: notice.title, body, link, actions: [{ label: screen === 'sprint' ? 'Open Sprint view' : 'Open Planning', link }, { label: 'Dismiss', link: '' }] });
    // Recorded even while paused: a pause skips these, it does not save them for later.
    updateSettings({ notices: { notified: [...settings.notices.notified, notice.key] } });
  }
  const reminder = notices.reminderNotice(latestStatus, now, settings.notifications, settings.notices.reminderDay);
  if (reminder) {
    notify({ title: reminder.title, body: reminder.body, link: 'pi-planner://drafts',
      actions: [{ label: 'Open drafts', link: 'pi-planner://drafts' }, { label: 'Dismiss', link: '' }] });
    updateSettings({ notices: { reminderDay: reminder.key } });
  }
}

function menuTemplate(items) {
  return items.map((item) => {
    if (item.type === 'separator') return item;
    if (item.submenu) return { label: item.label, enabled: item.enabled, submenu: menuTemplate(item.submenu) };
    return { label: item.label, enabled: item.enabled, click: () => runTrayItem(item.id) };
  });
}

function updateTrayTooltip() {
  if (tray) tray.setToolTip(tooltip(latestStatus, publicJarvisSummary()));
}

function refreshJarvisStatusView() {
  if (!alive(mainWindow) || !mainWindow.jarvisStatus || mainWindow.jarvisStatus.webContents.isDestroyed()) return;
  mainWindow.jarvisStatus.webContents.executeJavaScript("window.dispatchEvent(new Event('focus'))").catch(() => {});
}

function safeJarvisRouteFromEvent(data) {
  if (!data || typeof data !== 'object') return 'dashboard';
  if (typeof data.route === 'string') {
    const candidate = data.route.trim().toLowerCase();
    return JARVIS_SAFE_ROUTES.has(candidate) ? candidate : 'dashboard';
  }
  const kind = String(data.kind || '').toLowerCase();
  if (data.approval_id || kind.includes('approval')) return 'approvals';
  if (data.objective_id || kind.includes('objective')) return 'objectives';
  if (data.conversation_id) return 'conversations';
  return 'dashboard';
}

function stopJarvisMonitoring() {
  if (jarvisReconnectTimer) {
    clearTimeout(jarvisReconnectTimer);
    jarvisReconnectTimer = null;
  }
  if (jarvisOverviewTimer) {
    clearInterval(jarvisOverviewTimer);
    jarvisOverviewTimer = null;
  }
  if (jarvisNotificationSub) {
    const sub = jarvisNotificationSub;
    jarvisNotificationSub = null;
    sub.close();
  }
  jarvisAutomationBusyGen = null;
  jarvisReconnectAttempts = 0;
}

async function refreshJarvisOverview(expectedGen = jarvisGeneration, expectedOrigin = jarvisOrigin, expectedToken = jarvisSessionToken) {
  if (!expectedOrigin || !expectedToken || expectedGen !== jarvisGeneration || jarvisOrigin !== expectedOrigin || jarvisState.state !== 'ready') {
    return null;
  }
  try {
    const overview = await jarvisServer.fetchOverview(expectedOrigin, expectedToken);
    if (!overview || expectedGen !== jarvisGeneration || jarvisOrigin !== expectedOrigin || jarvisState.state !== 'ready') {
      return null;
    }
    const prevKey = JSON.stringify(publicJarvisSummary());
    const counts = overview.counts || {};
    jarvisState = {
      ...jarvisState,
      mode: typeof overview.mode === 'string' ? overview.mode : jarvisState.mode,
      pipeOk: overview.ipc ? Boolean(overview.ipc.running) : jarvisState.pipeOk,
      automationPaused: Boolean(overview.automation_paused),
      pendingApprovals: Math.max(0, Math.floor(Number(counts.pending_approvals) || 0)),
      unreadInbox: Math.max(0, Math.floor(Number(counts.unread_inbox ?? overview.unread_inbox_count) || 0)),
    };
    const nextKey = JSON.stringify(publicJarvisSummary());
    if (nextKey !== prevKey) {
      updateTrayTooltip();
      if (alive(mainWindow)) pushState(mainWindow, false);
    }
    return overview;
  } catch {
    return null;
  }
}

function startJarvisMonitoring(gen, targetOrigin, token) {
  stopJarvisMonitoring();
  jarvisOverviewTimer = setInterval(() => {
    refreshJarvisOverview(gen, targetOrigin, token);
  }, JARVIS_OVERVIEW_POLL_MS);
  if (jarvisOverviewTimer.unref) jarvisOverviewTimer.unref();

  const isCurrent = () => gen === jarvisGeneration && !quitting && settings.jarvis.enabled && jarvisOrigin === targetOrigin && jarvisState.state === 'ready';

  const connectNotifications = () => {
    if (!isCurrent()) return;
    if (jarvisNotificationSub) {
      const oldSub = jarvisNotificationSub;
      jarvisNotificationSub = null;
      oldSub.close();
    }
    jarvisNotificationSub = jarvisServer.subscribeNotifications({
      baseUrl: targetOrigin,
      sessionToken: token,
      cursor: jarvisNotificationCursor,
      onEvent: (ev) => {
        if (!isCurrent()) return;
        jarvisReconnectAttempts = 0;
        if (ev && ev.id !== null && ev.id !== undefined) {
          const seq = Number.parseInt(String(ev.id), 10);
          if (Number.isInteger(seq) && seq > jarvisNotificationCursor) jarvisNotificationCursor = seq;
        }
        refreshJarvisOverview(gen, targetOrigin, token);
        if (ev && ev.event === 'notification' && ev.data && typeof ev.data === 'object') {
          if (settings.jarvis.notifications && !notices.isPaused(settings.notices.pausedUntil, Date.now())) {
            const safeRoute = safeJarvisRouteFromEvent(ev.data);
            const link = `pi-planner://jarvis/${safeRoute}`;
            if (parseDeepLink(link)) {
              const title = String(ev.data.title || 'Jarvis').slice(0, 120);
              const body = String(ev.data.body || ev.data.message || '').slice(0, 400);
              notify({
                title,
                body,
                link,
                actions: [{ label: 'Open Jarvis', link }, { label: 'Dismiss', link: '' }],
              });
            }
          }
        }
      },
      onError: () => {
        jarvisNotificationSub = null;
        if (!isCurrent() || jarvisReconnectTimer) return;
        const delay = Math.min(JARVIS_SSE_MAX_BACKOFF_MS, JARVIS_SSE_MIN_BACKOFF_MS * (2 ** jarvisReconnectAttempts));
        jarvisReconnectAttempts = Math.min(jarvisReconnectAttempts + 1, 10);
        jarvisReconnectTimer = setTimeout(() => {
          jarvisReconnectTimer = null;
          connectNotifications();
        }, delay);
        if (jarvisReconnectTimer.unref) jarvisReconnectTimer.unref();
      },
    });
  };

  refreshJarvisOverview(gen, targetOrigin, token);
  connectNotifications();
}

function toggleJarvisAutomation() {
  if (jarvisAutomationBusyGen === jarvisGeneration) return Promise.resolve(false);
  if (!settings.jarvis.enabled || jarvisState.state !== 'ready' || !jarvisOrigin || !jarvisSessionToken) {
    return Promise.resolve(false);
  }
  let target;
  try {
    target = new URL(jarvisState.automationPaused ? '/api/automation/resume' : '/api/automation/pause', jarvisOrigin);
  } catch {
    return Promise.resolve(false);
  }
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port) return Promise.resolve(false);
  const expectedGen = jarvisGeneration;
  const expectedOrigin = jarvisOrigin;
  const token = jarvisSessionToken;
  jarvisAutomationBusyGen = expectedGen;
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (jarvisAutomationBusyGen === expectedGen) jarvisAutomationBusyGen = null;
      resolve(ok);
    };
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      timeout: 4000,
      headers: { Authorization: `Bearer ${token}`, 'Content-Length': 0 },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        if (!res.complete || res.statusCode !== 200 || expectedGen !== jarvisGeneration || jarvisOrigin !== expectedOrigin || jarvisState.state !== 'ready') {
          finish(false);
          return;
        }
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.automation_paused === 'boolean') {
            jarvisState = { ...jarvisState, automationPaused: parsed.automation_paused };
            updateTrayTooltip();
            if (alive(mainWindow)) pushState(mainWindow, false);
          }
        } catch { /* refreshJarvisOverview reconciles state */ }
        refreshJarvisOverview(expectedGen, expectedOrigin, token);
        finish(true);
      });
      res.on('close', () => {
        if (!res.complete) finish(false);
      });
      res.on('error', () => finish(false));
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
    req.end();
  });
}

function ensureTray() {
  if (tray) return tray;
  tray = new Tray(ICON);
  updateTrayTooltip();
  tray.on('click', () => showMain());
  tray.on('right-click', () => {
    const items = trayItems({ status: latestStatus, server: { owned: Boolean(ownServer) || serverStopped, url: origin },
      paused: notices.isPaused(settings.notices.pausedUntil, Date.now()), shortcut: registeredShortcut ? settings.quickFindShortcut : '',
      jarvis: publicJarvisSummary() });
    tray.popUpContextMenu(Menu.buildFromTemplate(menuTemplate(items)));
  });
  return tray;
}

function runTrayItem(id) {
  if (id === 'pauseHour' || id === 'pauseTomorrow') updateSettings({ notices: { pausedUntil: notices.pausedUntil(id === 'pauseHour' ? 'hour' : 'tomorrow', Date.now()) } });
  else if (id === 'resume') updateSettings({ notices: { pausedUntil: 0 } });
  else if (id === 'open') showMain();
  else if (id === 'quickFind') openQuickFind();
  else if (id === 'planning' || id === 'sprint') showMain(openUrl(id, origin));
  else if (id === 'newWindow') openLocalWindow(`${origin}/`);
  else if (id === 'openBrowser') openExternal(`${origin}/`);
  else if (id === 'openJarvis') { showMain(); switchWorkspace('jarvis'); }
  else if (id === 'jarvisQuickCapture') { showMain(); switchWorkspace('jarvis', 'quick-capture'); }
  else if (id === 'jarvisApprovals') { showMain(); switchWorkspace('jarvis', 'approvals'); }
  else if (id === 'jarvisNewWindow') openJarvisPopout();
  else if (id === 'jarvisToggleAutomation') toggleJarvisAutomation();
  else if (id === 'jarvisDiagnostics') { showMain(); switchWorkspace('jarvis', 'diagnostics'); }
  else if (id === 'restartJarvis') restartJarvisCompanion();
  else if (id === 'settings') openSettings();
  else if (id === 'restart') restartServer();
  else if (id === 'quit') requestQuit();
}

function trayNotice() {
  if (settings.trayNoticeShown || options.check || !tray) return;
  tray.displayBalloon({ title: 'PI Planner is still running', content: 'Closing the window keeps PI Planner in the tray. Quit from the tray icon.', iconType: 'info' });
  updateSettings({ trayNoticeShown: true });
}

// Quit from the tray, or a close with "Quit PI Planner" chosen: warn about unapplied edits first.
// The launcher's --quit, the launcher gone and Windows signing out quit without asking: drafts are kept.
async function requestQuit() {
  const warning = quitWarning(latestStatus && latestStatus.connected ? latestStatus.unapplied : 0);
  if (warning && !options.check) {
    const parent = alive(mainWindow) && mainWindow.window.isVisible() ? mainWindow.window : undefined;
    const { response } = await dialog.showMessageBox(parent, { type: 'warning', title: 'PI Planner', noLink: true, ...warning });
    if (response === warning.cancelId) return;
    if (response === 1) {
      showMain();
      if (alive(mainWindow)) openDrafts(mainWindow);
      return;
    }
  }
  if (!options.check && !(await pagesAllowLeaving())) return;
  app.quit();
}

// Before quitting on request: each page gets its "leave this page?" question; Stay keeps everything.
// Extra windows go first and the main page last, so a Stay leaves the main window working.
async function pagesAllowLeaving() {
  leaveRefused = false;
  const own = new Set([quickFind, settingsWindow].filter((w) => w && !w.isDestroyed()).map((w) => w.webContents));
  const pages = [
    ...BrowserWindow.getAllWindows().map((window) => window.webContents).filter((contents) => !own.has(contents)),
    ...[...appViews].filter((view) => view !== mainWindow && alive(view)).map((view) => view.page.webContents),
    ...(alive(mainWindow) ? [mainWindow.page.webContents] : []),
  ];
  for (const contents of pages) {
    if (contents.isDestroyed()) continue;
    const gone = new Promise((resolve) => contents.once('destroyed', () => resolve(true)));
    contents.close({ waitForBeforeUnload: true });
    await withTimeout(gone, 5000, true);
    if (leaveRefused) return false;
  }
  return true;
}

function updateSettings(change) {
  const next = normalize({
    ...settings, ...change,
    notifications: { ...settings.notifications, ...((change && change.notifications) || {}) },
    presenter: { ...settings.presenter, ...((change && change.presenter) || {}) },
    notices: { ...settings.notices, ...((change && change.notices) || {}) },
    jarvis: { ...settings.jarvis, ...((change && change.jarvis) || {}) },
  });
  const login = next.startWithWindows !== settings.startWithWindows;
  const protocol = next.protocolLinks !== settings.protocolLinks;
  const shortcut = next.quickFindShortcut !== settings.quickFindShortcut;
  const jarvisToggled = next.jarvis.enabled !== settings.jarvis.enabled;
  settings = next;
  if (options.check) return settings;
  saveSettings(SETTINGS_FILE, settings);
  if (login) applyLoginItem();
  if (protocol) applyProtocol();
  if (shortcut && typeof registerQuickFind === 'function') registerQuickFind();
  if (jarvisToggled && origin) {
    if (settings.jarvis.enabled) startJarvisCompanion();
    else stopJarvisCompanion({ disabled: true });
  }
  return settings;
}

function applyLoginItem() {
  if (TEST_RUN) return;
  const args = app.isPackaged ? ['--hidden'] : [app.getAppPath(), '--hidden'];
  app.setLoginItemSettings({ openAtLogin: settings.startWithWindows, path: process.execPath, args });
}

function displays() {
  return screen.getAllDisplays().map((display, index) => ({
    id: String(display.id),
    label: `Display ${index + 1}${display.label ? ` · ${display.label}` : ''} (${display.size.width} × ${display.size.height})`,
  }));
}

function openSettings() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }
  settingsWindow = new BrowserWindow({
    width: 960, height: 860, minWidth: 720, minHeight: 600, icon: ICON, title: 'Desktop settings · PI Planner',
    backgroundColor: '#FAFAFA', show: !options.check, webPreferences: webPreferences('settings'),
  });
  settingsWindow.on('closed', () => { settingsWindow = null; });
  settingsWindow.loadURL(`${origin}/desktop/settings.html`);
  return settingsWindow;
}

function listenToSettings() {
  const fromSettings = (event) => settingsWindow && !settingsWindow.isDestroyed() && event.sender === settingsWindow.webContents;
  ipcMain.handle('settings:get', (event) => (fromSettings(event) ? { settings, displays: displays(), shortcutProblem } : null));
  ipcMain.handle('settings:set', (event, change) => {
    if (!fromSettings(event) || !change || typeof change !== 'object') return { settings, displays: displays(), shortcutProblem };
    updateSettings(change);
    return { settings, displays: displays(), shortcutProblem };
  });
}

// Windows know the server's address from when they opened (their desktop bridge checks it), so after a
// restart on another port they are opened again there, where they were, in the same state.
function reopenWindowsAt(before) {
  for (const extra of [quickFind, settingsWindow]) if (extra && !extra.isDestroyed()) extra.destroy();
  for (const view of [...appViews]) {
    if (!alive(view)) continue;
    const url = view.page.webContents.getURL().replace(before, origin);
    const wasMain = view === mainWindow;
    const wasActiveWorkspace = wasMain ? view.activeWorkspace : 'planner';
    const visible = view.window.isVisible();
    const presenter = view.presenter;
    const bounds = view.window.getBounds();
    view.window.destroy();
    const next = createAppWindow(url.startsWith(origin) ? url : `${origin}/`, { hidden: !visible, kind: wasMain ? 'main' : 'popout' });
    next.window.setBounds(bounds);
    if (wasMain) {
      mainWindow = next;
      jarvisLoaded = false;
      if (wasActiveWorkspace === 'jarvis') switchWorkspace('jarvis');
    }
    if (presenter) setPresenter(next, true);
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (isJarvisContents(window.webContents)) continue;
    const contents = window.webContents;
    if (!contents.isDestroyed()) contents.loadURL(contents.getURL().replace(before, origin));
  }
}

function pushBridgeToJarvis() {
  if (!ownJarvis || !origin || !activeDatabaseId) return false;
  const port = Number(new URL(origin).port);
  const bridge = jarvisServer.readBridgeToken(STATE, {
    databaseId: activeDatabaseId,
    port,
    tokenFile: bridgeTokenFile || undefined,
  });
  if (!bridge) return false;
  return jarvisServer.sendCommand(ownJarvis, {
    cmd: 'update_pi_planner',
    base_url: bridge.base_url,
    token: bridge.token,
  });
}

async function restartServer() {
  if ((!ownServer && !serverStopped) || restarting) return;
  restarting = true;
  const port = Number(new URL(origin).port);
  try {
    if (ownServer) await server.stopServer(ownServer);
    ownServer = null;
    const url = await startOwnServer(port);
    serverStopped = false;
    const before = origin;
    setPlannerOrigin(new URL(url).origin);
    watchWrites();
    pushBridgeToJarvis();
    if (origin !== before) {
      reopenWindowsAt(before);
    } else if (alive(mainWindow)) {
      mainWindow.page.webContents.reload();
    }
  } catch (error) {
    serverStopped = true;
    dialog.showErrorBox('PI Planner could not restart its server', [error.message, '', ...(error.lines || [])].join('\n'));
  } finally {
    restarting = false;
  }
}

// ---- Window -----------------------------------------------------------------------------------
function saveWindow(view) {
  if (view && !view.window.isDestroyed() && !options.check) {
    windowState.saveState(WINDOW_STATE, { bounds: view.window.getNormalBounds(), maximized: view.window.isMaximized() });
  }
}

// Every window with the PI Planner title bar: the main one and pop-outs (each a BaseWindow holding a
// title bar view above the planner page view).
const appViews = new Set();

function viewOf(contents) {
  for (const view of appViews) {
    if (!alive(view)) continue;
    if (view.bar.webContents === contents || view.page.webContents === contents) return view;
    if (view.jarvis && !view.jarvis.webContents.isDestroyed() && view.jarvis.webContents === contents) return view;
    if (view.jarvisStatus && !view.jarvisStatus.webContents.isDestroyed() && view.jarvisStatus.webContents === contents) return view;
  }
  return null;
}

function syncWorkspaceVisibility(view) {
  if (!view || !view.jarvis || !view.jarvisStatus) return;
  const onJarvis = view.activeWorkspace === 'jarvis';
  const showLive = onJarvis && jarvisState.enabled && jarvisState.state === 'ready' && Boolean(jarvisOrigin);
  if (!view.page.webContents.isDestroyed()) view.page.setVisible(!onJarvis);
  if (!view.jarvis.webContents.isDestroyed()) view.jarvis.setVisible(showLive);
  if (!view.jarvisStatus.webContents.isDestroyed()) view.jarvisStatus.setVisible(onJarvis && !showLive);
}

async function loadJarvisIntoView(view, routeHash = '') {
  if (!alive(view) || !view.jarvis || view.jarvis.webContents.isDestroyed()) return;
  if (!settings.jarvis.enabled || jarvisState.state !== 'ready' || !jarvisOrigin || !jarvisSessionToken) return;
  const expectedOrigin = jarvisOrigin;
  const expectedGen = jarvisGeneration;
  try {
    const launchUrl = await jarvisServer.fetchBootstrapUrl(expectedOrigin, jarvisSessionToken, routeHash || '');
    if (!alive(view) || !view.jarvis || view.jarvis.webContents.isDestroyed()) return;
    if (jarvisGeneration !== expectedGen || jarvisOrigin !== expectedOrigin) return;
    jarvisLoaded = true;
    view.jarvis.webContents.loadURL(launchUrl);
  } catch {
    if (jarvisGeneration !== expectedGen || jarvisOrigin !== expectedOrigin) return;
    stopJarvisMonitoring();
    jarvisLoaded = false;
    jarvisState = {
      ...jarvisState,
      state: 'unavailable',
      pipeOk: false,
      pendingApprovals: 0,
      unreadInbox: 0,
      automationPaused: false,
      code: 'STARTUP_FAILED',
      reason: 'Could not open an authenticated session to Jarvis.',
    };
    updateTrayTooltip();
    syncWorkspaceVisibility(view);
    refreshJarvisStatusView();
    pushState(view, false);
  }
}

function switchWorkspace(name, routeHash) {
  if (!origin) return;
  const target = name === 'jarvis' ? 'jarvis' : 'planner';
  if (!alive(mainWindow)) mainWindow = createMainWindow(`${origin}/`);
  const previous = activePageContents(mainWindow);
  const changed = mainWindow.activeWorkspace !== target;
  if (changed && previous && !previous.isDestroyed()) previous.stopFindInPage('clearSelection');
  mainWindow.activeWorkspace = target;
  syncWorkspaceVisibility(mainWindow);
  if (target === 'jarvis') {
    if (!settings.jarvis.enabled) {
      pendingJarvisRoute = '';
      jarvisState = { ...EMPTY_JARVIS_STATE, enabled: false, code: 'DISABLED', reason: sanitizedJarvisReason('DISABLED') };
      syncWorkspaceVisibility(mainWindow);
    } else if (jarvisState.state === 'ready' && jarvisOrigin) {
      const targetRoute = routeHash || pendingJarvisRoute || '';
      pendingJarvisRoute = '';
      if (targetRoute || !jarvisLoaded) loadJarvisIntoView(mainWindow, targetRoute);
      else if (mainWindow.jarvis && !mainWindow.jarvis.webContents.isDestroyed()) readJarvisColorScheme(mainWindow.jarvis.webContents);
    } else {
      if (routeHash) pendingJarvisRoute = routeHash;
      if (jarvisState.state === 'stopped' && !jarvisStartPromise && !options.check) startJarvisCompanion();
    }
  }
  pushState(mainWindow, false);
  const active = activePageContents(mainWindow);
  if (active && !active.isDestroyed()) active.focus();
}

function openJarvisWindowAt(url) {
  if (!jarvisOrigin || classify(url, jarvisOrigin) !== 'local') return null;
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 720,
    minHeight: 520,
    icon: ICON,
    title: 'Jarvis · PI Planner',
    backgroundColor: (jarvisColorScheme || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')) === 'dark' ? '#0F141B' : '#F4F6F8',
    autoHideMenuBar: true,
    webPreferences: jarvisWebPreferences(),
  });
  registerJarvisContents(win.webContents);
  jarvisPopouts.add(win);
  win.webContents.on('did-finish-load', () => readJarvisColorScheme(win.webContents));
  win.on('closed', () => jarvisPopouts.delete(win));
  win.loadURL(url);
  return win;
}

async function openJarvisPopout(routeHash = '') {
  if (!settings.jarvis.enabled || jarvisState.state !== 'ready' || !jarvisOrigin || !jarvisSessionToken) {
    showMain();
    switchWorkspace('jarvis', routeHash);
    return null;
  }
  const expectedOrigin = jarvisOrigin;
  const expectedGen = jarvisGeneration;
  try {
    const launchUrl = await jarvisServer.fetchBootstrapUrl(expectedOrigin, jarvisSessionToken, routeHash || '');
    if (jarvisGeneration !== expectedGen || jarvisOrigin !== expectedOrigin) return null;
    return openJarvisWindowAt(launchUrl);
  } catch {
    showMain();
    switchWorkspace('jarvis', routeHash);
    return null;
  }
}

function closeJarvisPopouts() {
  for (const win of [...jarvisPopouts]) {
    if (!win.isDestroyed()) win.destroy();
  }
  jarvisPopouts.clear();
}

function trackJarvisStop(child) {
  if (!child) return jarvisStopping || Promise.resolve();
  const stopping = jarvisServer.stopJarvis(child).catch(() => {});
  const previous = jarvisStopping;
  const next = previous ? Promise.all([previous, stopping]).then(() => undefined) : stopping;
  jarvisStopping = next;
  next.finally(() => {
    if (jarvisStopping === next) jarvisStopping = null;
  });
  return next;
}

async function stopJarvisCompanion({ disabled = false } = {}) {
  jarvisGeneration += 1;
  stopJarvisMonitoring();
  jarvisNotificationCursor = 0;
  const child = ownJarvis;
  ownJarvis = null;
  jarvisStartPromise = null;
  setJarvisOrigin('');
  jarvisSessionToken = '';
  jarvisLoaded = false;
  pendingJarvisRoute = '';
  closeJarvisPopouts();
  jarvisState = {
    ...EMPTY_JARVIS_STATE,
    enabled: !disabled,
    state: 'stopped',
    code: disabled ? 'DISABLED' : 'STOPPED',
    reason: disabled ? sanitizedJarvisReason('DISABLED') : '',
  };
  updateTrayTooltip();
  if (alive(mainWindow)) {
    syncWorkspaceVisibility(mainWindow);
    refreshJarvisStatusView();
    pushState(mainWindow, false);
  }
  await trackJarvisStop(child);
}

function startJarvisCompanion() {
  if (!settings.jarvis.enabled) {
    stopJarvisMonitoring();
    jarvisState = { ...EMPTY_JARVIS_STATE, enabled: false, code: 'DISABLED', reason: sanitizedJarvisReason('DISABLED') };
    updateTrayTooltip();
    if (alive(mainWindow)) {
      syncWorkspaceVisibility(mainWindow);
      refreshJarvisStatusView();
      pushState(mainWindow, false);
    }
    return Promise.resolve(null);
  }
  if (jarvisStartPromise) return jarvisStartPromise;
  const gen = ++jarvisGeneration;
  stopJarvisMonitoring();
  jarvisNotificationCursor = 0;
  setJarvisOrigin('');
  jarvisSessionToken = '';
  jarvisLoaded = false;
  jarvisState = { ...EMPTY_JARVIS_STATE, enabled: true, state: 'starting' };
  updateTrayTooltip();
  if (alive(mainWindow)) {
    syncWorkspaceVisibility(mainWindow);
    refreshJarvisStatusView();
    pushState(mainWindow, false);
  }
  const run = (async () => {
    try {
      while (jarvisStopping) {
        await jarvisStopping;
      }
      if (gen !== jarvisGeneration || quitting || !settings.jarvis.enabled) return null;
      const python = server.pythonCommand({ python: options.python, env: process.env });
      const jarvisRoot = path.join(REPO, 'jarvis');
      const jarvisSrc = path.join(jarvisRoot, 'src');
      const env = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' };
      const pyEntries = [jarvisSrc, jarvisRoot];
      if (env.PYTHONPATH) pyEntries.push(env.PYTHONPATH);
      env.PYTHONPATH = pyEntries.join(path.delimiter);
      const port = origin ? Number(new URL(origin).port) : 0;
      const bridge = activeDatabaseId && port
        ? jarvisServer.readBridgeToken(STATE, { databaseId: activeDatabaseId, port, tokenFile: bridgeTokenFile || undefined })
        : null;
      const sessionToken = crypto.randomBytes(32).toString('base64url');
      const args = jarvisServer.jarvisArgs({
        prefix: python.prefix,
        dataDir: options.check ? path.join(app.getPath('userData'), 'jarvis-data') : (process.env.JARVIS_DATA_DIR || undefined),
        mode: options.check ? 'production' : undefined,
        noIpc: options.check,
        noHermes: options.check,
      });
      const started = await jarvisServer.startJarvis({
        command: python.command,
        args,
        cwd: REPO,
        env,
        sessionToken,
        piPlanner: bridge,
        onSpawn: (child) => {
          if (gen === jarvisGeneration) ownJarvis = child;
        },
      });
      if (gen !== jarvisGeneration || quitting || !settings.jarvis.enabled) {
        if (ownJarvis === started.child) ownJarvis = null;
        await trackJarvisStop(started.child);
        return null;
      }
      ownJarvis = started.child;
      jarvisSessionToken = sessionToken;
      jarvisLoaded = false;
      setJarvisOrigin(started.origin);
      const info = started.info || {};
      jarvisState = {
        enabled: true,
        state: 'ready',
        mode: String(info.mode || ''),
        pipeOk: Boolean(info.pipe),
        pendingApprovals: 0,
        unreadInbox: 0,
        automationPaused: false,
        code: '',
        reason: '',
        version: String(info.version || ''),
      };
      const spawned = started.child;
      spawned.on('exit', () => {
        if (ownJarvis !== spawned || gen !== jarvisGeneration || quitting || options.check) return;
        stopJarvisMonitoring();
        jarvisNotificationCursor = 0;
        ownJarvis = null;
        setJarvisOrigin('');
        jarvisSessionToken = '';
        jarvisLoaded = false;
        pendingJarvisRoute = '';
        closeJarvisPopouts();
        jarvisState = {
          ...EMPTY_JARVIS_STATE,
          enabled: settings.jarvis.enabled,
          state: 'unavailable',
          code: 'STOPPED',
          reason: sanitizedJarvisReason('STOPPED'),
        };
        updateTrayTooltip();
        if (alive(mainWindow)) {
          syncWorkspaceVisibility(mainWindow);
          refreshJarvisStatusView();
          pushState(mainWindow, false);
        }
        notify({
          title: 'Jarvis stopped',
          body: 'Restart Jarvis to resume background assistance.',
          link: 'pi-planner://restart-jarvis',
          actions: [{ label: 'Restart Jarvis', link: 'pi-planner://restart-jarvis' }, { label: 'Dismiss', link: '' }],
        });
      });
      say(`Jarvis companion ready (${jarvisState.mode || 'ready'}).`);
      updateTrayTooltip();
      if (alive(mainWindow)) {
        syncWorkspaceVisibility(mainWindow);
        if (mainWindow.activeWorkspace === 'jarvis') {
          const targetRoute = pendingJarvisRoute;
          pendingJarvisRoute = '';
          loadJarvisIntoView(mainWindow, targetRoute);
        }
        pushState(mainWindow, false);
      }
      startJarvisMonitoring(gen, started.origin, sessionToken);
      return started;
    } catch (error) {
      if (gen !== jarvisGeneration || quitting) return null;
      stopJarvisMonitoring();
      jarvisNotificationCursor = 0;
      ownJarvis = null;
      setJarvisOrigin('');
      jarvisSessionToken = '';
      jarvisLoaded = false;
      pendingJarvisRoute = '';
      const rawCode = error && typeof error.code === 'string' ? error.code : 'STARTUP_FAILED';
      const code = ['PIPE_IN_USE', 'MISSING_DEPENDENCY', 'STARTUP_FAILED'].includes(rawCode) ? rawCode : 'STARTUP_FAILED';
      jarvisState = {
        ...EMPTY_JARVIS_STATE,
        enabled: true,
        state: 'unavailable',
        code,
        reason: sanitizedJarvisReason(code),
      };
      updateTrayTooltip();
      say(`Jarvis unavailable (${code}); PI Planner continues normally.`);
      if (alive(mainWindow)) {
        syncWorkspaceVisibility(mainWindow);
        refreshJarvisStatusView();
        pushState(mainWindow, false);
      }
      return null;
    } finally {
      if (jarvisStartPromise === run) jarvisStartPromise = null;
    }
  })();
  jarvisStartPromise = run;
  return run;
}

async function restartJarvisCompanion() {
  await stopJarvisCompanion({ disabled: !settings.jarvis.enabled });
  if (settings.jarvis.enabled && !options.check) return startJarvisCompanion();
  return null;
}

function stopOwnedProcesses() {
  const tasks = [];
  const py = ownServer;
  const jv = ownJarvis;
  ownServer = null;
  ownJarvis = null;
  if (py) tasks.push(server.stopServer(py));
  if (jv) tasks.push(trackJarvisStop(jv));
  else if (jarvisStopping) tasks.push(jarvisStopping);
  return Promise.all(tasks);
}

function popOutBounds() {
  const displays = screen.getAllDisplays();
  const remembered = options.check ? null : (windowState.loadState(POPOUT_STATE) || {})[windowState.layoutKey(displays)];
  if (remembered) {
    const restored = windowState.restoreBounds({ bounds: remembered, maximized: false }, displays);
    if (restored.bounds.x !== undefined) return restored.bounds;
  }
  const preferred = screen.getAllDisplays().find((display) => String(display.id) === settings.presenter.display);
  const near = alive(mainWindow) ? mainWindow.window.getBounds() : null;
  if (!preferred && near) return { x: near.x + 40, y: near.y + 40, width: 1280, height: 800 };
  return { width: 1280, height: 800 };
}

function createAppWindow(url, { hidden = false, kind = 'main' } = {}) {
  const popout = kind === 'popout';
  const saved = options.check || popout ? null : windowState.loadState(WINDOW_STATE);
  const restored = popout ? { bounds: popOutBounds(), maximized: false } : windowState.restoreBounds(saved, screen.getAllDisplays());
  const window = new BaseWindow({
    ...restored.bounds,
    minWidth: windowState.MIN.width,
    minHeight: windowState.MIN.height,
    icon: ICON,
    title: 'PI Planner',
    backgroundColor: LIGHT_CHROME.color,
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: chrome.overlayColors(LIGHT_CHROME),
  });
  const bar = new WebContentsView({ webPreferences: webPreferences('titlebar') });
  const page = new WebContentsView({ webPreferences: webPreferences('page') });
  contentsOrigins.set(bar.webContents.id, origin);
  contentsOrigins.set(page.webContents.id, origin);
  let jarvis = null;
  let jarvisStatus = null;
  window.contentView.addChildView(page);
  if (!popout) {
    jarvis = new WebContentsView({ webPreferences: jarvisWebPreferences() });
    jarvisStatus = new WebContentsView({ webPreferences: webPreferences('jarvis-status') });
    registerJarvisContents(jarvis.webContents);
    contentsOrigins.set(jarvisStatus.webContents.id, origin);
    window.contentView.addChildView(jarvis);
    window.contentView.addChildView(jarvisStatus);
  }
  window.contentView.addChildView(bar);
  const view = {
    window, bar, page, jarvis, jarvisStatus, kind, activeWorkspace: 'planner',
    presenter: false, following: false, zoom: 1, updatedAt: 0, barHeight: chrome.BAR_HEIGHT, colors: LIGHT_CHROME,
  };
  appViews.add(view);
  const place = view.place = () => {
    if (window.isDestroyed()) return;
    const [width, height] = window.getContentSize();
    const parts = chrome.layout({ width, height }, view.barHeight);
    bar.setBounds(parts.bar);
    page.setBounds(parts.page);
    if (jarvis && !jarvis.webContents.isDestroyed()) jarvis.setBounds(parts.page);
    if (jarvisStatus && !jarvisStatus.webContents.isDestroyed()) jarvisStatus.setBounds(parts.page);
  };
  for (const event of ['resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen', 'move']) window.on(event, place);
  place();
  if (jarvis && jarvisStatus) syncWorkspaceVisibility(view);
  if (restored.maximized) window.maximize();
  const forwardFound = (contents) => (_event, result) => {
    if (bar.webContents.isDestroyed() || activePageContents(view) !== contents) return;
    bar.webContents.send('titlebar:find', { result: { active: result.activeMatchOrdinal, matches: result.matches } });
  };
  page.webContents.on('found-in-page', forwardFound(page.webContents));
  if (jarvis) {
    jarvis.webContents.on('found-in-page', forwardFound(jarvis.webContents));
    jarvis.webContents.on('did-finish-load', () => readJarvisColorScheme(jarvis.webContents));
    jarvis.webContents.on('did-navigate-in-page', () => readJarvisColorScheme(jarvis.webContents));
    jarvis.webContents.on('page-title-updated', () => readJarvisColorScheme(jarvis.webContents));
  }
  if (jarvisStatus) jarvisStatus.webContents.on('found-in-page', forwardFound(jarvisStatus.webContents));
  // The mouse's back and forward buttons.
  window.on('app-command', (_event, command) => {
    const active = activePageContents(view);
    if (!active || active.isDestroyed()) return;
    const history = active.navigationHistory;
    if (command === 'browser-backward' && history.canGoBack()) history.goBack();
    if (command === 'browser-forward' && history.canGoForward()) history.goForward();
  });
  page.webContents.on('page-title-updated', () => pushState(view, false));
  page.webContents.on('did-navigate', () => pushState(view, true));
  page.webContents.on('did-navigate-in-page', () => pushState(view, false));
  bar.webContents.on('did-finish-load', () => pushState(view, true));
  window.on('focus', () => pushState(view, true));
  if (!options.check && !hidden) {
    let shown = false;
    const show = () => {
      if (shown || window.isDestroyed()) return;
      shown = true;
      window.show();
      place();
    };
    page.webContents.once('did-finish-load', show);
    setTimeout(show, 5000);
  }
  window.on('close', (event) => {
    if (popout) {
      // A pop-out just closes; where it was is kept for this display layout.
      if (!options.check) {
        const all = windowState.loadState(POPOUT_STATE) || {};
        all[windowState.layoutKey(screen.getAllDisplays())] = window.getNormalBounds();
        const keys = Object.keys(all);
        for (const old of keys.slice(0, Math.max(0, keys.length - 10))) delete all[old];
        windowState.saveState(POPOUT_STATE, all);
      }
      return;
    }
    // The main window: closing keeps PI Planner in the tray (the default), or asks to quit.
    saveWindow(view);
    if (quitting) return;
    event.preventDefault();
    if (settings.closeToTray) {
      window.hide();
      trayNotice();
    } else {
      requestQuit();
    }
  });
  // Windows is signing out or shutting down: no dialog, stop owned servers cleanly (drafts are saved).
  window.on('session-end', () => {
    quitting = true;
    stopJarvisMonitoring();
    if (!popout) saveWindow(view);
    if (ownServer) {
      try { ownServer.stdin.end(); } catch { /* ignore */ }
    }
    if (ownJarvis) {
      jarvisServer.sendCommand(ownJarvis, { cmd: 'shutdown' });
      try { if (ownJarvis.stdin && !ownJarvis.stdin.destroyed) ownJarvis.stdin.end(); } catch { /* ignore */ }
    }
  });
  window.on('closed', () => {
    appViews.delete(view);
    if (mainWindow === view) {
      mainWindow = null;
      jarvisLoaded = false;
    }
    for (const part of [bar, page, jarvis, jarvisStatus]) {
      if (part && !part.webContents.isDestroyed()) part.webContents.close();
    }
  });
  bar.webContents.loadURL(`${origin}/desktop/titlebar.html`);
  if (jarvisStatus) jarvisStatus.webContents.loadURL(`${origin}/desktop/jarvis-status.html`);
  page.webContents.loadURL(url);
  return view;
}

function createMainWindow(url, { hidden = false } = {}) {
  return createAppWindow(url, { hidden, kind: 'main' });
}

// ---- Pop-out and presenter windows ---------------------------------------------------------------
function applyPresenterCss(view) {
  if (!alive(view)) return Promise.resolve();
  return setPageZoom(view.page.webContents, view.presenter ? view.zoom : 1);
}

function popOut(view, { presenter = false } = {}) {
  const current = view && alive(view) ? view.page.webContents.getURL() : '';
  const next = createAppWindow(classify(current, origin) === 'local' ? current : `${origin}/`, { kind: 'popout' });
  if (presenter) setPresenter(next, true);
  return next;
}

function setPresenter(view, on) {
  view.presenter = on;
  // A presenter window has a taller title bar, and native buttons to match.
  view.barHeight = on ? chrome.PRESENTER_BAR_HEIGHT : chrome.BAR_HEIGHT;
  try { view.window.setTitleBarOverlay(chrome.overlayColors(view.colors, view.barHeight)); } catch { /* cosmetic */ }
  view.place();
  view.following = on;
  view.zoom = presenterModel.zoomFactor(settings.presenter.zoom);
  applyPresenterCss(view);
  if (on && settings.presenter.display) moveToDisplay(view, settings.presenter.display);
  pushState(view, false);
}

function moveToDisplay(view, displayId) {
  const list = screen.getAllDisplays();
  const target = list.find((display) => String(display.id) === String(displayId));
  if (!target || !alive(view)) return;
  const area = target.workArea;
  if (view.window.isFullScreen()) view.window.setFullScreen(false);
  view.window.setBounds({ x: area.x + 40, y: area.y + 40, width: Math.max(1024, Math.min(1440, area.width - 80)), height: Math.max(640, Math.min(900, area.height - 80)) });
}

function chooseDisplay(view) {
  const list = screen.getAllDisplays();
  const current = screen.getDisplayMatching(view.window.getBounds());
  Menu.buildFromTemplate([
    ...list.map((display, index) => ({ label: presenterModel.displayLabel(display, index), type: 'radio', checked: display.id === current.id,
      click: () => { moveToDisplay(view, display.id); pushState(view, false); } })),
    { type: 'separator' },
    { label: 'Full screen', type: 'checkbox', checked: view.window.isFullScreen(), click: () => view.window.setFullScreen(!view.window.isFullScreen()) },
    { label: 'Follow live edits', type: 'checkbox', checked: view.following, click: () => { view.following = !view.following; pushState(view, false); } },
  ]).popup({ window: view.window });
}

// Follow live: a change saved in any PI Planner window reloads the following windows, 2 s later,
// keeping where they were scrolled.
const followTimers = new Map();
const READ_SCROLL = "JSON.stringify([document.scrollingElement?document.scrollingElement.scrollTop:0,...[...document.querySelectorAll('.table-scroll')].map(e=>e.scrollTop)])";

function followUp(sourceId) {
  const views = [...appViews].filter(alive).map((view) => ({ id: view.page.webContents.id, following: view.following, view }));
  for (const id of presenterModel.followTargets(views, sourceId)) {
    const target = views.find((item) => item.id === id).view;
    clearTimeout(followTimers.get(id));
    followTimers.set(id, setTimeout(() => reloadKeepingScroll(target), 2000));
  }
}

async function reloadKeepingScroll(view) {
  if (!alive(view)) return;
  const page = view.page.webContents;
  let scroll = [0];
  try {
    scroll = JSON.parse(await withTimeout(page.executeJavaScript(READ_SCROLL), 1000, '[0]')).map((n) => Number(n) || 0).slice(0, 20);
  } catch {
    scroll = [0];
  }
  const restore = `(()=>{const s=${JSON.stringify(scroll)};if(document.scrollingElement)document.scrollingElement.scrollTop=s[0];`
    + "[...document.querySelectorAll('.table-scroll')].forEach((e,i)=>{if(s[i+1])e.scrollTop=s[i+1]})})()";
  page.once('did-finish-load', () => setTimeout(() => page.executeJavaScript(restore).catch(() => {}), 2000));
  page.reload();
  view.updatedAt = Date.now();
  pushState(view, false);
}

// ---- Server -----------------------------------------------------------------------------------
async function serverUrl() {
  const database = process.env.PI_PLANNER_DB || path.join(APP_DIR, 'planner.sqlite3');
  activeDatabaseId = server.databaseId(database);
  let defaultPort = 0;
  try { defaultPort = Number(JSON.parse(fs.readFileSync(path.join(APP_DIR, 'release.json'), 'utf8')).defaultPort) || 0; } catch { /* none */ }
  const reused = options.check || options.port ? null
    : await server.reuseServer(STATE, { databaseId: activeDatabaseId, ports: [defaultPort, ...REUSE_PORTS] });
  if (reused) {
    bridgeTokenFile = '';
    say(`Reusing the PI Planner server already running at ${reused}`);
    return reused;
  }
  say('Starting PI Planner…');
  const url = await startOwnServer(options.port);
  say(`PI Planner is ready at ${url}`);
  return url;
}

async function startOwnServer(port) {
  const python = server.pythonCommand({ python: options.python, env: process.env });
  const env = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' };
  if (!env.PI_PLANNER_DB) env.PI_PLANNER_DB = path.join(APP_DIR, 'planner.sqlite3');
  activeDatabaseId = server.databaseId(env.PI_PLANNER_DB);
  bridgeTokenFile = options.check
    ? path.join(app.getPath('userData'), `bridge-${activeDatabaseId}.json`)
    : path.join(STATE, `bridge-${activeDatabaseId}.json`);
  const args = [...server.serverArgs({ prefix: python.prefix, appDir: APP_DIR, port }), '--bridge-token-file', bridgeTokenFile];
  const started = await server.startServer({
    command: python.command,
    args,
    cwd: APP_DIR,
    env,
    onLine: say,
  });
  activeDatabaseId = server.databaseId(env.PI_PLANNER_DB);
  ownServer = started.child;
  const child = started.child;
  child.on('exit', () => {
    // Ended without being asked (not quitting, restarting or the check run's own stop): say so.
    if (ownServer !== child || quitting || restarting || options.check) return;
    ownServer = null;
    serverStopped = true;
    notify({ title: "PI Planner's server stopped", body: 'Restart it to keep planning. Your drafts are saved.', link: 'pi-planner://restart-server',
      actions: [{ label: 'Restart', link: 'pi-planner://restart-server' }, { label: 'Dismiss', link: '' }] });
  });
  if (!options.check) server.rememberPort(STATE, started.url);
  return started.url;
}

// ---- --check: start, load, verify the bridges, the title bar and the lockdown, stop ---------------
function loaded(contents, what) {
  return new Promise((resolve, reject) => {
    contents.once('did-finish-load', resolve);
    contents.on('did-fail-load', (_event, code, description) => {
      if (code !== -3) reject(new Error(`the ${what} did not load (${description})`));
    });
  });
}

async function saveScreenshots(view) {
  if (!options.screenshot) return;
  // A hidden window has nothing to capture: show it briefly without taking the focus.
  view.window.showInactive();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  fs.mkdirSync(options.screenshot, { recursive: true });
  for (const [name, part] of [['titlebar', view.bar], ['page', view.page]]) {
    const image = await part.webContents.capturePage();
    fs.writeFileSync(path.join(options.screenshot, `${name}.png`), image.toPNG());
  }
}

async function runCheck(url) {
  const checkJarvisDir = path.join(app.getPath('userData'), 'jarvis-data');
  const cleanupCheckFiles = () => {
    for (const target of [checkJarvisDir, bridgeTokenFile]) {
      if (!target) continue;
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* swept later */ }
    }
  };
  const fail = async (reason) => {
    say(`Desktop check FAILED: ${reason}`);
    stopJarvisMonitoring();
    closeJarvisPopouts();
    if (ownJarvis) {
      const child = ownJarvis;
      ownJarvis = null;
      await jarvisServer.stopJarvis(child).catch(() => {});
    }
    if (ownServer) {
      const child = ownServer;
      ownServer = null;
      await server.stopServer(child).catch(() => {});
    }
    cleanupCheckFiles();
    app.exit(1);
  };
  try {
    const view = createMainWindow(url);
    mainWindow = view;
    await Promise.all([loaded(view.page.webContents, 'planner page'), loaded(view.bar.webContents, 'title bar')]);
    const bridge = await view.page.webContents.executeJavaScript('typeof window.piDesktop === "object" && window.piDesktop.isDesktop === true && window.piDesktop.titlebar === undefined');
    if (bridge !== true) return fail('the desktop bridge is missing on the planner page, or it has the title bar calls');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const landing = await view.page.webContents.executeJavaScript(
      "location.pathname === '/' && !!document.getElementById('arrival') && !!document.getElementById('hero-title') && !!document.querySelector('a.get-started[href=\"login.html\"]')");
    if (landing !== true) return fail(`expected the landing page on startup, got ${view.page.webContents.getURL()}`);
    const bar = await view.bar.webContents.executeJavaScript(
      "!!document.getElementById('tb-app') && typeof window.piDesktop.titlebar === 'object' && document.getElementById('tb-jira').hidden === true && document.getElementById('tb-edits').hidden === true && document.getElementById('tb-screen').textContent === 'Welcome'");
    if (bar !== true) return fail('the title bar did not load, lacks its bridge, or shows an account while signed out');
    say(TITLE_BAR_OK);
    view.window.setSize(1440, 900);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await saveScreenshots(view);
    // New windows: a planner page opens as an app window, an outside one goes to the browser.
    const windows = BaseWindow.getAllWindows().length;
    await view.page.webContents.executeJavaScript(
      "window.open(location.origin + '/story.html', '_blank'); window.open('https://example.invalid/jira', '_blank'); true", true);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (BaseWindow.getAllWindows().length !== windows + 1) return fail('a planner link that opens a new window did not open one app window');
    if (externalOpens.length !== 1) return fail(`expected the outside window.open sent to the browser, got ${externalOpens.length}`);
    for (const extra of BaseWindow.getAllWindows()) if (extra !== view.window) extra.destroy();
    await view.page.webContents.executeJavaScript("location.href='https://example.invalid/'; true");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (classify(view.page.webContents.getURL(), origin) !== 'local') return fail('an external address replaced the planner');
    if (externalOpens.length !== 2) return fail(`expected the outside address sent to the browser, got ${externalOpens.length - 1}`);
    // A pi-planner:// link (as a second launch or a toast button gives it) opens its screen.
    if (options.checkLink) {
      // The address the link opened (the planner tidies ?view= out of its address once it has read it).
      const landed = new Promise((resolve) => view.page.webContents.once('did-navigate', (_event, url) => resolve(url)));
      if (!handleDeepLink(options.checkLink)) return fail(`the link ${options.checkLink} was refused`);
      const address = new URL((await withTimeout(landed, 15000, null)) || view.page.webContents.getURL());
      if (address.pathname !== '/planner.html' || address.searchParams.get('view') !== 'Sprint') return fail(`the link opened ${address.pathname}${address.search}`);
      if (handleDeepLink('pi-planner://delete-everything')) return fail('an unknown pi-planner:// action was accepted');
      say(LINKS_OK);
    }
    // Pop-out in presenter mode: its zoom stays in its window, it follows a change saved elsewhere,
    // and closing it leaves the main window.
    const popped = popOut(view, { presenter: true });
    await Promise.all([loaded(popped.page.webContents, 'pop-out window'), loaded(popped.bar.webContents, 'pop-out title bar')]);
    await pushState(popped, true);
    const zoomed = await popped.page.webContents.executeJavaScript('getComputedStyle(document.documentElement).zoom');
    for (const pinned of [true, false]) {
      const bar = popped.bar.webContents;
      const clicked = await bar.executeJavaScript("(() => { const b = document.getElementById('tb-pin'); if (b.hidden) return false; b.click(); return true; })()");
      if (!clicked) return fail('the pop-out title bar did not show its pin control');
      // The title bar receives the native state over IPC. Hidden renderer timers can be throttled.
      const deadline = Date.now() + 8000;
      let pressed;
      do {
        pressed = await bar.executeJavaScript("document.getElementById('tb-pin').getAttribute('aria-pressed')");
        if (pressed === String(pinned) && popped.window.isAlwaysOnTop() === pinned) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      if (pressed !== String(pinned) || popped.window.isAlwaysOnTop() !== pinned || view.window.isAlwaysOnTop()) {
        return fail(`Always on top expected ${pinned}, title bar ${pressed}, pop-out ${popped.window.isAlwaysOnTop()}, main ${view.window.isAlwaysOnTop()}`);
      }
    }
    const mainZoom = await view.page.webContents.executeJavaScript('getComputedStyle(document.documentElement).zoom');
    if (String(zoomed) !== '1.5' || String(mainZoom) !== '1') return fail(`presenter zoom was ${zoomed} in its window and ${mainZoom} in the main window`);
    const before = await popped.page.webContents.executeJavaScript('performance.timeOrigin');
    followUp(view.page.webContents.id);
    await new Promise((resolve) => setTimeout(resolve, 4500));
    const after = await popped.page.webContents.executeJavaScript('performance.timeOrigin');
    if (after === before) return fail('the presenter window did not follow a change saved in the main window');
    if (popped.bar.getBounds().height !== chrome.PRESENTER_BAR_HEIGHT) return fail(`the presenter title bar is ${popped.bar.getBounds().height} px high`);
    popped.window.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (appViews.has(popped) || !alive(view)) return fail('closing the pop-out window did not leave the main window alone');
    say(POPOUT_OK);
    // Two following windows stay put while nothing is saved (their own loads and status checks don't count).
    const followers = [popOut(view, { presenter: true }), popOut(view, { presenter: true })];
    await Promise.all(followers.map((follower) => loaded(follower.page.webContents, 'following window')));
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const started = await Promise.all(followers.map((follower) => follower.page.webContents.executeJavaScript('performance.timeOrigin')));
    await new Promise((resolve) => setTimeout(resolve, 8000));
    const still = await Promise.all(followers.map((follower) => follower.page.webContents.executeJavaScript('performance.timeOrigin')));
    if (still.some((origin, index) => origin !== started[index])) return fail('following windows reloaded although nothing was saved');
    for (const follower of followers) follower.window.close();
    say(IDLE_OK);
    // Ctrl+= zooms the page only: the title bar keeps its size.
    runShortcut(view.page.webContents, 'zoomIn');
    await new Promise((resolve) => setTimeout(resolve, 600));
    const pageZoomed = await view.page.webContents.executeJavaScript('getComputedStyle(document.documentElement).zoom');
    const barZoomed = await view.bar.webContents.executeJavaScript('getComputedStyle(document.documentElement).zoom');
    if (String(pageZoomed) !== '1.1' || String(barZoomed) !== '1' || view.bar.webContents.getZoomLevel() !== 0) {
      return fail(`page zoom ${pageZoomed}, title bar zoom ${barZoomed} (level ${view.bar.webContents.getZoomLevel()})`);
    }
    runShortcut(view.page.webContents, 'zoomReset');
    say(ZOOM_OK);
    // Quick find: opens, has its bridge, searches, and offers sign-in when signed out.
    const finder = openQuickFind();
    await loaded(finder.webContents, 'quick find window');
    await finder.webContents.executeJavaScript("(()=>{const i=document.getElementById('qf-text');i.value='DEMO-1';i.dispatchEvent(new Event('input'));return true})()");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const found = await finder.webContents.executeJavaScript("typeof window.piDesktop.quickfind === 'object' && !!document.getElementById('qf-signin')");
    if (found !== true) return fail('quick find did not open, lacks its bridge, or does not offer sign-in when signed out');
    finder.destroy();
    say(QUICK_OK);
    // Jarvis embedded workspace: isolated partition/preload/cookies, navigation lockdown, live bridge,
    // and PI Planner stays loaded across workspace switches.
    const startedJarvis = await startJarvisCompanion();
    if (!startedJarvis || !ownJarvis || !jarvisOrigin || jarvisState.state !== 'ready') {
      return fail(`Jarvis did not start in --check mode (state=${jarvisState.state}, code=${jarvisState.code})`);
    }
    await pushState(view, false);
    const pageTimeOriginBefore = await view.page.webContents.executeJavaScript('performance.timeOrigin');
    const externalBeforeJarvis = externalOpens.length;
    const switcherDeadline = Date.now() + 2000;
    let switcherReady = false;
    do {
      switcherReady = await view.bar.webContents.executeJavaScript(
        "(() => { const s = document.getElementById('tb-switcher'); return Boolean(s && !s.hidden && document.getElementById('tb-switch-jarvis')); })()");
      if (switcherReady) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < switcherDeadline);
    if (!switcherReady) return fail('the title bar did not show the Jarvis workspace switcher');
    const probeCookieName = 'planner_check_probe';
    let isolationError = '';
    try {
      await session.defaultSession.cookies.set({
        url: origin,
        name: probeCookieName,
        value: 'isolated',
        httpOnly: false,
        sameSite: 'strict',
      });
      isolationError = await (async () => {
        const defaultProbeCookies = await session.defaultSession.cookies.get({ url: origin });
        if (!defaultProbeCookies.some((c) => c.name === probeCookieName && c.value === 'isolated')) {
          return `synthetic ${probeCookieName} cookie was not stored in defaultSession`;
        }
        const jarvisLoadedPromise = loaded(view.jarvis.webContents, 'Jarvis view');
        await view.bar.webContents.executeJavaScript("document.getElementById('tb-switch-jarvis').click(); true");
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('the Jarvis view did not finish loading within 20 s')), 20000);
          jarvisLoadedPromise.then(() => { clearTimeout(timer); resolve(); }, (err) => { clearTimeout(timer); reject(err); });
        });
        const jarvisUrl = view.jarvis.webContents.getURL();
        if (classify(jarvisUrl, jarvisOrigin) !== 'local') {
          return `expected the Jarvis view on ${jarvisOrigin}, got ${jarvisUrl}`;
        }
        const jarvisIsolation = await view.jarvis.webContents.executeJavaScript(
          "({ hasBridge: typeof window.piDesktop !== 'undefined', cookie: String(document.cookie || '') })");
        if (jarvisIsolation.hasBridge) return 'window.piDesktop leaked into the Jarvis view';
        if (/(?:^|;\s*)(?:planner_jira_\d+|pi_planner_session|session|planner_check_probe)=/i.test(jarvisIsolation.cookie)) {
          return 'a PI Planner cookie leaked into Jarvis document.cookie';
        }
        const jarvisSessionCookies = await session.fromPartition('jarvis').cookies.get({ url: jarvisOrigin });
        if (!jarvisSessionCookies.some((c) => c.name === 'jarvis_session')) {
          return 'jarvis_session cookie was not present in the jarvis partition';
        }
        const plannerCookiesInJarvis = await session.fromPartition('jarvis').cookies.get({ url: origin });
        // RFC 6265 cookies ignore port, so querying 127.0.0.1 returns jarvis_session from the jarvis partition;
        // assert no PI Planner cookie (including planner_check_probe) exists there, and jarvis_session never enters defaultSession.
        const unexpectedInJarvis = plannerCookiesInJarvis.filter((c) => c.name !== 'jarvis_session');
        if (unexpectedInJarvis.length !== 0) {
          return `unexpected non-Jarvis cookie(s) in jarvis partition for ${origin}: ${unexpectedInJarvis.map((c) => c.name).join(', ')}`;
        }
        const jarvisCookiesInDefault = await session.defaultSession.cookies.get({ url: jarvisOrigin });
        if (jarvisCookiesInDefault.some((c) => c.name === 'jarvis_session')) {
          return 'jarvis_session cookie leaked into defaultSession';
        }
        return '';
      })();
    } finally {
      await session.defaultSession.cookies.remove(origin, probeCookieName).catch(() => {});
    }
    if (isolationError) return fail(isolationError);
    await view.jarvis.webContents.executeJavaScript(`location.href = ${JSON.stringify(origin)}; true`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (classify(view.jarvis.webContents.getURL(), jarvisOrigin) !== 'local') {
      return fail(`navigation from Jarvis view to PI Planner was not blocked (got ${view.jarvis.webContents.getURL()})`);
    }
    if (externalOpens.length !== externalBeforeJarvis) {
      return fail(`blocked navigation from Jarvis to PI Planner opened externally (${externalOpens.length - externalBeforeJarvis})`);
    }
    await view.page.webContents.executeJavaScript(`location.href = ${JSON.stringify(jarvisOrigin)}; true`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (classify(view.page.webContents.getURL(), origin) !== 'local') {
      return fail(`navigation from PI Planner view to Jarvis was not blocked (got ${view.page.webContents.getURL()})`);
    }
    if (externalOpens.length !== externalBeforeJarvis) {
      return fail(`blocked navigation from PI Planner to Jarvis opened externally (${externalOpens.length - externalBeforeJarvis})`);
    }
    const overview = await jarvisServer.fetchOverview(jarvisOrigin, jarvisSessionToken);
    const piAdapterState = overview && overview.adapters && overview.adapters.pi_planner && overview.adapters.pi_planner.state;
    if (piAdapterState !== 'real') {
      return fail(`expected Jarvis overview.adapters.pi_planner.state === 'real', got ${JSON.stringify(piAdapterState)}`);
    }
    const genBeforeRestartLink = jarvisGeneration;
    if (!handleDeepLink('pi-planner://restart-jarvis') || jarvisGeneration !== genBeforeRestartLink || jarvisState.state !== 'ready' || !ownJarvis) {
      return fail(`pi-planner://restart-jarvis restarted a healthy Jarvis (state=${jarvisState.state})`);
    }
    const switchedToPlanner = await view.bar.webContents.executeJavaScript(
      "(() => { const b = document.getElementById('tb-switch-planner'); if (!b) return false; b.click(); return true; })()");
    if (!switchedToPlanner) return fail('the title bar did not show the PI Planner switcher button');
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (view.activeWorkspace !== 'planner' || !view.page.getVisible()) {
      return fail(`switching back did not restore PI Planner view visibility (workspace=${view.activeWorkspace}, visible=${view.page.getVisible()})`);
    }
    const pageTimeOriginAfter = await view.page.webContents.executeJavaScript('performance.timeOrigin');
    if (pageTimeOriginAfter !== pageTimeOriginBefore) {
      return fail(`PI Planner page reloaded across Jarvis switch (${pageTimeOriginBefore} -> ${pageTimeOriginAfter})`);
    }
    // Tray: present; closing the window hides it and the app stays; the settings window shows defaults.
    if (!tray || tray.isDestroyed()) return fail('the tray icon is missing');
    view.window.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!alive(view) || view.window.isVisible()) return fail('closing the window did not keep PI Planner in the tray');
    const settingsView = openSettings();
    await loaded(settingsView.webContents, 'settings window');
    const shown = await settingsView.webContents.executeJavaScript('window.piDesktop.settings.get().then((r) => JSON.stringify(r.settings))');
    if (shown !== JSON.stringify(normalize(null))) return fail('the settings window did not show the default settings');
    settingsView.destroy();
    say(TRAY_OK);
    // A page with unsaved changes is not left without asking (here --check answers Stay).
    await view.page.webContents.executeJavaScript("window.addEventListener('beforeunload',(e)=>{e.preventDefault();e.returnValue='';});document.body.click();true", true);
    if (await pagesAllowLeaving()) return fail('a page with unsaved changes was left without asking');
    if (!alive(view)) return fail('Stay did not keep the page');
    say(LEAVE_OK);
    // After a server restart on another port the windows are reopened; their bridges must work again.
    reopenWindowsAt(origin);
    await loaded(mainWindow.bar.webContents, 'reopened title bar');
    const reopened = await mainWindow.bar.webContents.executeJavaScript("typeof window.piDesktop.titlebar === 'object'");
    if (reopened !== true || alive(view)) return fail('windows reopened after a restart lost their title bar bridge');
    say(REOPEN_OK);
    mainWindow.window.destroy();
    stopJarvisMonitoring();
    closeJarvisPopouts();
    const jarvisChild = ownJarvis;
    ownJarvis = null;
    const jarvisStopped = await jarvisServer.stopJarvis(jarvisChild);
    if (jarvisStopped !== 'clean') return fail(`the Jarvis stop was ${jarvisStopped}`);
    const stopped = await server.stopServer(ownServer);
    ownServer = null;
    if (stopped !== 'clean') return fail(`the server stop was ${stopped}`);
    cleanupCheckFiles();
    say(JARVIS_OK);
    say(CHECK_OK);
    app.exit(0);
  } catch (error) {
    return fail(error.message);
  }
}

// ---- Life cycle -------------------------------------------------------------------------------
async function startup() {
  let url;
  try {
    url = await serverUrl();
  } catch (error) {
    say(error.message);
    if (options.check) say(`Desktop check FAILED: ${error.message}`);
    else dialog.showErrorBox('PI Planner could not start', [error.message, '', ...(error.lines || [])].join('\n'));
    app.exit(1);
    return;
  }
  setPlannerOrigin(new URL(url).origin);
  watchWrites();
  ensureTray();
  if (options.check) return runCheck(url);
  applyJumpList(false);
  applyProtocol();
  ensureStartMenuShortcut();
  setInterval(dailyChecks, 10 * 60 * 1000).unref();
  setTimeout(dailyChecks, 30 * 1000).unref();
  say(settings.closeToTray
    ? 'Opening the native PI Planner window. Closing it keeps PI Planner in the tray; quit from the tray icon.'
    : 'Opening the native PI Planner window. Close the window to stop PI Planner.');
  mainWindow = createMainWindow(openUrl(options.open, origin) || url, { hidden: options.hidden });
  startJarvisCompanion();
  if (options.open === 'jarvis') switchWorkspace('jarvis');
  if (options.open === 'new-window') openLocalWindow(`${origin}/`);
  if (options.open === 'quick-find') openQuickFind();
  registerQuickFind();
  if (options.link) handleDeepLink(options.link); // started by a pi-planner:// link
}

// The launcher (pi-planner-desktop.py) passes its process id. Standard input can't be used for
// this: Electron's main process on Windows sees it end at once, even when the launcher holds it open.
function watchParent() {
  if (options.parentPid) {
    setInterval(() => {
      try {
        process.kill(options.parentPid, 0);
      } catch {
        app.quit();
      }
    }, 2000).unref();
  }
}

// --check runs beside an open app: its own throwaway profile, never the app's sign-in and window state.
if (options.check) {
  for (const name of fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith('pi-planner-check-'))) {
    const folder = path.join(os.tmpdir(), name);
    try {
      if (Date.now() - fs.statSync(folder).mtimeMs > 10 * 60 * 1000) fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      // Still in use by a check that is running: leave it.
    }
  }
}
app.setPath('userData', options.check ? fs.mkdtempSync(path.join(os.tmpdir(), 'pi-planner-check-')) : path.join(STATE, 'electron'));
app.setAppUserModelId('PIPlanner5.Desktop');

if (options.quit) {
  // Hand '--quit' to the running app (its 'second-instance' handler quits it), then leave.
  app.requestSingleInstanceLock({ quit: true });
  app.exit(0);
} else if (!options.check && !app.requestSingleInstanceLock({ quit: false })) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, _folder, data) => {
    if ((data && data.quit === true) || parseArgs(argv).quit) {
      app.quit();
      return;
    }
    // A second launch (shortcut, jump list): bring the app back, at the asked screen. showMain reopens
    // the main window when it was closed while another window stayed open.
    const asked = parseArgs(argv);
    if (asked.link && handleDeepLink(asked.link)) return;
    if (asked.open === 'quick-find' && origin) {
      openQuickFind();
      return;
    }
    if (asked.open === 'jarvis' && origin) {
      showMain();
      switchWorkspace('jarvis');
      return;
    }
    if (asked.open === 'new-window' && origin) {
      openLocalWindow(`${origin}/`);
      return;
    }
    showMain(openUrl(asked.open, origin) || undefined);
  });
  app.on('window-all-closed', () => {
    if (!options.check) app.quit();
  });
  app.on('before-quit', (event) => {
    if (quitting) {
      // A second quit while owned servers are stopping waits for that stop (and its forced end).
      if (ownServer || ownJarvis || jarvisStopping || stoppingPromise) event.preventDefault();
      return;
    }
    quitting = true;
    stopJarvisMonitoring();
    saveWindow(mainWindow);
    closeJarvisPopouts();
    if (!ownServer && !ownJarvis && !jarvisStopping) {
      say('PI Planner window closed.');
      return;
    }
    event.preventDefault();
    say('PI Planner window closed; stopping the server…');
    stoppingPromise = stopOwnedProcesses().then(() => {
      stoppingPromise = null;
      say('PI Planner stopped.');
      app.exit(0);
    });
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  watchParent();
  app.whenReady().then(() => {
    lockPermissions();
    listenToTitleBar();
    listenToJarvisStatus();
    listenToSettings();
    listenToQuickFind();
    listenToOutlookPopup();
    nativeTheme.on('updated', () => {
      if (alive(mainWindow) && mainWindow.activeWorkspace === 'jarvis' && mainWindow.jarvis && !mainWindow.jarvis.webContents.isDestroyed()) {
        readJarvisColorScheme(mainWindow.jarvis.webContents);
      }
    });
    Menu.setApplicationMenu(null);
    return startup();
  });
}
