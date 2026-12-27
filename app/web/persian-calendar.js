/* Local Persian calendar input. Intl is the single source of calendar conversion rules. */
((root, factory) => {
  const calendar = factory();
  if (typeof module === 'object' && module.exports) module.exports = calendar;
  if (root) root.PIPlannerPersianCalendar = calendar;
})(typeof window === 'object' ? window : null, () => {
  'use strict';
  const DAY = 86400000, MIN_YEAR = 1200, MAX_YEAR = 1600;
  const MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور', 'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];
  const WEEKDAYS = ['شنبه', 'یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه'];
  const formatter = new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
  const starts = new Map();
  const normalizeDigits = value => String(value ?? '').replace(/[۰-۹٠-٩]/g, digit => String(digit.charCodeAt(0) - (digit <= '٩' ? 0x660 : 0x6f0)));
  const toPersianDigits = value => String(value ?? '').replace(/\d/g, digit => '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]);
  const pad = value => String(value).padStart(2, '0');
  function parts(date) {
    const result = Object.fromEntries(formatter.formatToParts(date).filter(part => ['year', 'month', 'day'].includes(part.type)).map(part => [part.type, Number(part.value)]));
    return result;
  }
  function isoDate(value) {
    const text = String(value ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new RangeError('Use a valid ISO date (YYYY-MM-DD).');
    const date = new Date(`${text}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== text) throw new RangeError('Use a valid ISO date (YYYY-MM-DD).');
    return date;
  }
  function checkYear(year) {
    if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) throw new RangeError(`Use a Persian year from ${MIN_YEAR} to ${MAX_YEAR}.`);
  }
  // Find Farvardin 1 by reverse lookup; no approximated leap-year arithmetic is used.
  function yearStart(year) {
    if (starts.has(year)) return starts.get(year);
    let low = Math.floor(Date.UTC(year + 621, 0, 1) / DAY), high = Math.floor(Date.UTC(year + 621, 11, 31) / DAY);
    while (low < high) {
      const middle = Math.floor((low + high) / 2), p = parts(new Date(middle * DAY));
      if (p.year < year) low = middle + 1;
      else high = middle;
    }
    const p = parts(new Date(low * DAY));
    if (p.year !== year || p.month !== 1 || p.day !== 1) throw new RangeError('This browser cannot convert the Persian calendar.');
    starts.set(year, low * DAY);
    return low * DAY;
  }
  function monthLength(year, month) {
    year = Number(year); month = Number(month); checkYear(year);
    if (!Number.isInteger(month) || month < 1 || month > 12) throw new RangeError('Use a Persian month from 1 to 12.');
    if (month <= 6) return 31;
    if (month <= 11) return 30;
    return Math.round((yearStart(year + 1) - yearStart(year)) / DAY) - 336;
  }
  function fromISO(value) {
    if (value === '' || value == null) return '';
    const p = parts(isoDate(value)); checkYear(p.year);
    return `${p.year}/${pad(p.month)}/${pad(p.day)}`;
  }
  function toISO(value) {
    const text = normalizeDigits(value).trim();
    if (!text) return '';
    const match = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/.exec(text);
    if (!match) throw new RangeError('Enter a Persian date as YYYY/MM/DD, for example 1405/07/29.');
    const [, y, m, d] = match, year = Number(y), month = Number(m), day = Number(d);
    checkYear(year);
    if (day < 1 || day > monthLength(year, month)) throw new RangeError('This day does not exist in the selected Persian month.');
    const offset = month <= 6 ? (month - 1) * 31 : 186 + (month - 7) * 30;
    const date = new Date(yearStart(year) + (offset + day - 1) * DAY), check = parts(date);
    if (check.year !== year || check.month !== month || check.day !== day) throw new RangeError('This Persian date is invalid.');
    return date.toISOString().slice(0, 10);
  }
  function shiftMonth(year, month, delta) {
    year = Number(year); month = Number(month); delta = Number(delta);
    checkYear(year); monthLength(year, month);
    if (!Number.isInteger(delta)) throw new RangeError('Month movement must be a whole number.');
    const index = year * 12 + month - 1 + delta, result = { year: Math.floor(index / 12), month: ((index % 12) + 12) % 12 + 1 };
    checkYear(result.year); return result;
  }
  function todayISO(now = new Date(), timeZone = 'Asia/Tehran') {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map(part => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  let nextId = 0;
  function attach(input, options = {}) {
    if (!input || !input.ownerDocument) throw new TypeError('A date input is required.');
    const doc = input.ownerDocument, win = doc.defaultView, originalType = input.type, originalPlaceholder = input.placeholder;
    if (input.piPersianCalendar) return input.piPersianCalendar;
    const wrapper = doc.createElement('span'); wrapper.className = 'pi-pc-control';
    input.parentNode.insertBefore(wrapper, input); wrapper.append(input);
    input.type = 'text'; input.placeholder = '۱۴۰۵/۰۷/۲۹'; input.inputMode = 'numeric'; input.autocomplete = 'off'; input.dir = 'ltr';
    const trigger = doc.createElement('button'); trigger.type = 'button'; trigger.className = 'pi-pc-trigger';
    trigger.setAttribute('aria-label', `Choose ${options.label || 'date'} in Persian calendar`); trigger.setAttribute('aria-expanded', 'false');
    trigger.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 2v6m10-6v6M3 11h18"/></svg>';
    const panel = doc.createElement('div'); panel.className = 'pi-pc-panel'; panel.id = `pi-pc-${++nextId}`; panel.hidden = true; panel.dir = 'rtl';
    panel.setAttribute('role', 'group'); panel.setAttribute('aria-label', 'Persian calendar');
    trigger.setAttribute('aria-controls', panel.id);
    const error = doc.createElement('small'); error.className = 'pi-pc-error'; error.id = `${panel.id}-error`; error.hidden = true; error.setAttribute('aria-live', 'polite');
    const oldDescription = input.getAttribute('aria-describedby'); input.setAttribute('aria-describedby', [oldDescription, error.id].filter(Boolean).join(' '));
    const supportsPopover = typeof panel.showPopover === 'function'; if (supportsPopover) panel.setAttribute('popover', 'manual');
    wrapper.append(trigger, panel, error);
    let value = '', opened = false, view, activeISO = '', destroyed = false;
    const currentToday = () => options.today || todayISO();
    function validate() {
      try {
        const next = toISO(input.value); input.setCustomValidity(''); input.removeAttribute('aria-invalid'); error.hidden = true; error.textContent = '';
        value = next; input.dataset.isoValue = next; return next;
      } catch (e) {
        input.setCustomValidity(e.message); input.setAttribute('aria-invalid', 'true'); error.textContent = e.message; error.hidden = false;
        input.dataset.isoValue = ''; throw e;
      }
    }
    function setValue(next, notify = false) {
      const formatted = fromISO(next); value = next || ''; input.value = toPersianDigits(formatted); input.dataset.isoValue = value;
      input.setCustomValidity(''); input.removeAttribute('aria-invalid'); error.hidden = true; error.textContent = '';
      if (notify && typeof options.onChange === 'function') options.onChange(value);
    }
    function onInput() { try { validate(); } catch (_) { /* Native form validation blocks invalid typed dates. */ } }
    function onChange() {
      try { const next = validate(); setValue(next, true); } catch (_) { /* Keep invalid text visible so it can be corrected. */ }
    }
    function position() {
      if (!opened) return;
      const rect = wrapper.getBoundingClientRect(), width = Math.min(304, win.innerWidth - 24), height = panel.getBoundingClientRect().height;
      panel.style.width = `${width}px`;
      panel.style.left = `${Math.max(12, Math.min(rect.left, win.innerWidth - width - 12))}px`;
      panel.style.top = `${Math.max(12, rect.bottom + height + 8 <= win.innerHeight - 12 ? rect.bottom + 6 : rect.top - height - 6)}px`;
      panel.style.maxHeight = `${win.innerHeight - 24}px`;
    }
    function render(focus = false) {
      const titleId = `${panel.id}-month`, firstISO = toISO(`${view.year}/${view.month}/1`), first = isoDate(firstISO), length = monthLength(view.year, view.month);
      const offset = (first.getUTCDay() + 1) % 7, today = currentToday();
      panel.innerHTML = `<div class="pi-pc-heading"><button type="button" data-move="-1" aria-label="Previous Persian month"${view.year === MIN_YEAR && view.month === 1 ? ' disabled' : ''}>‹</button><strong id="${titleId}" aria-live="polite">${MONTHS[view.month - 1]} ${toPersianDigits(view.year)}</strong><button type="button" data-move="1" aria-label="Next Persian month"${view.year === MAX_YEAR && view.month === 12 ? ' disabled' : ''}>›</button></div><div class="pi-pc-grid" role="grid" aria-labelledby="${titleId}">${WEEKDAYS.map(day => `<span role="columnheader" title="${day}" aria-label="${day}">${day === 'شنبه' ? 'ش' : day === 'پنجشنبه' ? 'پ' : day === 'جمعه' ? 'ج' : day[0]}</span>`).join('')}${Array.from({ length: offset }, () => '<span class="pi-pc-blank" role="presentation"></span>').join('')}${Array.from({ length }, (_, i) => {
        const day = i + 1, iso = new Date(first.getTime() + i * DAY).toISOString().slice(0, 10), selected = iso === value;
        return `<button type="button" role="gridcell" data-date="${iso}" aria-label="${toPersianDigits(`${view.year}/${pad(view.month)}/${pad(day)}`)} (${iso})" aria-selected="${selected}"${iso === today ? ' aria-current="date"' : ''} tabindex="${iso === activeISO ? '0' : '-1'}">${toPersianDigits(day)}</button>`;
      }).join('')}</div><div class="pi-pc-footer"><button type="button" data-today>امروز <span>Today</span></button><button type="button" data-clear>پاک کردن <span>Clear</span></button></div><p class="pi-pc-hint">Persian date · YYYY/MM/DD<br>Type any date, or use arrow keys in the calendar.</p>`;
      if (!panel.querySelector('[data-date][tabindex="0"]')) panel.querySelector('[data-date]')?.setAttribute('tabindex', '0');
      position(); if (focus) panel.querySelector('[data-date][tabindex="0"]')?.focus();
    }
    function open() {
      if (destroyed || opened || input.disabled) return;
      let next = currentToday(); try { next = validate() || next; } catch (_) { /* Open today while retaining invalid text. */ }
      const p = parts(isoDate(next)); checkYear(p.year); view = { year: p.year, month: p.month }; activeISO = next;
      opened = true; trigger.setAttribute('aria-expanded', 'true'); panel.hidden = false; render();
      if (supportsPopover) panel.showPopover(); position(); panel.querySelector('[data-date][tabindex="0"]')?.focus();
    }
    function close(returnFocus = false) {
      if (!opened) return; opened = false; trigger.setAttribute('aria-expanded', 'false');
      if (supportsPopover) panel.hidePopover(); panel.hidden = true; if (returnFocus) input.focus();
    }
    function onTrigger(event) { event.preventDefault(); opened ? close(true) : open(); }
    function onPanelClick(event) {
      const button = event.target.closest('button'); if (!button || button.disabled) return; event.preventDefault();
      if (button.dataset.date) { setValue(button.dataset.date, true); close(true); }
      else if (button.hasAttribute('data-clear')) { setValue('', true); close(true); }
      else if (button.hasAttribute('data-today')) { setValue(currentToday(), true); close(true); }
      else if (button.dataset.move) {
        const movement = button.dataset.move;
        view = shiftMonth(view.year, view.month, Number(movement)); activeISO = toISO(`${view.year}/${view.month}/1`); render();
        const navigation = panel.querySelector(`[data-move="${movement}"]`);
        if (navigation && !navigation.disabled) navigation.focus(); else panel.querySelector('[data-date][tabindex="0"]')?.focus();
      }
    }
    function onKey(event) {
      if (event.key === 'Escape' && opened) { event.preventDefault(); event.stopPropagation(); close(true); return; }
      if (event.target === input && event.key === 'ArrowDown' && !opened) { event.preventDefault(); open(); return; }
      if (!opened || !event.target.dataset.date) return;
      const delta = { ArrowLeft: 1, ArrowRight: -1, ArrowUp: -7, ArrowDown: 7 }[event.key];
      if (delta === undefined) return; event.preventDefault();
      const next = new Date(isoDate(event.target.dataset.date).getTime() + delta * DAY).toISOString().slice(0, 10), p = parts(isoDate(next));
      if (p.year < MIN_YEAR || p.year > MAX_YEAR) return;
      activeISO = next; view = { year: p.year, month: p.month }; render(true);
    }
    function onOutside(event) { if (opened && !wrapper.contains(event.target)) close(); }
    function onFocusOutside(event) { if (opened && !wrapper.contains(event.target)) close(); }
    function destroy() {
      if (destroyed) return; close(); destroyed = true;
      input.removeEventListener('input', onInput); input.removeEventListener('change', onChange); wrapper.removeEventListener('keydown', onKey);
      trigger.removeEventListener('click', onTrigger); panel.removeEventListener('click', onPanelClick);
      doc.removeEventListener('pointerdown', onOutside, true); doc.removeEventListener('focusin', onFocusOutside);
      win.removeEventListener('resize', position); doc.removeEventListener('scroll', position, true);
      wrapper.parentNode?.insertBefore(input, wrapper); wrapper.remove(); input.type = originalType; input.placeholder = originalPlaceholder;
      if (oldDescription) input.setAttribute('aria-describedby', oldDescription); else input.removeAttribute('aria-describedby');
      input.setCustomValidity(''); input.removeAttribute('aria-invalid'); delete input.dataset.isoValue; delete input.piPersianCalendar; delete input.getISOValue;
    }
    const control = { getValue: validate, setValue, destroy, open, close };
    input.piPersianCalendar = control; input.getISOValue = validate;
    input.addEventListener('input', onInput); input.addEventListener('change', onChange); wrapper.addEventListener('keydown', onKey);
    trigger.addEventListener('click', onTrigger); panel.addEventListener('click', onPanelClick);
    doc.addEventListener('pointerdown', onOutside, true); doc.addEventListener('focusin', onFocusOutside);
    win.addEventListener('resize', position); doc.addEventListener('scroll', position, true);
    setValue(options.value === undefined ? input.value : options.value);
    return control;
  }
  return { normalizeDigits, toPersianDigits, fromISO, toISO, monthLength, shiftMonth, todayISO, attach, MIN_YEAR, MAX_YEAR };
});
