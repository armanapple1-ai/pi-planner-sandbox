/* Canvas-drawn textures: decals, station signs, glows. Text stays crisp and needs no font files. */
import * as THREE from 'three';

export const FONT = '"Segoe UI Variable Display","Segoe UI",Inter,system-ui,-apple-system,sans-serif';
export const NAVY = '#0b1a2e';
export const BLUE = '#1f6fff';

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d')];
}

export function toTexture(c, {color = true, anisotropy = 8} = {}) {
  const t = new THREE.CanvasTexture(c);
  if (color) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = anisotropy;
  return t;
}

function spaced(g, px) { if ('letterSpacing' in g) g.letterSpacing = `${px}px`; }

/* Fit a font size so text stays within maxWidth. */
function fit(g, text, weight, size, maxWidth, spacing = 0) {
  let s = size;
  do { g.font = `${weight} ${s}px ${FONT}`; spaced(g, spacing * s / size); s -= 4; }
  while (g.measureText(text).width > maxWidth && s > 20);
}

export function glowTexture() {
  const [c, g] = makeCanvas(128, 128);
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.16, 'rgba(255,255,255,.6)');
  grd.addColorStop(0.45, 'rgba(255,255,255,.14)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
  return toTexture(c);
}

/* Soft rectangle mask (white = shadow) for contact shadows under each car. */
export function shadowTexture() {
  const [c, g] = makeCanvas(512, 128);
  g.fillStyle = '#000'; g.fillRect(0, 0, 512, 128);
  g.shadowColor = '#fff'; g.shadowBlur = 34; g.shadowOffsetX = 2000;
  g.fillStyle = '#fff'; g.fillRect(-2000 + 40, 30, 432, 68);
  return toTexture(c, {color: false});
}

function heart(g, x, y, s) {
  g.beginPath();
  g.moveTo(x + s / 2, y + s * 0.95);
  g.bezierCurveTo(x + s * 0.08, y + s * 0.64, x - s * 0.04, y + s * 0.3, x + s * 0.2, y + s * 0.1);
  g.bezierCurveTo(x + s * 0.34, y - s * 0.01, x + s * 0.47, y + s * 0.06, x + s / 2, y + s * 0.2);
  g.bezierCurveTo(x + s * 0.53, y + s * 0.06, x + s * 0.66, y - s * 0.01, x + s * 0.8, y + s * 0.1);
  g.bezierCurveTo(x + s * 1.04, y + s * 0.3, x + s * 0.92, y + s * 0.64, x + s / 2, y + s * 0.95);
  g.fill();
}

/* Side livery lettering: "01 | FRAMEWORK" with the office line underneath; `love` adds a heart. */
export function decalTexture({num, word, sub, love}) {
  const [c, g] = makeCanvas(1600, 256);
  g.textBaseline = 'alphabetic';
  let x = 8;
  if (num) {
    g.font = `300 214px ${FONT}`; spaced(g, -6);
    g.fillStyle = BLUE; g.fillText(num, x, 210);
    x += g.measureText(num).width + 44;
    g.fillStyle = '#9fb0c4'; g.fillRect(x, 34, 5, 188);
    x += 46;
  } else {
    g.fillStyle = BLUE; g.fillRect(x, 60, 26, 26);
    x += 60;
  }
  const heartW = love ? 150 : 0;
  fit(g, word, 800, 168, 1600 - x - 10 - heartW, -4);
  g.fillStyle = NAVY; g.fillText(word, x - 6, 168);
  if (love) {
    const size = parseFloat(g.font.split(' ')[1]) * 0.78;
    g.fillStyle = '#ff3b5c';
    heart(g, x + g.measureText(word).width + 26, 168 - size * 0.92, size);
  }
  g.font = `600 34px ${FONT}`; spaced(g, 10);
  g.fillStyle = '#51647c'; g.fillText(sub, x, 226);
  return toTexture(c);
}

/* Hanging platform sign, self-lit. */
export function signTexture(num, word) {
  const [c, g] = makeCanvas(2048, 256);
  g.fillStyle = '#0a1830'; g.fillRect(0, 0, 2048, 256);
  g.fillStyle = BLUE; g.fillRect(0, 0, 256, 256);
  g.fillStyle = '#ffffff'; g.textBaseline = 'middle';
  g.font = `700 140px ${FONT}`; spaced(g, -4);
  g.textAlign = 'center'; g.fillText(num, 128, 136);
  g.textAlign = 'left';
  fit(g, word, 700, 132, 1380, 2);
  g.fillText(word, 320, 136);
  g.font = `600 40px ${FONT}`; spaced(g, 14);
  g.fillStyle = '#8fb3dd'; g.textAlign = 'right'; g.fillText('PLATFORM', 2000, 134);
  g.fillStyle = '#2b4a74'; g.fillRect(0, 248, 2048, 8);
  return toTexture(c);
}

/* Blueprint ground: faint lines every cell, brighter every fifth. */
export function gridTexture() {
  const [c, g] = makeCanvas(512, 512);
  g.fillStyle = '#6f7f95'; g.fillRect(0, 0, 512, 512);
  g.fillStyle = '#8fa6c4';
  for (let i = 0; i < 5; i++) { g.fillRect(i * 102.4, 0, 2, 512); g.fillRect(0, i * 102.4, 512, 2); }
  g.fillStyle = '#b8d2f2'; g.fillRect(0, 0, 3, 512); g.fillRect(0, 0, 512, 3);
  const t = toTexture(c, {anisotropy: 16});
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
