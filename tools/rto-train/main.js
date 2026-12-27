/* Release Train welcome page. Standalone: does not load planner scripts or change saved data.
   Two stacked canvases put the headline between the world (behind) and the train (in front). */
import * as THREE from 'three';
import {createRoute, LAYER} from './track.js';
import {createWorld, FOG_COLOR} from './world.js';
import {createTrainV2 as createTrain} from './train.js';
import {mountBoard} from './board.js';
import {clamp, timelineFromCenters, sampleTimeline, rtoShot} from './timeline.js';

const reducedQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const reduced = () => !!reducedQuery?.matches;
const root = document.documentElement;
const STATIONS = [['01', 'SIGN IN'], ['02', 'CHOOSE YOUR TEAM'], ['03', 'PLAN STORIES'], ['04', 'BALANCE CAPACITY']];
const manifest = document.querySelector('.manifest');
const listed = [...document.querySelectorAll('[data-line]')].map(el => ({name: el.dataset.line, love: el.hasAttribute('data-love')}));
const LINES = listed.length ? listed
  : ['PLATFORM', 'PAYMENTS', 'CHANNELS', 'DATA'].map((name, i) => ({name, love: i === 0}));

/* ---------- Page: scroll timeline, route map, reveals, board ---------- */
const stops = [...document.querySelectorAll('[data-stop]')];
const routeNav = document.querySelector('.route');
const routeLinks = [...document.querySelectorAll('[data-route]')];
let centers = [];
let timeline = 0;

function updateRoute() {
  const active = Math.round(timeline);
  routeLinks.forEach((a, i) => { if (i === active) a.setAttribute('aria-current', 'step'); else a.removeAttribute('aria-current'); });
  routeNav?.style.setProperty('--progress', (timeline / Math.max(1, stops.length - 1)).toFixed(4));
}
function readScroll() {
  timeline = centers.length ? timelineFromCenters(centers, scrollY + innerHeight / 2) : 0;
  updateRoute();
}
function measure() {
  centers = stops.map(el => { const r = el.getBoundingClientRect(); return r.top + scrollY + r.height / 2; });
  readScroll();
}
addEventListener('scroll', readScroll, {passive: true});
new ResizeObserver(measure).observe(document.body);
measure();

const revealer = 'IntersectionObserver' in window && !reduced()
  ? new IntersectionObserver(entries => entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('is-in'); revealer.unobserve(e.target); } }), {threshold: 0.2})
  : null;
for (const el of document.querySelectorAll('.reveal')) revealer ? revealer.observe(el) : el.classList.add('is-in');

const boardEl = document.querySelector('.board');
if (boardEl) {
  const clockRow = boardEl.querySelector('[data-clock]');
  const hhmm = () => new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute: '2-digit'});
  if (clockRow) clockRow.dataset.flap = hhmm();
  const board = mountBoard(boardEl, {reduced});
  setTimeout(() => board.start(), reduced() ? 0 : 700);
  if (clockRow) {
    let last = clockRow.dataset.flap;
    setInterval(() => { const now = hhmm(); if (now !== last) { last = now; board.set(clockRow, now); } }, 10000);
  }
}

fetch('/api/version').then(r => r.ok ? r.json() : null).then(release => {
  if (release?.version) document.querySelector('#welcome-version').textContent = `v${release.version}`;
}).catch(() => {});

/* ---------- Scene ---------- */
function webgl() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); }
  catch { return false; }
}

