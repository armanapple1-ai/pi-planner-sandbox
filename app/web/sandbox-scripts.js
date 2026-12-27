/* Loads the browser-only sandbox and tutorial scripts on pages opened as one (?sandbox=1, ?demo=1 or
 * ?tutorial=1), and automatically loads sandbox scripts when window.PIPlannerConfig.sandboxOnly is not false.
 * Usage, in place of the script tags:
 *   <script src="sandbox-scripts.js" data-when="sandbox demo" data-src="demo.js demo-access.js"></script>
 * Keep it a plain script (no defer or async): the scripts it writes then run in order, before the next tag,
 * exactly as the tags they replace did.
 */
(() => {
  const tag = document.currentScript, params = new URLSearchParams(location.search);
  const flags = (tag.dataset.when || '').split(/\s+/).filter(Boolean);
  const sandboxOnly = window.PIPlannerConfig?.sandboxOnly !== false;
  const active = flags.some(flag => params.get(flag) === '1') || (sandboxOnly && flags.includes('sandbox'));
  if (!active) return;
  for (const src of (tag.dataset.src || '').split(/\s+/).filter(Boolean)) document.write(`<script src="${src}"><\/script>`);
})();
