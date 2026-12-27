/* PI Planner Desktop: friendly recovery page for the embedded Jarvis workspace.
   Reads only sanitized state from window.piDesktop.jarvisStatus (never raw errors or tokens). */
(() => {
  'use strict';
  const api = window.piDesktop && window.piDesktop.jarvisStatus;
  const $ = (id) => document.getElementById(id);
  const card = document.querySelector('.js-card');
  const retryBtn = $('js-retry');
  const settingsBtn = $('js-settings');
  let pollTimer = null;
  let busy = false;

  const COPY = {
    DISABLED: {
      tone: 'disabled',
      badge: 'Off',
      title: 'Jarvis is turned off',
      detail: 'PI Planner continues working normally. Turn Jarvis back on in Desktop settings whenever you want to use it.',
    },
    STARTING: {
      tone: 'starting',
      badge: 'Starting',
      title: 'Starting Jarvis…',
      detail: 'Jarvis is starting in the background. PI Planner remains ready while Jarvis initializes.',
    },
    PIPE_IN_USE: {
      tone: 'unavailable',
      badge: 'Pipe in use',
      title: 'Jarvis is already running elsewhere',
      detail: 'Another Jarvis process already owns the Windows named pipe for your user account. Close that instance, then click Retry Jarvis.',
    },
    MISSING_DEPENDENCY: {
      tone: 'unavailable',
      badge: 'Missing dependency',
      title: 'Jarvis is missing a required dependency',
      detail: 'A Python package needed by Jarvis could not be loaded on this PC. Install Jarvis dependencies or contact IT, then click Retry Jarvis.',
    },
    STOPPED: {
      tone: 'stopped',
      badge: 'Stopped',
      title: 'Jarvis has stopped',
      detail: 'PI Planner is unaffected. Click Retry Jarvis to start the companion process again.',
    },
    STARTUP_FAILED: {
      tone: 'unavailable',
      badge: 'Unavailable',
      title: 'Jarvis could not start',
      detail: 'PI Planner continues working normally. You can retry starting Jarvis or review Desktop settings.',
    },
  };

  function pickCopy(status) {
    if (!status || status.enabled === false) return COPY.DISABLED;
    if (status.state === 'starting') return COPY.STARTING;
    const code = typeof status.code === 'string' ? status.code : '';
    if (Object.prototype.hasOwnProperty.call(COPY, code)) return COPY[code];
    if (status.state === 'stopped') return COPY.STOPPED;
    return COPY.STARTUP_FAILED;
  }

  function sanitizeLine(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 180);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function render(status) {
    const copy = pickCopy(status);
    card.classList.remove('js-state-starting', 'js-state-disabled', 'js-state-stopped');
    if (copy.tone !== 'unavailable') card.classList.add(`js-state-${copy.tone}`);
    $('js-badge').textContent = copy.badge;
    $('js-title').textContent = copy.title;
    $('js-detail').textContent = copy.detail;

    const noteText = sanitizeLine(status && status.reason);
    const showNote = Boolean(noteText) && noteText !== copy.detail && copy.tone !== 'disabled';
    $('js-note').hidden = !showNote;
    $('js-note').textContent = showNote ? noteText : '';

    const metaParts = [];
    if (status && status.mode) metaParts.push(`Mode: ${sanitizeLine(status.mode)}`);
    if (status && status.version) metaParts.push(`Version: ${sanitizeLine(status.version)}`);
    $('js-meta').hidden = metaParts.length === 0;
    $('js-meta').textContent = metaParts.join(' · ');

    const isDisabled = !status || status.enabled === false;
    const isStarting = Boolean(status && status.state === 'starting');
    retryBtn.disabled = !api || busy || isDisabled || isStarting;
    settingsBtn.disabled = !api;

    stopPolling();
    if (api && isStarting) {
      pollTimer = setTimeout(refresh, 1500);
    }
  }

  async function refresh() {
    if (!api) return;
    try {
      const status = await api.get();
      if (status) render(status);
    } catch {
      render({ enabled: true, state: 'unavailable', code: 'STARTUP_FAILED' });
    }
  }

  retryBtn.addEventListener('click', async () => {
    if (!api || busy) return;
    busy = true;
    render({ enabled: true, state: 'starting', code: 'STARTING' });
    let next = null;
    try {
      next = await api.retry();
    } catch {
      next = { enabled: true, state: 'unavailable', code: 'STARTUP_FAILED' };
    } finally {
      busy = false;
    }
    if (next) render(next);
    else refresh();
  });

  settingsBtn.addEventListener('click', () => {
    if (api && api.openSettings) api.openSettings();
  });

  window.addEventListener('focus', refresh);

  if (!api) {
    card.classList.add('js-state-disabled');
    $('js-badge').textContent = 'Desktop only';
    $('js-title').textContent = 'Open this page in PI Planner Desktop';
    $('js-detail').textContent = 'Jarvis status and recovery controls are available inside the desktop application.';
    retryBtn.disabled = true;
    settingsBtn.disabled = true;
    return;
  }

  refresh();
})();
