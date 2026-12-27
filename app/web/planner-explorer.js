/* Combiner screen in the planner: a slim explorer column beside the framed Combiner page.
   Lists All collections, Team files and every collection; a click opens it in the frame.
   The list is read through the frame's own fetch, so the sandbox's sample data answers there too. */
(() => {
  'use strict';
  const esc = text => String(text ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const suffix = () => (/[?&](sandbox|demo)=1/.test(location.search) ? location.search : '');
  // "3/5 filled": teams with at least one row, of the collection's teams.
  const progress = item => { const teams = item.teams || []; return teams.length ? `${teams.filter(t => t.rows).length}/${teams.length} filled` : ''; };

  function mount(host, frame) {
    if (!host || !frame) return;
    let items = [], filter = '', failed = false;
    host.innerHTML = `<div class="pe-head"><strong>Collections</strong><input type="search" class="pe-filter" placeholder="Filter" aria-label="Filter collections"></div><nav class="pe-list" aria-label="Combiner collections"></nav>`;
    const list = host.querySelector('.pe-list');
    const current = () => { try { const l = frame.contentWindow.location; return l.pathname + (l.hash === '#files' ? '#files' : ''); } catch { return ''; } };
    function draw() {
      const here = current(), q = filter.trim().toLowerCase();
      const link = (href, label, meta, extra = '') => `<a href="${esc(href)}" class="pe-item${extra}${here === href || (href === '/combiner' && /^\/combiner\/?$/.test(here)) ? ' active' : ''}"${here === href ? ' aria-current="page"' : ''}><span class="pe-name" dir="auto" title="${esc(label)}">${esc(label)}</span>${meta ? `<small>${esc(meta)}</small>` : ''}</a>`;
      const shown = items.filter(item => !q || String(item.title).toLowerCase().includes(q));
      list.innerHTML = link('/combiner', 'All collections', '', ' pe-top') + link('/combiner#files', 'Team files', '', ' pe-top')
        + '<div class="pe-sep" aria-hidden="true"></div>'
        + (failed ? '<p class="pe-empty">Could not load collections.</p>'
          : shown.length ? shown.map(item => link(`/combiner/${encodeURIComponent(item.id)}`, item.title, item.archived ? 'Archived' : progress(item), item.archived ? ' pe-archived' : '')).join('')
          : `<p class="pe-empty">${items.length ? 'No match.' : 'No collections yet.'}</p>`);
    }
    async function load() {
      try {
        const response = await frame.contentWindow.fetch('/api/combiner');
        if (!response.ok) throw Error(String(response.status));
        const data = await response.json();
        items = (data.collections || []).slice().sort((a, b) => !!a.archived - !!b.archived || String(a.title).localeCompare(String(b.title)));
        failed = false;
      } catch { failed = !items.length; }
      draw();
    }
    host.querySelector('.pe-filter').addEventListener('input', event => { filter = event.target.value; draw(); });
    list.addEventListener('click', event => {
      const a = event.target.closest('a.pe-item'); if (!a) return;
      event.preventDefault();
      // Sandbox code may already have added ?sandbox=1 to the link, so rebuild the address from its parts.
      const url = new URL(a.href, location.href);
      frame.src = url.pathname + suffix() + url.hash;
    });
    // Each page load in the frame (a click here or inside Combiner) refreshes the list and the highlight.
    frame.addEventListener('load', () => { draw(); load(); try { frame.contentWindow.addEventListener('hashchange', draw); } catch {} });
    draw();
  }
  window.PIPlannerCombinerExplorer = { mount };
})();