/* Upgraded neutral-silver aerospace reflection dome matching the Pearl Flagship prototype. */
function nightEnvironment(renderer) {
  const env = new THREE.Scene();
  env.add(new THREE.Mesh(new THREE.SphereGeometry(50, 36, 18), new THREE.ShaderMaterial({
    side: THREE.BackSide,
    vertexShader: 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec3 vDir; void main(){ vec3 d = normalize(vDir);
      vec3 ground = vec3(.006, .009, .015), horizon = vec3(.075, .115, .195), zenith = vec3(.012, .020, .042);
      vec3 c = d.y > 0.0 ? mix(horizon, zenith, pow(d.y, .48)) : mix(horizon, ground, pow(-d.y, .35));
      gl_FragColor = vec4(c, 1.0); }`,
  })));
  const panel = (w, h, x, y, z, color, k) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({color: new THREE.Color(color).multiplyScalar(k), side: THREE.DoubleSide}));
    m.position.set(x, y, z); m.lookAt(0, 0, 0); env.add(m);
  };
  panel(88, 1.8, 0, 34, -10, '#f4f8ff', 5.2);
  panel(88, 1.2, 0, 24, 28, '#ffffff', 3.6);
  panel(76, 1.4, 0, 12, -38, '#d4e2f5', 2.2);
  panel(24, 24, -42, 9, -8, '#4e77b8', 0.9);
  panel(36, 8, 42, 7, 18, '#ffd49b', 0.9);
  panel(52, 1.1, 14, 4, -44, '#d8e4f5', 1.4);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const texture = pmrem.fromScene(env, 0.015).texture;
  pmrem.dispose();
  return texture;
}

function startScene() {
  const worldCanvas = document.getElementById('rto-world');
  const trainCanvas = document.getElementById('rto-train');
  const options = {antialias: true, powerPreference: 'high-performance'};
  const worldRenderer = new THREE.WebGLRenderer({canvas: worldCanvas, ...options});
  const trainRenderer = new THREE.WebGLRenderer({canvas: trainCanvas, alpha: true, premultipliedAlpha: true, ...options});
  for (const r of [worldRenderer, trainRenderer]) {
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.12;
    r.outputColorSpace = THREE.SRGBColorSpace;
  }
  worldRenderer.setClearColor(FOG_COLOR, 1);
  trainRenderer.setClearColor(0x000000, 0);
  trainRenderer.autoClear = false;

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(FOG_COLOR, 0.0019);
  const route = createRoute();
  const hero = route.nearestS(0, 0);
  const S = {hero, portal: route.nearestS(-250, 233), stations: [1, 2, 3, 4].map(k => hero + 330 * k), names: STATIONS, bend: route.bend};

  const hemi = new THREE.HemisphereLight('#7a9ed4', '#0b1220', 0.95);
  const moon = new THREE.DirectionalLight('#d6e5ff', 1.9);
  moon.position.set(-140, 420, -320);
  const rim = new THREE.DirectionalLight('#478bff', 1.35);
  rim.position.set(260, 140, 380);
  for (const light of [hemi, moon, rim]) { light.layers.enableAll(); scene.add(light); }

  const world = createWorld(route, S);
  const train = createTrain(route, LINES, 'pearl');
  scene.add(world.group, train.group);
  train.setEnvironment(nightEnvironment(trainRenderer));
  world.setAnisotropy(worldRenderer.capabilities.getMaxAnisotropy());

  const camera = new THREE.PerspectiveCamera(36, innerWidth / innerHeight, 0.5, 9000);
  const depthOnly = new THREE.MeshBasicMaterial({colorWrite: false});

  const HERO_WIDE = {train: S.hero, cam: S.hero, eye: {f: 16, l: 22.8, u: 5.1}, look: {f: -32.5, l: -27.6, u: 4.3}};
  const HERO_TALL = {train: S.hero, cam: S.hero, eye: {f: 26.5, l: 21.4, u: 3.2}, look: {f: 6.4, l: 8.9, u: 0}};
  const parked = S.bend.apex + train.length / 2;
  const FINAL_WIDE = {train: parked, cam: S.bend.apex, eye: {f: 3.3, l: -110.9, u: 150.1}, look: {f: 3.2, l: 43.8, u: 16.4}};
  const FINAL_TALL = {train: parked, cam: S.bend.apex, eye: {f: 20.3, l: -205.9, u: 159.9}, look: {f: 10, l: -57, u: -20.1}};
  const keys = [
    HERO_WIDE,
    {train: S.stations[0], cam: S.stations[0], eye: {f: -40, l: 34, u: 5}, look: {f: -52, l: 0, u: 4.5}},
    {train: S.stations[1], cam: S.stations[1], eye: {f: 34, l: 26, u: 17}, look: {f: -28, l: 2, u: 1.5}},
    {train: S.stations[2], cam: S.stations[2], eye: {f: -95, l: 34, u: 8}, look: {f: -45, l: 2, u: 3}},
    {train: S.stations[3], cam: S.stations[3], eye: {f: 17, l: 11, u: 1.7}, look: {f: -30, l: -1, u: 5.2}},
    FINAL_WIDE,
  ];

  const tags = manifest ? [...manifest.querySelectorAll('li')] : [];
  const tops = tags.map(() => new THREE.Vector3());
  tags.forEach((li, i) => li.style.setProperty('--i', i));
  let tagsOn = false;
  function updateTags() {
    const pinned = tags.length > 0 && innerWidth >= 760 && running;
    manifest?.classList.toggle('is-pinned', pinned);
    const show = pinned && !state.departing && timeline > 4.6 && Math.abs(state.head - keys[5].train) < 12;
    if (show !== tagsOn) { tagsOn = show; manifest.classList.toggle('is-live', show); }
    if (!pinned) return;
    train.coachTops(tops);
    tops.forEach((v, i) => {
      v.project(camera);
      tags[i].style.translate = `${((v.x + 1) / 2 * innerWidth).toFixed(1)}px ${((1 - v.y) / 2 * innerHeight).toFixed(1)}px`;
    });
  }

  const INTRO = 5.2, START = S.portal - 70;
  const state = {head: START, vel: 0, camS: S.hero, camVel: 0, intro: true, introT: 0, departing: false};
  const pointer = {x: 0, y: 0, sx: 0, sy: 0};
  const displays = [...document.querySelectorAll('.display')];
  const frameA = route.frame(0);
  const eye = new THREE.Vector3(), look = new THREE.Vector3(), side = new THREE.Vector3();
  let time = 0, dpr = Math.min(devicePixelRatio || 1, 1.5), slow = 0, running = false, shown = false;

  const spring = (x, v, target, w, dt) => { v += (w * w * (target - x) - 2 * w * v) * dt; return [x + v * dt, v]; };
  const place = (s, o, out) => {
    const {p, t, r} = route.frame(s, frameA);
    return out.set(p.x + t.x * o.f - r.x * o.l, o.u, p.z + t.z * o.f - r.z * o.l);
  };

  function settle() {
    const {a, b, f} = sampleTimeline(keys, reduced() ? 0 : timeline);
    const key = rtoShot(a, b, f);
    state.prog = reduced() ? 0 : timeline; state.progVel = 0;
    state.intro = false; state.departing = false;
    state.head = key.train; state.vel = 0; state.camS = key.cam; state.camVel = 0;
  }
  state.prog = timeline;
  state.progVel = 0;
  if (reduced() || timeline > 0.05) settle();

  function step(dt) {
    if (reduced()) { state.prog = 0; state.progVel = 0; }
    else [state.prog, state.progVel] = spring(state.prog, state.progVel, timeline, 5.5, dt);
    const {a, b, f} = sampleTimeline(reduced() ? keys.slice(0, 2) : keys, state.prog);
    const key = rtoShot(a, b, f);
    if (state.intro) {
      state.introT += dt;
      const p = clamp(state.introT / INTRO);
      const prev = state.head;
      state.head = START + (key.train - START) * (1 - (1 - p) ** 3);
      state.vel = dt ? (state.head - prev) / dt : 0;
      if (p >= 1 || timeline > 0.05) state.intro = false;
    } else if (state.departing) {
      state.vel += 120 * dt;
      state.head += state.vel * dt;
    } else {
      [state.head, state.vel] = spring(state.head, state.vel, key.train, 2.3, dt);
    }
    if (!state.departing) [state.camS, state.camVel] = spring(state.camS, state.camVel, key.cam, 3.2, dt);
    train.update(state.head, reduced() ? 0 : time);
    world.update(time, dt, state.head, Math.abs(state.vel), camera);

    const aspect = innerWidth / innerHeight;
    const pull = aspect < 1 ? 1 + (1 - aspect) * 1.6 : 1;
    place(state.camS, key.look, look);
    place(state.camS, key.eye, eye);
    eye.sub(look).multiplyScalar(pull).add(look);
    pointer.sx += (pointer.x - pointer.sx) * Math.min(1, dt * 3);
    pointer.sy += (pointer.y - pointer.sy) * Math.min(1, dt * 3);
    camera.position.copy(eye);
    camera.lookAt(look);
    side.setFromMatrixColumn(camera.matrixWorld, 0);
    camera.position.addScaledVector(side, pointer.sx * 1.4 + Math.sin(time * 0.23) * 0.25);
    camera.position.y += -pointer.sy * 0.7 + Math.sin(time * 0.31) * 0.12;
    camera.lookAt(look);
    const fov = (aspect < 1 ? 44 : 36) + Math.min(5, Math.abs(state.vel) * 0.025);
    if (Math.abs(camera.fov - fov) > 0.01) { camera.fov = fov; camera.updateProjectionMatrix(); }
    for (const d of displays) d.style.translate = `${(-pointer.sx * 12).toFixed(2)}px ${(-pointer.sy * 7).toFixed(2)}px`;
    camera.updateMatrixWorld();
    updateTags();
  }

  function render() {
    camera.layers.set(LAYER.solid);
    camera.layers.enable(LAYER.scenery);
    worldRenderer.render(scene, camera);
    trainRenderer.clear();
    camera.layers.set(LAYER.solid);
    scene.overrideMaterial = depthOnly;
    trainRenderer.render(scene, camera);
    scene.overrideMaterial = null;
    camera.layers.set(LAYER.train);
    trainRenderer.render(scene, camera);
    if (!shown) { shown = true; root.classList.add('scene-ready'); }
  }

  function resize() {
    for (const r of [worldRenderer, trainRenderer]) { r.setPixelRatio(dpr); r.setSize(innerWidth, innerHeight, false); }
    keys[0] = innerWidth < innerHeight ? HERO_TALL : HERO_WIDE;
    keys[5] = innerWidth < innerHeight ? FINAL_TALL : FINAL_WIDE;
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    world.setPointScale(dpr * innerHeight / 900);
    if (!running) { step(0); render(); }
  }

  let last = 0;
  function frame(now) {
    const dt = last ? Math.min((now - last) / 1000, 0.05) : 1 / 60;
    last = now;
    time += dt;
    slow = dt > 1 / 38 ? slow + 1 : Math.max(0, slow - 0.5);
    if (slow > 50 && dpr > 0.75) { dpr = Math.max(0.75, dpr - 0.25); slow = 0; resize(); }
    step(dt);
    render();
  }
  function play() {
    if (running || reduced() || document.hidden) return;
    running = true; last = 0;
    worldRenderer.setAnimationLoop(frame);
  }
  function pause() { running = false; worldRenderer.setAnimationLoop(null); updateTags(); }

  addEventListener('resize', resize);
  addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse') return;
    pointer.x = e.clientX / innerWidth * 2 - 1;
    pointer.y = e.clientY / innerHeight * 2 - 1;
  }, {passive: true});
  document.addEventListener('visibilitychange', () => (document.hidden ? pause() : play()));
  reducedQuery?.addEventListener?.('change', () => { if (reduced()) { pause(); settle(); resize(); } else play(); });
  addEventListener('pageshow', e => { if (e.persisted) { settle(); if (!running) resize(); } });

  for (const link of document.querySelectorAll('a.get-started')) {
    link.addEventListener('click', e => {
      if (!running || state.departing || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      state.intro = false; state.departing = true; state.vel = Math.max(state.vel, 4);
      const go = window.PIPlannerNavigation?.go ?? (href => location.assign(href));
      setTimeout(() => go(link.href), 900);
    });
  }

  resize();
  play();
}

if (webgl()) {
  try { startScene(); }
  catch (error) { console.warn('Release train scene unavailable:', error); root.classList.add('no-webgl'); }
} else {
  root.classList.add('no-webgl');
}
