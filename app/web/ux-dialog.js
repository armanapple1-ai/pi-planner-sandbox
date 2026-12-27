/* Shared in-app confirmation dialog (24 November 2026), styles in ux-dialog.css.
   PIPlannerDialog.ask({ title, body, items, confirmLabel, cancelLabel, tone }) opens a styled <dialog> in place of the
   browser's own confirm() and resolves true when the person confirms, false on Cancel, Esc or a click outside.
   tone 'danger' draws the confirm button red and puts focus on Cancel, so Enter never destroys anything by accident.
   It changes no data itself: each caller decides what to do with the answer. Callers keep a plain confirm() fallback
   for pages (and Node tests) that do not load this file. */
(() => {
  'use strict';
  if (window.PIPlannerDialog) return;
  const doc = document;
  const make = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const ICONS = {
    danger: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    primary: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'
  };
  let sequence = 0;
  const ITEM_LIMIT = 12;

  // Plain text for the fallback confirm() and for screen readers that skip the list.
  function plain({ title = '', body = '', items = [], showAllItems = false } = {}) {
    return [title, body, ...items.slice(0, showAllItems ? items.length : ITEM_LIMIT)].filter(Boolean).join('\n\n');
  }

  function ask(options = {}) {
    const { title = 'Are you sure?', body = '', items = [], confirmLabel = 'Confirm', cancelLabel = 'Cancel', tone = 'primary' } = options;
    if (!doc.body || typeof HTMLDialogElement === 'undefined') return Promise.resolve(window.confirm(plain(options)));
    return new Promise(resolve => {
      const id = `uxd-${++sequence}`;
      const dialog = make('dialog', 'uxd');
      dialog.dataset.tone = tone;
      dialog.setAttribute('role', 'alertdialog');
      dialog.setAttribute('aria-labelledby', `${id}-title`);
      dialog.setAttribute('aria-describedby', `${id}-body`);
      const head = make('div', 'uxd-head');
      const icon = make('span', 'uxd-icon');
      icon.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[tone] || ICONS.primary}</svg>`;
      const heading = make('h2', 'uxd-title', title);
      heading.id = `${id}-title`;
      head.append(icon, heading);
      const content = make('div', 'uxd-body');
      content.id = `${id}-body`;
      String(body || '').split(/\n{2,}/).map(s => s.trim()).filter(Boolean).forEach(paragraph => content.append(make('p', '', paragraph)));
      const list = (Array.isArray(items) ? items : []).filter(Boolean);
      if (list.length) {
        const ul = make('ul', 'uxd-items');
        const limit = options.showAllItems ? list.length : ITEM_LIMIT;
        list.slice(0, limit).forEach(item => ul.append(make('li', '', String(item))));
        if (list.length > limit) ul.append(make('li', 'uxd-more', `and ${list.length - limit} more`));
        content.append(ul);
      }
      const foot = make('div', 'uxd-foot');
      const cancel = make('button', 'uxd-cancel', cancelLabel);
      cancel.type = 'button';
      const ok = make('button', `uxd-ok${tone === 'danger' ? ' is-danger' : ''}`, confirmLabel);
      ok.type = 'button';
      foot.append(cancel, ok);
      dialog.append(head, content, foot);

      const back = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
      let answer = false;
      cancel.addEventListener('click', () => dialog.close());
      ok.addEventListener('click', () => { answer = true; dialog.close(); });
      // A press that starts and ends on the backdrop (not a drag out of the text) closes it, like Cancel.
      let downOnBackdrop = false;
      dialog.addEventListener('pointerdown', event => { downOnBackdrop = event.target === dialog; });
      dialog.addEventListener('click', event => { if (event.target === dialog && downOnBackdrop) dialog.close(); });
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (back?.isConnected) back.focus({ preventScroll: true });
        resolve(answer);
      }, { once: true });
      doc.body.append(dialog);
      dialog.showModal();
      (tone === 'danger' ? cancel : ok).focus();
    });
  }

  window.PIPlannerDialog = { ask, plain };
})();
