/* Standalone poll UI: no planner access client, Jira session, or planning data. */
(() => {
  'use strict';
  // In-app confirmation (ux-dialog.js) where it is loaded; the browser's confirm() otherwise (and in Node tests).
  const confirmThen = (o, yes) => window.PIPlannerDialog ? window.PIPlannerDialog.ask(o).then(ok => { if (ok) yes(); }) : (confirm([o.title, o.body, ...(o.items || [])].filter(Boolean).join('\n\n')) ? yes() : undefined);
  const host = document.querySelector('#poll-content');
  const query = new URLSearchParams(location.search);
  const pollId = query.get('id');
  const sandbox = window.PIPlannerDemo;
  const viewer = sandbox && query.get('viewer') === '1';
  const manageToken = new URLSearchParams(location.hash.slice(1)).get('manage') || '';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const notice = (message, error = false) => {
    const box = document.querySelector('#status');
    box.textContent = message; box.className = error ? 'error' : '';
  };
  async function api(path, body) {
    const headers = {'Content-Type':'application/json'};
    if (viewer) headers['X-Sandbox-Poll-Viewer'] = '1';
    if (manageToken) headers['X-Poll-Manage'] = manageToken;
    const response = await fetch(path, {method: body === undefined ? 'GET' : 'POST', headers,
      ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    const value = await response.json();
    if (!response.ok) {const error=Object.assign(Error(value.error || 'Could not complete this request.'), {status:response.status,code:value.code});window.ToolsSession?.handle(error);throw error;}
    return value;
  }
  const url = id => `${location.origin}/polls.html?${sandbox ? 'sandbox=1&' : ''}id=${encodeURIComponent(id)}`;
  if (sandbox) {
    document.querySelector('.tools-topline a')?.setAttribute('hidden', '');
    document.querySelector('#all-polls').href = '/polls.html?sandbox=1';
    const railNote=document.querySelector('.poll-rail p');
    if(railNote)railNote.textContent = 'Sandbox polls. Saved only in this browser.';
    document.querySelectorAll('.poll-rail nav a').forEach(link => {
      if (/\/(planner|polls)\.html$/.test(link.pathname)) link.search = '?sandbox=1';
      else link.hidden = true;
    });
    const banner = document.createElement('section');
    banner.className = 'poll-sandbox';
    banner.innerHTML = `<div class="sandbox-copy"><strong><span class="sandbox-dot" aria-hidden="true"></span>Sandbox mode${viewer ? ' · Viewing as voter' : ''}</strong><p>Fictional polls, saved in this browser only. Links do not share votes across computers.</p></div><div class="sandbox-actions"><label><span class="sr-only">Sample person</span><select id="poll-sandbox-person">${[[sandbox.owner.username,sandbox.owner.displayName],...Object.values(sandbox.people)].map(([id,name])=>`<option value="${esc(id)}" ${id===sandbox.identity.username?'selected':''}>${esc(name)}</option>`).join('')}</select></label><button type="button" id="poll-sandbox-reset">Reset sandbox</button>${viewer ? `<a href="${esc(url(pollId))}${manageToken ? '#manage='+encodeURIComponent(manageToken) : ''}">Back to organizer view</a>` : ''}</div>`;
    document.querySelector('.tools-topline').after(banner);
    banner.querySelector('select').onchange = event => sandbox.signInAs(event.target.value);
    banner.querySelector('button').onclick = () => confirmThen({ title: 'Reset the sandbox?', body: 'All sandbox data in this browser is removed, including planning changes and polls.', confirmLabel: 'Reset sandbox', tone: 'danger' }, () => sandbox.reset());
  }
  const checks = poll => `<label class="check"><input type="checkbox" name="showResults" ${poll.showResults ? 'checked' : ''}>Let viewers see vote counts and results</label><label class="check"><input type="checkbox" name="showVoters" ${poll.showVoters ? 'checked' : ''}>Let viewers see voter names</label>`;
  const settings = form => Object.fromEntries(['showResults','showVoters','closed'].map(key => [key, !!form.elements[key]?.checked]));
  function bindForm(id, work) {
    const form = document.querySelector(id);
    form?.addEventListener('submit', async event => {
      event.preventDefault(); notice('');
      const button = form.querySelector('button[type=submit]'); button.disabled = true;
      try { await work(form); }
      catch (error) { notice(error.message, true); }
      finally { button.disabled = false; }
    });
  }
  function bindCopies() {
    host.querySelectorAll('[data-copy]').forEach(button => button.onclick = async () => {
      const input = document.getElementById(button.dataset.copy);
      try { await navigator.clipboard.writeText(input.value); notice('Link copied.'); }
      catch { input.focus(); input.select(); notice('Select the link and press Ctrl+C to copy.'); }
    });
  }
  async function home() {
    const {polls} = await api('/api/polls');
    host.innerHTML = `<div class="grid polls-home"><section class="card poll-compose"><div class="poll-card-heading"><span class="poll-section-icon" aria-hidden="true">+</span><div><h2>Create a poll</h2></div></div><form id="create-poll"><div class="poll-form-section"><p class="poll-step"><span>01</span> The question</p><label>Question<input name="title" required maxlength="200" placeholder="Which day works best for our planning session?"></label><label>Description <span class="muted">(optional)</span><textarea name="description" maxlength="2000" placeholder="Give voters a little context…"></textarea></label></div><div class="poll-form-section"><p class="poll-step"><span>02</span> The choices</p><fieldset class="poll-options"><legend>Answer options</legend><div id="poll-option-rows"></div><button type="button" id="add-poll-option">+ Add option</button></fieldset><p class="hint">2–30 different options. Voters choose one and can update their vote while voting is open.</p></div><div class="poll-form-section poll-privacy"><p class="poll-step"><span>03</span> Visibility</p><fieldset><legend class="sr-only">Viewer settings</legend>${checks({})}</fieldset></div><div class="poll-submit"><button class="primary" type="submit">Create poll <span aria-hidden="true">↗</span></button></div></form></section><section class="card poll-library"><div class="poll-library-heading"><h2>My polls</h2><span class="poll-count">${polls.length}</span></div><div class="poll-totals"><div><strong>${polls.filter(p => !p.closed).length}</strong><span>Open for voting</span></div><div><strong>${polls.filter(p => p.closed).length}</strong><span>Closed</span></div></div><div class="list">${polls.length ? polls.map(p => `<a href="${esc(url(p.id))}"><span class="poll-list-meta"><span class="poll-state ${p.closed ? 'is-closed' : ''}">${p.closed ? 'Closed' : 'Voting open'}</span><span aria-hidden="true">↗</span></span><strong>${esc(p.title)}</strong><small>Created ${esc(p.created)} UTC</small><span class="poll-list-action">Open poll <span aria-hidden="true">→</span></span></a>`).join('') : '<div class="poll-empty"><span aria-hidden="true">☑</span><h3>A fresh start.</h3><p class="muted">Create your first poll and invite everyone to weigh in.</p></div>'}</div><p class="hint poll-sharing-note">${sandbox ? 'Sandbox links use each browser’s own local sample data. Use the live Polls page for shared voting.' : 'For colleagues to open your links, PI Planner must be running at an address they can reach. A localhost link only works on this computer.'}</p></section></div>`;
    const rows = document.querySelector('#poll-option-rows');
    const addButton = document.querySelector('#add-poll-option');
    function updateOptions() {
      const items = [...rows.children];
      items.forEach((row, index) => {
        row.querySelector('.option-number').textContent = String(index + 1).padStart(2, '0');
        row.querySelector('input').setAttribute('aria-label', `Option ${index + 1}`);
        const remove = row.querySelector('button');
        remove.setAttribute('aria-label', `Remove option ${index + 1}`);
        remove.disabled = items.length <= 2;
      });
      addButton.disabled = items.length >= 30;
    }
    function addOption(placeholder = 'Enter an option', focus = true) {
      if (rows.children.length >= 30) return;
      const row = document.createElement('div');
      row.className = 'poll-option-row';
      row.innerHTML = `<span class="option-number" aria-hidden="true"></span><input name="option" required maxlength="200" placeholder="${esc(placeholder)}"><button type="button" class="remove-option" title="Remove option"><span aria-hidden="true">×</span></button>`;
      row.querySelector('button').onclick = () => {
        if (rows.children.length <= 2) return;
        const next = row.nextElementSibling || row.previousElementSibling;
        row.remove(); updateOptions(); next?.querySelector('input').focus();
      };
      rows.append(row); updateOptions();
      if (focus) row.querySelector('input').focus();
    }
    ['e.g. Tuesday', 'e.g. Wednesday'].forEach(text => addOption(text, false));
    addButton.onclick = () => addOption();
    bindForm('#create-poll', async form => {
      const created = await api('/api/polls', {title:form.elements.title.value, description:form.elements.description.value,
        options:[...form.querySelectorAll('input[name=option]')].map(input => input.value.trim()), ...settings(form)});
      location.assign(`${url(created.id)}#manage=${encodeURIComponent(created.manageToken)}`);
    });
  }
  function linkField(id, label, value) {
    return `<label>${label}<span class="link-row"><input id="${id}" readonly value="${esc(value)}"><button type="button" data-copy="${id}">Copy</button></span></label>`;
  }
  async function election() {
    const poll = await api(`/api/polls/${encodeURIComponent(pollId)}`);
    document.title = `${poll.title} · PI Planner Polls`;
    document.querySelector('#page-title').textContent = poll.title;
    const subtitle=document.querySelector('header .muted');
    if(subtitle)subtitle.textContent = 'One question. Your voice. Your vote is saved to your signed-in account.';
    document.querySelector('#all-polls').hidden = false;
    const results = poll.counts ? `<h2>Results</h2><p class="muted">${poll.total} vote${poll.total === 1 ? '' : 's'}</p>${poll.options.map((option, i) => `<div class="result"><div class="result-line"><span>${esc(option)}</span><strong>${poll.counts[i]} · ${poll.total ? Math.round(poll.counts[i] / poll.total * 100) : 0}%</strong></div><meter min="0" max="${poll.total || 1}" value="${poll.counts[i]}" aria-label="${esc(option)} votes"></meter></div>`).join('')}` : '<h2>Results are private</h2><p class="muted">The organizer has chosen to hide vote counts and results.</p>';
    host.innerHTML = `${poll.organizer ? `<section class="card"><details open><summary>Organizer controls</summary><div class="links">${linkField('vote-link','Voting link — share this with voters',url(poll.id)+(sandbox?'&viewer=1':''))}${manageToken ? linkField('manage-link','Private organizer link — save this, keep it private',`${url(poll.id)}#manage=${encodeURIComponent(manageToken)}`) : ''}</div>${sandbox ? `<p><a class="button" href="${esc(url(poll.id))}&amp;viewer=1">Preview voting page</a></p>` : `<p><a class="button" href="/confluence.html?kind=poll&amp;sourceId=${esc(poll.id)}${manageToken?'#manage='+esc(manageToken):''}">Publish in Confluence</a></p>`}<form id="poll-settings">${checks(poll)}<label class="check"><input type="checkbox" name="closed" ${poll.closed ? 'checked' : ''}>Close voting</label><button type="submit" class="primary">Save settings</button></form></details></section>` : ''}<div class="grid"><section class="card"><span class="badge">${poll.closed ? 'Voting closed' : 'Voting open'}</span>${poll.description ? `<p class="description">${esc(poll.description)}</p>` : ''}${poll.closed ? '<h2>This poll is closed.</h2>' : `<form id="vote-form"><label>Your name<input name="name" required maxlength="100" autocomplete="name" value="${esc(poll.myVote?.name || '')}" placeholder="How should we call you?"></label><fieldset><legend>Choose one option</legend>${poll.options.map((option, i) => `<label class="choice"><input type="radio" name="choice" required value="${i}" ${poll.myVote?.choice === i ? 'checked' : ''}><span>${esc(option)}</span></label>`).join('')}</fieldset><button type="submit" class="primary">${poll.myVote ? 'Update my vote' : 'Submit vote'}</button></form>`}${poll.myVote ? `<p class="muted">Your saved vote: ${esc(poll.options[poll.myVote.choice])}</p>` : ''}</section><section class="card">${results}<hr><h2>Voters</h2>${poll.voters ? `<p class="voters">${poll.voters.length ? poll.voters.map(esc).join(' · ') : 'No votes yet.'}</p>` : '<p class="muted">The organizer has chosen to hide voter names.</p>'}<button type="button" id="refresh-poll">Refresh poll</button></section></div>`;
    if(poll.canClaim){
      host.insertAdjacentHTML('afterbegin','<section class="card"><h2>Keep this older poll with your account</h2><p class="muted">This poll was created before account ownership. Save it to your signed-in account to find it from other browsers.</p><button type="button" class="primary" id="claim-poll">Save to my account</button></section>');
      document.querySelector('#claim-poll').onclick=async event=>{const button=event.currentTarget;button.disabled=true;try{await api(`/api/polls/${poll.id}/claim`,{});await election();notice('Poll saved to your account.');}catch(error){notice(error.message,true);button.disabled=false;}};
    }
    bindCopies();
    bindForm('#poll-settings', async form => { await api(`/api/polls/${poll.id}/settings`, settings(form)); await election(); notice('Poll settings saved.'); });
    bindForm('#vote-form', async form => { await api(`/api/polls/${poll.id}/vote`, {name:form.elements.name.value, choice:Number(form.elements.choice.value)}); await election(); notice('Your vote is saved.'); });
    document.querySelector('#refresh-poll').onclick = () => election().catch(e => notice(e.message, true));
  }
  (async()=>{await window.ToolsSession?.ready;return pollId ? election() : home();})().catch(error => {
    if(window.ToolsSession?.handle(error))return;
    host.replaceChildren(); notice(error.message, true);
    if(error.status===401){const link=document.createElement('a');link.href='/login.html';link.textContent='Sign in to PI Planner';host.append(link);}
  });
})();
