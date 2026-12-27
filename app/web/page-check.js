/* Safety net for the welcome and sign-in pages. Written in old JavaScript on purpose so it runs in any browser,
 * including ones too old for the rest of the app (or Edge's Internet Explorer mode).
 * - Reveals the page if a page transition never finishes.
 * - Welcome page: if the 3D train can't start, draws a flat train instead of an empty sky.
 * - Sign-in page: if the form hasn't appeared after a few seconds, says why on the page, with details to copy.
 */
(function () {
  var errors = [];
  var started = new Date().getTime();
  function note(text) { if (errors.length < 8) errors.push(String(text).slice(0, 300)); }
  function hasClass(el, name) { return (' ' + el.className + ' ').indexOf(' ' + name + ' ') >= 0; }
  function dropClass(el, name) { el.className = (' ' + el.className + ' ').replace(' ' + name + ' ', ' ').replace(/^\s+|\s+$/g, ''); }
  function addClass(el, name) { if (!hasClass(el, name)) el.className = (el.className ? el.className + ' ' : '') + name; }
  function file(url) { return String(url || '').split('?')[0].split('/').pop(); }

  if (window.addEventListener) {
    window.addEventListener('error', function (e) {
      var t = e.target;
      if (t && t !== window && (t.src || t.href)) note('Could not load ' + file(t.src || t.href));
      else note((e.message || 'Script error') + (e.filename ? ' (' + file(e.filename) + ':' + (e.lineno || '?') + ')' : ''));
    }, true);
    window.addEventListener('unhandledrejection', function (e) { note('Unhandled: ' + (e.reason && e.reason.message || e.reason)); });
  }

  function webgl() {
    try { var c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl')); }
    catch (e) { return false; }
  }
  function browser() {
    var ua = navigator.userAgent, m;
    if (document.documentMode) return 'Internet Explorer mode (document mode ' + document.documentMode + ')';
    if ((m = ua.match(/Edg\/(\d+)/))) return 'Microsoft Edge ' + m[1];
    if ((m = ua.match(/Firefox\/(\d+)/))) return 'Firefox ' + m[1];
    if ((m = ua.match(/Chrome\/(\d+)/))) return 'Chrome ' + m[1];
    return 'Unknown browser';
  }
  function tooOld() {
    var m = navigator.userAgent.match(/(?:Chrome|Edg)\/(\d+)/), f = navigator.userAgent.match(/Firefox\/(\d+)/);
    return !!document.documentMode || (m && +m[1] < 80) || (f && +f[1] < 74) || !window.fetch || !window.Promise;
  }
  function details() {
    return ['Page: ' + location.href, 'Browser: ' + browser(), 'User agent: ' + navigator.userAgent,
      'WebGL: ' + (webgl() ? 'yes' : 'no'), 'Seconds since load: ' + Math.round((new Date().getTime() - started) / 1000),
      'Errors:' + (errors.length ? '\n  ' + errors.join('\n  ') : ' none')].join('\n');
  }

  // A stuck "next station" transition, or a fade that never ran, would leave the page hidden.
  setTimeout(function () {
    var root = document.documentElement;
    if (hasClass(root, 'sp-arriving')) { dropClass(root, 'sp-arriving'); note('Page transition did not finish; page shown anyway.'); }
    try { if (+getComputedStyle(root).opacity < 0.5) { root.style.opacity = '1'; root.style.animation = 'none'; note('Page fade did not run; page shown anyway.'); } } catch (e) {}
  }, 2500);

  var TRAIN = '<svg viewBox="0 0 240 64" aria-hidden="true" focusable="false" style="position:absolute;left:50%;bottom:16%;width:70%;width:min(70vw,720px);transform:translateX(-10%);filter:drop-shadow(0 18px 20px rgba(1,5,12,.5))">'
    + '<path d="M6 44V24a10 10 0 0 1 10-10h150c26 0 48 12 64 28v2z" fill="#1c3042" stroke="#eaf2fc" stroke-width="2" stroke-linejoin="round"/>'
    + '<path d="M6 34h216" stroke="#3d8bff" stroke-width="3"/>'
    + '<g fill="#9cc6ff" opacity=".85"><rect x="22" y="20" width="22" height="8" rx="2"/><rect x="52" y="20" width="22" height="8" rx="2"/><rect x="82" y="20" width="22" height="8" rx="2"/><rect x="112" y="20" width="22" height="8" rx="2"/><rect x="142" y="20" width="22" height="8" rx="2"/><path d="M176 20h16c9 3 16 7 22 12h-38z"/></g>'
    + '<circle cx="226" cy="40" r="2.4" fill="#fff5c2"/>'
    + '<g fill="#0e1a29" stroke="#eaf2fc" stroke-width="1.6"><circle cx="30" cy="48" r="5"/><circle cx="56" cy="48" r="5"/><circle cx="160" cy="48" r="5"/><circle cx="186" cy="48" r="5"/></g>'
    + '<path d="M0 56h240" stroke="#56708c" stroke-width="2"/></svg>';

  function welcome() {
    var root = document.documentElement, sky = document.querySelector('.scene-fallback');
    if (!sky || hasClass(root, 'scene-ready') || sky.getAttribute('data-flat-train')) return;
    addClass(root, 'no-webgl'); // hides the empty 3D canvases
    sky.setAttribute('data-flat-train', '1');
    sky.innerHTML = TRAIN;
    if (window.console) console.warn('PI Planner: 3D train did not start, showing a flat one.\n' + details());
  }

  function signIn() {
    var form = document.getElementById('login-root');
    if (!form || form.children.length || document.getElementById('page-check')) return;
    var why = tooOld()
      ? 'This browser is too old for PI Planner' + (document.documentMode ? ' (Edge is showing it in Internet Explorer mode)' : '') + '. Open <b>' + location.protocol + '//' + location.host + '</b> in a current Google Chrome or Microsoft Edge.'
      : errors.length ? 'A script on this page failed in this browser. Send the details below to whoever looks after PI Planner.'
      : 'The sign-in form did not start. Reload the page (Ctrl+F5). If it stays like this, send the details below.';
    var box = document.createElement('div');
    box.id = 'page-check';
    box.setAttribute('role', 'alert');
    box.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:92%;max-width:640px;max-height:90%;overflow:auto;box-sizing:border-box;padding:24px;border-radius:12px;background:#fff;color:#1d3150;font:14px/1.5 "Segoe UI",Arial,sans-serif;box-shadow:0 20px 60px rgba(0,0,0,.5);z-index:2147483647;text-align:left';
    box.innerHTML = '<h1 style="margin:0 0 8px;font-size:20px">The sign-in page could not load</h1><p style="margin:0 0 12px">' + why + '</p>'
      + '<textarea readonly style="width:100%;height:150px;box-sizing:border-box;font:12px Consolas,monospace;color:#1d3150;background:#f4f7fb;border:1px solid #c9d6e8;border-radius:6px;padding:8px"></textarea>'
      + '<p style="margin:10px 0 0"><button type="button" style="padding:8px 14px;border:1px solid #0866f5;border-radius:7px;background:#0866f5;color:#fff;font:inherit;cursor:pointer">Copy details</button> '
      + '<button type="button" style="padding:8px 14px;border:1px solid #c9d6e8;border-radius:7px;background:#fff;color:#1d3150;font:inherit;cursor:pointer">Reload</button></p>';
    var text = box.getElementsByTagName('textarea')[0], buttons = box.getElementsByTagName('button');
    text.value = details();
    buttons[0].onclick = function () {
      text.focus(); text.select();
      try { document.execCommand('copy'); buttons[0].innerHTML = 'Copied'; } catch (e) { buttons[0].innerHTML = 'Press Ctrl+C'; }
    };
    buttons[1].onclick = function () { location.reload(); };
    document.body.appendChild(box);
  }

  // A slow PC may still be building the 3D scene: give up early only when WebGL is missing or a script failed.
  function later() {
    setTimeout(signIn, 4000);
    setTimeout(function () { if (!webgl() || errors.length) welcome(); }, 6000);
    setTimeout(welcome, 15000);
  }
  if (document.readyState === 'complete') later();
  else if (window.addEventListener) window.addEventListener('load', later);
  else if (window.attachEvent) window.attachEvent('onload', later);
})();
