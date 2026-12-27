/* Sprint bugs: under the Sprint capacity chart on Planning, the selected team's Bugs in a chosen Jira sprint:
 * its active sprint (default) or one of its previous sprints, any status, with key, summary, status,
 * priority, severity, assignee and created date. POST /api/jira/sprint-bugs {team, sprint, refresh}
 * (sprint_bugs.py) finds the team's sprints through its Jira boards and reads the Bugs with the signed-in
 * person's own Jira account. Each team and sprint is read once when first shown and again on Refresh,
 * never on every redraw. Nothing is saved. */
(() => {
  'use strict';
  const JIRA_BASE = ((typeof window === 'object' && window.PIPlannerConfig?.jiraBaseUrl) || 'https://jira.example.com').replace(/\/+$/, '');
  const TEAM_PREFIX = (typeof window === 'object' && window.PIPlannerConfig?.teamPrefix != null) ? window.PIPlannerConfig.teamPrefix : 'team-';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const sandbox = () => (typeof window === 'object' && window.PIPlannerConfig?.sandboxOnly !== false) || /[?&](sandbox|demo)=1/.test(location.search);
  const clock = date => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = text => String(text || '').slice(0, 10);
  const results = new Map();    // `${team}|${sprint}` -> {result, error, loading, at}
  const sprintLists = new Map(); // team -> [{id, name, state, startDate, endDate, boardName, ...}]
  const choice = new Map();      // team -> 'active' | sprint id (string)
  let shown = '';

  const currentBasket = () => typeof basket !== 'undefined' ? String(basket) : '';
  const keyOf = (team, sprint, b = currentBasket()) => `${team}|${b}|${sprint}`;
  const entry = (team, sprint, b = currentBasket()) => {
    const k = keyOf(team, sprint, b);
    if (!results.has(k)) results.set(k, { result: null, error: '', loading: false, at: null });
    return results.get(k);
  };
  const selected = team => choice.get(team) || 'active';
  const link = key => sandbox() ? esc(key)
    : `<a href="${JIRA_BASE}/browse/${encodeURIComponent(key)}" target="_blank" rel="noopener noreferrer">${esc(key)}</a>`;
  const span = s => [day(s.startDate), day(s.completeDate || s.endDate)].filter(Boolean).join(' – ');
  const label = s => `${s.name}${span(s) ? ` · ${span(s)}` : ''}${s.boardName ? ` · ${s.boardName} board` : ''}`;

  function picker(team) {
    const list = sprintLists.get(team);
    const value = selected(team);
    if (!list) return `<select data-sprint-bugs-sprint aria-label="Sprint" disabled><option>Active sprint</option></select>`;
    const active = list.filter(s => s.state === 'active'), previous = list.filter(s => s.state === 'closed');
    const activeLabel = active.length === 1 ? `Active: ${label(active[0])}` : active.length ? `All ${active.length} active sprints` : 'Active sprint (none now)';
    const option = (v, text) => `<option value="${esc(v)}"${String(v) === String(value) ? ' selected' : ''}>${esc(text)}</option>`;
    return `<select data-sprint-bugs-sprint aria-label="Sprint">${option('active', activeLabel)}
      ${active.length > 1 ? `<optgroup label="Active sprints">${active.map(s => option(s.id, label(s))).join('')}</optgroup>` : ''}
      ${previous.length ? `<optgroup label="Previous sprints">${previous.map(s => option(s.id, label(s))).join('')}</optgroup>` : ''}</select>`;
  }

  function list(result) {
    const bugs = result.bugs || [];
    if (!result.sprintIds?.length) return '<p class="sprint-bugs-note">This team has no active Jira sprint right now. Choose a previous sprint.</p>';
    if (!bugs.length) return '<p class="sprint-bugs-note">No bugs in this sprint.</p>';
    const severity = !!result.severity, several = result.sprintIds.length > 1;
    const rows = bugs.map(b => `<tr class="${b.statusCategory === 'done' ? 'is-done' : ''}">
      <td class="sprint-bugs-key">${link(b.key)}</td><td dir="auto">${esc(b.summary)}</td>
      <td><span class="sprint-bugs-status sb-${esc(b.statusCategory || 'none')}">${esc(b.status || '—')}</span></td>
      <td>${esc(b.priority || '—')}</td>${severity ? `<td>${esc(b.severity || '—')}</td>` : ''}
      <td>${esc(b.assignee || 'Unassigned')}</td>${several ? `<td>${esc((b.sprints || []).join(', '))}</td>` : ''}<td class="sprint-bugs-date">${esc(b.created || '')}</td></tr>`).join('');
    const more = result.truncated ? `<p class="sprint-bugs-note">Showing the first ${bugs.length} of ${result.total} bugs, highest priority first.</p>` : '';
    return `<div class="table-scroll sprint-bugs-scroll"><table class="sprint-bugs-table"><thead><tr><th scope="col">Key</th><th scope="col">Summary</th>
      <th scope="col">Status</th><th scope="col">Priority</th>${severity ? '<th scope="col">Severity</th>' : ''}<th scope="col">Assignee</th>
      ${several ? '<th scope="col">Sprint</th>' : ''}<th scope="col">Created</th></tr></thead><tbody>${rows}</tbody></table></div>${more}`;
  }

  const whole = n => Math.round(n).toLocaleString();
  const category = name => /bug/i.test(name) ? 'bug' : /buffer/i.test(name) ? 'buffer' : /story/i.test(name) ? 'story' : 'other';
  const allocationOpen = new Set();
  let allocationAction = 0;
  function allocationHtml(team, stage) {
    if (!team || !stage) return '';
    const context=keyOf(team,'box:'+stage), open=allocationOpen.has(context);
    const detailId='sprint-allocation-details-'+encodeURIComponent(team)+'-'+stage;
    const e = entry(team, 'box:'+stage), a = e.result?.allocation;
    const incomplete=!!(a?.missing || a?.truncated);
    const capacity=a?.capacity, total=a?.total || 0, scale=Math.max(capacity || 0,total,1);
    const balance=capacity == null ? 'Capacity unknown' : `${incomplete ? (total>capacity?'≥ ':'≤ ') : ''}${whole(Math.abs(capacity-total))}h ${total>capacity?'over':'left'}`;
    const track=a?`<div class="sprint-allocation-track" role="img" aria-label="${esc(a.groups.map(g=>g.type+': '+whole(g.hours)+' hours').join(', '))}; ${balance}">${a.groups.map(g=>`<span class="allocation-${category(g.type)}" style="width:${g.hours/scale*100}%" title="${esc(g.type)}: ${whole(g.hours)}h"></span>`).join('')}</div>`:'';
    const sprintName=e.result?.sprints?.filter(s=>e.result.sprintIds.includes(s.id)).map(s=>s.name).join(', ') || '';
    const message=e.result?.allocationError || e.error || (e.loading?'Reading sprint allocation…':'Expand to read this sprint’s allocation.');
    const notes=[sprintName,`Jira sprint · ${a?.effortField || ''} · whole team`,...(a?.warnings || [])];
    if(a?.missing)notes.push(`${a.missing} missing estimates; remaining capacity may be overstated.`);
    if(a?.truncated)notes.push('The Jira issue list is incomplete.');
    if(e.result?.allocationError)notes.push(e.result.allocationError);
    if(e.error)notes.push(e.error);
    const figures=a?`<div class="sprint-allocation-figures" title="${esc(notes.join(' · '))}">${track}<span class="sprint-allocation-value">${incomplete?'≥ ':''}${whole(total)} / ${capacity==null?'—':whole(capacity)}h · ${balance}</span></div>`:'';
    const body=a?`
      ${figures}
      <div class="sprint-allocation-legend">${a.groups.map(g=>`<span title="${esc(g.source==='worklogs'?'Team members’ total worklogs on buffer tasks and their subtasks':g.type+' estimates')}"><i class="allocation-${category(g.type)}"></i>${esc(g.type)} <b>${g.unknown?'—':whole(g.hours)+'h'}</b>${g.missing&&!g.unknown?` <small>(${g.missing} unestimated)</small>`:''}</span>`).join('') || '<span>No estimated issues</span>'}</div>
      ${e.error || e.result.allocationError?'<small class="sprint-allocation-warning">Refresh failed; previous values shown.</small>':''}
    `:`<small>${esc(message)}</small>${e.loading?'':'<button type="button" data-allocation-refresh>Retry</button>'}`;
    return `<section class="sprint-allocation${open?' is-expanded':''}" data-sprint-allocation data-allocation-context="${esc(context)}" data-allocation-team="${esc(team)}" data-allocation-stage="${esc(stage)}" data-allocation-basket="${esc(currentBasket())}" aria-label="${esc(stage)} total capacity and all issue types">
      <div class="sprint-allocation-summary">
        <button type="button" class="sprint-allocation-toggle" data-allocation-toggle aria-controls="${esc(detailId)}" aria-expanded="${open}" aria-label="Allocation for ${esc(stage)}"><span>Allocation</span><span class="sprint-allocation-chevron" aria-hidden="true"></span></button>
      </div>
      <div id="${esc(detailId)}" class="sprint-allocation-details"${open?'':' hidden'}>${body}</div>
    </section>`;
  }

  // One control above the sprint cards opens or closes every card's allocation at once (each card's own
  // toggle is hidden in the Planning strip, sprint-bugs.css). Each card still reads its own sprint once.
  function allocationAllHtml(team, stages) {
    if (!team || !stages?.length) return '';
    const open = stages.every(stage => allocationOpen.has(keyOf(team, 'box:' + stage)));
    return `<div class="sprint-allocation-all"><button type="button" data-allocation-toggle-all data-allocation-team="${esc(team)}" aria-pressed="${open}" aria-label="Allocation for all sprints"><span>Allocation for all sprints</span><span class="sprint-allocation-chevron" aria-hidden="true"></span></button></div>`;
  }
  function setBoxOpen(panel, open, loadNow = true) {
    const context = panel.dataset.allocationContext, toggle = panel.querySelector('[data-allocation-toggle]');
    if (open) allocationOpen.add(context); else allocationOpen.delete(context);
    toggle?.setAttribute('aria-expanded', String(open));
    panel.classList.toggle('is-expanded', open);
    panel.querySelector('.sprint-allocation-details').hidden = !open;
    if (open && loadNow) loadBox(panel);
  }

  function html(team) {
    shown = team || '';
    if (!shown) return '';
    const sprint = selected(shown), e = entry(shown, sprint);
    if (!e.result && !e.error && !e.loading) { const requestedTeam=shown; queueMicrotask(() => load(requestedTeam, sprint)); }
    const r = e.result;
    const count = r ? `<span class="sprint-bugs-count" aria-label="${r.total} bugs">${r.total}</span>` : '';
    const meta = `${esc(TEAM_PREFIX)}${esc(shown)} · every status${e.at ? ` · updated ${clock(e.at)}` : ''}`;
    let body;
    if (r) body = list(r);
    else if (e.error) body = `<p class="sprint-bugs-note sprint-bugs-error" role="alert">${esc(e.error)}</p>`;
    else body = '<p class="sprint-bugs-note" role="status">Reading this team’s sprints and bugs from Jira…</p>';
    const stale = r && e.error ? `<p class="sprint-bugs-note sprint-bugs-error" role="alert">Refresh failed: ${esc(e.error)} Showing the previous list.</p>` : '';
    const warnings = r?.warnings?.length ? `<p class="sprint-bugs-note">${r.warnings.map(esc).join(' ')}</p>` : '';
    return `<div class="sprint-bugs" data-sprint-bugs><div class="sprint-bugs-head"><div><h3>Sprint bugs ${count}</h3><p>${meta}</p></div>
      <div class="sprint-bugs-tools">${picker(shown)}<button type="button" data-sprint-bugs-refresh${e.loading ? ' disabled aria-busy="true"' : ''}>${e.loading ? 'Reading…' : 'Refresh'}</button></div></div>
      ${stale}${body}${warnings}</div>`;
  }

  function redrawBoxes(team, stage) {
    document.querySelectorAll('[data-sprint-allocation]').forEach(el => {
      if(el.dataset.allocationBasket!==currentBasket() || (team && el.dataset.allocationTeam!==team) || (stage && el.dataset.allocationStage!==stage))return;
      const focused=el.contains(document.activeElement)?document.activeElement.matches('[data-allocation-toggle]')?'[data-allocation-toggle]':document.activeElement.matches('[data-allocation-refresh]')?'[data-allocation-refresh]':null:null;
      const t=document.createElement('template');t.innerHTML=allocationHtml(el.dataset.allocationTeam,el.dataset.allocationStage);
      const next=t.content.firstElementChild;
      if(next){el.replaceWith(next);if(focused)next.querySelector(focused)?.focus({preventScroll:true});}
    });
  }
  function redraw() {
    redrawBoxes();
    document.querySelectorAll('[data-sprint-bugs]').forEach(el => {
      const focused = el.contains(document.activeElement) && document.activeElement.matches('[data-sprint-bugs-sprint]');
      const t = document.createElement('template'); t.innerHTML = html(shown).trim();
      const next = t.content.firstElementChild;
      if (!next) return;
      el.replaceWith(next);
      if (focused) next.querySelector('[data-sprint-bugs-sprint]')?.focus({ preventScroll: true });
    });
  }

  async function load(team = shown, sprint = selected(team), refresh = false) {
    if (!team || typeof api !== 'function') return;
    const b=currentBasket(), e = entry(team, sprint, b);
    if (e.loading) return;
    e.loading = true; if (team === shown) redraw();
    try {
      const result = await api('/api/jira/sprint-bugs', { team, sprint, basket:b, ...(refresh ? { refresh: true } : {}) });
      if(result.allocationError && e.result?.allocation) result.allocation=e.result.allocation;
      e.result = result; e.error = ''; e.at = new Date();
      if (Array.isArray(result.sprints)) sprintLists.set(team, result.sprints);
    } catch (error) {
      e.error = error?.message || 'Could not read the bugs.';
    } finally {
      e.loading = false; if (team === shown && b === currentBasket()) redraw();
    }
  }

  async function loadBox(panel, refresh=false, capacityGroup=null) {
    const team=panel.dataset.allocationTeam, stage=panel.dataset.allocationStage, b=panel.dataset.allocationBasket;
    const e=entry(team,'box:'+stage,b);
    if(e.loading || (!refresh && (e.result || e.error)))return;
    e.loading=true;redrawBoxes(team,stage);
    try {
      const result=await api('/api/jira/sprint-bugs',{team,basket:b,allocationStage:stage,...(capacityGroup ? {capacityGroup} : {}),...(refresh?{refresh:true}:{})});
      if(result.allocationError && e.result?.allocation)result.allocation=e.result.allocation;
      e.result=result;e.error='';
    } catch(error) { e.error=error?.message || 'Could not read sprint allocation.'; }
    finally { e.loading=false;if(b===currentBasket())redrawBoxes(team,stage); }
  }

  async function toggleAll(button) {
    const action = ++allocationAction;
    const open = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed', String(open));
    const panels = [...document.querySelectorAll('[data-sprint-allocation]')].filter(panel =>
      panel.dataset.allocationTeam === button.dataset.allocationTeam && panel.dataset.allocationBasket === currentBasket());
    for (const panel of panels) setBoxOpen(panel, open, false);
    if (!open) return;
    const group = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
    const epoch = workspaceEpoch;
    // Loading one sprint at a time also keeps this action within the Jira job limit.
    for (const panel of panels) {
      if (action !== allocationAction || epoch !== workspaceEpoch || panel.dataset.allocationBasket !== currentBasket() || panel.dataset.allocationTeam !== team) break;
      if (allocationOpen.has(panel.dataset.allocationContext)) await loadBox(panel, false, group);
    }
  }

  document.addEventListener('click', event => {
    const all=event.target.closest?.('[data-allocation-toggle-all]');
    if(all){ toggleAll(all); return; }
    const toggle=event.target.closest?.('[data-allocation-toggle]');
    if(toggle){
      setBoxOpen(toggle.closest('[data-sprint-allocation]'),toggle.getAttribute('aria-expanded')!=='true');
      return;
    }
    const boxRefresh=event.target.closest?.('[data-allocation-refresh]');
    if(boxRefresh){loadBox(boxRefresh.closest('[data-sprint-allocation]'),true);return;}
    if (event.target.closest?.('[data-sprint-bugs-refresh]')) load(shown, selected(shown), true);
  });
  document.addEventListener('change', event => {
    const select = event.target.closest?.('[data-sprint-bugs-sprint]');
    if (!select || !shown) return;
    choice.set(shown, select.value);
    redraw();   // shows the saved list for that sprint, or reads it once
  });

  window.PIPlannerSprintBugs = { html, allocationHtml, allocationAllHtml, refresh: () => load(shown, selected(shown), true) };
})();
