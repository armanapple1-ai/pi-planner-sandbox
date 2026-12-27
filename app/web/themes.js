/* Personal appearance only: no workspace data or permissions are changed. */
(() => {
  'use strict';
  const sandbox = new URLSearchParams(location.search);
  const key = (sandbox.get('sandbox') === '1' || sandbox.get('demo') === '1' || window.PIPlannerConfig?.sandboxOnly !== false ? 'sandbox:' : '') + 'pi-planner-theme';
  const storage = (() => { try { return window.localStorage; } catch (_) { return null; } })();
  const themes = [['standard', 'Standard'], ['dark', 'Dark mode'], ['green', 'Green Poll'], ['ocean', 'Ocean'], ['sunset', 'Sunset'], ['modern', 'Modern'], ['jira', 'Jira']];
  const fontKey = key.replace('pi-planner-theme', 'pi-planner-font-size');
  const fontSizes = [['auto', 'Auto (fit window)'], ['xsmall', 'Extra small (75%)', .75], ['small', 'Small (85%)', .85], ['medium', 'Medium (95%)', .95], ['normal', 'Normal (100%)', 1], ['large', 'Large (115%)', 1.15], ['largest', 'Extra large (130%)', 1.3]];
  const validFont = value => fontSizes.some(([id]) => id === value) ? value : 'auto';
  function readFont() { try { return validFont(storage?.getItem(fontKey)); } catch (_) { return 'auto'; } }
  function applyFont(value) {
    value = validFont(value);
    document.documentElement.dataset.fontSize = value;
    // Auto follows the CSS viewport even when moving between displays. Keep saved percentages fixed.
    if (value === 'auto') document.documentElement.style.removeProperty('--site-font-scale');
    else document.documentElement.style.setProperty('--site-font-scale', fontSizes.find(([id]) => id === value)[2]);
    document.querySelectorAll('[data-font-size-select]').forEach(select => { select.value = value; });
    // Menus measure their anchors on opening; table scrollbars also need the new text widths.
    window.dispatchEvent(new Event('resize'));
  }
  // Animations: Auto picks Light on slower PCs (4 or fewer processor threads, or 4 GB of memory or less),
  // and whenever Windows asks for fewer animations. Light skips the costly motion only (see themes.css).
  const motionKey = key.replace('pi-planner-theme', 'pi-planner-motion');
  const motions = [['auto', 'Auto (light on slower PCs)'], ['full', 'Full'], ['light', 'Light']];
  const validMotion = value => motions.some(([id]) => id === value) ? value : 'auto';
  function readMotion() { try { return validMotion(storage?.getItem(motionKey)); } catch (_) { return 'auto'; } }
  function slowDevice() {
    const nav = window.navigator || {};
    return (nav.hardwareConcurrency > 0 && nav.hardwareConcurrency <= 4) || (nav.deviceMemory > 0 && nav.deviceMemory <= 4);
  }
  const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  function lightMotion(choice = readMotion()) {
    return choice === 'light' || reducedMotion() || (choice === 'auto' && slowDevice());
  }
  function applyMotion(value) {
    value = validMotion(value);
    document.documentElement.dataset.motion = lightMotion(value) ? 'light' : 'full';
    document.querySelectorAll('[data-motion-select]').forEach(select => { select.value = value; });
  }
  // Modern is the default; the landing, sign-in and choose-team pages opt out with <html data-default-theme="standard">.
  const fallback = document.documentElement.dataset.defaultTheme === 'standard' ? 'standard' : 'modern';
  const valid = value => themes.some(([id]) => id === value) ? value : fallback;
  function read() { try { return valid(storage?.getItem(key)); } catch (_) { return fallback; } }
  // Modern swaps the interface as well as colors; its layer loads only when Modern is in use.
  function loadModern() {
    if (document.querySelector('link[data-modern-ui]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = '/modern-ui.css?v=20261111-draft-clarity'; link.dataset.modernUi = '';
    const script = document.createElement('script');
    script.src = '/modern-ui.js?v=20261112-ux-refresh'; script.dataset.modernUi = '';
    document.head.append(link, script);
  }
  // Jira is Modern's interface with Jira colours, compact rows and a Jira-style story tree
  // (themes.css, story-hierarchy.css, story-columns.js). It keeps data-theme="modern" so every Modern
  // rule still applies, and adds data-appearance="jira" for the Jira layer. Tables pick up the tree
  // placement when they next render (Settings is its own screen, so returning to a table redraws it).
  let current = fallback;
  function apply(value) {
    value = valid(value);
    current = value;
    if (value === 'modern' || value === 'jira') loadModern();
    document.documentElement.dataset.theme = value === 'jira' ? 'modern' : value;
    if (value === 'jira') document.documentElement.dataset.appearance = 'jira';
    else delete document.documentElement.dataset.appearance;
    document.querySelectorAll('[data-theme-select]').forEach(select => { select.value = value; });
  }
  apply(read());
  applyFont(readFont());
  applyMotion(readMotion());
  window.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', () => applyMotion(readMotion()));
  // Light: no cross-page fade either (both pages must skip it).
  window.addEventListener('pageswap', event => { if (document.documentElement.dataset.motion === 'light') event.viewTransition?.skipTransition(); });
  window.addEventListener('pagereveal', event => { if (document.documentElement.dataset.motion === 'light') event.viewTransition?.skipTransition(); });
  function updateStatus() {
    const status = document.querySelector('[data-settings-section="appearance"] small');
    if (status) status.textContent = window.PIPlannerThemes.statusLabel();
  }
  function mount() {
    const host = document.querySelector('#appearance-theme-host');
    if (!host || host.querySelector('[data-theme-select]')) return;
    const label = document.createElement('label');
    label.className = 'site-theme-picker';
    const caption = document.createElement('span');
    caption.textContent = 'Theme';
    const select = document.createElement('select');
    select.setAttribute('aria-label', 'Site theme');
    select.setAttribute('data-theme-select', '');
    themes.forEach(([value, name]) => {
      const option = document.createElement('option');
      option.value = value; option.textContent = name; select.append(option);
    });
    label.append(caption, select);
    host.append(label);
    apply(current);
    select.addEventListener('change', () => {
      apply(select.value);
      try { storage?.setItem(key, select.value); } catch (_) { /* Still works for this page. */ }
      updateStatus();
    });
    const fontLabel = document.createElement('label');
    fontLabel.className = 'site-theme-picker';
    const fontCaption = document.createElement('span');
    fontCaption.textContent = 'Font size';
    const fontSelect = document.createElement('select');
    fontSelect.setAttribute('aria-label', 'Site font size');
    fontSelect.setAttribute('data-font-size-select', '');
    fontSizes.forEach(([value, name]) => {
      const option = document.createElement('option');
      option.value = value; option.textContent = name; fontSelect.append(option);
    });
    fontLabel.append(fontCaption, fontSelect);
    host.append(fontLabel);
    applyFont(document.documentElement.dataset.fontSize);
    fontSelect.addEventListener('change', () => {
      applyFont(fontSelect.value);
      try { storage?.setItem(fontKey, fontSelect.value); } catch (_) { /* Still works for this page. */ }
      updateStatus();
    });
    const motionLabel = document.createElement('label');
    motionLabel.className = 'site-theme-picker';
    const motionCaption = document.createElement('span');
    motionCaption.textContent = 'Animations';
    const motionSelect = document.createElement('select');
    motionSelect.setAttribute('aria-label', 'Site animations');
    motionSelect.setAttribute('data-motion-select', '');
    motions.forEach(([value, name]) => {
      const option = document.createElement('option');
      option.value = value; option.textContent = name; motionSelect.append(option);
    });
    motionLabel.append(motionCaption, motionSelect);
    host.append(motionLabel);
    applyMotion(readMotion());
    motionSelect.addEventListener('change', () => {
      applyMotion(motionSelect.value);
      try { storage?.setItem(motionKey, motionSelect.value); } catch (_) { /* Still works for this page. */ }
    });
  }
  // One question for every animation in the app: should the costly motion be skipped right now?
  window.PIPlannerMotion = { light: () => document.documentElement.dataset.motion === 'light' };
  window.PIPlannerThemes = {mount, statusLabel: () => themes.find(([id]) => id === current)[1] + ' · ' + fontSizes.find(([id]) => id === validFont(document.documentElement.dataset.fontSize))[1]};
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(read());
    if (event.key === fontKey || event.key === null) applyFont(readFont());
    if (event.key === motionKey || event.key === null) applyMotion(readMotion());
    updateStatus();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, {once:true});
  else mount();
})();
