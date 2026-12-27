/* Reuse the server's HttpOnly session; browser storage holds only workspace choices. */
(() => {
  let awaitingSignIn = false;
  function destination() {
    const target = isSandboxOnly() ? 'choose-team.html?sandbox=1' : 'choose-team.html';
    if (awaitingSignIn) {
      awaitingSignIn = false;
      try { localStorage.setItem('pi-planner-auth-change', Date.now() + ':' + Math.random()); } catch {}
    }
    // Saved workspaces still pass through the refresh/readiness gate.
    return target;
  }
  const isSandboxOnly = () => window.PIPlannerConfig?.sandboxOnly !== false;
  window.PIPlannerEntry = {destination};
  function go(target) {
    if (window.PIPlannerNavigation) window.PIPlannerNavigation.go(target);
    else window.location.replace(target);
  }
  async function resume() {
    if (isSandboxOnly()) return true;
    try {
      const response = await fetch('/api/jira/status', {
        method: 'POST', credentials: 'same-origin',
        headers: {'Content-Type': 'application/json'}, body: '{}',
      });
      const status = response.ok ? await response.json() : null;
      if (status?.connected === true) { go(await destination()); return false; }
    } catch { /* The sign-in form can explain connection failures on submit. */ }
    awaitingSignIn = true;
    return true;
  }
  if (document.currentScript?.dataset.entry === 'welcome') {
    const rewriteWelcomeLinks = () => {
      if (!isSandboxOnly()) return;
      document.querySelectorAll('a.get-started[href="login.html"]').forEach(a => {
        a.setAttribute('href', 'choose-team.html?sandbox=1');
        a.setAttribute('aria-label', 'Hit Me! — open PI Planner sandbox');
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', rewriteWelcomeLinks);
    else rewriteWelcomeLinks();
    let busy = false;
    document.addEventListener('click', async event => {
      const link = event.target.closest?.('a.get-started[href="login.html"], a.get-started[href="choose-team.html?sandbox=1"]');
      if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.target) return;
      event.preventDefault();
      if (isSandboxOnly()) { go('choose-team.html?sandbox=1'); return; }
      if (busy) return;
      busy = true;
      try { if (await resume()) go('login.html'); }
      finally { busy = false; }
    }, true);
  } else window.PIPlannerLoginReady = isSandboxOnly() ? Promise.resolve(true) : resume();
})();
