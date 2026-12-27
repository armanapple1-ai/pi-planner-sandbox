/* Read-only Jira Basket movement history. Uses the canonical shared story hierarchy. */
(() => {
  'use strict';
  const H = window.PIPlannerStoryHierarchy;
  let host = null, dispose = null, model = null, generation = 0;
  const cache = new Map();
  let context, state;
  const expanded = new Set();

  function unmount() {
    generation++;
    dispose?.(); dispose = null;
    if (host) H.clearLayouts(host);
    host = null; model = null;
  }

  function draw() {
    if (!host) return;
    H.clearLayouts(host);
    model = null;
    const e = H.esc;
const teamPrefix = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
    const intro = `<section class="panel settings"><div class="panel-heading"><h2>Basket history</h2><button type="button" data-history-refresh ${state.loading?'disabled':''}>${state.loading?'Loading…':'Refresh history'}</button></div><p>Entries and exits for ${e(teamPrefix)}${e(context.team)} in basket ${e(context.basket)}, including stories that have since moved or left planning.</p></section>`;
    if (state.loading || state.error) {
      host.innerHTML = intro + `<section class="panel settings"><p role="${state.error?'alert':'status'}">${e(state.error || 'Reading basket history from Jira…')}</p></section>`;
    } else {
      const all = state.result.stories;
      const needle = String(context.query || '').trim().toLowerCase();
      const rows = all.filter(row => !needle || ['Issue Key','Summary','Change','Business Service','Basket Label'].some(k=>String(row[k]||'').toLowerCase().includes(needle)));
      const scope = `history:${context.team}:${context.basket}`;
      model = storyHierarchyProfile({scope, records: all, expanded});
      const events = rows.flatMap(row=>(row.basketEvents||[]).map(event=>({...event,key:row['Issue Key'],summary:row.Summary})))
        .sort((a,b)=>(Date.parse(b.date)||0)-(Date.parse(a.date)||0));
      const timeline = `<section class="panel settings"><h2>Basket movements</h2>${events.length?`<div class="table-scroll"><table><thead><tr><th>Date and time</th><th>Movement</th><th>Story</th></tr></thead><tbody>${events.map(event=>`<tr><td>${e(event.date?.replace('T',' ')||'Date unavailable')}</td><td>${e(event.action)}</td><td>${e(event.key)} · ${e(event.summary)}</td></tr>`).join('')}</tbody></table></div>`:'<p>No recorded movements match this selection.</p>'}${(state.result.warnings||[]).map(w=>`<p role="status">${e(w)}</p>`).join('')}</section>`;
      host.innerHTML = intro + timeline + `<section class="panel story-panel"><div class="panel-heading"><h2>${rows.length} stories</h2></div>` +
        H.table({label:'Basket history stories',scope,body:model.rows(rows)||'<tr><td colspan="8" class="empty">No Stories match this team, basket history and search.</td></tr>'}) + '</section>';
      H.syncLayouts();
      window.bindStoryIndicators?.();
      window.PIPlannerPolish?.sync();
    }
    host.querySelector('[data-history-refresh]').onclick = () => read(true);
  }

  async function read(force = false) {
    const target = host, version = generation, scope = JSON.stringify([data.account,context.team,context.basket]);
    if (!force && cache.has(scope)) { state = {result:cache.get(scope)}; draw(); return; }
    const request = {team:context.team,basket:context.basket};
    state = {loading:true}; draw();
    try {
      const result = await api('/api/jira/basket-history', request);
      // A response for the old team/view must never replace the current screen.
      if (version !== generation || host !== target) return;
      cache.set(scope,result); state = {result};
    } catch (error) {
      if (version !== generation || host !== target) return;
      state = {error:error.message};
    }
    draw();
  }

  function mount(element, options) {
    unmount(); host = element; context = {...options};
    dispose = H.bind(host,{getInstance:scope=>model?.scope===scope?model:null,redraw:draw});
    read();
  }
  window.PIPlannerBasketHistory = {mount,unmount};
})();
