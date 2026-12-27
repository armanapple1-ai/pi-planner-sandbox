/* PI Planner tutorial: the guide engine.
 *
 * A lesson runs the real planner (planner.html?tutorial=1, see tutorial-sandbox.js) in a same-origin
 * frame. For each step the engine hides what the lesson doesn't use (the lesson's focusCss), rings
 * the control the step is about, and, for action steps, waits until the planner's own state shows
 * the user did it. Steps are data (lessons.js):
 *   { title, body, why?,                 text; body/why may hold .ui and .key spans
 *     ring?: selector | (doc) => el|els,  what to ring (info steps too)
 *     check?: (frame) => bool,            makes it an action step: advances once true
 *     waiting?, done?,                    status text while waiting / when done
 *     free?: true,                        action step whose control opens a menu: no click shield
 *     lock?: true }                       look-only step: the whole planner is blocked
 */
(() => {
  const FA = '۰۱۲۳۴۵۶۷۸۹';
  const fa = n => String(n).replace(/\d/g, d => FA[d]);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function until(fn, timeout = 12000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try { const v = fn(); if (v) return v; } catch { /* planner still loading */ }
      await sleep(80);
    }
    throw new Error('The practice page did not load in time.');
  }

  /* ---------- Progress (this browser only) ---------- */
  // Storage names keep the pre-rename "Story Planner" spelling so saved lesson progress survive.
  const STORE = 'storyPlannerTutorial.done';
  const progress = {
    done() { try { return new Set(JSON.parse(localStorage.getItem(STORE) || '[]')); } catch { return new Set(); } },
    finish(id) { const done = this.done(); done.add(id); try { localStorage.setItem(STORE, JSON.stringify([...done])); } catch {} },
    reset() { try { localStorage.removeItem(STORE); } catch {} },
  };

  // Styles added to the practice frame: ring, step tag and click shield.
  const FRAME_CSS = `
    #tut-ring{position:absolute;z-index:2147483000;pointer-events:none;border-radius:10px;
      box-shadow:0 0 0 3px #086df5,0 0 0 6px rgba(8,109,245,.28);animation:tut-pulse 1.9s ease-out infinite}
    #tut-ring[hidden],.tut-shield[hidden],#tut-tag[hidden]{display:none}
    #tut-tag{position:absolute;top:-30px;left:-3px;direction:rtl;white-space:nowrap;
      font:800 13px/1 "Tutorial Titr","Planner Persian",Tahoma,sans-serif;color:#fff;background:#086df5;
      padding:6px 10px 5px;border-radius:7px 7px 7px 2px}
    .tut-shield{position:fixed;z-index:2147482990;background:rgba(9,21,38,.2)}
    .tut-shield.clear{background:transparent}
    @keyframes tut-pulse{0%{box-shadow:0 0 0 3px #086df5,0 0 0 4px rgba(8,109,245,.4)}
      75%,100%{box-shadow:0 0 0 3px #086df5,0 0 0 16px rgba(8,109,245,0)}}
    @media (prefers-reduced-motion:reduce){#tut-ring{animation:none}}
    @font-face{font-family:"Tutorial Titr";src:url("/b-titr-bold.ttf") format("truetype");font-weight:100 900}
  `;

  class Frame {
    constructor(iframe) { this.iframe = iframe; this.target = null; this.mode = 'none'; this.label = ''; }
    get win() { return this.iframe.contentWindow; }
    get doc() { return this.iframe.contentDocument; }
    load(src, focusCss) {
      return new Promise((resolve, reject) => {
        this.iframe.onload = () => {
          try {
            const style = this.doc.createElement('style');
            style.textContent = FRAME_CSS + (focusCss || '');
            this.doc.head.append(style);
            const ring = this.doc.createElement('div');
            ring.id = 'tut-ring'; ring.hidden = true; ring.innerHTML = '<span id="tut-tag" hidden></span>';
            this.doc.body.append(ring);
            this.shields = [0, 1, 2, 3, 4].map(() => {
              const s = this.doc.createElement('div'); s.className = 'tut-shield'; s.hidden = true; this.doc.body.append(s); return s;
            });
            this.loop();
            resolve();
          } catch (error) { reject(error); }
        };
        this.iframe.src = src;
      });
    }
    // Planner globals (team, selected, bugState, …) live in the frame's realm; read them by name.
    read(expr) { try { return this.win.eval(expr); } catch { return undefined; } }
    // mode: 'none' (click anything), 'target' (only the ringed control), 'lock' (look only).
    point(target, { label = '', mode = 'none' } = {}) { this.target = target; this.label = label; this.mode = mode; this.shown = false; }
    clear() { this.point(null); }
    rect() {
      if (!this.target) return null;
      let found;
      try { found = typeof this.target === 'function' ? this.target(this.doc, this) : this.doc.querySelector(this.target); } catch { return null; }
      const els = (Array.isArray(found) ? found : [found]).filter(el => el && el.getClientRects().length);
      if (!els.length) return null;
      this.els = els;
      const rs = els.map(el => el.getBoundingClientRect());
      return { left: Math.min(...rs.map(r => r.left)), top: Math.min(...rs.map(r => r.top)),
        right: Math.max(...rs.map(r => r.right)), bottom: Math.max(...rs.map(r => r.bottom)) };
    }
    loop() {
      const tick = () => {
        if (!this.doc?.body) return;
        const ring = this.doc.getElementById('tut-ring'), r = this.rect(), pad = 4;
        const W = this.win.innerWidth, H = this.win.innerHeight;
        if (ring) {
          ring.hidden = !r;
          if (r) {
            Object.assign(ring.style, { left: `${r.left + this.win.scrollX - pad}px`, top: `${r.top + this.win.scrollY - pad}px`,
              width: `${r.right - r.left + pad * 2}px`, height: `${r.bottom - r.top + pad * 2}px` });
            const tag = ring.firstChild; tag.textContent = this.label; tag.hidden = !this.label;
          }
        }
        // Bring each new target into view once; after that the user scrolls freely.
        if (r && !this.shown) {
          this.shown = true;
          if (r.top < 0 || r.bottom > H) this.els[0].scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        }
        // Shield pieces: four dim the page around the target; the fifth covers the target on look-only steps.
        // If an action step's target is missing, nothing is blocked, so the user is never stuck.
        const lock = this.mode === 'lock', guard = lock || (this.mode === 'target' && r);
        const pieces = r && [[0, 0, W, r.top - pad], [0, r.bottom + pad, W, H], [0, r.top - pad, r.left - pad, r.bottom + pad],
          [r.right + pad, r.top - pad, W, r.bottom + pad], [r.left - pad, r.top - pad, r.right + pad, r.bottom + pad]];
        (this.shields || []).forEach((s, i) => {
          const p = !guard ? null : !r ? (i === 0 ? [0, 0, W, H] : null) : (i < 4 || lock) ? pieces[i] : null;
          s.hidden = !p;
          if (!p) return;
          s.classList.toggle('clear', i === 4);
          Object.assign(s.style, { left: `${p[0]}px`, top: `${p[1]}px`, width: `${Math.max(0, p[2] - p[0])}px`, height: `${Math.max(0, p[3] - p[1])}px` });
        });
        this.win.requestAnimationFrame(tick);
      };
      this.win.requestAnimationFrame(tick);
    }
  }

  function renderRoute(el, lessons, currentId) {
    const done = progress.done();
    el.innerHTML = lessons.map(l => `<a href="lesson.html?lesson=${l.id}" class="${l.id === currentId ? 'here' : done.has(l.id) ? 'done' : ''}"
      title="${fa(l.station)}. ${l.name}"><span class="sr-only">درس ${fa(l.station)}: ${l.name}</span></a>`).join('');
  }

  /* ---------- Running one lesson ---------- */
  function run({ lesson, lessons, iframe, guide }) {
    const frame = new Frame(iframe);
    const nextLesson = lessons[lessons.indexOf(lesson) + 1];
    let index = 0, checking = null;

    function renderStep() {
      clearInterval(checking);
      const step = lesson.steps[index], total = lesson.steps.length, last = index === total - 1;
      guide.innerHTML = `
        <div class="meter"><span>گام ${fa(index + 1)} از ${fa(total)}</span>
          <div class="segs" aria-hidden="true">${lesson.steps.map((_, i) => `<i class="${i < index ? 'done' : i === index ? 'here' : ''}"></i>`).join('')}</div></div>
        <h2 class="step-title" tabindex="-1">${step.title}</h2>
        <div class="step-body">${step.body}</div>
        ${step.why ? `<p class="why">${step.why}</p>` : ''}
        ${step.check ? `<div class="status" role="status">${step.waiting || 'منتظر شما هستیم.'}</div>` : ''}
        <div class="guide-foot">
          ${index ? '<button class="btn quiet" data-go="back">گام قبل</button>' : ''}
          ${step.check ? '' : `<button class="btn primary" data-go="next">${last ? 'پایان درس' : 'ادامه'}</button>`}
        </div>`;
      const mode = step.lock ? 'lock' : step.check && !step.free ? 'target' : 'none';
      frame.point(step.ring || null, { label: step.check ? `گام ${fa(index + 1)}` : '', mode });
      guide.querySelector('[data-go="back"]')?.addEventListener('click', () => { index--; renderStep(); });
      guide.querySelector('[data-go="next"]')?.addEventListener('click', next);
      if (step.check) {
        checking = setInterval(() => {
          let ok = false;
          try { ok = !!step.check(frame); } catch { ok = false; }
          if (!ok) return;
          clearInterval(checking);
          frame.clear();
          const status = guide.querySelector('.status');
          status.className = 'status done'; status.textContent = step.done || 'انجام شد.';
          setTimeout(next, 1100);
        }, 150);
      }
    }
    function next() { if (index < lesson.steps.length - 1) { index++; renderStep(); } else complete(); }

    // End of the ride: the lesson ticket, punched, with what was practised on the real page.
    function complete() {
      clearInterval(checking); frame.clear();
      progress.finish(lesson.id);
      renderRoute(document.querySelector('.mini-route'), lessons, lesson.id);
      const practised = lesson.steps.filter(s => s.check);
      guide.innerHTML = `
        <section class="ticket" aria-labelledby="ticket-title">
          <div class="kicker">درس ${fa(lesson.station)} از ${fa(lessons.length)}</div>
          <h2 id="ticket-title">درس «${lesson.name}» تمام شد</h2>
          <p class="task">${practised.length ? 'این کارها را روی صفحه‌ی واقعی انجام دادید:' : 'این بخش‌های صفحه را شناختید:'}</p>
          <ul class="checks">${(practised.length ? practised : lesson.steps).map(s => `<li><span>${s.title}</span></li>`).join('')}</ul>
          <div class="stamp" role="status">تمام شد</div>
        </section>
        <p class="why">صفحه‌ی تمرین هنوز باز است. اگر بخواهید، آزادانه با آن کار کنید.</p>
        <div class="guide-foot">
          <button class="btn quiet" data-restart>دوباره از اول</button>
          ${nextLesson ? `<a class="btn primary" href="lesson.html?lesson=${nextLesson.id}">درس بعد: ${nextLesson.name}</a>`
            : '<a class="btn primary" href="./">بازگشت به فهرست درس‌ها</a>'}
        </div>`;
      guide.querySelector('[data-restart]').addEventListener('click', () => location.reload());
    }

    (async () => {
      guide.innerHTML = '<p class="why">صفحه‌ی تمرین در حال آماده شدن است…</p>';
      try {
        await frame.load(`/planner.html?tutorial=1&lesson=${encodeURIComponent(lesson.id)}`, lesson.focusCss);
        // Wait for the stories and for the simulated Jira session (Apply to Jira and batch creation need it).
        await until(() => frame.doc.querySelector('#content > *') && frame.read('data.stories.length') && frame.read('!!jiraInfo'));
        if (lesson.setup) await lesson.setup(frame, until, sleep);
        renderStep();
      } catch (error) {
        guide.innerHTML = `<p class="load-error">صفحه‌ی تمرین باز نشد. ${String(error?.message ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}</p>
          <div class="guide-foot"><button class="btn primary" data-restart>دوباره امتحان کنید</button></div>`;
        guide.querySelector('[data-restart]').addEventListener('click', () => location.reload());
      }
    })();
    return frame;
  }

  window.Tutorial = { run, progress, renderRoute, fa };
})();
