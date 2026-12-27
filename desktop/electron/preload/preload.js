'use strict';
// The desktop bridge, exposed only to pages of this app's own local server. Main passes that origin and
// the view's role in; any other page (there should be none: navigation is locked to it) gets nothing.
// Only the title bar view gets the title bar calls, and main checks the sender of each one again.
const { contextBridge, ipcRenderer } = require('electron');

function passed(flag) {
  const found = process.argv.find((arg) => arg.startsWith(flag));
  return found ? found.slice(flag.length) : '';
}

const origin = passed('--pi-planner-origin=');
const role = passed('--pi-planner-role=');

if (origin && window.location.origin === origin) {
  const bridge = { isDesktop: true };
  // Planner pages: right-click an issue key → "Search Outlook emails" opens the Outlook pop-up for that key.
  // Main checks the sender and the key again.
  if (role === 'page') bridge.outlookSearch = (key) => ipcRenderer.send('outlook:popup', String(key || ''));
  if (role === 'titlebar') {
    bridge.titlebar = Object.freeze({
      onState: (callback) => ipcRenderer.on('titlebar:state', (_event, state) => callback(state)),
      setChrome: (colors) => ipcRenderer.send('titlebar:chrome', colors),
      openDrafts: () => ipcRenderer.send('titlebar:open-drafts'),
      signIn: () => ipcRenderer.send('titlebar:sign-in'),
      onFind: (callback) => ipcRenderer.on('titlebar:find', (_event, message) => callback(message)),
      find: (text, forward, findNext) => ipcRenderer.send('titlebar:find', { text, forward, findNext }),
      // keepOpen: the box stays (its text was emptied); otherwise the focus goes back to the page.
      stopFind: (keepOpen) => ipcRenderer.send('titlebar:stop-find', Boolean(keepOpen)),
      // Names and counts for the tray, and the badge images it draws: never draft values.
      reportStatus: (summary) => ipcRenderer.send('titlebar:status', summary),
      setBadge: (images) => ipcRenderer.send('titlebar:badge', images),
      quickFind: () => ipcRenderer.send('titlebar:quick-find'),
      popOut: () => ipcRenderer.send('titlebar:pop-out'),
      togglePin: () => ipcRenderer.send('titlebar:pin'),
      presenter: () => ipcRenderer.send('titlebar:presenter'),
      toggleFollow: () => ipcRenderer.send('titlebar:follow'),
      chooseDisplay: () => ipcRenderer.send('titlebar:display'),
      zoom: (direction) => ipcRenderer.send('titlebar:zoom', direction > 0 ? 1 : -1),
      switchWorkspace: (name) => ipcRenderer.send('titlebar:switch-workspace', name === 'jarvis' ? 'jarvis' : 'planner'),
      openJarvisWindow: () => ipcRenderer.send('titlebar:open-jarvis-window'),
    });
  }
  if (role === 'jarvis-status') {
    bridge.jarvisStatus = Object.freeze({
      get: () => ipcRenderer.invoke('jarvis-status:get'),
      retry: () => ipcRenderer.invoke('jarvis-status:retry'),
      openSettings: () => ipcRenderer.send('jarvis-status:open-settings'),
    });
  }
  if (role === 'quickfind') {
    bridge.quickfind = Object.freeze({
      onOpen: (callback) => ipcRenderer.on('quickfind:open', (_event, message) => callback(message)),
      action: (name, key) => ipcRenderer.send('quickfind:action', { name, key }),
      close: () => ipcRenderer.send('quickfind:close'),
    });
  }
  if (role === 'settings') {
    bridge.settings = Object.freeze({
      get: () => ipcRenderer.invoke('settings:get'),
      set: (partial) => ipcRenderer.invoke('settings:set', partial),
    });
  }
  contextBridge.exposeInMainWorld('piDesktop', Object.freeze(bridge));
}
