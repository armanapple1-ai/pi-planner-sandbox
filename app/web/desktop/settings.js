/* PI Planner Desktop settings window. Reads and writes the settings through window.piDesktop.settings;
   main (desktop/electron/main/settings.js normalize) checks every value before it is stored. */
(() => {
  'use strict';
  const api = window.piDesktop && window.piDesktop.settings;
  const $ = (id) => document.getElementById(id);
  const status = $('ds-status');
  let current = null;

  const read = (path) => path.split('.').reduce((value, key) => (value == null ? value : value[key]), current);
  function partial(path, value) {
    const [first, second] = path.split('.');
    return second ? { [first]: { [second]: value } } : { [first]: value };
  }
  function say(text, error) {
    status.textContent = text;
    status.classList.toggle('ds-error', Boolean(error));
  }

  function render(result) {
    current = result.settings;
    document.querySelectorAll('input[name="closeToTray"]').forEach((input) => { input.checked = String(current.closeToTray) === input.value; });
    document.querySelectorAll('[data-setting]').forEach((input) => { input.checked = Boolean(read(input.dataset.setting)); });
    $('ds-shortcut').textContent = current.quickFindShortcut.replace(/\+/g, ' + ');
    if (result.shortcutProblem) say(result.shortcutProblem, true);
    const display = $('ds-display');
    display.length = 1;
    for (const option of result.displays || []) display.add(new Option(option.label, option.id));
    display.value = current.presenter.display;
    if (display.value !== current.presenter.display) display.value = '';
    const zoom = $('ds-zoom');
    if (!zoom.length) for (let level = 100; level <= 250; level += 25) zoom.add(new Option(`${level}%`, String(level)));
    zoom.value = String(current.presenter.zoom);
  }

  async function save(change) {
    try {
      render(await api.set(change));
      if (!status.classList.contains('ds-error')) say('Saved');
    } catch {
      say('That setting could not be saved. Try again.', true);
    }
  }

  document.querySelectorAll('input[name="closeToTray"]').forEach((input) => input.addEventListener('change', () => save({ closeToTray: input.value === 'true' })));
  document.querySelectorAll('[data-setting]').forEach((input) => input.addEventListener('change', () => save(partial(input.dataset.setting, input.checked))));
  $('ds-display').addEventListener('change', (event) => save({ presenter: { display: event.target.value } }));
  $('ds-zoom').addEventListener('change', (event) => save({ presenter: { zoom: Number(event.target.value) } }));

  // Change the quick find shortcut: the next key combination with Ctrl, Alt or Shift, Escape cancels.
  const KEYS = /^(Key[A-Z]|Digit[0-9]|F[1-9]|F1[0-2]|Space)$/;
  let recording = false;
  $('ds-shortcut-change').addEventListener('click', () => {
    recording = true;
    $('ds-shortcut').textContent = 'Press keys…';
    $('ds-shortcut').classList.add('ds-recording');
    say('Press the new shortcut, with Ctrl, Alt or Shift. Escape keeps the old one.');
  });
  window.addEventListener('keydown', (event) => {
    if (!recording) return;
    event.preventDefault();
    if (event.key === 'Escape') {
      recording = false;
      $('ds-shortcut').classList.remove('ds-recording');
      $('ds-shortcut').textContent = current.quickFindShortcut.replace(/\+/g, ' + ');
      say('');
      return;
    }
    if (!KEYS.test(event.code) || !(event.ctrlKey || event.altKey || event.shiftKey)) return;
    const key = event.code.startsWith('Key') ? event.code.slice(3) : event.code.startsWith('Digit') ? event.code.slice(5) : event.code;
    const shortcut = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', key].filter(Boolean).join('+');
    recording = false;
    $('ds-shortcut').classList.remove('ds-recording');
    save({ quickFindShortcut: shortcut });
  }, true);

  if (!api) {
    say('Open this page from PI Planner Desktop to change its settings.', true);
    return;
  }
  api.get().then(render).catch(() => say('The settings could not be read.', true));
})();
