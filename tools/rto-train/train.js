/* Upgraded PI Planner Release Train (v2 prototype — polished).
   Designed as a drop-in industrial-design upgrade for app/web/rto-train.js:
   - Pure convex sculpted aerodynamic bullet nose (no flat end-cap, no spoon dip) with dark lower valance
   - Seamless 3D flush dark obsidian cockpit canopy & panoramic coach window ribbons with warm cabin depth
   - Precision recessed LED cheek DRL blades & micro-projectors + continuous beltline light signature
   - Contoured pleated articulated gangways, grounded skirts, precision bogies, roof HVAC spine & pantograph
   - Three curated PBR finishes (pearl, titanium, obsidian) swappable live without rebuilding geometry. */
import * as THREE from 'three';
import {LAYER, RAIL_TOP, HALF_GAUGE} from './track.js';
import {makeCanvas, toTexture, glowTexture, shadowTexture, FONT} from './labels.js';

export const FINISHES = {
  pearl: {
    id: 'pearl',
    name: 'Pearl-White Flagship',
    short: 'Pearl Flagship',
    tagline: 'Ceramic pearl-white lacquer, obsidian glass, vibrant cobalt light-blade.',
    bodyHex: '#eef2f7',
    roofHex: '#cfd8e4',
    skirtHex: '#101622',
    trimHex: '#141c2c',
    metalHex: '#8d9cb0',
    accentHex: '#256eff',
    accentGlow: '#4d94ff',
    accentLineHex: '#a4c8ff',
    metalness: 0.14,
    roughness: 0.24,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
    envIntensity: 1.15,
    brushed: false,
    darkDecal: true,
    bladeIntensity: 1.85,
  },
  titanium: {
    id: 'titanium',
    name: 'Brushed Titanium Express',
    short: 'Brushed Titanium',
    tagline: 'Aerospace satin brushed titanium, deep obsidian visor, crisp ice-blue signature.',
    bodyHex: '#b8c3d0',
    roofHex: '#202836',
    skirtHex: '#0e131c',
    trimHex: '#141b28',
    metalHex: '#9ba9bc',
    accentHex: '#4694ff',
    accentGlow: '#78bcff',
    accentLineHex: '#cee4ff',
    metalness: 0.80,
    roughness: 0.28,
    clearcoat: 0.42,
    clearcoatRoughness: 0.14,
    envIntensity: 1.45,
    brushed: true,
    darkDecal: true,
    bladeIntensity: 2.0,
  },
  obsidian: {
    id: 'obsidian',
    name: 'Midnight Obsidian Stealth',
    short: 'Midnight Obsidian',
    tagline: 'Satin carbon-obsidian lacquer, mirror-dark glazing, luminous indigo blades.',
    bodyHex: '#0f141f',
    roofHex: '#090d16',
    skirtHex: '#070a12',
    trimHex: '#0c111c',
    metalHex: '#56647a',
    accentHex: '#4e82ff',
    accentGlow: '#7aa8ff',
    accentLineHex: '#c6dcff',
    metalness: 0.38,
    roughness: 0.27,
    clearcoat: 0.85,
    clearcoatRoughness: 0.07,
    envIntensity: 1.10,
    brushed: false,
    darkDecal: false,
    bladeIntensity: 2.4,
  },
};

const W = 3.22;
const HW = W / 2;       // 1.61 m (clears station platform at 1.78 m cleanly)
const YB = 0.96;        // Planted aerodynamic lower skirt (0.40 m above railhead)
const YT = 4.56;        // Sleek modern high-speed roof crown
const COACH_L = 24.0;
const POWER_L = 27.2;
const NOSE_L = 11.2;
const GAP = 0.72;
const BOGIE_IN = 4.0;
const WHEEL_R = 0.45;

export const trainLengthV2 = coaches => POWER_L * 2 + COACH_L * coaches + GAP * (coaches + 1);

