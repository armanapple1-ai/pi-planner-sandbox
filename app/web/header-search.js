/* Compact header search: the icon opens the field; "/" opens it from anywhere; Escape closes it. */
(() => {
  'use strict';
  const field=document.getElementById('search');
  const input = () => field;
  // Jira evaluates the full JQL syntax and displays every matching issue type.
  // This search is independent of the planner's refresh/import configuration.
  // The JQL button: the same Jira-style search bar as Trending (suggestions, colours, quick key searches),
  // with results shown here and a link to open the query in Jira.
  if (field) {
    const home=field.parentElement;
    let focused=false,selection=null;
    window.PIPlannerHeaderSearch={
      prepare(){
        focused=document.activeElement===field;
        selection=focused?[field.selectionStart,field.selectionEnd]:null;
      },
      sync(){
        const slot=document.querySelector('[data-planning-search]');
        const target=slot||home;
        icon.hidden=!slot;
        target.append(icon,field,clear);
        home.classList.toggle('search-in-planning',!!slot);
        if(focused){
          field.focus({preventScroll:true});
          if(selection)field.setSelectionRange(...selection);
        }
        focused=false;
      }
    };
    field.placeholder = 'Search stories…';
    field.autocomplete='off';
    const icon=document.createElement('span');icon.className='planning-search-icon';icon.setAttribute('aria-hidden','true');
    icon.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 4.5 4.5"/></svg>';
    field.title = 'All words must match. Use quotes for an exact phrase. Press / to search; Escape to clear.';
    const clear = document.createElement('button');
    clear.type = 'button'; clear.className = 'search-clear'; clear.textContent = '×';
    clear.setAttribute('aria-label', 'Clear search'); clear.hidden = !field.value;
    field.after(clear);
    field.addEventListener('input', () => { clear.hidden = !field.value; });
    clear.addEventListener('click', () => { field.value=''; field.dispatchEvent(new Event('input',{bubbles:true})); field.focus({preventScroll:true}); });
  }
  let jqlDialog;
  document.getElementById('jql-search-open')?.addEventListener('click', () => {
    if (!jqlDialog) {
      jqlDialog = document.createElement('dialog');
      jqlDialog.className = 'jql-planner-dialog';
      jqlDialog.setAttribute('aria-labelledby', 'jql-search-title');
      jqlDialog.innerHTML = `<div class="modal-head"><h2 id="jql-search-title">Search Jira</h2><button type="button" data-jql-close aria-label="Close JQL search">×</button></div><div data-jql-host></div>`;
      document.body.append(jqlDialog);
      jqlDialog.querySelector('[data-jql-close]').addEventListener('click', () => jqlDialog.close());
      window.PIPlannerTrending?.searchBox(jqlDialog.querySelector('[data-jql-host]'));
    }
    jqlDialog.showModal();
    jqlDialog.querySelector('textarea')?.focus();
  });
  document.addEventListener('click', e => {
    if (!e.target.closest?.('.search-toggle')) return;
    e.preventDefault();
    input()?.focus();
  });
  document.addEventListener('keydown', e => {
    const field = input();
    if (!field) return;
    const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); field.focus({preventScroll:true}); }
    else if (e.key === 'Escape' && e.target === field) {
      if (field.value) { field.value = ''; field.dispatchEvent(new Event('input', { bubbles: true })); }
      field.blur();
    }
  });
})();
