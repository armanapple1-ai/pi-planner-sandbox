/* Split-flap departure board. Each cell flips through the drum until it lands on its letter. */
const DRUM = ' ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.:-';
const HALF = 34;

function cell() {
  const el = document.createElement('span');
  el.className = 'flap';
  el.innerHTML = '<span class="flap-half flap-top"><span></span></span><span class="flap-half flap-bottom"><span></span></span>'
    + '<span class="flap-half flap-top flap-leaf"><span></span></span><span class="flap-half flap-bottom flap-leaf"><span></span></span>';
  const [top, bottom, leafTop, leafBottom] = el.children;
  return {el, top, bottom, leafTop, leafBottom, char: ' '};
}

function show(c, ch) {
  for (const half of [c.top, c.bottom, c.leafTop, c.leafBottom]) half.firstChild.textContent = ch;
  c.leafTop.style.transform = 'rotateX(-90deg)';
  c.leafBottom.style.transform = 'rotateX(0deg)';
  c.char = ch;
}

async function flip(c, next) {
  const prev = c.char;
  c.leafBottom.style.transform = 'rotateX(90deg)';
  c.top.firstChild.textContent = next;
  c.leafTop.firstChild.textContent = prev;
  c.leafBottom.firstChild.textContent = next;
  c.bottom.firstChild.textContent = prev;
  c.leafTop.style.transform = 'rotateX(0deg)';
  await c.leafTop.animate([{transform: 'rotateX(0deg)'}, {transform: 'rotateX(-90deg)'}], {duration: HALF, easing: 'ease-in'}).finished;
  c.leafTop.style.transform = 'rotateX(-90deg)';
  await c.leafBottom.animate([{transform: 'rotateX(90deg)'}, {transform: 'rotateX(0deg)'}], {duration: HALF, easing: 'ease-out'}).finished;
  c.leafBottom.style.transform = 'rotateX(0deg)';
  c.bottom.firstChild.textContent = next;
  c.char = next;
}

const wait = ms => new Promise(r => setTimeout(r, ms));

/* Rows are elements with data-flap (target text) and data-len (cell count). */
export function mountBoard(root, {reduced}) {
  const rows = new Map();
  for (const row of root.querySelectorAll('[data-flap]')) {
    const len = Number(row.dataset.len || row.dataset.flap.length);
    const cells = Array.from({length: len}, cell);
    row.replaceChildren(...cells.map(c => c.el));
    cells.forEach(c => show(c, ' '));
    rows.set(row, {cells, busy: Promise.resolve()});
  }
  function set(row, text, delay = 0) {
    const entry = rows.get(row);
    if (!entry) return;
    const target = [...text.toUpperCase().padEnd(entry.cells.length).slice(0, entry.cells.length)]
      .map(ch => DRUM.includes(ch) ? ch : ' ').join('');
    row.setAttribute('aria-label', text);
    if (reduced()) { entry.cells.forEach((c, i) => show(c, target[i])); return; }
    entry.busy = entry.busy.then(() => Promise.all(entry.cells.map(async (c, i) => {
      if (c.char === target[i]) return;
      await wait(delay + i * 45);
      const to = Math.max(0, DRUM.indexOf(target[i]));
      const steps = c.char === ' ' ? 4 + Math.floor(Math.random() * 7) : (to - DRUM.indexOf(c.char) + DRUM.length) % DRUM.length;
      const start = (to - Math.min(steps, DRUM.length - 1) + DRUM.length) % DRUM.length;
      if (c.char === ' ') await flip(c, DRUM[start] === ' ' ? DRUM[(start + 1) % DRUM.length] : DRUM[start]);
      while (c.char !== target[i]) await flip(c, DRUM[(DRUM.indexOf(c.char) + 1) % DRUM.length]);
    })));
    return entry.busy;
  }
  return {
    start() {
      [...rows.keys()].forEach((row, i) => set(row, row.dataset.flap, 250 + i * 320));
    },
    set,
  };
}