const clamp01 = v => Math.min(1, Math.max(0, v));
const ss = (e0, e1, v) => {
  const t = clamp01((v - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const lerp = (a, b, t) => a + (b - a) * t;
const hdr = (hex, k) => new THREE.Color(hex).multiplyScalar(k);

/* ---------- Cross-Section Profile (aerospace tumblehome + crisp beltline shoulder) ---------- */
function buildProfile() {
  const right = [];
  const push = (z, y) => {
    const prev = right[right.length - 1];
    if (!prev || Math.hypot(z - prev[0], y - prev[1]) > 1e-4) right.push([z, y]);
  };
  const cubic = (p0, p1, p2, p3, n) => {
    for (let i = 0; i <= n; i++) {
      const t = i / n, u = 1 - t;
      const z = u*u*u*p0[0] + 3*u*u*t*p1[0] + 3*u*t*t*p2[0] + t*t*t*p3[0];
      const y = u*u*u*p0[1] + 3*u*u*t*p1[1] + 3*u*t*t*p2[1] + t*t*t*p3[1];
      push(z, y);
    }
  };

  push(0, YB);
  push(0.95, YB);
  cubic([0.95, YB], [1.34, YB + 0.01], [1.56, YB + 0.16], [1.60, 1.44], 7);
  cubic([1.60, 1.44], [1.615, 1.72], [1.618, 2.02], [1.61, 2.18], 5);
  cubic([1.61, 2.18], [1.59, 2.34], [1.565, 2.55], [1.555, 2.75], 4);
  cubic([1.555, 2.75], [1.535, 3.12], [1.51, 3.45], [1.47, 3.74], 6);
  cubic([1.47, 3.74], [1.40, 4.14], [1.14, 4.44], [0.68, 4.535], 9);
  cubic([0.68, 4.535], [0.42, 4.558], [0.18, YT], [0, YT], 5);

  const pts = [...right];
  for (let i = right.length - 2; i >= 0; i--) pts.push([-right[i][0], right[i][1]]);

  const len = [0];
  for (let i = 1; i < pts.length; i++) {
    len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const total = len[len.length - 1];
  const v = len.map(l => l / total);

  const vRight = y => {
    if (y <= YB) return 0;
    for (let i = 0; i < right.length - 1; i++) {
      const [, y0] = right[i], [, y1] = right[i + 1];
      if (y >= y0 && y <= y1 && y1 > y0) return v[i] + (v[i + 1] - v[i]) * (y - y0) / (y1 - y0);
    }
    return 0.5;
  };
  const zAtY = y => {
    if (y <= YB) return 0;
    for (let i = 0; i < right.length - 1; i++) {
      const [z0, y0] = right[i], [z1, y1] = right[i + 1];
      if (y >= y0 && y <= y1 && y1 > y0) return lerp(z0, z1, (y - y0) / (y1 - y0));
    }
    return 0;
  };
  return {pts, right, v, vRight, zAtY};
}

const PROFILE = buildProfile();

/* ---------- Pure Convex Sculpted Bullet Nose (Zero Flat Cap, Zero Spoon Dip!) ---------- */
// Evaluates a smooth continuous aerospace bullet profile from full body (t=0) to rounded prow apex (t=1).
const NOSE_TIP_EXTRA = 0.36;

function evalNosePoint(t, z0, y0, x0) {
  const h = clamp01((y0 - YB) / (YT - YB));  // 0 at belly, 1 at roof crown
  const s = z0 / HW;                         // -1..+1 lateral normalized
  const absS = Math.abs(s);

  // Ellipsoidal prow closure over final 12% of nose length
  const tipArc = ss(0.86, 1.0, t);
  const x = x0 + t * NOSE_L + Math.sin(tipArc * Math.PI * 0.5) * NOSE_TIP_EXTRA;

  // Monotonically convex planform width taper (athletic shoulders -> sleek bullet prow)
  const planform = 1 - 0.54 * Math.pow(t, 1.75);
  const domeClose = Math.sqrt(Math.max(0.0004, 1 - tipArc * tipArc * 0.996));
  const upperNarrow = 1 - 0.14 * Math.pow(t, 1.15) * Math.pow(h, 1.3);
  const sw = planform * upperNarrow * domeClose;

  // Monotonically convex roofline -> raked cockpit -> fast sloping hood -> rounded nose apex (y = 1.34)
  // Using a smooth power curve + gentle windshield rake guarantees ZERO concave ski-tip dip!
  const apexY = 1.34;
  const roofCurve = Math.pow(1 - Math.pow(t, 1.48), 0.78);
  const browDrop = -0.22 * ss(0.06, 0.42, t) * (1 - ss(0.65, 0.96, t));
  const yTop = apexY + (YT - apexY) * roofCurve + browDrop;

  // Lower chin stays planted at YB=0.96, lifting smoothly into the prow apex at the very front
  const yBot = YB + 0.08 * Math.pow(t, 2.6) + (apexY - YB - 0.08) * (1 - Math.sqrt(Math.max(0, 1 - tipArc * tipArc)));

  // Subtle sculpted hood ridge along the front spine (clean automotive tautness)
  const hoodZone = ss(0.32, 0.52, t) * (1 - ss(0.84, 0.98, t));
  const keel = 0.065 * hoodZone * Math.exp(-4.2 * absS * absS) * Math.pow(h, 1.6);

  // Subtle forward-swept nose prow curve so the nose reads dynamic from 3/4 angles
  const prowSweep = 0.22 * ss(0.35, 0.92, t) * (1 - absS * absS) * domeClose;

  const y = lerp(yBot, yTop, h) + keel;
  const z = z0 * sw;
  return [x + prowSweep, y, z];
}

function evalNoseNormal(t, idx, x0) {
  const pts = PROFILE.pts, M = pts.length;
  const dt = 0.003;
  const t0 = Math.max(0, t - dt), t1 = Math.min(0.999, t + dt);
  const pA = evalNosePoint(t0, pts[idx][0], pts[idx][1], x0);
  const pB = evalNosePoint(t1, pts[idx][0], pts[idx][1], x0);
  const i0 = Math.max(0, idx - 1), i1 = Math.min(M - 1, idx + 1);
  const pC = evalNosePoint(t, pts[i0][0], pts[i0][1], x0);
  const pD = evalNosePoint(t, pts[i1][0], pts[i1][1], x0);
  const tx = pB[0] - pA[0], ty = pB[1] - pA[1], tz = pB[2] - pA[2];
  const vx = pD[0] - pC[0], vy = pD[1] - pC[1], vz = pD[2] - pC[2];
  let nx = ty * vz - tz * vy;
  let ny = tz * vx - tx * vz;
  let nz = tx * vy - ty * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/* ---------- Loft Builders ---------- */
function buildBodyGeometry(isPower) {
  const L = isPower ? POWER_L : COACH_L;
  const {pts, v} = PROFILE, M = pts.length;
  const x0 = L / 2 - NOSE_L;

  const rings = [];
  const pushFlat = (x, sw = 1, sh = 1, dy = 0) => {
    const u = clamp01((x + L / 2) / L);
    const coords = pts.map(([z, y]) => [x, YB + dy + (y - YB) * sh, z * sw]);
    rings.push({u, coords});
  };

  pushFlat(-L / 2, 0.955, 0.975, 0.04);
  pushFlat(-L / 2 + 0.14, 0.99, 0.995, 0.01);
  pushFlat(-L / 2 + 0.36, 1, 1, 0);

  if (!isPower) {
    pushFlat(0, 1, 1, 0);
    pushFlat(L / 2 - 0.36, 1, 1, 0);
    pushFlat(L / 2 - 0.14, 0.99, 0.995, 0.01);
    pushFlat(L / 2, 0.955, 0.975, 0.04);
  } else {
    pushFlat(x0, 1, 1, 0);
    const steps = [];
    for (let i = 1; i <= 36; i++) steps.push(i / 36 * 0.86);
    for (let i = 1; i <= 14; i++) {
      const k = i / 14;
      steps.push(0.86 + 0.14 * Math.sin(k * Math.PI * 0.5));
    }
    for (const t of steps) {
      const u = Math.min(0.999, (x0 + t * NOSE_L + L / 2) / L);
      const coords = pts.map(([z, y]) => evalNosePoint(t, z, y, x0));
      rings.push({u, coords});
    }
  }

  const pos = [], uv = [], idx = [];
  for (const ring of rings) {
    for (let j = 0; j < M; j++) {
      const [x, y, z] = ring.coords[j];
      pos.push(x, y, z);
      uv.push(ring.u, v[j]);
    }
  }
  for (let i = 0; i < rings.length - 1; i++) {
    for (let j = 0; j < M - 1; j++) {
      const a = i * M + j, b = a + 1, c = a + M, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }

  const capRing = (ring, forward) => {
    const base = pos.length / 3;
    let cx = 0, cy = 0;
    for (const [x, y] of ring.coords) { cx += x; cy += y; }
    cx /= M; cy /= M;
    pos.push(cx, cy, 0); uv.push(forward ? 0.998 : 0.002, 0.5);
    for (const [x, y, z] of ring.coords) { pos.push(x, y, z); uv.push(forward ? 0.998 : 0.002, 0.5); }
    for (let j = 1; j < M; j++) idx.push(...(forward ? [base, base + j + 1, base + j] : [base, base + j, base + j + 1]));
  };
  capRing(rings[0], false);
  if (!isPower) {
    capRing(rings[rings.length - 1], true);
  } else {
    const last = rings[rings.length - 1];
    const base = pos.length / 3;
    pos.push(x0 + NOSE_L + NOSE_TIP_EXTRA + 0.015, 1.34, 0);
    uv.push(0.999, 0.5);
    for (const [x, y, z] of last.coords) { pos.push(x, y, z); uv.push(0.999, 0.5); }
    for (let j = 1; j < M; j++) idx.push(base, base + j + 1, base + j);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/* ---------- Parametric Surface Patch on Nose ---------- */
function buildNosePatch({tMinFn, tMaxFn, idxStart, idxEnd, tSteps = 22, lift = 0.014, x0}) {
  const pts = PROFILE.pts;
  const cols = idxEnd - idxStart + 1;
  const pos = [], uv = [], idx = [];
  for (let i = 0; i <= tSteps; i++) {
    const u = i / tSteps;
    for (let j = 0; j < cols; j++) {
      const pIdx = idxStart + j;
      const vFrac = j / Math.max(1, cols - 1);
      const t = lerp(tMinFn(vFrac), tMaxFn(vFrac), u);
      const [x, y, z] = evalNosePoint(t, pts[pIdx][0], pts[pIdx][1], x0);
      const [nx, ny, nz] = evalNoseNormal(t, pIdx, x0);
      pos.push(x + nx * lift, y + ny * lift, z + nz * lift);
      uv.push(u, vFrac);
    }
  }
  for (let i = 0; i < tSteps; i++) {
    for (let j = 0; j < cols - 1; j++) {
      const a = i * cols + j, b = a + 1, c = a + cols, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/* ---------- Tucked Sculpted Front Lower Air-Dam / Snowplow Valance ---------- */
function buildFrontValance(x0) {
  const pos = [], idx = [];
  const tSteps = 16;
  const lowerIdx = [0, 1, 2, 3, 4, 5];
  const M = PROFILE.pts.length;
  const ringIdx = [];
  for (let k = lowerIdx.length - 1; k >= 1; k--) ringIdx.push(M - 1 - lowerIdx[k]);
  for (let k = 0; k < lowerIdx.length; k++) ringIdx.push(lowerIdx[k]);
  const cols = ringIdx.length;

  for (let i = 0; i <= tSteps; i++) {
    const u = i / tSteps;
    const t = lerp(0.58, 0.92, u);
    const drop = 0.22 * Math.sin(u * Math.PI);
    for (let j = 0; j < cols; j++) {
      const p = PROFILE.pts[ringIdx[j]];
      const [x, y, z] = evalNosePoint(t, p[0], p[1], x0);
      const centerWeight = 1 - Math.min(1, Math.abs(p[0]) / 1.35);
      pos.push(x, Math.max(RAIL_TOP + 0.14, y - drop * (0.35 + 0.65 * centerWeight)), z * 0.88);
    }
  }
  for (let i = 0; i < tSteps; i++) {
    for (let j = 0; j < cols - 1; j++) {
      const a = i * cols + j, b = a + 1, c = a + cols, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/* ---------- Contoured Pleated Articulated Gangway ---------- */
function buildGangwayGeometry() {
  const {pts} = PROFILE, M = pts.length;
  const pleats = 5;
  const halfLen = (GAP + 0.42) / 2;
  const rings = [];
  const steps = pleats * 2;
  for (let i = 0; i <= steps; i++) {
    const x = lerp(-halfLen, halfLen, i / steps);
    const isValley = i % 2 === 1;
    const sw = isValley ? 0.905 : 0.945;
    const sh = isValley ? 0.935 : 0.962;
    const dy = isValley ? 0.14 : 0.10;
    rings.push(pts.map(([z, y]) => [x, YB + dy + (y - YB) * sh, z * sw]));
  }
  const pos = [], idx = [];
  for (const r of rings) for (const [x, y, z] of r) pos.push(x, y, z);
  for (let i = 0; i < rings.length - 1; i++) {
    for (let j = 0; j < M - 1; j++) {
      const a = i * M + j, b = a + 1, c = a + M, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/* ---------- Sleek Tapered Roof Fairing / HVAC Spine ---------- */
function buildRoofFairing(length) {
  const half = length / 2;
  const profile = [
    [-0.86, 4.46], [-0.74, 4.64], [-0.46, 4.70],
    [0.46, 4.70], [0.74, 4.64], [0.86, 4.46],
  ];
  const M = profile.length;
  const stations = [
    {x: -half, sy: 0.15, sz: 0.55},
    {x: -half + 0.9, sy: 1, sz: 1},
    {x: half - 0.9, sy: 1, sz: 1},
    {x: half, sy: 0.15, sz: 0.55},
  ];
  const pos = [], idx = [];
  for (const st of stations) {
    for (const [z, y] of profile) pos.push(st.x, 4.46 + (y - 4.46) * st.sy, z * st.sz);
  }
  for (let i = 0; i < stations.length - 1; i++) {
    for (let j = 0; j < M - 1; j++) {
      const a = i * M + j, b = a + 1, c = a + M, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/* ---------- Flush 3D Curved Side Strip Geometry (follows exact convex wall profile — zero clipping!) ---------- */
function buildSideStripGeometry(x0, x1, y0, y1, side, lift = 0.012, flipLeftU = true, ySteps = 8) {
  const pos = [], uv = [], idx = [];
  const uLeft = (side > 0 || !flipLeftU) ? 0 : 1;
  const uRight = 1 - uLeft;
  for (let i = 0; i <= ySteps; i++) {
    const v = i / ySteps;
    const y = lerp(y0, y1, v);
    const sz = side * (PROFILE.zAtY(y) + lift);
    pos.push(x0, y, sz, x1, y, sz);
    uv.push(uLeft, v, uRight, v);
  }
  for (let i = 0; i < ySteps; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    if (side > 0) idx.push(a, b, d, a, d, c);
    else idx.push(a, d, b, a, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/* ---------- Procedural PBR Maps (Albedo, Roughness, Bump, Emissive) ---------- */
function seeded(seed) {
  return () => {
    seed |= 0; seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function painter(g, L, w, h) {
  const {vRight} = PROFILE;
  const X = x => (x + L / 2) / L * w;
  const Y = v => (1 - v) * h;
  return {
    X, Y,
    band(x0, x1, y0, y1, style) {
      g.fillStyle = style;
      const a = vRight(y0), b = vRight(y1);
      g.fillRect(X(x0), Y(b), X(x1) - X(x0), Y(a) - Y(b));
      g.fillRect(X(x0), Y(1 - a), X(x1) - X(x0), Y(1 - b) - Y(1 - a));
    },
    roof(x0, x1, y, style) {
      g.fillStyle = style;
      const a = vRight(y);
      g.fillRect(X(x0), Y(1 - a), X(x1) - X(x0), Y(a) - Y(1 - a));
    },
    lineX(x, y0, y1, px, style) {
      g.fillStyle = style;
      const a = vRight(y0), b = vRight(y1);
      const cx = X(x);
      g.fillRect(cx - px / 2, Y(b), px, Y(a) - Y(b));
      g.fillRect(cx - px / 2, Y(1 - a), px, Y(1 - b) - Y(1 - a));
    },
    poly(points, style) {
      g.fillStyle = style;
      g.beginPath();
      points.forEach(([x, v], i) => (i ? g.lineTo : g.moveTo).call(g, X(x), Y(v)));
      g.closePath();
      g.fill();
    },
  };
}

function addBrushedGrain(g, w, h, strength = 10) {
  const rand = seeded(1337);
  g.save();
  for (let y = 0; y < h; y += 2) {
    const v = Math.round((rand() - 0.5) * strength);
    g.fillStyle = v > 0 ? `rgba(255,255,255,${v / 255})` : `rgba(0,0,0,${-v / 255})`;
    g.fillRect(0, y, w, 1.5);
  }
  g.restore();
}

function buildSurfaceMaps(L, isPower, finish, seeds) {
  const TEX = 2048, H = 1024;
  const [cAlb, gAlb] = makeCanvas(TEX, H);
  const [cRough, gRough] = makeCanvas(TEX, H);
  const [cBump, gBump] = makeCanvas(TEX, H);

  gAlb.fillStyle = finish.bodyHex;
  gAlb.fillRect(0, 0, TEX, H);
  const baseR = Math.round(finish.roughness * 255);
  gRough.fillStyle = `rgb(${baseR},${baseR},${baseR})`;
  gRough.fillRect(0, 0, TEX, H);
  gBump.fillStyle = '#808080';
  gBump.fillRect(0, 0, TEX, H);

  if (finish.brushed) {
    addBrushedGrain(gAlb, TEX, H, 12);
    addBrushedGrain(gRough, TEX, H, 26);
    addBrushedGrain(gBump, TEX, H, 14);
  }

  const pAlb = painter(gAlb, L, TEX, H);
  const pRough = painter(gRough, L, TEX, H);
  const pBump = painter(gBump, L, TEX, H);

  // Lower aerodynamic dark skirt (y: YB..1.52) with satin matte finish
  pAlb.band(-L / 2, L / 2, YB, 1.52, finish.skirtHex);
  pRough.band(-L / 2, L / 2, YB, 1.52, '#a8a8a8');

  // Crisp subtle skirt parting seam + beltline crease in bump map
  pBump.band(-L / 2, L / 2, 1.51, 1.535, '#424242');
  pBump.band(-L / 2, L / 2, 2.165, 2.19, '#555555');

  // Subtle satin roof crown band
  pAlb.roof(-L / 2, L / 2, 4.30, finish.roofHex);
  pRough.roof(-L / 2, L / 2, 4.30, '#5a5a5a');
  pBump.band(-L / 2, L / 2, 4.28, 4.31, '#585858');

  // Refined beltline accent stripe (clean thin groove under the 3D light blade)
  pAlb.band(-L / 2, L / 2, 2.13, 2.20, finish.accentHex);
  pAlb.band(-L / 2, L / 2, 2.20, 2.225, finish.accentLineHex);

  if (isPower) {
    const x0 = L / 2 - NOSE_L;
    // Deep matte obsidian cavity strictly inside the 3D glass canopy footprint (zero peeking notch!)
    const vr = PROFILE.vRight(2.90);
    const cavity = [
      [x0 + 0.9, vr], [x0 + 4.4, vr], [x0 + 5.1, 0.5],
      [x0 + 4.4, 1 - vr], [x0 + 0.9, 1 - vr], [x0 + 0.5, 0.5],
    ];
    pAlb.poly(cavity, '#03060c');
    pRough.poly(cavity, '#202020');

    // Clean sleek dark glass-band accent flowing smoothly aft of the cockpit cab
    pAlb.band(-L / 2 + 0.9, x0 + 1.0, 2.94, 3.46, '#070c16');
    pRough.band(-L / 2 + 0.9, x0 + 1.0, 2.94, 3.46, '#181818');

    // Subtle hairline service/coupler seams (bump only — ultra-clean!)
    pBump.lineX(x0 + 0.05, 1.55, 4.25, 2.5, '#484848');
    pBump.lineX(x0 + 8.0, 1.25, 2.55, 2.5, '#404040');
    pBump.lineX(-L / 2 + 1.1, 1.55, 3.92, 2.5, '#4a4a4a');
    pBump.lineX(-L / 2 + 2.2, 1.55, 3.92, 2.5, '#4a4a4a');
    pAlb.lineX(-L / 2 + 1.1, 1.55, 3.92, 1.4, 'rgba(10,16,28,0.24)');
    pAlb.lineX(-L / 2 + 2.2, 1.55, 3.92, 1.4, 'rgba(10,16,28,0.24)');

    const [ce, ge] = makeCanvas(1024, 512);
    ge.fillStyle = '#000'; ge.fillRect(0, 0, 1024, 512);
    const pe = painter(ge, L, 1024, 512);
    pe.band(-L / 2, x0 + 7.2, 2.135, 2.195, finish.accentGlow);
    const emi = toTexture(ce);
    return {
      map: toTexture(cAlb),
      roughnessMap: toTexture(cRough, {color: false}),
      bumpMap: toTexture(cBump, {color: false}),
      head: emi,
      tail: emi,
    };
  } else {
    const xWin0 = -L / 2 + 10.6;
    const xWin1 = L / 2 - 2.6;
    pAlb.band(xWin0 - 0.15, xWin1 + 0.15, 2.54, 3.54, '#05080f');
    pRough.band(xWin0 - 0.15, xWin1 + 0.15, 2.54, 3.54, '#141414');

    for (const dx of [-L / 2 + 0.95, L / 2 - 2.15]) {
      pBump.lineX(dx, 1.54, 3.95, 3, '#383838');
      pBump.lineX(dx + 1.15, 1.54, 3.95, 3, '#383838');
      pBump.band(dx, dx + 1.15, 3.93, 3.96, '#383838');
      pAlb.lineX(dx, 1.54, 3.95, 1.6, 'rgba(12,18,30,0.28)');
      pAlb.lineX(dx + 1.15, 1.54, 3.95, 1.6, 'rgba(12,18,30,0.28)');
      pAlb.band(dx + 0.28, dx + 0.87, 2.56, 3.50, '#060a14');
      pRough.band(dx + 0.28, dx + 0.87, 2.56, 3.50, '#121212');
    }

    for (const sx of [-L / 2 + 2.6, -L / 2 + 10.2]) {
      pBump.lineX(sx, 1.55, 4.25, 2, '#545454');
    }

    // Hull emissive keeps only the crisp beltline accent spill; the high-res animated cabin interior plane handles the windows!
    const lights = seeds.map(() => {
      const [ce, ge] = makeCanvas(512, 256);
      ge.fillStyle = '#000'; ge.fillRect(0, 0, 512, 256);
      const pe = painter(ge, L, 512, 256);
      pe.band(-L / 2, L / 2, 2.135, 2.195, finish.accentGlow);
      return toTexture(ce);
    });

    return {
      map: toTexture(cAlb),
      roughnessMap: toTexture(cRough, {color: false}),
      bumpMap: toTexture(cBump, {color: false}),
      lights,
    };
  }
}

/* ---------- Contrast-Aware Side Livery Typography ---------- */
function heart(g, x, y, s) {
  g.beginPath();
  g.moveTo(x + s / 2, y + s * 0.95);
  g.bezierCurveTo(x + s * 0.08, y + s * 0.64, x - s * 0.04, y + s * 0.3, x + s * 0.2, y + s * 0.1);
  g.bezierCurveTo(x + s * 0.34, y - s * 0.01, x + s * 0.47, y + s * 0.06, x + s / 2, y + s * 0.2);
  g.bezierCurveTo(x + s * 0.53, y + s * 0.06, x + s * 0.66, y - s * 0.01, x + s * 0.8, y + s * 0.1);
  g.bezierCurveTo(x + s * 1.04, y + s * 0.3, x + s * 0.92, y + s * 0.64, x + s * 0.5, y + s * 0.95);
  g.fill();
}

function makeDecal({num, word, sub, love}, darkText) {
  const [c, g] = makeCanvas(1600, 256);
  const spaced = px => { if ('letterSpacing' in g) g.letterSpacing = `${px}px`; };
  const fit = (text, weight, size, maxW, sp = 0) => {
    let s = size;
    do { g.font = `${weight} ${s}px ${FONT}`; spaced(sp * s / size); s -= 4; }
    while (g.measureText(text).width > maxW && s > 20);
  };
  g.textBaseline = 'alphabetic';
  const accent = darkText ? '#1f6fff' : '#7ea8ff';
  const mainInk = darkText ? '#0b182c' : '#eef4ff';
  const subInk = darkText ? '#4b5f78' : '#96a9c8';
  const ruleInk = darkText ? '#8fa3bc' : '#3d5170';

  let x = 8;
  if (num) {
    g.font = `300 208px ${FONT}`; spaced(-6);
    g.fillStyle = accent; g.fillText(num, x, 208);
    x += g.measureText(num).width + 42;
    g.fillStyle = ruleInk; g.fillRect(x, 38, 4, 182);
    x += 44;
  } else {
    g.fillStyle = accent;
    g.save();
    g.translate(x + 22, 118);
    g.rotate(Math.PI / 4);
    g.fillRect(-18, -18, 36, 36);
    g.restore();
    x += 72;
  }
  const heartW = love ? 140 : 0;
  fit(word, 800, 162, 1600 - x - 12 - heartW, -3);
  g.fillStyle = mainInk; g.fillText(word, x - 4, 166);
  if (love) {
    const size = parseFloat(g.font.split(' ')[1]) * 0.74;
    g.fillStyle = '#ff3b5c';
    heart(g, x + g.measureText(word).width + 26, 166 - size * 0.90, size);
  }
  g.font = `600 32px ${FONT}`; spaced(11);
  g.fillStyle = subInk; g.fillText(sub, x, 224);
  return toTexture(c);
}

/* ---------- Precision Multi-Part Bogie ---------- */
function buildBogieGroup(mats) {
  const g = new THREE.Group();
  const bolster = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.30, 1.92), mats.bogieDark);
  bolster.position.set(0, 0.92, 0);
  g.add(bolster);
  for (const side of [-1, 1]) {
    const frame = new THREE.Mesh(new THREE.BoxGeometry(3.15, 0.24, 0.18), mats.bogieDark);
    frame.position.set(0, 0.88, side * 0.94);
    g.add(frame);
    const spring = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.21, 0.28, 16), mats.bogieMetal);
    spring.position.set(0, 1.04, side * 0.94);
    g.add(spring);
    for (const ax of [-1.22, 1.22]) {
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.26, 0.22), mats.bogieMetal);
      box.position.set(ax, RAIL_TOP + WHEEL_R, side * 0.96);
      g.add(box);
    }
  }
  const webGeo = new THREE.CylinderGeometry(WHEEL_R - 0.05, WHEEL_R - 0.05, 0.13, 24).rotateX(Math.PI / 2);
  const rimGeo = new THREE.CylinderGeometry(WHEEL_R, WHEEL_R, 0.10, 24, 1, true).rotateX(Math.PI / 2);
  const axleGeo = new THREE.CylinderGeometry(0.08, 0.08, HALF_GAUGE * 2, 12).rotateX(Math.PI / 2);
  for (const ax of [-1.22, 1.22]) {
    const axle = new THREE.Mesh(axleGeo, mats.bogieDark);
    axle.position.set(ax, RAIL_TOP + WHEEL_R, 0);
    g.add(axle);
    for (const wz of [-HALF_GAUGE, HALF_GAUGE]) {
      const web = new THREE.Mesh(webGeo, mats.bogieDark);
      web.position.set(ax, RAIL_TOP + WHEEL_R, wz);
      g.add(web);
      const rim = new THREE.Mesh(rimGeo, mats.machinedSteel);
      rim.position.set(ax, RAIL_TOP + WHEEL_R, wz);
      g.add(rim);
    }
  }
  return g;
}

/* ---------- Precision High-Speed Single-Arm Pantograph ---------- */
function strut(a, b, r, mat) {
  const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b);
  const len = va.distanceTo(vb);
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 10), mat);
  mesh.position.copy(va).add(vb).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), vb.clone().sub(va).normalize());
  return mesh;
}

function buildPantograph(px, mats) {
  const g = new THREE.Group();
  const baseY = 4.68;
  const shroud = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.18, 1.56), mats.trim);
  shroud.position.set(px, baseY - 0.06, 0);
  g.add(shroud);
  const insGeo = new THREE.CylinderGeometry(0.065, 0.085, 0.16, 12);
  for (const [ix, iz] of [[-0.65, -0.45], [-0.65, 0.45], [0.65, 0]]) {
    const ins = new THREE.Mesh(insGeo, mats.ceramic);
    ins.position.set(px + ix, baseY + 0.08, iz);
    g.add(ins);
  }
  g.add(strut([px - 0.65, baseY + 0.16, -0.48], [px - 0.65, baseY + 0.16, 0.48], 0.036, mats.bogieDark));
  g.add(strut([px - 0.65, baseY + 0.16, 0], [px + 0.65, baseY + 0.16, 0], 0.04, mats.bogieDark));
  const elbow = [px + 0.92, 5.48, 0];
  g.add(strut([px - 0.52, baseY + 0.18, 0], elbow, 0.044, mats.machinedSteel));
  g.add(strut([px - 0.32, baseY + 0.18, 0.18], [px + 0.82, 5.44, 0.12], 0.018, mats.bogieMetal));
  for (const z of [-0.34, 0.34]) {
    g.add(strut(elbow, [px - 0.12, 6.24, z], 0.028, mats.machinedSteel));
  }
  for (const dx of [-0.10, 0.10]) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.035, 1.66), mats.bogieDark);
    bar.position.set(px - 0.12 + dx, 6.29, 0);
    g.add(bar);
    for (const s of [-1, 1]) {
      g.add(strut(
        [px - 0.12 + dx, 6.29, s * 0.83],
        [px - 0.12 + dx, 6.21, s * 1.02],
        0.016,
        mats.machinedSteel
      ));
    }
  }
  return g;
}

/* ---------- Headlight Volumetric Beam Cone ---------- */
function buildBeamCone() {
  const geometry = new THREE.ConeGeometry(7.2, 68, 32, 1, true);
  geometry.rotateZ(Math.PI / 2);
  geometry.translate(34, 0, 0);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    uniforms: {uColor: {value: new THREE.Color('#a8ceff')}},
    vertexShader: `varying float vAlong; varying vec3 vN; varying vec3 vV;
      void main(){ vAlong = position.x / 68.0; vec4 mv = modelViewMatrix * vec4(position,1.0);
        vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform vec3 uColor; varying float vAlong; varying vec3 vN; varying vec3 vV;
      void main(){ float edge = pow(abs(dot(vN, vV)), 1.8); float a = (1.0 - vAlong) * (1.0 - vAlong) * edge * 0.055;
        gl_FragColor = vec4(uColor * a, 1.0); }`,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData.scenery = true;
  return mesh;
}

/* ---------- High-Res Animated Cabin Interior (People & Party Lounge Silhouettes) ---------- */
// Renders 6x sharper silhouettes & warm festive lounge lighting directly inside the exact existing window ribbon.
function createCabinAnimator(xWin0, xWin1) {
  const span = xWin1 - xWin0; // 10.8 m
  const CW = 1024, CH = 192;
  const toPx = m => (m / span) * CW;

  // Exact clear bay intervals matching the 3D window mullions so nobody is ever clipped by a pillar
  const bays = [];
  let start = 0;
  for (let m = 1.56; m < span - 0.3; m += 1.66) {
    bays.push({x0: toPx(start), x1: toPx(m)});
    start = m + 0.14;
  }
  if (span - start > 0.45) bays.push({x0: toPx(start), x1: toPx(span)});

  // Draw one natural human upper-body silhouette in smooth organic shapes
  function drawPerson(g, cx, baseY, scale, opts) {
    const {
      sway = 0, bob = 0, headTilt = 0,
      armL = 'down', armR = 'down',
      glassL = false, glassR = false,
      hair = 0, color = '#120e18',
    } = opts;
    g.save();
    g.translate(cx + sway, baseY + bob);
    g.scale(scale, scale);
    g.fillStyle = color;
    g.strokeStyle = color;
    g.lineCap = 'round';
    g.lineJoin = 'round';

    // Torso / shoulders (tapered natural silhouette from waist up to shoulders)
    g.beginPath();
    g.moveTo(-24, 10);
    g.quadraticCurveTo(-26, -34, -22, -56);
    g.quadraticCurveTo(-18, -68, -7, -70);
    g.lineTo(7, -70);
    g.quadraticCurveTo(18, -68, 22, -56);
    g.quadraticCurveTo(26, -34, 24, 10);
    g.closePath();
    g.fill();

    // Neck + head (with subtle tilt)
    g.save();
    g.translate(0, -70);
    g.rotate(headTilt);
    g.fillRect(-5.5, -10, 11, 13);
    g.beginPath();
    g.ellipse(0, -22, 12.2, 14.5, 0, 0, Math.PI * 2);
    g.fill();
    // Subtle hair silhouette variety (ponytail / bun / bob)
    if (hair === 1) {
      g.beginPath(); g.ellipse(-10, -25, 7, 10, -0.35, 0, Math.PI * 2); g.fill();
    } else if (hair === 2) {
      g.beginPath(); g.arc(0, -34, 6.2, 0, Math.PI * 2); g.fill();
    } else if (hair === 3) {
      g.beginPath(); g.ellipse(0, -18, 14.8, 13, 0, Math.PI * 0.85, Math.PI * 2.15); g.fill();
    }
    g.restore();

    // Arms & celebratory gestures (raised dance, toast with glass, wave, relaxed)
    const drawArm = (side, mode, hasGlass) => {
      const sx = side * 20, sy = -58;
      let ex, ey, hx, hy;
      if (mode === 'up') {
        ex = side * 34; ey = -78; hx = side * 27; hy = -108;
      } else if (mode === 'dance') {
        ex = side * 37; ey = -66; hx = side * 44; hy = -98;
      } else if (mode === 'toast') {
        ex = side * 27; ey = -46; hx = side * 34; hy = -72;
      } else if (mode === 'inwardToast') {
        ex = side * 22; ey = -44; hx = side * 12; hy = -68;
      } else if (mode === 'hip') {
        ex = side * 33; ey = -34; hx = side * 20; hy = -18;
      } else {
        ex = side * 26; ey = -32; hx = side * 24; hy = -8;
      }
      g.lineWidth = 10.5;
      g.beginPath(); g.moveTo(sx, sy); g.lineTo(ex, ey); g.stroke();
      g.lineWidth = 8.5;
      g.beginPath(); g.moveTo(ex, ey); g.lineTo(hx, hy); g.stroke();

      if (hasGlass) {
        // Sleek champagne flute silhouette catching a tiny warm rim glint
        g.save();
        g.translate(hx, hy - 3);
        g.rotate(side * -0.14);
        g.fillStyle = color;
        g.fillRect(-1.2, -13, 2.4, 13);
        g.beginPath();
        g.moveTo(-4.8, -26); g.lineTo(4.8, -26); g.lineTo(2.4, -12); g.lineTo(-2.4, -12);
        g.closePath();
        g.fill();
        // Tiny golden specular rim on glass
        g.fillStyle = 'rgba(255, 240, 200, 0.78)';
        g.fillRect(-3.5, -24.5, 7, 2.2);
        g.restore();
      }
    };
    drawArm(-1, armL, glassL);
    drawArm(1, armR, glassR);
    g.restore();
  }

  function drawTableLamp(g, cx, baseY) {
    g.save();
    // Warm glow pool behind lamp
    const glow = g.createRadialGradient(cx, baseY - 26, 2, cx, baseY - 26, 46);
    glow.addColorStop(0, 'rgba(255, 238, 192, 0.92)');
    glow.addColorStop(0.45, 'rgba(255, 196, 118, 0.35)');
    glow.addColorStop(1, 'rgba(255, 165, 80, 0)');
    g.fillStyle = glow;
    g.fillRect(cx - 48, baseY - 74, 96, 74);
    // Minimal modern lamp silhouette
    g.fillStyle = '#18121d';
    g.fillRect(cx - 2, baseY - 20, 4, 20);
    g.beginPath();
    g.moveTo(cx - 12, baseY - 20); g.lineTo(cx + 12, baseY - 20);
    g.lineTo(cx + 8, baseY - 33); g.lineTo(cx - 8, baseY - 33);
    g.closePath();
    g.fill();
    g.restore();
  }

  // Three vibrant dance-party & club-car coach presets (electric magenta, cyan, violet, laser gold, coral)
  const presets = [
    {
      // Variant 0: Electric Dance Floor Car
      bays: [
        {mood: 'dance', cA: [255, 46, 152], cB: [0, 226, 255], cC: [152, 72, 255], scene: 'dancePair'},
        {mood: 'dance', cA: [148, 66, 255], cB: [255, 178, 38], cC: [255, 52, 138], scene: 'toastGroup'},
        {mood: 'lounge', cA: [255, 162, 42], cB: [255, 64, 128], cC: [120, 96, 255], scene: 'tableToast'},
        {mood: 'dance', cA: [0, 218, 255], cB: [255, 42, 146], cC: [176, 82, 255], scene: 'handsUpTrio'},
        {mood: 'dance', cA: [255, 92, 58], cB: [255, 198, 48], cC: [232, 48, 168], scene: 'chatPair'},
        {mood: 'dance', cA: [168, 64, 255], cB: [0, 232, 240], cC: [255, 56, 152], scene: 'danceSolo'},
        {mood: 'dance', cA: [255, 58, 148], cB: [98, 128, 255], cC: [255, 184, 52], scene: 'silhouette'},
      ],
    },
    {
      // Variant 1: Neon Lounge & Champagne Club Car
      bays: [
        {mood: 'lounge', cA: [255, 174, 48], cB: [255, 68, 136], cC: [138, 86, 255], scene: 'tableToast'},
        {mood: 'dance', cA: [255, 48, 148], cB: [0, 224, 255], cC: [255, 184, 42], scene: 'toastGroup'},
        {mood: 'dance', cA: [128, 78, 255], cB: [0, 212, 255], cC: [255, 68, 164], scene: 'dancePair'},
        {mood: 'dance', cA: [255, 72, 118], cB: [255, 194, 48], cC: [158, 72, 255], scene: 'handsUpTrio'},
        {mood: 'lounge', cA: [255, 168, 52], cB: [168, 88, 255], cC: [0, 214, 255], scene: 'chatPair'},
        {mood: 'dance', cA: [0, 222, 255], cB: [255, 52, 158], cC: [255, 184, 48], scene: 'danceSolo'},
        {mood: 'dance', cA: [164, 72, 255], cB: [255, 62, 142], cC: [0, 224, 255], scene: 'silhouette'},
      ],
    },
    {
      // Variant 2: High-Energy After-Party Car
      bays: [
        {mood: 'dance', cA: [0, 224, 255], cB: [172, 68, 255], cC: [255, 48, 146], scene: 'handsUpTrio'},
        {mood: 'dance', cA: [255, 168, 44], cB: [255, 56, 138], cC: [0, 224, 255], scene: 'chatPair'},
        {mood: 'dance', cA: [255, 42, 152], cB: [255, 188, 42], cC: [132, 74, 255], scene: 'dancePair'},
        {mood: 'lounge', cA: [255, 178, 48], cB: [255, 74, 128], cC: [118, 108, 255], scene: 'tableToast'},
        {mood: 'dance', cA: [164, 62, 255], cB: [0, 228, 255], cC: [255, 56, 148], scene: 'toastGroup'},
        {mood: 'dance', cA: [255, 68, 118], cB: [255, 196, 48], cC: [0, 216, 255], scene: 'dancePair'},
        {mood: 'dance', cA: [0, 220, 255], cB: [255, 48, 152], cC: [164, 72, 255], scene: 'danceSolo'},
      ],
    },
  ];

  const variants = presets.map((preset, vIdx) => {
    const [canvas, g] = makeCanvas(CW, CH);
    const texture = toTexture(canvas, {anisotropy: 8});
    return {canvas, g, texture, preset, vIdx};
  });

  // Door window vestibule silhouette canvas
  const [doorCanvas, doorG] = makeCanvas(128, 192);
  const doorTex = toTexture(doorCanvas, {anisotropy: 4});

  function drawSpotlightBeam(g, originX, originY, targetX, widthBottom, rgb, alpha) {
    g.save();
    const grad = g.createLinearGradient(originX, originY, targetX, CH);
    grad.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha.toFixed(2)})`);
    grad.addColorStop(0.55, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(alpha * 0.48).toFixed(2)})`);
    grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(originX - 5, originY);
    g.lineTo(originX + 5, originY);
    g.lineTo(targetX + widthBottom * 0.5, CH + 8);
    g.lineTo(targetX - widthBottom * 0.5, CH + 8);
    g.closePath();
    g.fill();
    g.restore();
  }

  function renderVariant(variant, t) {
    const {g, preset, vIdx} = variant;
    g.fillStyle = '#070812';
    g.fillRect(0, 0, CW, CH);

    const beat = t * 4.4 + vIdx * 1.9;

    bays.forEach((bay, bIdx) => {
      const cfg = preset.bays[bIdx % preset.bays.length];
      const w = bay.x1 - bay.x0;
      const cx = (bay.x0 + bay.x1) * 0.5;
      const phase = beat + bIdx * 1.45;

      g.save();
      g.beginPath();
      g.rect(bay.x0, 0, w, CH);
      g.clip();

      // 1. Vibrant club-car ambient color wash pulsing smoothly across the color palette
      const p1 = 0.5 + 0.5 * Math.sin(phase * 1.15);
      const p2 = 0.5 + 0.5 * Math.sin(phase * 0.72 + 2.1);
      const mixCol = (a, b, f) => [
        Math.round(lerp(a[0], b[0], f)),
        Math.round(lerp(a[1], b[1], f)),
        Math.round(lerp(a[2], b[2], f)),
      ];
      const topCol = mixCol(cfg.cA, cfg.cB, p1);
      const midCol = mixCol(cfg.cB, cfg.cC, p2);
      const lowCol = mixCol(cfg.cC, cfg.cA, 1 - p1);

      const bg = g.createLinearGradient(bay.x0, 0, bay.x1, CH);
      bg.addColorStop(0.0, `rgba(${topCol[0]},${topCol[1]},${topCol[2]},0.95)`);
      bg.addColorStop(0.45, `rgba(${midCol[0]},${midCol[1]},${midCol[2]},0.82)`);
      bg.addColorStop(0.85, `rgba(${Math.round(lowCol[0]*0.65)},${Math.round(lowCol[1]*0.65)},${Math.round(lowCol[2]*0.72)},0.85)`);
      bg.addColorStop(1.0, 'rgba(18, 10, 28, 0.96)');
      g.fillStyle = bg;
      g.fillRect(bay.x0, 0, w, CH);

      // 2. Sweeping volumetric dance-club spotlight cones & diagonal laser rays (additive glow!)
      g.save();
      g.globalCompositeOperation = 'lighter';
      const sweep1 = cx + Math.sin(phase * 0.85) * (w * 0.44);
      const sweep2 = cx + Math.cos(phase * 0.95 + 1.2) * (w * 0.44);
      drawSpotlightBeam(g, bay.x0 + w * 0.24, 2, sweep1, w * 0.62, cfg.cB, 0.65);
      drawSpotlightBeam(g, bay.x0 + w * 0.76, 2, sweep2, w * 0.58, cfg.cA, 0.60);

      // Crisp thin diagonal party laser rays
      if (cfg.mood === 'dance') {
        const lx1 = bay.x0 + w * 0.5;
        for (let r = -1; r <= 1; r += 2) {
          const ang = Math.sin(phase * 1.1 + r * 0.8) * 0.55 + r * 0.35;
          const tx = lx1 + Math.tan(ang) * CH;
          const lCol = r > 0 ? cfg.cB : cfg.cA;
          g.strokeStyle = `rgba(${lCol[0]},${lCol[1]},${lCol[2]},${(0.45 + 0.35 * p1).toFixed(2)})`;
          g.lineWidth = 2.6;
          g.beginPath(); g.moveTo(lx1, 4); g.lineTo(tx, CH); g.stroke();
        }
      }

      // Luminous LED ceiling light rail + pulsing multi-color disco bokeh orbs
      g.fillStyle = `rgba(${Math.min(255, topCol[0] + 70)},${Math.min(255, topCol[1] + 70)},${Math.min(255, topCol[2] + 70)},0.92)`;
      g.fillRect(bay.x0 + 4, 3, w - 8, 5);

      const orbColors = [cfg.cA, cfg.cB, cfg.cC, [255, 240, 190]];
      for (let k = 0; k < 5; k++) {
        const oc = orbColors[k % orbColors.length];
        const ox = bay.x0 + w * (0.14 + 0.18 * k) + Math.sin(phase * 0.9 + k * 1.9) * 10;
        const oy = 18 + (k % 3) * 18 + Math.cos(phase * 1.2 + k) * 6;
        const rad = 14 + (k % 2) * 10;
        const pulseA = 0.45 + 0.45 * (0.5 + 0.5 * Math.sin(phase * 1.8 + k * 1.4));
        const orb = g.createRadialGradient(ox, oy, 1, ox, oy, rad);
        orb.addColorStop(0, `rgba(${oc[0]},${oc[1]},${oc[2]},${pulseA.toFixed(2)})`);
        orb.addColorStop(1, `rgba(${oc[0]},${oc[1]},${oc[2]},0)`);
        g.fillStyle = orb;
        g.fillRect(ox - rad, oy - rad, rad * 2, rad * 2);
      }
      g.restore();

      // 3. Crisp energetic animated silhouettes against the vibrant dance lights
      const silCol = '#0c0814';
      const silBack = '#1c1229';
      const sw1 = Math.sin(phase) * 5.2;
      const sw2 = Math.sin(phase + 1.8) * 4.8;
      const bob1 = Math.abs(Math.sin(phase * 1.5)) * -7.0;
      const bob2 = Math.abs(Math.sin(phase * 1.5 + 1.2)) * -6.2;

      if (cfg.scene === 'dancePair') {
        drawPerson(g, cx - 28, CH + 2, 1.06, {
          sway: sw1, bob: bob1, headTilt: Math.sin(phase) * 0.15,
          armL: 'dance', armR: 'up', glassR: true, hair: 1, color: silCol,
        });
        drawPerson(g, cx + 28, CH + 4, 1.12, {
          sway: -sw2, bob: bob2, headTilt: -Math.sin(phase + 0.7) * 0.13,
          armL: 'up', armR: 'dance', glassL: false, hair: 0, color: silCol,
        });
      } else if (cfg.scene === 'toastGroup') {
        drawPerson(g, cx - 2, CH + 6, 0.96, {
          sway: sw2 * 0.55, bob: bob2 * 0.5, headTilt: 0.06,
          armL: 'down', armR: 'toast', glassR: true, hair: 2, color: silBack,
        });
        drawPerson(g, cx - 34, CH + 4, 1.08, {
          sway: sw1 * 0.6, bob: bob1 * 0.45, headTilt: 0.09,
          armL: 'hip', armR: 'toast', glassR: true, hair: 3, color: silCol,
        });
        drawPerson(g, cx + 34, CH + 3, 1.10, {
          sway: -sw1 * 0.6, bob: bob2 * 0.45, headTilt: -0.10,
          armL: 'toast', armR: 'hip', glassL: true, hair: 0, color: silCol,
        });
      } else if (cfg.scene === 'tableToast') {
        drawTableLamp(g, cx, CH);
        drawPerson(g, cx - 35, CH + 26, 0.98, {
          sway: Math.sin(phase * 0.7) * 2.5, headTilt: 0.09,
          armL: 'down', armR: 'toast', glassR: true, hair: 1, color: silCol,
        });
        drawPerson(g, cx + 35, CH + 24, 1.02, {
          sway: -Math.sin(phase * 0.7 + 0.8) * 2.5, headTilt: -0.10,
          armL: 'toast', armR: 'down', glassL: true, hair: 0, color: silCol,
        });
      } else if (cfg.scene === 'handsUpTrio') {
        drawPerson(g, cx - 38, CH + 8, 1.02, {
          sway: sw1 * 0.85, bob: bob2, headTilt: 0.11,
          armL: 'up', armR: 'dance', glassL: false, hair: 2, color: silBack,
        });
        drawPerson(g, cx + 38, CH + 6, 1.04, {
          sway: -sw2 * 0.85, bob: bob1, headTilt: -0.10,
          armL: 'dance', armR: 'up', glassR: true, hair: 3, color: silBack,
        });
        drawPerson(g, cx, CH + 2, 1.12, {
          sway: sw2, bob: bob1 * 1.15, headTilt: Math.sin(phase * 1.2) * 0.15,
          armL: 'up', armR: 'up', glassR: true, hair: 1, color: silCol,
        });
      } else if (cfg.scene === 'chatPair') {
        drawPerson(g, cx - 26, CH + 12, 1.05, {
          sway: Math.sin(phase * 0.75) * 2.8, bob: bob1 * 0.4, headTilt: 0.10,
          armL: 'down', armR: 'inwardToast', glassR: true, hair: 3, color: silCol,
        });
        drawPerson(g, cx + 26, CH + 10, 1.08, {
          sway: -Math.sin(phase * 0.75 + 1.1) * 2.8, bob: bob2 * 0.4, headTilt: -0.09,
          armL: 'inwardToast', armR: 'dance', glassL: false, hair: 0, color: silCol,
        });
      } else if (cfg.scene === 'danceSolo') {
        drawPerson(g, cx - 10, CH + 4, 1.10, {
          sway: sw1 * 1.15, bob: bob1, headTilt: Math.sin(phase) * 0.16,
          armL: 'dance', armR: 'up', glassR: true, hair: 2, color: silCol,
        });
        drawPerson(g, cx + 32, CH + 18, 0.96, {
          sway: sw2 * 0.7, bob: bob2 * 0.6, headTilt: -0.08,
          armL: 'toast', armR: 'down', glassL: true, hair: 0, color: silBack,
        });
      } else {
        drawPerson(g, cx, CH + 10, 1.04, {
          sway: Math.sin(phase * 0.9) * 3.4, bob: bob2 * 0.65, headTilt: 0.08,
          armL: 'dance', armR: 'toast', glassR: true, hair: 1, color: silCol,
        });
      }

      g.restore();
    });

    variant.texture.needsUpdate = true;
  }

  function renderDoor(t) {
    const g = doorG;
    const p = 0.5 + 0.5 * Math.sin(t * 3.2);
    const bg = g.createLinearGradient(0, 0, 128, CH);
    bg.addColorStop(0, `rgba(${Math.round(lerp(255, 165, p))},${Math.round(lerp(72, 92, p))},${Math.round(lerp(158, 255, p))},0.92)`);
    bg.addColorStop(0.55, `rgba(${Math.round(lerp(255, 0, p * 0.6))},${Math.round(lerp(178, 218, p * 0.6))},${Math.round(lerp(72, 255, p * 0.6))},0.78)`);
    bg.addColorStop(1, 'rgba(18, 10, 28, 0.94)');
    g.fillStyle = '#070812';
    g.fillRect(0, 0, 128, CH);
    g.fillStyle = bg;
    g.fillRect(0, 0, 128, CH);
    drawSpotlightBeam(g, 64, 2, 64 + Math.sin(t * 2.6) * 36, 90, [255, 224, 160], 0.55);
    g.fillStyle = 'rgba(255, 244, 224, 0.85)';
    g.fillRect(6, 3, 116, 5);
    drawPerson(g, 64, CH + 12, 1.06, {
      sway: Math.sin(t * 2.4) * 4.2,
      bob: Math.abs(Math.sin(t * 3.6)) * -4.2,
      headTilt: Math.sin(t * 1.4) * 0.11,
      armL: 'hip', armR: 'up', glassR: true, hair: 1, color: '#0e0917',
    });
    doorTex.needsUpdate = true;
  }

  // Initial draw at t = 0
  for (const v of variants) renderVariant(v, 0);
  renderDoor(0);

  let lastDraw = -1;
  return {
    textures: variants.map(v => v.texture),
    doorTex,
    tick(elapsed) {
      // Smooth ~18 fps update for lively motion with negligible CPU overhead
      if (elapsed - lastDraw < 0.055) return;
      lastDraw = elapsed;
      for (const v of variants) renderVariant(v, elapsed);
      renderDoor(elapsed);
    },
  };
}

/* ---------- Main Upgraded Train Factory ---------- */
export function createTrainV2(route, lines, initialFinish = 'pearl') {
  const group = new THREE.Group();
  let currentFinish = FINISHES[initialFinish] || FINISHES.pearl;
  const glow = glowTexture();
  const shadow = shadowTexture();
  const x0 = POWER_L / 2 - NOSE_L;

  const mats = {
    glassCanopy: new THREE.MeshPhysicalMaterial({
      color: '#03050a',
      roughness: 0.025,
      metalness: 0.06,
      clearcoat: 1.0,
      clearcoatRoughness: 0.015,
      ior: 1.52,
      reflectivity: 1.0,
      envMapIntensity: 1.75,
      transparent: true,
      opacity: 0.90,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    }),
    glassCoach: new THREE.MeshPhysicalMaterial({
      color: '#05080f',
      roughness: 0.02,
      metalness: 0.06,
      clearcoat: 1.0,
      clearcoatRoughness: 0.015,
      ior: 1.50,
      reflectivity: 1.0,
      envMapIntensity: 1.75,
      transparent: true,
      opacity: 0.19,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    }),
    bezel: new THREE.MeshStandardMaterial({
      color: '#090d16',
      roughness: 0.34,
      metalness: 0.58,
      envMapIntensity: 1.0,
    }),
    trim: new THREE.MeshStandardMaterial({
      color: currentFinish.trimHex,
      roughness: 0.44,
      metalness: 0.48,
      envMapIntensity: 0.95,
    }),
    roofFairing: new THREE.MeshStandardMaterial({
      color: currentFinish.roofHex,
      roughness: 0.32,
      metalness: 0.42,
      envMapIntensity: 1.1,
    }),
    bogieDark: new THREE.MeshStandardMaterial({
      color: '#10151e',
      roughness: 0.62,
      metalness: 0.45,
    }),
    bogieMetal: new THREE.MeshStandardMaterial({
      color: '#344154',
      roughness: 0.40,
      metalness: 0.72,
    }),
    machinedSteel: new THREE.MeshStandardMaterial({
      color: '#aebbc9',
      roughness: 0.22,
      metalness: 0.92,
      envMapIntensity: 1.4,
    }),
    ceramic: new THREE.MeshStandardMaterial({
      color: '#6b4238',
      roughness: 0.22,
      metalness: 0.08,
    }),
    bellows: new THREE.MeshStandardMaterial({
      color: '#0c1018',
      roughness: 0.86,
      metalness: 0.10,
    }),
    headBlade: new THREE.MeshBasicMaterial({color: hdr('#f0f6ff', 3.0)}),
    tailBlade: new THREE.MeshBasicMaterial({color: hdr('#ff223b', 3.0)}),
    dashGlow: new THREE.MeshBasicMaterial({color: hdr('#46c6ff', 1.1)}),
    doorStatus: new THREE.MeshBasicMaterial({color: hdr('#3ddc97', 1.6)}),
    accentBlade: new THREE.MeshBasicMaterial({color: hdr(currentFinish.accentGlow, currentFinish.bladeIntensity)}),
    shadow: new THREE.MeshBasicMaterial({color: '#000', alphaMap: shadow, transparent: true, opacity: 0.82, depthWrite: false}),
  };

  const makeHullMat = (maps, emi, emiIntensity = 1.35) => new THREE.MeshPhysicalMaterial({
    map: maps.map,
    roughnessMap: maps.roughnessMap,
    bumpMap: maps.bumpMap,
    bumpScale: 0.008,
    emissiveMap: emi,
    emissive: 0xffffff,
    emissiveIntensity: emiIntensity,
    roughness: 1.0,
    metalness: currentFinish.metalness,
    clearcoat: currentFinish.clearcoat,
    clearcoatRoughness: currentFinish.clearcoatRoughness,
    envMapIntensity: currentFinish.envIntensity,
  });

  const coachSeeds = [7, 19, 42];
  let powerMaps = buildSurfaceMaps(POWER_L, true, currentFinish, []);
  let coachMaps = buildSurfaceMaps(COACH_L, false, currentFinish, coachSeeds);

  const hullMats = {
    lead: makeHullMat(powerMaps, powerMaps.head, 1.25),
    tail: makeHullMat(powerMaps, powerMaps.tail, 1.25),
    coaches: coachMaps.lights.map(emi => makeHullMat(coachMaps, emi, 1.70)),
  };

  const geoPower = buildBodyGeometry(true);
  const geoCoach = buildBodyGeometry(false);
  const geoGangway = buildGangwayGeometry();
  const geoValance = buildFrontValance(x0);
  const geoRoofCoach = buildRoofFairing(COACH_L - 3.0);
  const geoRoofPower = buildRoofFairing(POWER_L - NOSE_L - 2.6);

  const rightLen = PROFILE.right.length;
  const totalLen = PROFILE.pts.length;
  const crownIdx = rightLen - 1;
  const idxAtY = yTarget => {
    let best = 0, bd = Infinity;
    for (let i = 0; i < rightLen; i++) {
      const d = Math.abs(PROFILE.right[i][1] - yTarget);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  const canopyLowRight = idxAtY(2.88);
  const canopyLowLeft = totalLen - 1 - canopyLowRight;

  // Seamless flush wrap-around dark obsidian cockpit canopy (zero corner notch!)
  const canopyBezelGeo = buildNosePatch({
    idxStart: canopyLowRight - 1,
    idxEnd: canopyLowLeft + 1,
    tSteps: 24,
    lift: 0.008,
    x0,
    tMinFn: v => {
      const edge = Math.abs(v - 0.5) * 2;
      return 0.075 - 0.045 * ss(0.45, 0.96, edge);
    },
    tMaxFn: v => {
      const edge = Math.abs(v - 0.5) * 2;
      return 0.455 - 0.14 * ss(0.42, 0.98, edge);
    },
  });
  const canopyGlassGeo = buildNosePatch({
    idxStart: canopyLowRight,
    idxEnd: canopyLowLeft,
    tSteps: 24,
    lift: 0.017,
    x0,
    tMinFn: v => {
      const edge = Math.abs(v - 0.5) * 2;
      return 0.092 - 0.042 * ss(0.45, 0.96, edge);
    },
    tMaxFn: v => {
      const edge = Math.abs(v - 0.5) * 2;
      return 0.440 - 0.135 * ss(0.42, 0.98, edge);
    },
  });

  // Sculpted elevated cheek LED headlamp/taillamp housings & crisp swept DRL blades
  const ledLowR = idxAtY(1.68);
  const ledHighR = idxAtY(2.34);
  const ledLowL = totalLen - 1 - ledHighR;
  const ledHighL = totalLen - 1 - ledLowR;

  const makeLampSide = (i0, i1, isRight) => {
    const housing = buildNosePatch({
      idxStart: i0, idxEnd: i1, tSteps: 12, lift: 0.009, x0,
      tMinFn: () => 0.70, tMaxFn: () => 0.90,
    });
    const bladeIdx0 = isRight ? i0 + 1 : Math.max(i0, i1 - 2);
    const bladeIdx1 = Math.min(i1, bladeIdx0 + 1);
    const blade = buildNosePatch({
      idxStart: bladeIdx0, idxEnd: bladeIdx1, tSteps: 12, lift: 0.018, x0,
      tMinFn: () => 0.715, tMaxFn: () => 0.892,
    });
    const lens = buildNosePatch({
      idxStart: i0, idxEnd: i1, tSteps: 12, lift: 0.024, x0,
      tMinFn: () => 0.705, tMaxFn: () => 0.896,
    });
    return {housing, blade, lens};
  };
  const lampsR = makeLampSide(ledLowR, ledHighR, true);
  const lampsL = makeLampSide(ledLowL, ledHighL, false);

  const browLampGeo = buildNosePatch({
    idxStart: crownIdx - 2, idxEnd: crownIdx + 2, tSteps: 4, lift: 0.019, x0,
    tMinFn: () => 0.062, tMaxFn: () => 0.076,
  });

  // Coach 3D flush smoked-glass window ribbon & dark anodized rails (exact unchanged window dimensions!)
  const xWin0 = -COACH_L / 2 + 10.6;
  const xWin1 = COACH_L / 2 - 2.6;
  const cabinAnimator = createCabinAnimator(xWin0, xWin1);
  const cabinBoost = new THREE.Color(1.36, 1.36, 1.36);
  const cabinMats = cabinAnimator.textures.map(map => new THREE.MeshBasicMaterial({map, color: cabinBoost}));
  const doorCabinMat = new THREE.MeshBasicMaterial({map: cabinAnimator.doorTex, color: cabinBoost});

  const coachInteriorR = buildSideStripGeometry(xWin0, xWin1, 2.55, 3.53, 1, 0.008, false);
  const coachInteriorL = buildSideStripGeometry(xWin0, xWin1, 2.55, 3.53, -1, 0.008, false);
  const coachGlassR = buildSideStripGeometry(xWin0 - 0.12, xWin1 + 0.12, 2.55, 3.53, 1, 0.014);
  const coachGlassL = buildSideStripGeometry(xWin0 - 0.12, xWin1 + 0.12, 2.55, 3.53, -1, 0.014);
  const coachTrimTopR = buildSideStripGeometry(xWin0 - 0.18, xWin1 + 0.18, 3.52, 3.57, 1, 0.018);
  const coachTrimTopL = buildSideStripGeometry(xWin0 - 0.18, xWin1 + 0.18, 3.52, 3.57, -1, 0.018);
  const coachTrimBotR = buildSideStripGeometry(xWin0 - 0.18, xWin1 + 0.18, 2.50, 2.55, 1, 0.018);
  const coachTrimBotL = buildSideStripGeometry(xWin0 - 0.18, xWin1 + 0.18, 2.50, 2.55, -1, 0.018);
  const coachBladeR = buildSideStripGeometry(-COACH_L / 2 + 0.3, COACH_L / 2 - 0.3, 2.15, 2.195, 1, 0.010);
  const coachBladeL = buildSideStripGeometry(-COACH_L / 2 + 0.3, COACH_L / 2 - 0.3, 2.15, 2.195, -1, 0.010);

  // Power car sleek side technical band & beltline light blade
  const pwrSideGlassR = buildSideStripGeometry(-POWER_L / 2 + 0.9, x0 + 0.85, 2.94, 3.46, 1, 0.012);
  const pwrSideGlassL = buildSideStripGeometry(-POWER_L / 2 + 0.9, x0 + 0.85, 2.94, 3.46, -1, 0.012);
  const pwrBladeR = buildSideStripGeometry(-POWER_L / 2 + 0.3, x0 + 0.1, 2.15, 2.195, 1, 0.010);
  const pwrBladeL = buildSideStripGeometry(-POWER_L / 2 + 0.3, x0 + 0.1, 2.15, 2.195, -1, 0.010);
  const bladeIdxR = idxAtY(2.18);
  const bladeIdxL = totalLen - 1 - bladeIdxR;
  const noseBladeR = buildNosePatch({
    idxStart: bladeIdxR, idxEnd: bladeIdxR + 1, tSteps: 18, lift: 0.012, x0,
    tMinFn: () => 0.0, tMaxFn: () => 0.69,
  });
  const noseBladeL = buildNosePatch({
    idxStart: bladeIdxL - 1, idxEnd: bladeIdxL, tSteps: 18, lift: 0.012, x0,
    tMinFn: () => 0.0, tMaxFn: () => 0.69,
  });

  const doorInteriorMeshes = [-COACH_L / 2 + 0.95, COACH_L / 2 - 2.15].flatMap(dx => [
    buildSideStripGeometry(dx + 0.30, dx + 0.85, 2.58, 3.48, 1, 0.008),
    buildSideStripGeometry(dx + 0.30, dx + 0.85, 2.58, 3.48, -1, 0.008),
  ]);
  const doorGlassMeshes = [-COACH_L / 2 + 0.95, COACH_L / 2 - 2.15].flatMap(dx => [
    buildSideStripGeometry(dx + 0.28, dx + 0.87, 2.56, 3.50, 1, 0.014),
    buildSideStripGeometry(dx + 0.28, dx + 0.87, 2.56, 3.50, -1, 0.014),
  ]);

  const office = {word: 'RTO', sub: 'RELEASE TRAIN OFFICE · PI PLANNER'};
  const specs = [
    {kind: 'power', L: POWER_L, material: hullMats.lead, decal: office, lamp: '#ebf4ff', isTail: false},
    ...lines.map((line, i) => ({
      kind: 'coach', L: COACH_L, material: hullMats.coaches[i % hullMats.coaches.length],
      cabinVariant: i % cabinMats.length,
      decal: {num: String(i + 1).padStart(2, '0'), word: line.name.toUpperCase(), sub: 'RELEASE TRAIN OFFICE', love: line.love},
    })),
    {kind: 'power', L: POWER_L, material: hullMats.tail, reversed: true, decal: office, lamp: '#ff2842', isTail: true},
  ];

  const decalEntries = [];

  const vehicles = specs.map((spec, i) => {
    const v = new THREE.Group();
    const L = spec.L;
    const isPwr = spec.kind === 'power';

    v.add(new THREE.Mesh(isPwr ? geoPower : geoCoach, spec.material));

    for (const bx of [-(L / 2 - BOGIE_IN), L / 2 - BOGIE_IN]) {
      const bogie = buildBogieGroup(mats);
      bogie.position.set(bx, 0, 0);
      v.add(bogie);
    }

    if (isPwr) {
      v.add(new THREE.Mesh(geoValance, mats.trim));
      v.add(new THREE.Mesh(canopyBezelGeo, mats.bezel));
      v.add(new THREE.Mesh(canopyGlassGeo, mats.glassCanopy));

      const dashStrip = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.035, 1.32), mats.dashGlow);
      const dp = evalNosePoint(0.40, 0, 2.98, x0);
      dashStrip.position.set(dp[0] - 0.14, dp[1] - 0.12, 0);
      v.add(dashStrip);

      const wpL = evalNosePoint(0.448, -0.72, 2.92, x0);
      const wpR = evalNosePoint(0.448, 0.04, 2.92, x0);
      v.add(strut([wpL[0] + 0.02, wpL[1] + 0.02, wpL[2]], [wpR[0] + 0.02, wpR[1] + 0.03, wpR[2]], 0.013, mats.bezel));

      v.add(new THREE.Mesh(pwrSideGlassR, mats.glassCanopy));
      v.add(new THREE.Mesh(pwrSideGlassL, mats.glassCanopy));
      v.add(new THREE.Mesh(pwrBladeR, mats.accentBlade));
      v.add(new THREE.Mesh(pwrBladeL, mats.accentBlade));
      v.add(new THREE.Mesh(noseBladeR, mats.accentBlade));
      v.add(new THREE.Mesh(noseBladeL, mats.accentBlade));

      const bladeMat = spec.isTail ? mats.tailBlade : mats.headBlade;
      for (const sideLamps of [lampsR, lampsL]) {
        v.add(new THREE.Mesh(sideLamps.housing, mats.bezel));
        v.add(new THREE.Mesh(sideLamps.blade, bladeMat));
        v.add(new THREE.Mesh(sideLamps.lens, mats.glassCanopy));
      }
      v.add(new THREE.Mesh(browLampGeo, bladeMat));

      const lampSpriteMat = new THREE.SpriteMaterial({
        map: glow, color: spec.lamp, transparent: true, depthWrite: false,
        blending: THREE.AdditiveBlending, opacity: spec.isTail ? 0.55 : 0.72,
      });
      for (const side of [1, -1]) {
        const lp = evalNosePoint(0.82, side * 1.44, 1.90, x0);
        const sp = new THREE.Sprite(lampSpriteMat);
        sp.position.set(lp[0] + 0.06, lp[1], lp[2] + side * 0.06);
        sp.scale.setScalar(spec.isTail ? 1.0 : 1.55);
        v.add(sp);
      }

      const rf = new THREE.Mesh(geoRoofPower, mats.roofFairing);
      rf.position.set((-L / 2 + x0) / 2 - 0.1, 0, 0);
      v.add(rf);
    } else {
      // Recessed high-res animated people & party lounge interior behind the flush smoked glass
      const cabMat = cabinMats[spec.cabinVariant ?? 0];
      v.add(new THREE.Mesh(coachInteriorR, cabMat));
      v.add(new THREE.Mesh(coachInteriorL, cabMat));
      v.add(new THREE.Mesh(coachGlassR, mats.glassCoach));
      v.add(new THREE.Mesh(coachGlassL, mats.glassCoach));
      v.add(new THREE.Mesh(coachTrimTopR, mats.bezel));
      v.add(new THREE.Mesh(coachTrimTopL, mats.bezel));
      v.add(new THREE.Mesh(coachTrimBotR, mats.bezel));
      v.add(new THREE.Mesh(coachTrimBotL, mats.bezel));

      for (let bx = xWin0 + 1.56; bx < xWin1 - 0.3; bx += 1.66) {
        for (const side of [1, -1]) {
          v.add(new THREE.Mesh(buildSideStripGeometry(bx, bx + 0.14, 2.54, 3.54, side, 0.018), mats.bezel));
        }
      }
      for (const di of doorInteriorMeshes) v.add(new THREE.Mesh(di, doorCabinMat));
      for (const dg of doorGlassMeshes) v.add(new THREE.Mesh(dg, mats.glassCoach));
      for (const dx of [-L / 2 + 0.95, L / 2 - 2.15]) {
        for (const side of [1, -1]) {
          v.add(new THREE.Mesh(buildSideStripGeometry(dx + 0.48, dx + 0.67, 3.82, 3.86, side, 0.012), mats.doorStatus));
        }
      }

      v.add(new THREE.Mesh(coachBladeR, mats.accentBlade));
      v.add(new THREE.Mesh(coachBladeL, mats.accentBlade));
      v.add(new THREE.Mesh(geoRoofCoach, mats.roofFairing));
    }

    // Crisp flank livery typography (reads left-to-right cleanly on BOTH flanks!)
    const decalW = 7.6, decalH = decalW / 6.25;
    const decalX = isPwr ? -L / 2 + 6.4 : -L / 2 + 6.15;
    const decalY = isPwr ? 2.56 : 2.94;
    const decalMat = new THREE.MeshStandardMaterial({
      map: makeDecal(spec.decal, currentFinish.darkDecal),
      transparent: true,
      roughness: 0.28,
      metalness: 0.08,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    decalEntries.push({mat: decalMat, spec: spec.decal});
    for (const side of [1, -1]) {
      const d = new THREE.Mesh(
        buildSideStripGeometry(decalX - decalW / 2, decalX + decalW / 2, decalY - decalH / 2, decalY + decalH / 2, side, 0.009),
        decalMat
      );
      v.add(d);
    }

    if (i > 0) {
      const dir = spec.reversed ? -1 : 1;
      const gw = new THREE.Mesh(geoGangway, mats.bellows);
      gw.position.set(dir * (L / 2 + GAP / 2), 0, 0);
      v.add(gw);
    }

    const sh = new THREE.Mesh(new THREE.PlaneGeometry(L + 2.8, W + 2.0).rotateX(-Math.PI / 2), mats.shadow);
    sh.position.y = 0.42;
    sh.userData.scenery = true;
    v.add(sh);

    group.add(v);
    return {group: v, L, reversed: !!spec.reversed, coach: spec.kind === 'coach'};
  });

  const coaches = vehicles.filter(v => v.coach);
  const lead = vehicles[0].group;

  lead.add(buildPantograph(-POWER_L / 2 + 6.2, mats));

  const spot = new THREE.SpotLight('#e2eeff', 80, 290, 0.32, 0.78, 1);
  spot.position.set(POWER_L / 2 + 0.4, 1.75, 0);
  spot.target.position.set(POWER_L / 2 + 64, 0, 0);
  lead.add(spot, spot.target);
  const cone = buildBeamCone();
  cone.position.set(POWER_L / 2 + 0.45, 1.75, 0);
  lead.add(cone);

  group.traverse(o => {
    if (o.isLight) o.layers.enableAll();
    else o.layers.set(o.userData.scenery ? LAYER.scenery : LAYER.train);
  });

  let currentEnv = null;
  function setFinish(finishId) {
    const f = FINISHES[finishId];
    if (!f || f.id === currentFinish.id) return;
    const decalChanged = f.darkDecal !== currentFinish.darkDecal;
    currentFinish = f;

    for (const old of [powerMaps.map, powerMaps.roughnessMap, powerMaps.bumpMap, powerMaps.head,
      coachMaps.map, coachMaps.roughnessMap, coachMaps.bumpMap, ...coachMaps.lights]) {
      old?.dispose?.();
    }

    powerMaps = buildSurfaceMaps(POWER_L, true, f, []);
    coachMaps = buildSurfaceMaps(COACH_L, false, f, coachSeeds);

    const applyHull = (mat, maps, emi) => {
      mat.map = maps.map;
      mat.roughnessMap = maps.roughnessMap;
      mat.bumpMap = maps.bumpMap;
      mat.emissiveMap = emi;
      mat.metalness = f.metalness;
      mat.clearcoat = f.clearcoat;
      mat.clearcoatRoughness = f.clearcoatRoughness;
      mat.envMapIntensity = f.envIntensity;
      mat.bumpScale = f.brushed ? 0.011 : 0.007;
      mat.needsUpdate = true;
    };
    applyHull(hullMats.lead, powerMaps, powerMaps.head);
    applyHull(hullMats.tail, powerMaps, powerMaps.tail);
    hullMats.coaches.forEach((m, idx) => applyHull(m, coachMaps, coachMaps.lights[idx]));

    mats.trim.color.set(f.trimHex);
    mats.roofFairing.color.set(f.roofHex);
    mats.roofFairing.metalness = f.brushed ? 0.65 : 0.38;
    mats.accentBlade.color.copy(hdr(f.accentGlow, f.bladeIntensity));

    if (decalChanged) {
      for (const entry of decalEntries) {
        entry.mat.map?.dispose?.();
        entry.mat.map = makeDecal(entry.spec, f.darkDecal);
        entry.mat.needsUpdate = true;
      }
    }
    if (currentEnv) setEnvironment(currentEnv);
  }

  function setEnvironment(texture) {
    currentEnv = texture;
    for (const m of [
      hullMats.lead, hullMats.tail, ...hullMats.coaches,
      mats.glassCanopy, mats.glassCoach, mats.bezel, mats.trim,
      mats.roofFairing, mats.machinedSteel, mats.bogieMetal,
    ]) {
      m.envMap = texture;
      m.needsUpdate = true;
    }
    for (const entry of decalEntries) {
      entry.mat.envMap = texture;
      entry.mat.needsUpdate = true;
    }
  }

  const fa = route.frame(0), fb = route.frame(0);
  return {
    group,
    length: trainLengthV2(lines.length),
    setFinish,
    setEnvironment,
    coachTops(out) {
      coaches.forEach((v, i) => out[i].set(v.group.position.x, YT + 0.9, v.group.position.z));
      return out;
    },
    update(headS, elapsed = 0) {
      cabinAnimator.tick(elapsed);
      let front = headS;
      for (const v of vehicles) {
        route.frame(front - BOGIE_IN, fa);
        route.frame(front - v.L + BOGIE_IN, fb);
        v.group.position.set((fa.p.x + fb.p.x) / 2, 0, (fa.p.z + fb.p.z) / 2);
        v.group.rotation.y = Math.atan2(-(fa.p.z - fb.p.z), fa.p.x - fb.p.x) + (v.reversed ? Math.PI : 0);
        front -= v.L + GAP;
      }
    },
  };
}
