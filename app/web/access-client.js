/* What the signed-in person may do, read from GET /api/access. The server decides every request;
 * this only keeps the page honest: when access rules are applied, screens the person lacks leave the
 * sidebar, and controls marked data-needs="<permission>" are disabled with a tooltip saying why.
 * With rules not applied nothing is hidden or disabled; only the Access screen needs Manage access.
 */
(() => {
  'use strict';
  const SCREENS = { Trending: 'screen:trending', Settings: 'screen:settings', 'Basket Plan Change': 'screen:basket_plan_change',
    'Batch Issue Creator': 'screen:batch_creator', 'CTO Approval': 'screen:cto_approval',
    Mover: 'screen:mover', Performance: 'screen:performance', Polls: 'screen:polls', Community: 'screen:community', Combiner: 'screen:combiner' };
  let access = null;
  let scheduled = false;

  const can = id => (access ? access.permissions.includes(id) : id !== 'manage_access');
  // Admin screens: Basket Balance (admins only for now) and Access.
  const ADMIN_VIEWS = ['Basket Balance', 'Access'];
  const canScreen = view => (ADMIN_VIEWS.includes(view) ? can('manage_access') : !SCREENS[view] || can(SCREENS[view]));
  const views = list => [...list.filter(view => canScreen(view) && (view !== 'Suggestions' || !!access?.suggestions)),
    ...(can('manage_access') ? ADMIN_VIEWS : [])];
  const label = id => access?.labels?.[id] || id;

  function load(next) {
    if (next && Array.isArray(next.permissions)) access = next;
    const actions=document.querySelector('.page-heading .actions');
    const link=document.querySelector('#basket-stage-review');
    if(access?.permissions.includes('approve_stage_plan')&&actions&&!link){
      const review=document.createElement('a');review.id='basket-stage-review';
      review.href='stage-review.html';review.textContent='Review stages';actions.append(review);
    }else if(!access?.permissions.includes('approve_stage_plan'))link?.remove();
  }

  /** Disable controls whose permission is missing; give back only the ones this helper took.
   *  Re-applied on every sync, because some screens reset their own buttons as they update. */
  function sync(root = document) {
    for (const el of root.querySelectorAll('[data-needs]')) {
      const blocked = !!access?.applied && !can(el.dataset.needs);
      if (blocked) {
        if (!el.dataset.accessBlocked) {
          el.dataset.accessBlocked = '1';
          el.dataset.accessTitle = el.title || '';
        }
        el.disabled = true;
        el.title = `Your access doesn't include ${label(el.dataset.needs)}. Ask an admin.`;
      } else if (el.dataset.accessBlocked) {
        el.disabled = false;
        el.title = el.dataset.accessTitle || '';
        delete el.dataset.accessBlocked;
        delete el.dataset.accessTitle;
      }
    }
  }

  // What the page shows depends only on these; the same access read again is not a change.
  const signature = value => (value ? JSON.stringify([!!value.applied, !!value.owner, !!value.suggestions, [...value.permissions].sort()]) : '');

  async function refresh() {
    try {
      const response = await fetch('/api/access');
      if (response.status !== 200) return;
      const before = signature(access);
      load(await response.json());
      sync();
      // Announce only real changes: the page re-renders on this event, and a screen whose request is
      // refused would otherwise re-request, be refused, refresh and re-render again without end.
      if (signature(access) !== before) window.dispatchEvent(new CustomEvent('piplanner:access'));
    } catch {
      // Offline or signed out: keep what was known; the server still refuses what is not allowed.
    }
  }

  function observe() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    const later = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 16);
    new MutationObserver(() => {
      if (!access?.applied || scheduled) return;
      scheduled = true;
      later(() => { scheduled = false; sync(); });
    }).observe(document.body, { childList: true, subtree: true });
  }

  window.PIPlannerAccess = {
    load, can, canScreen, views, sync, refresh,
    get applied() { return !!access?.applied; },
    get owner() { return !!access?.owner; },
    // Suggestions (stage suggestions in Planning, the Suggestions screen) are for the admin only. Unknown until
    // /api/access answers, so they stay hidden until then; the server refuses them to everyone else anyway.
    get suggestions() { return !!access?.suggestions; },
  };
  observe();
  refresh();
})();
