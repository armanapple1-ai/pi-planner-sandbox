/* Epic cleaner is hosted by Mover and uses its existing preview and cleanup endpoints. */
(() => {
  'use strict';

  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const plural = (n, singular, multiple) => `${n} ${n === 1 ? singular : multiple}`;
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const sandbox = () => (typeof window === 'object' && window.PIPlannerConfig?.sandboxOnly !== false) || /[?&](sandbox|demo)=1/.test(location.search);
  const link = key => sandbox() ? esc(key) :
    `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener">${esc(key)}</a>`;
  const fieldText = value => value && typeof value === 'object'
    ? value.label || value.displayName || value.name || value.key || value.id || JSON.stringify(value)
    : String(value ?? '');
  const isPersian = text => {
    const s = String(text ?? '');
    const fa = (s.match(/[\u0600-\u06FF]/g) || []).length;
    const lat = (s.match(/[A-Za-z]/g) || []).length;
    return fa > 0 && fa >= lat;
  };
  const changeIconHtml = () => '<svg class="ec-change-icon" viewBox="0 0 16 16" aria-hidden="true"><rect width="16" height="16" rx="2.5" fill="#904ee2"/><circle cx="8" cy="8" r="4" fill="none" stroke="#fff" stroke-width="1.6"/><path d="M5.2 10.8 10.8 5.2" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/></svg>';
  const isStory = row => !row?.error && String(row?.type || '').toLowerCase() === 'story';

  const state = {
    host: null, context: '', seq: 0, epic: '', basket: '', prefix: '',
    data: null, token: '', job: false, busy: '', error: '', confirm: false,
    overrides: new Map(), picked: new Set()
  };
  const models = new Map(), expansion = new Map();
  const statuses = {
    pending: 'Pending', creating: 'Creation unconfirmed', uncertain: 'Creation unconfirmed',
    created: 'Created', verified: 'Verified', moving: 'Moving', moved: 'Moved',
    failed: 'Failed', partial: 'Needs attention', skipped: 'Skipped'
  };

  function unmount() {
    if (state.host) window.PIPlannerStoryHierarchy?.clearLayouts?.(state.host);
    models.clear();
  }

  function defaultGroupMap(data) {
    const map = new Map();
    if (!data) return map;
    for (const group of data.groups || []) {
      for (const row of group.rows || []) map.set(row.key, group.id);
    }
    for (const row of data.untouched || []) map.set(row.key, 'other');
    return map;
  }

  function effectiveGroups(data) {
    const basketRows = data?.groups?.find(group => group.id === 'basket')?.rows || [];
    const futureRows = data?.groups?.find(group => group.id === 'future')?.rows || [];
    const untouchedRows = data?.untouched || [];
    if (!data || state.job || state.overrides.size === 0) {
      return {basket: basketRows, future: futureRows, untouched: untouchedRows};
    }
    const out = {basket: [], future: [], other: []};
    for (const [id, list] of [['basket', basketRows], ['future', futureRows], ['other', untouchedRows]]) {
      for (const row of list) {
        const target = state.overrides.get(row.key) || id;
        (out[target] || out[id]).push(row);
      }
    }
    return {basket: out.basket, future: out.future, untouched: out.other};
  }

  function table(rows, id) {
    if (!rows.length) {
      return `<p class="ec-empty-note">${id === 'untouched' ? 'No issues left under the Epic.' : 'This Change will be created without stories.'}</p>`;
    }
    const scope = `epic-cleaner:${state.context}:${state.data.id}:${id}`;
    const records = rows.map(row => ({
      'Issue Key': row.key, Summary: row.summary, 'Issue Type': row.type || '',
      Status: row.status, Assignee: row.assignee, 'Dev Stage': row.devStage, 'Dev Time': row.devTime,
      'Business Service': row.businessService || '', Basket: row.basket,
      'Basket Label': row.basketLabel || row.basket, Team: row.team
    }));
    if (!expansion.has(scope)) expansion.set(scope, new Set());
    const pick = state.job ? null : {
      isPicked: key => state.picked.has(key),
      label: key => `Select ${key} to move`,
      canPick: (_key, rec) => String(rec?.['Issue Type'] || '').toLowerCase() === 'story'
    };
    const model = storyHierarchyProfile({scope, records, expanded: expansion.get(scope), scenarios: false, ...(pick ? {pick} : {})});
    models.set(scope, model);
    return `<div class="ec-table-fit" data-fit-width="1">${PIPlannerStoryHierarchy.table({label: 'Epic cleanup stories', scope, body: model.rows(records)})}</div>`;
  }

  function routing(data = state.data) {
    const basket = (data?.basket ?? state.basket).trim() || 'Basket';
    const prefix = state.prefix.trim() || 'Epic summary';
    const groups = data ? effectiveGroups(data) : null;
    const routes = [
      {id: 'basket', title: 'Basket Change', name: prefix + '-' + basket},
      {id: 'future', title: 'Future Change', name: prefix + '-آتی'},
      {id: 'untouched', title: 'Stays under the Epic'}
    ];
    const visibleRoutes = groups && !groups.untouched.length ? routes.filter(route => route.id !== 'untouched') : routes;
    return visibleRoutes.map(route => {
      const group = data?.groups.find(item => item.id === route.id);
      const count = groups ? groups[route.id].length : null;
      const title = count > 0 ? `<a href="#ec-group-${route.id}">${route.title}</a>` : route.title;
      const name = group?.summary || route.name;
      return `<div class="ec-route" data-route="${route.id}">
        <div class="ec-route-head"><strong>${title}</strong>${count == null ? '' : `<span class="ec-count">${count}</span>`}</div>
        ${name ? `<p class="ec-route-name" dir="ltr"><span ${isPersian(name) ? 'dir="rtl" lang="fa"' : 'dir="ltr"'}>${esc(name)}</span>${changeIconHtml()}</p>` : ''}
      </div>`;
    }).join('');
  }

  function setup() {
    const disabled = state.busy ? 'disabled' : '';
    return `<div class="ec-setup">
      <section class="panel ec-form-panel" aria-labelledby="ec-setup-title">
        <h3 id="ec-setup-title">Epic and basket</h3>
        <form class="ec-form">
          <div class="ec-fields">
            <label>Epic issue key<input data-ec-field="epic" value="${esc(state.epic)}" placeholder="DEV-101" dir="ltr" autocomplete="off" spellcheck="false" required ${disabled}></label>
            <label>Basket<input data-ec-field="basket" value="${esc(state.basket)}" inputmode="numeric" pattern="[0-9]+" required ${disabled}></label>
            <label class="ec-prefix">Change name prefix <span class="ec-muted">Optional</span>
              <input data-ec-field="prefix" value="${esc(state.prefix)}" placeholder="Use the Epic summary" dir="auto" ${disabled}>
            </label>
          </div>
          <div class="ec-form-actions">
            <button type="submit" class="primary" ${disabled}>${state.busy === 'preview' ? 'Reading Epic…' : 'Preview cleanup'}</button>
            ${sandbox() ? `<button type="button" class="ec-sample" data-ec-sample ${disabled}>Use sample DEMO-900</button>` : ''}
          </div>
        </form>
        ${state.error ? `<p class="sv-error ec-error" role="alert" tabindex="-1">${esc(state.error)}</p>` : ''}
      </section>
      <aside class="ec-routes" aria-labelledby="ec-routes-title">
        <h3 id="ec-routes-title">Where the stories go</h3>
        <div class="ec-route-list">${routing()}</div>
      </aside>
    </div>`;
  }

  function reconcile(group) {
    if (group.key || !['creating', 'uncertain'].includes(group.state)) return '';
    const id = esc(group.id);
    return `<div class="ec-resolve">
      <p>Check Jira for the Change before resuming.</p>
      <div class="ec-resolve-actions">
        <label>Created Change key<input data-ec-resolve-key="${id}" placeholder="CHG-1001"></label>
        <button type="button" data-ec-resolve="${id}" data-needs="publish" ${state.busy ? 'disabled' : ''}>Verify existing Change</button>
      </div>
      <div class="ec-resolve-actions">
        <label class="ec-checkbox"><input type="checkbox" data-ec-not-created="${id}"> I checked Jira and confirm this Change was not created</label>
        <button type="button" data-ec-reset="${id}" data-needs="publish" ${state.busy ? 'disabled' : ''}>Record not created</button>
      </div>
    </div>`;
  }

  // The future Change's Basket-tab values, set on its Jira edit screen after it is created and verified.
  function basketFields(group, data) {
    const fields = group.id === 'future' ? data?.futureBasketFields || [] : [];
    if (!fields.length) return '';
    return `<details class="ec-disclosure ec-basket-fields"><summary>Basket fields${group.basketFieldsSet ? ' · set in Jira' : ' · set after creation'}</summary>
      <dl>${fields.map(f => `<div><dt>${esc(f.label)}</dt><dd${f.value ? (isPersian(f.value) ? ' dir="rtl" lang="fa"' : ' dir="ltr"') : ''}>${f.value ? esc(f.value) : '<span class="ec-muted">Empty</span>'}</dd></div>`).join('')}
        <div><dt>Comment</dt><dd><span class="ec-muted">None</span></dd></div></dl>
    </details>`;
  }

  function moveBar(id, rows, data) {
    if (state.job) return '';
    const picked = rows.filter(row => isStory(row) && state.picked.has(row.key));
    if (!picked.length) return '';
    const current = id === 'untouched' ? 'other' : id;
    const targets = ['basket', 'future', 'other'].filter(target => target !== current);
    const buttons = targets.map(target => {
      const content = target === 'basket' ? `→ ${esc(data.basket)}`
        : target === 'future' ? '→ <span dir="rtl" lang="fa">آتی</span>'
        : '→ Keep under Epic';
      const label = target === 'basket' ? `Move selected to Basket Change ${data.basket}`
        : target === 'future' ? 'Move selected to Future Change'
        : 'Keep selected under the Epic';
      return `<button type="button" class="ec-move-btn" data-ec-move-from="${esc(id)}" data-ec-move-to="${target}" aria-label="${esc(label)}">${content}</button>`;
    }).join('');
    return `<div class="ec-move-bar" role="group" aria-label="Move selected stories">
      <span class="ec-move-count">${picked.length} selected</span>
      ${buttons}
      <button type="button" class="ec-move-clear" data-ec-clear-pick="${esc(id)}">Clear</button>
    </div>`;
  }

  function groupCard(group, data, rows) {
    const id = esc(group.id);
    const dirAttr = isPersian(group.summary) ? 'dir="rtl" lang="fa"' : 'dir="ltr"';
    const hasTable = rows.length ? ' has-table' : '';
    return `<section class="panel ec-group${hasTable}" id="ec-group-${id}" aria-labelledby="ec-title-${id}">
      <div class="ec-group-title">
        <div class="ec-group-left">${moveBar(group.id, rows, data)}</div>
        <div class="ec-group-center"><div class="ec-name-with-icon" dir="ltr"><h3 id="ec-title-${id}" tabindex="-1" ${dirAttr}>${esc(group.summary)}</h3>${changeIconHtml()}</div></div>
        <div class="ec-group-meta">${group.key ? link(group.key) : ''}<span class="ec-count">${plural(rows.length, 'story', 'stories')}</span>
          ${state.job ? `<span>${esc(statuses[group.state] || group.state)}</span>` : ''}</div>
      </div>
      ${group.error ? `<p class="sv-error">${esc(group.error)}</p>` : ''}
      ${reconcile(group)}
      ${basketFields(group, data)}
      ${table(rows, group.id)}
      ${state.job && rows.length ? `<details class="ec-disclosure"><summary>Move results by story</summary>
        <dl>${rows.map(row => `<div><dt>${link(row.key)}</dt><dd>${esc(row.basket ? 'Basket ' + row.basket : 'No basket')} · ${esc(row.status)} · ${esc(statuses[row.state] || row.state)}${row.message ? ' · ' + esc(row.message) : ''}</dd></div>`).join('')}</dl>
      </details>` : ''}
    </section>`;
  }

  function cleanupAction(data, groups) {
    if (data.state === 'complete') return '';
    const remaining = state.job
      ? data.groups.flatMap(group => group.rows).filter(row => row.state !== 'moved').length
      : groups.basket.length + groups.future.length;
    const disabled = state.busy || (!state.job && remaining === 0) ? 'disabled' : '';
    if (!state.confirm) {
      return `<button type="button" class="primary" data-ec-confirm data-needs="publish" ${disabled}>${state.job ? 'Review resume' : 'Review and clean up'}</button>`;
    }
    const title = state.job ? `Resume cleanup for ${plural(remaining, 'story', 'stories')}?` :
      `Create two Changes and move ${plural(remaining, 'story', 'stories')}?`;
    const label = state.busy === 'run' ? 'Cleaning up…' : sandbox() ? 'Run sandbox cleanup' :
      state.job ? 'Resume cleanup in Jira' : 'Clean up Epic in Jira';
    return `<section class="ec-confirm" aria-labelledby="ec-confirm-title">
      <h3 id="ec-confirm-title" tabindex="-1">${title}</h3>
      <div class="ec-review-actions">
        <button type="button" data-ec-cancel ${state.busy ? 'disabled' : ''}>Back to preview</button>
        <button type="button" class="primary" data-ec-run data-needs="publish" ${disabled}>${label}</button>
      </div>
    </section>`;
  }

  function review(data) {
    if (!data) return '';
    const fields = Object.entries(data.creationValues || {}).filter(([key]) => key !== 'Summary');
    const groups = effectiveGroups(data);
    const untouched = groups.untouched;
    const movingCount = groups.basket.length + groups.future.length;
    return `<div class="ec-preview">
      <section class="panel ec-review" aria-labelledby="ec-review-title">
        <div class="ec-review-header">
          <div class="ec-review-label">
            <h3 id="ec-review-title" tabindex="-1">${state.job ? 'Cleanup progress' : 'Preview'}</h3>
            <span class="ec-muted">${link(data.epic)}</span>
            ${!state.job && state.overrides.size ? `<span class="ec-override-badge">${plural(state.overrides.size, 'manual move', 'manual moves')}</span>` : ''}
          </div>
          <div class="ec-review-actions">
            ${!state.job && state.overrides.size ? `<button type="button" class="ec-reset-moves" data-ec-reset-moves ${state.busy ? 'disabled' : ''}>Reset moves</button>` : ''}
            ${fields.length ? `<details class="ec-disclosure" id="ec-change-fields"><summary>Change fields</summary><dl>${fields.map(([key, value]) => `<div><dt>${esc(key)}</dt><dd dir="auto">${esc(fieldText(value))}</dd></div>`).join('')}</dl></details>` : ''}
            ${!state.confirm ? cleanupAction(data, groups) : ''}
          </div>
        </div>
        ${!state.job && movingCount === 0 ? '<p class="ec-muted" role="status">Move at least one Story into a Change before running cleanup.</p>' : ''}
        ${(data.warnings || []).map(warning => `<p class="sv-warning">${esc(warning)}</p>`).join('')}
        ${data.message ? `<p class="${data.state === 'complete' ? 'sv-done' : 'sv-warning'}" role="status">${esc(data.message)}</p>` : ''}
        ${state.confirm ? cleanupAction(data, groups) : ''}
      </section>
      ${data.groups.map(group => groupCard(group, data, groups[group.id] || [])).join('')}
      ${untouched.length ? `<section class="panel ec-group ec-untouched has-table" id="ec-group-untouched" aria-labelledby="ec-untouched-title">
        <div class="ec-group-title">
          <div class="ec-group-left">${moveBar('untouched', untouched, data)}</div>
          <div class="ec-group-center"><h3 id="ec-untouched-title" tabindex="-1">Stays under the Epic</h3></div>
          <div class="ec-group-meta"><span class="ec-count">${plural(untouched.length, 'issue', 'issues')}</span></div>
        </div>
        ${table(untouched, 'untouched')}
      </section>` : ''}
    </div>`;
  }

  function draw(focus) {
    if (!state.host?.isConnected) return;
    const disclosures = new Set([...state.host.querySelectorAll('details.ec-disclosure[open]')].map(el => el.id || el.parentElement.id));
    unmount();
    state.host.innerHTML = `<section class="ec-page" aria-labelledby="ec-title">
      <div class="ec-header">
        <h2 id="ec-title">Epic cleaner</h2>
        <button type="button" class="ec-back" data-act="back-mover" ${state.busy ? 'disabled' : ''}>← Back to Mover</button>
      </div>
      ${setup()}
      ${review(state.data)}
    </section>`;
    state.host.querySelectorAll('details.ec-disclosure').forEach(el => { el.open = disclosures.has(el.id || el.parentElement.id); });
    window.PIPlannerStoryHierarchy?.syncLayouts?.();
    window.PIPlannerAccess?.sync(state.host);
    if (typeof bindStoryIndicators === 'function') bindStoryIndicators();
    if (focus) {
      const selectors = Array.isArray(focus) ? focus : [focus];
      for (const selector of selectors) {
        const target = state.host.querySelector(selector);
        if (target) { target.focus(); break; }
      }
    }
  }

  async function request(action, body) {
    const seq = ++state.seq;
    state.busy = action;
    state.error = '';
    draw();
    try {
      const result = await api('/api/jira/mover/epic-cleanup/' + action, body);
      if (seq !== state.seq) return;
      state.data = result.preview || result.job;
      state.token = result.token || '';
      state.job = !!result.job;
      state.overrides.clear();
      state.picked.clear();
    } catch (error) {
      if (seq !== state.seq) return;
      state.error = error.message;
    }
    state.confirm = false;
    state.busy = '';
    draw(state.error ? '.ec-error' : '#ec-review-title');
  }

  function invalidate(host) {
    state.data = null;
    state.token = '';
    state.job = false;
    state.confirm = false;
    state.error = '';
    state.overrides.clear();
    state.picked.clear();
    unmount();
    expansion.clear();
    host.querySelector('.ec-preview')?.remove();
    host.querySelector('.ec-error')?.remove();
    host.querySelector('.ec-route-list').innerHTML = routing();
  }

  function bind(host) {
    PIPlannerStoryHierarchy.bind(host, {getInstance: scope => models.get(scope), redraw: draw});
    host.addEventListener('submit', event => {
      if (!event.target.matches('.ec-form')) return;
      event.preventDefault();
      if (!state.busy) request('preview', {epic: state.epic, basket: state.basket, prefix: state.prefix});
    });
    host.addEventListener('input', event => {
      const {ecField} = event.target.dataset;
      if (!ecField) return;
      state[ecField] = event.target.value;
      invalidate(host);
    });
    host.addEventListener('change', event => {
      const checkbox = event.target.closest('input.hierarchy-pick[data-pick-key]');
      if (!checkbox || state.job || state.busy) return;
      const key = checkbox.dataset.pickKey;
      if (checkbox.checked) state.picked.add(key);
      else state.picked.delete(key);
      draw(`[data-pick-key="${CSS.escape(key)}"]`);
    });
    host.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button || button.disabled || state.busy) return;
      if (button.hasAttribute('data-ec-sample')) {
        state.epic = 'DEMO-900';
        invalidate(host);
        draw('[data-ec-field="epic"]');
      } else if (button.dataset.ecMoveTo) {
        if (!state.data || state.job) return;
        const from = button.dataset.ecMoveFrom, to = button.dataset.ecMoveTo;
        if (!['basket', 'future', 'untouched'].includes(from) || !['basket', 'future', 'other'].includes(to)) return;
        const rows = effectiveGroups(state.data)[from] || [];
        const defaults = defaultGroupMap(state.data);
        const moved = [];
        for (const row of rows) {
          if (!isStory(row) || !state.picked.has(row.key)) continue;
          moved.push(row.key);
          if (to === defaults.get(row.key)) state.overrides.delete(row.key);
          else state.overrides.set(row.key, to);
          state.picked.delete(row.key);
        }
        state.confirm = false;
        const destId = to === 'other' ? 'untouched' : to;
        const destTitle = to === 'other' ? '#ec-untouched-title' : `#ec-title-${destId}`;
        draw([
          ...moved.map(key => `#ec-group-${destId} input.hierarchy-pick[data-pick-key="${CSS.escape(key)}"]`),
          `#ec-group-${destId} input.hierarchy-pick`,
          destTitle,
          '#ec-review-title'
        ]);
      } else if (button.dataset.ecClearPick) {
        if (!state.data || state.job) return;
        const group = button.dataset.ecClearPick;
        if (!['basket', 'future', 'untouched'].includes(group)) return;
        const rows = effectiveGroups(state.data)[group] || [];
        for (const row of rows) state.picked.delete(row.key);
        const title = group === 'untouched' ? '#ec-untouched-title' : `#ec-title-${group}`;
        draw([`#ec-group-${group} input.hierarchy-pick`, title, '#ec-review-title']);
      } else if (button.hasAttribute('data-ec-reset-moves')) {
        if (state.job) return;
        state.overrides.clear();
        state.picked.clear();
        state.confirm = false;
        draw('#ec-review-title');
      } else if (button.hasAttribute('data-ec-confirm')) {
        if (!state.job && state.data) {
          const groups = effectiveGroups(state.data);
          if (groups.basket.length + groups.future.length === 0) return;
        }
        state.confirm = true;
        draw('#ec-confirm-title');
      } else if (button.hasAttribute('data-ec-cancel')) {
        state.confirm = false;
        draw('[data-ec-confirm]');
      } else if (button.hasAttribute('data-ec-run') && state.confirm) {
        if (!state.job && state.data) {
          const groups = effectiveGroups(state.data);
          if (groups.basket.length + groups.future.length === 0) return;
        }
        request('run', state.job ? {jobId: state.data.id} : {
          token: state.token,
          ...(state.overrides.size ? {assignments: Object.fromEntries(state.overrides)} : {})
        });
      } else if (button.dataset.ecReset) {
        const group = button.dataset.ecReset;
        const checked = host.querySelector(`[data-ec-not-created="${group}"]`);
        if (checked.checked) request('resolve', {jobId: state.data.id, group, notCreated: true});
        else checked.focus();
      } else if (button.dataset.ecResolve) {
        const group = button.dataset.ecResolve;
        const key = host.querySelector(`[data-ec-resolve-key="${group}"]`).value;
        request('resolve', {jobId: state.data.id, group, key});
      }
    });
  }

  function mount(host, start) {
    const context = JSON.stringify([
      typeof workspaceAccount === 'undefined' ? '' : workspaceAccount,
      typeof workspaceEpoch === 'undefined' ? 0 : workspaceEpoch
    ]);
    if (context !== state.context) {
      Object.assign(state, {context, seq: state.seq + 1, epic: '', basket: '', prefix: '',
        data: null, token: '', job: false, busy: '', error: '', confirm: false});
      state.overrides.clear();
      state.picked.clear();
      expansion.clear();
    }
    const defaultBasket = (typeof window === 'object' && window.PIPlannerConfig?.defaultBasket) || '2603';
    state.basket ||= typeof basket === 'undefined' ? String(defaultBasket) : String(basket);
    state.host = host;
    if (!host.dataset.ecBound) {
      host.dataset.ecBound = '1';
      bind(host);
    }
    if (start && !state.busy) {
      Object.assign(state, {epic: start.epic, basket: start.basket, prefix: '', data: null,
        token: '', job: false, error: '', confirm: false});
      state.overrides.clear();
      state.picked.clear();
      expansion.clear();
      return request('preview', {epic: state.epic, basket: state.basket, prefix: ''});
    }
    draw();
  }

  window.PIPlannerEpicCleaner = {mount, unmount, busy: () => !!state.busy};
})();
