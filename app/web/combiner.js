/* Combiner page: the list of collections (/combiner), one collection (/combiner/<id>#team=…), its settings,
   the combine step with Excel and Outlook-draft downloads, and the history. */
(() => {
  'use strict';
  // In-app confirmation (ux-dialog.js) where it is loaded; the browser's confirm() otherwise (and in Node tests).
  const confirmThen = (o, yes) => window.PIPlannerDialog ? window.PIPlannerDialog.ask(o).then(ok => { if (ok) yes(); }) : (confirm([o.title, o.body, ...(o.items || [])].filter(Boolean).join('\n\n')) ? yes() : undefined);
  const $ = (s, el = document) => el.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const enc = encodeURIComponent;
  const content = $('#combiner-content'), status = $('#status');
  const TYPES = [['text', 'Text'], ['number', 'Number'], ['email', 'Email'], ['dropdown', 'Dropdown'], ['multi', 'Multi-choice']];
  const sandbox = !!window.PIPlannerDemo;
  let grid = null;
  let sheetEditor = null;
  let templateCleanup = null;
  // Moves made in code keep the sandbox flag (link clicks are kept by demo.js).
  const page = path => { if (!sandbox) return path; const [base, hash] = path.split('#'); return base + location.search + (hash ? '#' + hash : ''); };

  function say(message, error = false) { status.textContent = message || ''; status.classList.toggle('error', !!error); }

  async function call(method, path, body) {
    const response = await fetch(path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const type = response.headers.get('Content-Type') || '';
    if (!type.startsWith('application/json')) {
      if (!response.ok) throw Object.assign(Error('The request failed.'), { status: response.status });
      return response;
    }
    const data = await response.json();
    if (!response.ok) throw Object.assign(Error(data.error || 'The request failed.'), { status: response.status, code: data.code, current: data.current });
    return data;
  }

  function fail(error) {
    if (window.ToolsSession?.handle(error)) return;
    say(error.message, true);
  }

  function when(stamp) {
    if (!stamp) return '';
    const date = new Date(stamp);
    return isNaN(date) ? stamp : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function chip(team, current) {
    const state = !team.rows ? 'empty' : team.invalid ? 'bad' : 'ok';
    const label = !team.rows ? 'Empty' : `${team.rows} row${team.rows === 1 ? '' : 's'}${team.invalid ? ` · ${team.invalid} invalid` : ''}`;
    return `<span class="cb-chip cb-${state}${current ? ' cb-current' : ''}" title="${esc(team.updated ? `Last edited by ${team.updatedBy}, ${when(team.updated)}` : 'Nobody has added rows yet')}"><b>${esc(team.team)}</b> ${label}</span>`;
  }

  // ------------------------------------------------------------ list
  async function showList() {
    document.title = 'Combiner · PI Planner';
    if (location.hash === '#files') return showFiles();
    const data = await call('GET', '/api/combiner');
    if (location.hash === '#new') return showSettings(null, data);
    const plannerTeam = window.CombinerExplorer.plannerTeam();
    const mine = plannerTeam || data.me.team;
    const card = item => `<a class="card cb-card" href="/combiner/${enc(item.id)}${mine && item.teams.some(t => t.team === mine) ? '#team=' + enc(mine) : ''}">
        <span class="cb-card-top"><strong>${esc(item.title)}</strong>${item.canManage ? '<span class="badge">Yours</span>' : ''}</span>
        ${item.description ? `<span class="cb-desc">${esc(item.description)}</span>` : ''}
        <span class="cb-chips">${item.teams.map(t => chip(t, t.team === mine)).join('')}</span>
        <small>By ${esc(item.owner)} · updated ${esc(when(item.updated))}</small></a>`;
    const waiting = data.collections.filter(item => mine && item.teams.some(t => t.team === mine));
    content.innerHTML = `${switcher('collections')}
      <section class="card cb-me">${plannerTeam ? `<span>Your team: <strong>${esc(mine)}</strong></span>` : `<label>Your team <select id="cb-my-team"><option value="">Choose…</option>${data.teams.map(t => `<option${t === mine ? ' selected' : ''}>${esc(t)}</option>`).join('')}<option${mine === 'Other' ? ' selected' : ''}>Other</option></select></label>`}
        ${data.me.canCreate ? '<a class="button primary" href="/combiner#new">+ New collection</a>' : ''}</section>
      ${mine ? `<h2>Waiting for your team</h2>${waiting.length ? `<div class="cb-cards">${waiting.map(card).join('')}</div>` : `<p class="muted">No open collection includes ${esc(mine)}.</p>`}` : ''}
      <h2>All collections</h2>
      ${data.collections.length ? `<div class="cb-cards">${data.collections.map(card).join('')}</div>` : `<p class="muted">No collections yet.${data.me.canCreate ? ' Create one, choose the teams, and send them the link.' : ''}</p>`}
      ${data.archived.length ? `<details class="cb-archived"><summary>Archived (${data.archived.length})</summary><div class="cb-cards">${data.archived.map(card).join('')}</div></details>` : ''}`;
    if ($('#cb-my-team')) $('#cb-my-team').onchange = async event => {
      if (!event.target.value) return;
      try { await call('PUT', '/api/combiner/me', { team: event.target.value }); say(`Your team is ${event.target.value}.`); showList().catch(fail); }
      catch (error) { fail(error); }
    };
  }

  // Collections (cards) or Files (the Finder-style explorer of team sheets, combiner-explorer.js).
  function switcher(current) {
    const link = (id, href, label) => `<a href="${href}"${id === current ? ' aria-current="page"' : ''}>${label}</a>`;
    return `<nav class="cb-switch" aria-label="Combiner view">${link('collections', '#', 'Collections')}${link('files', '#files', 'Team files')}</nav>`;
  }

  async function showFiles() {
    document.title = 'Team files · Combiner';
    content.innerHTML = `${switcher('files')}<div class="cb-files-layout"><div id="cb-explorer"></div>
      <aside class="cb-tree-panel" aria-label="All team sheets"><h3>All sheets</h3><div id="cb-tree"></div></aside></div>`;
    await window.CombinerExplorer.mount($('#cb-explorer'), { call, link: page, onData: (data, team) => renderSheetTree(data, team) }).ready;
  }

  // Teams as folders, their open sheets as files. Selecting a sheet opens it, as its Open link does.
  function renderSheetTree(data, team) {
    const host = $('#cb-tree');
    if (!host || !window.PIPlannerFileTree) return;
    const open = data.files.filter(f => !f.archived);
    const urls = new Map();
    const elements = window.CombinerExplorer.teamsWithFiles(data.files, data.teams, team).map(({ team: name }) => ({
      id: 'team:' + name, name, type: 'folder', isSelectable: false,
      children: window.CombinerExplorer.filesFor(open, name).map((f, i) => {
        const id = `sheet:${name}:${i}`;
        urls.set(id, f.url);
        return { id, name: f.name, type: 'file' };
      }),
    }));
    if (!elements.length) { host.innerHTML = '<p class="tf-empty">No sheets yet.</p>'; return; }
    window.PIPlannerFileTree.render(host, elements, {
      label: 'All team sheets',
      initialExpandedIds: ['team:' + team],
      onSelect: node => { if (urls.has(node.id)) window.location.href = page(urls.get(node.id)); },
    });
  }

  // ------------------------------------------------------------ one collection
  function hashParams() { return new URLSearchParams(location.hash.slice(1)); }

  async function showCollection(id) {
    const [collection, me] = await Promise.all([call('GET', `/api/combiner/${enc(id)}`), call('GET', '/api/combiner')]);
    document.title = `${collection.title} · Combiner`;
    const params = hashParams(), teams = collection.settings.teams;
    const view = ['combine', 'settings', 'history'].find(v => params.has(v)) && collection.canManage ? ['combine', 'settings', 'history'].find(v => params.has(v)) : 'fill';
    const preferred = window.CombinerExplorer.plannerTeam() || me.me.team;
    const team = teams.includes(params.get('team')) ? params.get('team') : teams.includes(preferred) ? preferred : teams[0];
    const tab = (name, label) => `<a href="#${name === 'fill' ? 'team=' + enc(team) : name}" class="${view === name ? 'active' : ''}"${view === name ? ' aria-current="page"' : ''}>${label}</a>`;
    content.innerHTML = `
      <p class="cb-back"><a href="/combiner">← All collections</a></p>
      <section class="cb-head"><div><h2 dir="auto">${esc(collection.title)}${collection.archived ? ' <span class="badge">Archived</span>' : ''}</h2>
        ${collection.description ? `<p class="cb-desc" dir="auto">${esc(collection.description)}</p>` : ''}
        <small class="muted">By ${esc(collection.owner)} · updated ${esc(when(collection.updated))}</small></div>
        <div class="cb-share"><label>Link for ${esc(team)}<span class="link-row"><input readonly id="cb-link" value="${esc(location.origin + '/combiner/' + collection.id + '#team=' + enc(team))}"><button type="button" id="cb-copy">Copy</button></span></label></div></section>
      ${collection.canManage ? `<nav class="cb-tabs" aria-label="Collection">${tab('fill', 'Fill')}${tab('combine', 'Combine')}${tab('settings', 'Settings')}${tab('history', 'History')}</nav>` : ''}
      <div id="cb-view"></div>`;
    $('#cb-copy').onclick = async () => {
      try { await navigator.clipboard.writeText($('#cb-link').value); say('Link copied. Send it to the team.'); }
      catch { $('#cb-link').select(); say('Press Ctrl+C to copy the selected link.'); }
    };
    const host = $('#cb-view');
    if (view === 'combine') return showCombine(host, collection);
    if (view === 'settings') return showSettings(collection, me, host);
    if (view === 'history') return showHistory(host, collection);
    return showFill(host, collection, team);
  }

  async function showFill(host, collection, team) {
    host.innerHTML = `<div class="cb-teams" role="tablist" aria-label="Teams">${collection.teams.map(t => `<a role="tab" href="#team=${enc(t.team)}" aria-selected="${t.team===team}">${chip(t,t.team===team)}</a>`).join('')}</div>
      <div class="cb-fill-head"><h3>${esc(team)}</h3><span class="cb-save" id="cb-save" role="status"></span><button type="button" id="cb-save-book"${collection.archived?' disabled':''}>Save workbook</button><button type="button" id="cb-book-charts">Charts</button><button type="button" id="cb-book-xlsx">Download Excel</button><button type="button" id="cb-book-json">Download workbook backup</button></div>
      <div id="cb-book-errors"></div><div id="cb-workbook"></div>`;
    const loaded = await call('GET',`/api/combiner/${enc(collection.id)}/teams/${enc(team)}/workbook`);
    let revision=loaded.revision,dirty=false,saving=null,timer,lastSaved=JSON.stringify(loaded.workbook),stopped=false,failed=false;
    const label=$('#cb-save',host);
    const validation=checks=>{$('#cb-book-errors',host).innerHTML=checks?.count?`<details class="cb-invalid-list"><summary>${checks.count} invalid cells in this team's saved rows</summary><ul>${checks.items.map(item=>`<li>Data row ${item.row-1} · ${esc(item.column)}: ${esc(item.message)}</li>`).join('')}</ul></details>`:'';};
    validation(loaded.validation);
    const state=(message,error=false)=>{label.textContent=message;label.classList.toggle('cb-save-error',error);};
    async function save() {
      if(stopped||collection.archived)return;
      if(saving){await saving;if(dirty)return save();return;}
      saving=(async()=>{
        clearTimeout(timer);
        try {
        const snapshot=await sheetEditor.flush(),serial=JSON.stringify(snapshot);
        if(serial===lastSaved){dirty=false;return;}
        state('Saving…');
        const result=await call('PUT',`/api/combiner/${enc(collection.id)}/teams/${enc(team)}/workbook`,{workbook:snapshot,revision});revision=result.revision;lastSaved=serial;dirty=JSON.stringify(sheetEditor.snapshot())!==serial;failed=false;state('All changes saved');validation(result.validation);}
        catch(error){failed=true;dirty=true;state(error.message,true);throw error;}
      })();
      try {await saving;} finally {saving=null;}
    }
    sheetEditor=window.PlannerSpreadsheet.mount($('#cb-workbook',host),{snapshot:loaded.workbook,readOnly:collection.archived,onChange:snapshot=>{
      if(collection.archived)return;
      dirty=JSON.stringify(snapshot)!==lastSaved;if(dirty&&!stopped&&!failed){state('Unsaved changes');clearTimeout(timer);timer=setTimeout(()=>save().catch(()=>{}),1000);}
    }});
    await sheetEditor.ready;
    state(collection.archived?'Read only':loaded.refreshed?'Loaded newer table changes; review formulas before editing.':'All changes saved');
    grid={busy:()=>dirty||!!saving||sheetEditor.editing()||JSON.stringify(sheetEditor.snapshot())!==lastSaved,flush:save,dispose:()=>{stopped=true;clearTimeout(timer);}};
    $('#cb-save-book',host).onclick=()=>save().catch(fail);
    $('#cb-book-xlsx',host).onclick=()=>sheetEditor.download('xlsx',collection.title+' - '+team).catch(fail);
    $('#cb-book-json',host).onclick=()=>sheetEditor.download('json',collection.title+' - '+team).catch(fail);
    $('#cb-book-charts',host).onclick=()=>sheetEditor.charts().catch(fail);
  }

  async function showLegacyFill(host, collection, team) {
    const columns = collection.settings.columns.filter(c => !c.hidden);
    host.innerHTML = `<div class="cb-teams" role="tablist" aria-label="Teams">${collection.teams.map(t =>
      `<a role="tab" href="#team=${enc(t.team)}" aria-selected="${t.team === team}">${chip(t, t.team === team)}</a>`).join('')}</div>
      <div class="cb-fill-head"><h3>${esc(team)}</h3><span class="cb-save" id="cb-save" role="status" aria-live="polite"></span></div>
      <div id="cb-grid" class="cb-grid"><p class="muted">Loading rows…</p></div>`;
    const data = await call('GET', `/api/combiner/${enc(collection.id)}/teams/${enc(team)}`);
    const saveLabel = $('#cb-save');
    grid = window.CombinerGrid.mount($('#cb-grid'), {
      columns, rows: data.rows, editable: !collection.archived,
      api: {
        add: list => call('POST', `/api/combiner/${enc(collection.id)}/teams/${enc(team)}/rows`, { rows: list }).then(r => r.rows),
        update: (row, cells, version) => call('PATCH', `/api/combiner/${enc(collection.id)}/rows/${row}`, { cells, version }).then(r => r.rows[0]),
        remove: row => call('DELETE', `/api/combiner/${enc(collection.id)}/rows/${row}`)
      },
      onStatus: (state, message) => {
        saveLabel.className = 'cb-save cb-save-' + state;
        saveLabel.textContent = { saving: 'Saving…', saved: 'All changes saved', conflict: message, error: `Couldn't save: ${message}` }[state];
        if (state === 'error' && (message || '').match(/sign in/i)) fail({ message, code: 'TOOLS_AUTH_REQUIRED' });
      },
      onChange: rows => {
        const current = host.querySelector('.cb-teams [aria-selected="true"] .cb-chip');
        const invalid = rows.reduce((n, r) => n + Object.keys(r.errors || {}).length, 0);
        if (current) current.outerHTML = chip({ team, rows: rows.length, invalid, updated: '', updatedBy: '' }, true);
      }
    });
  }

  // ------------------------------------------------------------ combine
  function partSummary(part, statusColumn) {
    return Object.entries(part.counts).map(([k, n]) => `${esc(k || '(empty)')} ${n}`).join(' · ');
  }

  async function download(path, body) {
    const response = await call('POST', path, body);
    const header = response.headers.get('Content-Disposition') || '';
    const name = decodeURIComponent((/filename\*=UTF-8''([^;]+)/.exec(header) || [])[1] || 'download');
    const url = URL.createObjectURL(await response.blob());
    const link = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return name;
  }

  function showCombine(host, collection) {
    const s = collection.settings, statusColumn = s.columns.find(c => c.id === s.statusColumn);
    const split = s.columns.find(c => c.id === s.splitColumn);
    host.innerHTML = `<section class="card cb-combine">
      <label>Round note <span class="hint">Used as {round} in file names and emails, for example "ریلیز ۲۶۰۳ نمونه ۱۲ تیر".</span><input id="cb-round" dir="auto" maxlength="200"></label>
      ${statusColumn ? `<fieldset><legend>Include rows whose ${esc(statusColumn.name)} is</legend><div class="cb-checks">${statusColumn.options.map(o =>
        `<label class="check"><input type="checkbox" name="filter" value="${esc(o)}"${s.filterValues.includes(o) ? ' checked' : ''}> ${esc(o)}</label>`).join('')}</div>
        <p class="hint">Nothing ticked includes every row.</p></fieldset>` : ''}
      <label class="check"><input type="checkbox" id="cb-invalid" checked> Include rows with invalid cells</label>
      <p class="hint">${split ? `Split by <b>${esc(split.name)}</b>: a row listing several values appears in each of them.` : 'No split column: one combined table.'} Exact duplicate rows are removed.</p>
      <button type="button" class="primary" id="cb-run">Combine</button></section><div id="cb-result"></div>`;
    const options = () => ({ round: $('#cb-round').value.trim(), includeInvalid: $('#cb-invalid').checked,
      filterValues: [...host.querySelectorAll('input[name=filter]:checked')].map(i => i.value) });
    const finished = new Set();
    async function run() {
      const body = options(), result = await call('POST', `/api/combiner/${enc(collection.id)}/combine`, body);
      const columns = result.columns;
      $('#cb-result').innerHTML = `
        <p class="cb-summary">${result.parts.length} part${result.parts.length === 1 ? '' : 's'} · ${result.duplicates} duplicate row${result.duplicates === 1 ? '' : 's'} removed${split ? ` · ${result.unassigned} row${result.unassigned === 1 ? '' : 's'} without ${esc(split.name)} (left out)` : ''}</p>
        ${result.invalid.length ? `<details class="card cb-invalid-list" open><summary>${result.invalid.length} row${result.invalid.length === 1 ? '' : 's'} with invalid cells ${body.includeInvalid ? '(included)' : '(left out)'}</summary>
          <ul>${result.invalid.map(r => `<li><a href="#team=${enc(r.team)}">${esc(r.team)}</a>: ${Object.entries(r.errors).map(([c, e]) => `${esc((columns.find(x => x.id === c) || {}).name || c)} — ${esc(e)}`).join('; ')}</li>`).join('')}</ul></details>` : ''}
        ${result.parts.length ? `<div class="cb-parts">${result.parts.map((part, n) => `<article class="card cb-part${finished.has(part.name) ? ' cb-finished' : ''}">
          <header><h3 dir="auto">${esc(part.name || 'All rows')}</h3><span>${part.total} row${part.total === 1 ? '' : 's'}${part.counts ? ' · ' + partSummary(part) : ''}</span></header>
          <div class="cb-part-actions"><button type="button" data-export="${n}">Excel</button><button type="button" data-drafts="${n}">Email drafts</button>
          <button type="button" data-finish="${n}"${statusColumn ? '' : ' disabled title="Choose a status column in Settings"'}>${finished.has(part.name) ? 'Finished ✓' : 'Finish…'}</button></div>
          <details><summary>Preview</summary><div class="cb-preview"><table><thead><tr><th>Team</th>${columns.map(c => `<th>${esc(c.name)}</th>`).join('')}</tr></thead>
          <tbody>${part.rows.map(r => `<tr><td>${esc(r.team)}</td>${columns.map(c => `<td dir="auto">${esc(r.cells[c.id])}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details></article>`).join('')}</div>`
          : '<p class="muted">No rows match. Check the filter, or wait for teams to fill their parts.</p>'}`;
      $('#cb-result').onclick = async event => {
        const button = event.target.closest('button[data-export],button[data-drafts],button[data-finish]');
        if (!button) return;
        const part = result.parts[Number(button.dataset.export ?? button.dataset.drafts ?? button.dataset.finish)];
        button.disabled = true;
        try {
          if (button.dataset.export !== undefined) say(`Downloaded ${await download(`/api/combiner/${enc(collection.id)}/export`, { ...body, part: part.name })}.`);
          else if (button.dataset.drafts !== undefined) say(`Downloaded ${await download(`/api/combiner/${enc(collection.id)}/drafts`, { ...body, part: part.name })}. Open each draft in Outlook and press Send; report.txt lists skipped people.`);
          else {
            const fallback = statusColumn.default ? `"${statusColumn.default}"` : 'empty';
            const rowsText = `${part.total} row${part.total === 1 ? '' : 's'}`;
            const others = split ? `\n\nA row that also lists another ${split.name} value is reset too, so it leaves that part as well.` : '';
            const finishText = `This saves a record of these ${rowsText} and sets ${statusColumn.name} back to ${fallback} on them, in every team's file. Do it after you've sent the emails.${others}`;
            const go = window.PIPlannerDialog ? await window.PIPlannerDialog.ask({ title: `Finish ${part.name || 'this part'}?`, body: finishText, confirmLabel: 'Finish part', tone: 'warning' }) : confirm(`Finish ${part.name || 'this part'}?\n\n${finishText}`);
            if (!go) return;
            const done = await call('POST', `/api/combiner/${enc(collection.id)}/finish`, { ...body, part: part.name, rows: part.rows.map(r => ({ id: r.id, version: r.version })) });
            finished.add(part.name);
            say(`${part.name || 'Part'} finished: ${done.reset} row${done.reset === 1 ? '' : 's'} reset.`);
            await run();
          }
        } catch (error) { fail(error); }
        finally { button.disabled = false; }
      };
    }
    $('#cb-run').onclick = () => { say(''); run().catch(fail); };
  }

  async function showHistory(host, collection) {
    const data = await call('GET', `/api/combiner/${enc(collection.id)}/log`);
    const labels = { create: 'Created', settings: 'Settings changed', finish: 'Finished' };
    host.innerHTML = `<section class="card"><h3>History</h3>${data.log.length ? `<table class="cb-history"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Part</th><th>Round</th><th>Rows</th></tr></thead><tbody>${data.log.map(e =>
      `<tr><td>${esc(when(e.at))}</td><td>${esc(e.by)}</td><td>${esc(labels[e.action] || e.action)}</td><td dir="auto">${esc(e.part)}</td><td dir="auto">${esc(e.round)}</td><td>${e.action === 'finish' ? e.rows : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Nothing yet.</p>'}</section>`;
  }

  // ------------------------------------------------------------ settings
  function blankColumn(type = 'text') { return { id: '', name: '', type, options: [], required: false, unique: false, min: null, max: null, default: '' }; }

  function showSettings(collection, listing, host = content) {
    const starter = listing.starter;
    const editing = !!collection;
    let draft = editing ? JSON.parse(JSON.stringify({ title: collection.title, description: collection.description, archived: collection.archived, ...collection.settings }))
      : { title: '', description: '', archived: false, columns: [blankColumn()], teams: [], statusColumn: '', splitColumn: '', emailColumn: '', nameColumns: [],
          filterValues: [], colors: {}, managerTo: '', templates: { managerSubject: '', managerBody: '', personSubject: '', person: {} } };
    draft.columns = draft.columns.filter(c => !c.hidden);
    if (!editing) draft.columns = Array.from({length:8}, () => blankColumn());
    draft.templateRows = draft.templateRows || [];
    draft.recipients = draft.recipients ?? null;
    const draftKey='planner-combiner-template:'+ (sandbox?'sandbox:':'live:') + listing.me.username;
    let published=false,draftTimer;
    if(!editing){try{const saved=JSON.parse(localStorage.getItem(draftKey)||'null');if(saved?.workbook && Array.isArray(saved.columns)){window.PlannerSpreadsheet.validate(saved.workbook);draft=saved;}}catch{}}
    function saveDraft(){
      if(editing||published)return;
      try{read();localStorage.setItem(draftKey,JSON.stringify(draft));host.querySelector('.ct-draft').textContent='Draft saved in this browser';}
      catch{host.querySelector('.ct-draft').textContent='Draft not saved — publish or download a backup';}
    }
    templateCleanup=()=>{clearTimeout(draftTimer);saveDraft();};
    if (!editing) document.title = 'New collection · Combiner';

    function onCall() {
      const id = n => 'c' + n + Math.random().toString(36).slice(2, 7);
      const columns = [
        { ...blankColumn(), id: id('f'), name: 'First name', required: true }, { ...blankColumn(), id: id('l'), name: 'Last name' },
        { ...blankColumn('email'), id: id('e'), name: 'Email', unique: true }, { ...blankColumn(), id: id('p'), name: 'Phone' },
        { ...blankColumn('dropdown'), id: id('s'), name: 'Status', options: ['On call', 'On site', 'none'], default: 'none' },
        { ...blankColumn('multi'), id: id('b'), name: 'Banks' }];
      Object.assign(draft, { title: draft.title || 'On-call / on-site list', columns, templateRows: [], workbook:null, statusColumn: columns[4].id, splitColumn: columns[5].id,
        emailColumn: columns[2].id, nameColumns: [columns[0].id, columns[1].id], filterValues: ['On call', 'On site'],
        colors: { 'On call': '#92D050', 'On site': '#FFD700' }, templates: JSON.parse(JSON.stringify(starter)) });
      draw();
    }

    function columnRow(column, n) {
      const options = ['dropdown', 'multi'].includes(column.type);
      return `<div class="cb-col" data-n="${n}" data-id="${esc(column.id)}">
        <input aria-label="Column name" readonly title="Rename headings in the first worksheet" placeholder="Column name" data-f="name" value="${esc(column.name)}" maxlength="60" dir="auto">
        <select aria-label="Type" data-f="type">${TYPES.map(([v, l]) => `<option value="${v}"${column.type === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
        ${options ? `<input aria-label="Options" placeholder="${column.type === 'multi' ? 'Options (optional), separated by ;' : 'Options, separated by ;'}" data-f="options" value="${esc(column.options.join('; '))}" dir="auto">` : '<span></span>'}
        ${column.type === 'number' ? `<span class="cb-minmax"><input aria-label="Minimum" placeholder="min" data-f="min" value="${esc(column.min ?? '')}" inputmode="decimal"><input aria-label="Maximum" placeholder="max" data-f="max" value="${esc(column.max ?? '')}" inputmode="decimal"></span>` : '<span></span>'}
        <input aria-label="Default for new rows" placeholder="Default" data-f="default" value="${esc(column.default)}" dir="auto">
        <label class="check"><input type="checkbox" data-f="required"${column.required ? ' checked' : ''}> Required</label>
        <label class="check"><input type="checkbox" data-f="unique"${column.unique ? ' checked' : ''}> Unique</label>
        </div>`;
    }

    function pick(key, label, kinds, hint) {
      const usable = draft.columns.filter(c => kinds.includes(c.type) && c.name.trim());
      return `<label>${label}<select data-s="${key}"><option value="">None</option>${usable.map(c => `<option value="${esc(c.id)}"${draft[key] === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select>${hint ? `<span class="hint">${hint}</span>` : ''}</label>`;
    }

    function ensureIds() { draft.columns.forEach(c => { if (!c.id) c.id = 'c' + Math.random().toString(36).slice(2, 10); }); }

    function draw() {
      sheetEditor?.dispose(); sheetEditor = null;
      ensureIds();
      const statusColumn = draft.columns.find(c => c.id === draft.statusColumn);
      const values = statusColumn ? statusColumn.options : [];
      host.innerHTML = `${editing ? '' : '<p class="cb-back"><a href="/combiner">← All collections</a></p>'}
      <form class="cb-settings ct-workbook" novalidate>
        <div class="ct-titlebar"><span class="ct-logo" aria-hidden="true">▦</span><input aria-label="Spreadsheet title" data-s="title" placeholder="Untitled spreadsheet" maxlength="120" value="${esc(draft.title)}"><span class="ct-draft">${editing ? 'Template settings' : 'Unpublished template'}</span><button type="button" id="ct-publish" class="primary">${editing ? 'Share / save' : 'Publish…'}</button></div>
        <div class="ct-toolbar" aria-label="Template tools"><button type="button" id="ct-add-column">+ Column</button><button type="button" id="ct-add-rows">+ 20 rows</button><button type="button" id="ct-column-rules">Column rules</button><button type="button" id="ct-options">Combine & email settings</button>${editing ? '' : '<button type="button" id="ct-starter">On-call template</button>'}<button type="button" id="ct-import">Import</button><input id="ct-import-file" type="file" accept=".xlsx,.json" hidden><button type="button" id="ct-charts">Charts</button><button type="button" id="ct-export">Excel ↓</button><button type="button" id="ct-backup">Backup ↓</button><span>Row 1: headings · Other sheets: calculations and notes</span></div>
        <div id="ct-template"></div>
        <dialog id="ct-share"><header><h2>${editing ? 'Share template' : 'Publish template'}</h2><button type="button" id="ct-close-share" aria-label="Close sharing">✕</button></header>
        <p>Choose who can open and fill this collection. The author and administrators retain access.</p>
        <label>Company usernames<textarea id="ct-recipients" rows="3" placeholder="ana; ben">${esc((draft.recipients || []).join('; '))}</textarea></label>
        ${draft.recipients === null && editing ? '<label class="check"><input id="ct-legacy-access" type="checkbox" checked> Keep existing access for everyone with Combiner</label>' : ''}
        <p class="hint">Separate usernames with ; or a new line. Leave empty to keep it private. People still need access to the Combiner screen. Publishing saves the template; copy its link afterward to send it.</p>
        <section class="ct-share-settings">
          
          <label>Instructions for teams<textarea data-s="description" maxlength="2000" dir="auto">${esc(draft.description)}</textarea></label>
          <fieldset><legend>Teams that fill a part</legend><p class="hint"><button type="button" id="cb-all-teams">All</button> <button type="button" id="cb-no-teams">None</button></p>
            <div class="cb-checks cb-team-checks">${listing.teams.map(t => `<label class="check"><input type="checkbox" data-team value="${esc(t)}"${draft.teams.includes(t) ? ' checked' : ''}> ${esc(t)}</label>`).join('')}</div></fieldset>
          ${editing ? `<label class="check"><input type="checkbox" data-s="archived"${draft.archived ? ' checked' : ''}> Archived (hidden from teams; data kept)</label>` : ''}</section><p id="ct-share-error" class="cb-error" role="alert"></p><button type="submit" class="primary">${editing ? 'Save sharing & template' : 'Publish template'}</button>
        </dialog><details id="ct-rules" class="card"><summary>Column rules & defaults</summary><section><h2>Columns</h2><p class="hint">Removing a column hides it; its values stay in the database. Options are separated by ; and matched ignoring case and spaces.</p>
          <div class="cb-cols">${draft.columns.map(columnRow).join('')}</div></section>
        </details><details id="ct-advanced" class="card"><summary>Combine & email settings</summary><section><h2>Combining</h2>
          ${pick('statusColumn', 'Status column', ['dropdown'], 'Filters the combine, colours the Excel cell, picks each person’s email, and is reset when a part is finished.')}
          ${statusColumn ? `<fieldset><legend>Combine includes</legend><div class="cb-checks">${values.map(v => `<label class="check"><input type="checkbox" data-filter value="${esc(v)}"${draft.filterValues.includes(v) ? ' checked' : ''}> ${esc(v)}</label>`).join('')}</div></fieldset>
            <fieldset><legend>Excel colour</legend><div class="cb-checks">${values.map(v => `<label class="check"><input type="color" data-color="${esc(v)}" value="${esc(draft.colors[v] || '#FFFFFF')}"> ${esc(v)}${draft.colors[v] ? '' : ' (none)'}</label>`).join('')}</div></fieldset>` : ''}
          ${pick('splitColumn', 'Split into parts by', ['text', 'dropdown', 'multi', 'email', 'number'], 'One Excel file and one set of emails per value, for example per bank. Values separated by , ، ؛ ; / count separately.')}
        </section>
        <section class="card"><h2>Email drafts</h2><p class="hint">Downloaded as Outlook drafts (.eml) that you open and send yourself. Placeholders: {part} {round} {title} {total} {count:On call} {name} {team} and any {Column name}. Each line becomes a paragraph; right-to-left, B Nazanin.</p>
          <label>Manager email (To)<input data-s="managerTo" value="${esc(draft.managerTo)}" placeholder="name@company.com; other@company.com" maxlength="500"></label>
          <label>Manager subject<input data-t="managerSubject" value="${esc(draft.templates.managerSubject)}" dir="auto" maxlength="300"></label>
          <label>Manager message (the part's Excel file is attached)<textarea data-t="managerBody" dir="auto" rows="6">${esc(draft.templates.managerBody)}</textarea></label>
          ${pick('emailColumn', 'Person email column', ['email'])}
          <fieldset><legend>Name columns ({name})</legend><div class="cb-checks">${draft.columns.filter(c => c.type === 'text' && c.name.trim()).map(c => `<label class="check"><input type="checkbox" data-name value="${esc(c.id)}"${draft.nameColumns.includes(c.id) ? ' checked' : ''}> ${esc(c.name)}</label>`).join('') || '<span class="hint">Add a text column first.</span>'}</div></fieldset>
          <label>Person subject<input data-t="personSubject" value="${esc(draft.templates.personSubject)}" dir="auto" maxlength="300"></label>
          ${values.map(v => `<label>Message for ${esc(v)}<textarea data-person="${esc(v)}" dir="auto" rows="5" placeholder="Leave empty to send no email for ${esc(v)}">${esc(draft.templates.person[v] || '')}</textarea></label>`).join('')}
        </section>
        </details>
      </form>`;
      bind();
      sheetEditor = window.CombinerTemplate.mount($('#ct-template', host), {columns:draft.columns, rows:draft.templateRows,snapshot:draft.workbook,onChange:()=>{clearTimeout(draftTimer);draftTimer=setTimeout(saveDraft,500);}});
    }

    function read() {
      const form = host.querySelector('form');
      form.querySelectorAll('[data-s]').forEach(el => { draft[el.dataset.s] = el.type === 'checkbox' ? el.checked : el.value; });
      form.querySelectorAll('[data-t]').forEach(el => { draft.templates[el.dataset.t] = el.value; });
      draft.teams = [...form.querySelectorAll('[data-team]:checked')].map(i => i.value);
      draft.recipients = form.querySelector('#ct-legacy-access')?.checked ? null : [...new Set($('#ct-recipients', form).value.split(/[;,\s]+/).map(v => v.trim().toLowerCase()).filter(Boolean))];
      if (form.querySelector('[data-filter]') || !draft.statusColumn) draft.filterValues = [...form.querySelectorAll('[data-filter]:checked')].map(i => i.value);
      if (form.querySelector('[data-name]')) draft.nameColumns = [...form.querySelectorAll('[data-name]:checked')].map(i => i.value);
      form.querySelectorAll('[data-color]').forEach(el => { if (el.value.toUpperCase() !== '#FFFFFF') draft.colors[el.dataset.color] = el.value.toUpperCase(); else delete draft.colors[el.dataset.color]; });
      form.querySelectorAll('[data-person]').forEach(el => { draft.templates.person[el.dataset.person] = el.value; });
      form.querySelectorAll('.cb-col').forEach(row => {
        const column = draft.columns.find(c=>c.id===row.dataset.id); if(!column)return;
        row.querySelectorAll('[data-f]').forEach(el => {
          const f = el.dataset.f;
          if (el.type === 'checkbox') column[f] = el.checked;
          else if (f === 'options') column.options = el.value.split(/[;\n]/).map(v => v.trim()).filter(Boolean);
          else if (f === 'min' || f === 'max') column[f] = el.value.trim() === '' ? null : el.value.trim();
          else column[f] = el.value;
        });
      });
      if (sheetEditor) {
        draft.workbook = sheetEditor.snapshot();
        const projected = window.PlannerSpreadsheet.project(draft.workbook,draft.columns);
        draft.columns = projected.columns; draft.templateRows = projected.rows;
      }
    }

    function bind() {
      const form = host.querySelector('form');
      form.addEventListener('input',()=>{clearTimeout(draftTimer);draftTimer=setTimeout(saveDraft,500);});
      $('#ct-publish', form).addEventListener('click', () => $('#ct-share', form).showModal());
      $('#ct-close-share', form).addEventListener('click', () => $('#ct-share', form).close());
      $('#ct-add-column', form).addEventListener('click', () => { read(); const sheet=draft.workbook.sheets[draft.workbook.sheetOrder[0]]; sheet.columnCount=Math.min(256,sheet.columnCount+1); draw(); });
      $('#ct-add-rows', form).addEventListener('click', () => { read(); const sheet=draft.workbook.sheets[draft.workbook.sheetOrder[0]]; sheet.rowCount=Math.min(5000,sheet.rowCount+20); draw(); });
      $('#ct-import',form).onclick=()=>$('#ct-import-file',form).click();
      $('#ct-import-file',form).onchange=async event=>{try {if(event.target.files[0])await sheetEditor.importFile(event.target.files[0]);}catch(error){fail(error);}finally{event.target.value='';}};
      $('#ct-export',form).onclick=()=>sheetEditor.download('xlsx',draft.title||'Template').catch(fail);
      $('#ct-backup',form).onclick=()=>sheetEditor.download('json',draft.title||'Template').catch(fail);
      $('#ct-charts',form).onclick=()=>sheetEditor.charts().catch(fail);
      $('#ct-column-rules', form).addEventListener('click', () => { read(); const open = !$('#ct-rules', form).open; draw(); $('#ct-rules', host).open = open; });
      $('#ct-options', form).addEventListener('click', () => { read(); const open = !$('#ct-advanced', form).open; draw(); $('#ct-advanced', host).open = open; });
      $('#ct-recipients', form).addEventListener('input', () => { const legacy = $('#ct-legacy-access', form); if(legacy && $('#ct-recipients', form).value.trim()) legacy.checked = false; });
      $('#ct-starter', form)?.addEventListener('click', () => { read(); onCall(); });
      $('#cb-starter', form)?.addEventListener('click', () => { read(); onCall(); });
      $('#cb-all-teams', form).onclick = () => form.querySelectorAll('[data-team]').forEach(i => { i.checked = true; });
      $('#cb-no-teams', form).onclick = () => form.querySelectorAll('[data-team]').forEach(i => { i.checked = false; });
      form.addEventListener('change', event => {
        // Type, status column and column names change what the rest of the form offers.
        if (event.target.matches('[data-f="type"],[data-s="statusColumn"],[data-f="name"],[data-f="options"]')) { const section=event.target.closest('details')?.id; read(); draw(); if(section)$('#'+section,host).open=true; }
      });
      form.querySelector('.cb-cols').addEventListener('click', event => {
        const row = event.target.closest('.cb-col'); if (!row) return;
        const n = Number(row.dataset.n);
        if (event.target.closest('[data-remove]')) { read(); draft.columns.splice(n, 1); if (!draft.columns.length) draft.columns.push(blankColumn()); draw(); }
        const move = event.target.closest('[data-move]');
        if (move) { read(); const to = n + Number(move.dataset.move); [draft.columns[n], draft.columns[to]] = [draft.columns[to], draft.columns[n]]; draw(); }
      });
      form.onsubmit = async event => {
        event.preventDefault();
        try { draft.workbook = await sheetEditor.flush(); } catch(error) { $('#ct-share-error', form).textContent=error.message; return; }
        read();
        $('#ct-share-error', form).textContent = '';
        if (draft.columns.some(c => !c.name.trim() && draft.templateRows.some(row => String(row[c.id] || '').trim()))) {
          $('#ct-share-error', form).textContent = 'Give every column with starter data a heading in row 1.'; return;
        }
        const body = { ...draft, columns: draft.columns.filter(c => c.name.trim()).map(c => ({ ...c, name: c.name.trim() })) };
        const button = form.querySelector('[type=submit]'); button.disabled = true;
        try {
          if (editing) {
            await call('PUT', `/api/combiner/${enc(collection.id)}`, body);
            say('Settings saved.');
            location.hash = 'team=' + enc(body.teams[0] || '');
          } else {
            const created = await call('POST', '/api/combiner', body);
            published=true;clearTimeout(draftTimer);try{localStorage.removeItem(draftKey);}catch{}
            say('Template published. Copy the link and send it to the selected people.');
            location.href = page(`/combiner/${enc(created.id)}#team=${enc(body.teams[0])}`);
          }
        } catch (error) { $('#ct-share-error', form).textContent = error.message; fail(error); }
        finally { button.disabled = false; }
      };
    }
    draw();
  }

  // ------------------------------------------------------------ routing
  async function route() {
    templateCleanup?.(); templateCleanup=null;
    if(grid?.flush){try{await grid.flush();}catch(error){fail(error);return;}}
    if (grid?.busy() && !(await (window.PIPlannerDialog ? window.PIPlannerDialog.ask({ title: 'Leave while changes save?', body: 'Some changes are still saving. If you leave now they may be lost.', confirmLabel: 'Leave anyway', cancelLabel: 'Stay', tone: 'warning' }) : confirm('Some changes are still saving. Leave anyway?')))) return;
    grid?.dispose?.(); grid = null;
    sheetEditor?.dispose(); sheetEditor = null;
    const match = /^\/combiner\/([A-Za-z0-9_-]{1,40})\/?$/.exec(location.pathname);
    document.body.classList.toggle('cb-in-collection', !!match || location.hash === '#new');
    document.body.classList.toggle('ct-editor-page', location.hash === '#new' || location.hash === '#settings');
    try {
      if (window.ToolsSession) await window.ToolsSession.ready;
      if (match) await showCollection(match[1]); else await showList();
    } catch (error) { if (!window.ToolsSession?.handle(error)) content.innerHTML = `<p class="cb-error">${esc(error.message)}</p>`; }
  }
  window.addEventListener('hashchange', () => { say(''); route(); });
  window.addEventListener('beforeunload', event => { templateCleanup?.(); if (grid?.busy()||sheetEditor?.editing()) { event.preventDefault(); event.returnValue = ''; } });
  if (sandbox) {
    const D = window.PIPlannerDemo;
    document.querySelectorAll('.poll-rail nav a').forEach(link => {
      if (/^\/(planner\.html|polls\.html|combiner)$/.test(link.pathname)) link.search = '?sandbox=1';
      else link.hidden = true;
    });
    const banner = document.createElement('section');
    banner.className = 'poll-sandbox cb-sandbox-banner';
    banner.innerHTML = `<div><strong>Sandbox mode</strong><p class="hint">Fictional collections, saved in this browser only. Combined exports and Outlook drafts need the live server.</p></div>
      <div class="cb-sandbox-actions"><label><span class="sr-only">Sample person</span><select id="cb-sandbox-person">${[[D.owner.username, D.owner.displayName], ...Object.values(D.people)].map(([id, name]) =>
        `<option value="${esc(id)}"${id === D.identity.username ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></label><button type="button" id="cb-sandbox-reset">Reset sandbox</button></div>`;
    document.querySelector('.tools-topline').after(banner);
    banner.querySelector('select').onchange = event => D.signInAs(event.target.value);
    banner.querySelector('button').onclick = () => confirmThen({ title: 'Reset the sandbox?', body: 'All sandbox data in this browser is removed, including planning changes, polls and Combiner collections.', confirmLabel: 'Reset sandbox', tone: 'danger' }, () => D.reset());
  }
  route();
})();
