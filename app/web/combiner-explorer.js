/* Combiner team files (/combiner#files): the sheets shared with your PI Planner team, ready to open.
   One file is one collection's sheet for one team. The data comes from a source with list(); the default reads
   GET /api/combiner/files, and another source (for example Google Drive) can return the same file shape. */
(function (root) {
  'use strict';
  const fold = value => String(value ?? '').trim().split(/\s+/).join(' ').toLowerCase();

  // ------------------------------------------------------------ rules (shared with the Node test)
  /** Teams that have files, your team first, then in the order of the team list. Archived files don't count. */
  function teamsWithFiles(files, teams, mine) {
    const counts = new Map();
    for (const f of files) if (!f.archived) counts.set(f.team, (counts.get(f.team) || 0) + 1);
    const order = [...teams.filter(t => counts.has(t)), ...[...counts.keys()].filter(t => !teams.includes(t)).sort()];
    if (mine && counts.has(mine)) order.splice(order.indexOf(mine), 1), order.unshift(mine);
    return order.map(team => ({ team, count: counts.get(team), mine: team === mine }));
  }

  /** The team's open files matching every search word, most recently changed first. */
  function filesFor(files, team, query = '') {
    const words = fold(query).split(' ').filter(Boolean);
    return files.filter(f => f.team === team && !f.archived && words.every(w => fold(`${f.name} ${f.owner} ${f.description}`).includes(w)))
      .sort((a, b) => String(b.updated).localeCompare(String(a.updated)) || a.name.localeCompare(b.name));
  }

  /** Plain-words state of a file: [kind, text]. */
  function stateOf(file) {
    if (!file.rows) return ['empty', 'Not started'];
    const rows = `${file.rows} row${file.rows === 1 ? '' : 's'}`;
    return file.invalid ? ['bad', `${rows} · ${file.invalid} to fix`] : ['ok', `${rows} · ready`];
  }

  function ago(stamp, now = Date.now()) {
    const t = Date.parse(stamp);
    if (isNaN(t)) return '';
    const minutes = Math.max(0, Math.round((now - t) / 6e4));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.round(hours / 24);
    if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
    return new Date(t).toLocaleDateString(undefined, { dateStyle: 'medium' });
  }

  // ------------------------------------------------------------ page
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const SHEET = '<svg class="tf-icon" viewBox="0 0 16 20" aria-hidden="true"><path class="tf-page" d="M1.5 1.5h9l4 4v13h-13z"/><path class="tf-fold" d="M10.5 1.5v4h4"/><path class="tf-grid" d="M4 9h8v7H4zM4 11.5h8M4 14h8M7 9v7"/></svg>';
  const apiSource = call => ({ list: () => call('GET', '/api/combiner/files') });

  // The live header wins over the last team remembered by the Choose team page.
  function plannerTeam() {
    try {
      if (root.parent !== root) {
        const team = root.parent.document.querySelector('#team')?.value;
        if (team) return team;
      }
    } catch { /* A separately hosted parent may not be readable. */ }
    try { return root.localStorage.getItem('sp-last-team') || ''; } catch { return ''; }
  }

  /** The team to show: the one chosen in PI Planner (even with no sheets yet), else the Combiner team, else the first with sheets. */
  function startTeam(teams, planner, mine) {
    return planner || mine || teams[0]?.team || '';
  }

  function mount(host, options) {
    const source = options.source || apiSource(options.call);
    const link = url => options.link ? options.link(url) : url;
    let data = { me: {}, teams: [], files: [] }, team = '', query = '';
    host.innerHTML = '<p class="tf-empty">Loading sheets…</p>';

    function draw() {
      const teams = teamsWithFiles(data.files, data.teams, team);
      const files = filesFor(data.files, team, query);
      const others = teams.filter(t => t.team !== team);
      host.innerHTML = `<section class="tf">
        <div class="tf-head"><h3>${team ? `${esc(team)} sheets` : 'Team sheets'}</h3>
          ${others.length ? `<label class="tf-other">See another team <select id="tf-team"><option value="">Choose…</option>${others.map(t => `<option value="${esc(t.team)}">${esc(t.team)} (${t.count})</option>`).join('')}</select></label>` : ''}
          ${filesFor(data.files, team).length > 5 ? `<label class="tf-search"><span class="sr-only">Search ${esc(team)} sheets</span><input type="search" id="tf-search" placeholder="Search" value="${esc(query)}" autocomplete="off"></label>` : ''}</div>
        <ul class="tf-files">${files.map(f => {
          const [kind, text] = stateOf(f);
          const who = f.updatedBy ? ` by ${esc(f.updatedBy)}` : '';
          return `<li><a class="tf-file" href="${esc(link(f.url))}">${SHEET}<span class="tf-text"><strong dir="auto">${esc(f.name)}</strong>
            <small>Changed ${esc(ago(f.updated))}${who} · shared by ${esc(f.owner)}</small></span>
            <span class="tf-state tf-${kind}">${esc(text)}</span><span class="tf-open">Open</span></a></li>`;
        }).join('') || `<li class="tf-empty">${query ? `No ${esc(team)} sheet matches “${esc(query)}”.` : `No sheets are shared with ${esc(team || 'your team')} yet.`}</li>`}</ul></section>`;
      const select = host.querySelector('#tf-team');
      if (select) select.onchange = () => { if (select.value) { team = select.value; query = ''; draw(); } };
      const search = host.querySelector('#tf-search');
      if (search) search.oninput = () => {
        query = search.value;
        const at = search.selectionStart; draw();
        const again = host.querySelector('#tf-search'); again.focus(); again.setSelectionRange(at, at);
      };
    }

    const ready = Promise.resolve(source.list()).then(result => {
      data = { me: result.me || {}, teams: result.teams || [], files: result.files || [] };
      team = startTeam(teamsWithFiles(data.files, data.teams, ''), options.plannerTeam ?? plannerTeam(), data.me.team);
      draw();
      if (typeof options.onData === 'function') options.onData(data, team);
    });
    return { ready };
  }

  const api = { teamsWithFiles, filesFor, stateOf, ago, startTeam, plannerTeam, mount, apiSource };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CombinerExplorer = api;
})(typeof window === 'undefined' ? globalThis : window);
