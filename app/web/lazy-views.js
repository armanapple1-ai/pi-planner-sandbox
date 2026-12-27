/* Load the larger screen modules only when their screen opens (24 November 2026).
   Planning no longer waits for eleven scripts it does not use (about 390 KB before compression): each module below
   gets a small stand-in with the same mount/unmount calls app.js already makes. Opening the screen fetches the real
   file(s), which replace the stand-in, and mounts them into the same host; a failed fetch shows Retry.
   After Planning is ready, the modules are fetched in the background while the browser is idle, so later screens
   usually open with no wait at all. Behaviour, data, permissions and Jira calls of the modules are unchanged.
   Keep each module's ?v= here in step with its file, as planner.html did. */
(() => {
  'use strict';
  const MODULES = {
    PIPlannerBatch: ['batch-creator.js?v=20261213-col-reorder'],
    PIPlannerCtoApproval: ['cto-approval.js?v=20261124-ux-flow'],
    PIPlannerMover: ['epic-cleaner.js?v=20261221-merged', 'mover.js?v=20261227-pg-conflicts'],
    PIPlannerCapacityCalculator: ['capacity-calculator.js?v=20261222-editable-plannable'],
    PIPlannerReport: ['assignee-report.js?v=20261108-fast-hierarchy'],
    PIPlannerMeetingNotes: ['meeting-notes.js?v=20261124-ux-flow'],
    PIPlannerPIPlan: ['pi-plan-model.js?v=20261222-pi-orange', 'pi-plan.js?v=20261226-clear-filters'],
    PIPlannerAIAgents: ['agent-table-rules.js?v=20261204-table-b', 'ai-agents.js?v=20261218-official-sheet'],
    PIPlannerBasketPlanner: ['basket-planner.js?v=20261022'],
    PIPlannerBasketHistory: ['basket-history.js?v=20261024'],
    PIPlannerBasketBalance: ['basket-balance.js?v=20261028-lines'],
    PIPlannerAccessAdmin: ['access-admin.js?v=20261124-ux-flow']
  };
  const files = new Map(), stubs = new Map();
  function fetchScript(src) {
    if (!files.has(src)) files.set(src, new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false; // keep each module's own file order (epic-cleaner before mover)
      script.dataset.lazyView = '';
      script.onload = resolve;
      script.onerror = () => { files.delete(src); script.remove(); reject(new Error('This screen could not be loaded. Check the connection to the PI Planner server.')); };
      (document.body || document.head).append(script);
    }));
    return files.get(src);
  }
  async function ensure(name) {
    await Promise.all(MODULES[name].map(fetchScript));
    const real = window[name];
    if (!real || real === stubs.get(name)) throw new Error('This screen did not start. Reload the page.');
    return real;
  }
  function loading(host) {
    host.setAttribute('aria-busy', 'true');
    host.innerHTML = '<div class="lazy-view-loading" role="status"><span class="lazy-view-spinner" aria-hidden="true"></span>Opening…</div>';
  }
  function failed(host, error, retry) {
    host.removeAttribute('aria-busy');
    host.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'lazy-view-error';
    box.setAttribute('role', 'alert');
    const text = document.createElement('p');
    text.textContent = error.message;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Retry';
    button.addEventListener('click', retry);
    box.append(text, button);
    host.append(box);
  }
  Object.keys(MODULES).forEach(name => {
    if (window[name]) return; // the page loaded the real module itself
    let current = null;
    const stub = {
      lazy: true,
      load: () => ensure(name),
      mount(host, ...args) {
        if (!host) return;
        const ticket = current = { host };
        loading(host);
        const start = () => ensure(name).then(real => {
          if (current !== ticket || !host.isConnected) return;
          host.removeAttribute('aria-busy');
          host.innerHTML = '';
          real.mount(host, ...args);
          window.PIPlannerToolbar?.sync?.();
        }).catch(error => {
          if (current !== ticket || !host.isConnected) return;
          failed(host, error, () => { if (current === ticket && host.isConnected) { loading(host); start(); } });
        });
        start();
      },
      unmount() { current = null; }
    };
    // The real module's unmount is used as soon as it has replaced the stand-in; until then only the stand-in's runs.
    stubs.set(name, stub);
    window[name] = stub;
  });
  if (!stubs.size) return;
  // Fetch the rest in the background once Planning is on screen, one at a time while the browser is idle.
  const idle = window.requestIdleCallback ? fn => window.requestIdleCallback(fn, { timeout: 6000 }) : fn => setTimeout(fn, 1500);
  const preload = () => {
    const queue = [...stubs.keys()];
    const next = () => { const name = queue.shift(); if (name) idle(() => ensure(name).catch(() => {}).finally(next)); };
    next();
  };
  const whenReady = () => Promise.resolve(window.PIPlannerReady).then(() => setTimeout(preload, 800), () => {});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', whenReady, { once: true }); else whenReady();
})();
