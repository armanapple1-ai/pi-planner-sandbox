/* Everything the train runs through: sky, ground, 5.1 snow-capped ridges, textured rock tunnel, track, stations and signals. */
import * as THREE from 'three';
import {LAYER, RAIL_TOP, HALF_GAUGE, sweep, cap, instancesAlong, basisAt, onLayer} from './track.js';
import {makeCanvas, toTexture, glowTexture, signTexture, gridTexture} from './labels.js';

export const FOG_COLOR = new THREE.Color('#0b1c31');
const hdr = (hex, k) => new THREE.Color(hex).multiplyScalar(k);

function sky() {
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      uZenith: {value: new THREE.Color('#02060d')},
      uHorizon: {value: FOG_COLOR.clone()},
      uGlow: {value: new THREE.Color('#1b4f8f')},
      uAhead: {value: new THREE.Vector2(1, -0.05).normalize()},
      uBehind: {value: new THREE.Vector2(-0.72, 0.7).normalize()},
    },
    vertexShader: `varying vec3 vDir;
      void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }`,
    fragmentShader: `uniform vec3 uZenith; uniform vec3 uHorizon; uniform vec3 uGlow; uniform vec2 uAhead; uniform vec2 uBehind; varying vec3 vDir;
      void main(){
        vec3 d = normalize(vDir); float h = max(d.y, 0.0);
        vec3 col = mix(uHorizon, uZenith, pow(h, 0.42));
        vec2 flat2 = normalize(d.xz + 1e-5);
        float toward = max(pow(max(dot(flat2, uAhead), 0.0), 3.0), 0.7 * pow(max(dot(flat2, uBehind), 0.0), 4.0));
        col += uGlow * exp(-h * 15.0) * (0.22 + 0.9 * toward);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(5200, 48, 24), material);
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;

  const count = 1600, pos = [], col = [];
  const c = new THREE.Color();
  for (let i = 0; i < count; i++) {
    const y = 0.04 + Math.random() ** 1.6 * 0.96, a = Math.random() * Math.PI * 2, r = Math.sqrt(1 - y * y);
    pos.push(Math.cos(a) * r * 4800, y * 4800, Math.sin(a) * r * 4800);
    c.set('#cfe0ff').multiplyScalar(0.25 + Math.random() * 0.75);
    col.push(c.r, c.g, c.b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const stars = new THREE.Points(g, new THREE.PointsMaterial({size: 1.7, sizeAttenuation: false, vertexColors: true, transparent: true, depthWrite: false, fog: false}));
  stars.renderOrder = -9;
  stars.frustumCulled = false;
  mesh.add(stars);
  return mesh;
}

/* 5.1 multi-band snow-dusted mountain ridges. */
function ridge(cx, cz, radius, base, amp, seed, bottom, top) {
  const pos = [], col = [], idx = [];
  const cb = new THREE.Color(bottom), ct = new THREE.Color(top), snow = new THREE.Color('#a9afb7'), tmp = new THREE.Color();
  const N = 320, K = 10;
  const noise = a => 0.5 * Math.sin(3 * a + seed) + 0.28 * Math.sin(7 * a + seed * 2.1)
    + 0.14 * Math.sin(17 * a + seed * 3.3) + 0.07 * Math.sin(43 * a + seed)
    + 0.035 * Math.sin(97 * a + seed * 5.2) + 0.018 * Math.sin(211 * a + seed * 1.7);

  for (let i = 0; i <= N; i++) {
    const a = i / N * Math.PI * 2;
    const n = noise(a);
    const h = Math.max(20, base + amp * n);
    const slope = noise(a + 0.003) - noise(a - 0.003);
    const shade = Math.min(1.3, Math.max(0.5, 0.82 + slope * 7));
    for (let k = 0; k <= K; k++) {
      const f = k / K;
      const y = -40 + (h + 40) * f;
      const r = radius * (1 - 0.07 * (1 - f)) + radius * 0.012 * Math.sin(a * 233 + k * 1.9 + seed) * f;
      const grain = 0.9 + 0.1 * Math.sin(a * 620 + k * 2.7 + seed * 7);
      tmp.copy(cb).lerp(ct, Math.pow(f, 1.3)).multiplyScalar((1 + (shade - 1) * f) * grain);
      const snowMix = Math.min(1, Math.max(0, (y - (base + amp * 0.5)) / (amp * 0.35)));
      if (snowMix > 0) tmp.lerp(snow, snowMix * snowMix * 0.85 * Math.min(1, shade));
      pos.push(cx + Math.cos(a) * r, y, cz + Math.sin(a) * r);
      col.push(tmp.r, tmp.g, tmp.b);
      if (i < N && k < K) {
        const cur = i * (K + 1) + k, nxt = (i + 1) * (K + 1) + k;
        idx.push(cur, cur + 1, nxt, cur + 1, nxt + 1, nxt);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return new THREE.Mesh(g, new THREE.MeshBasicMaterial({vertexColors: true, fog: false, side: THREE.DoubleSide}));
}

function rtoRockMap() {
  const [c, g] = makeCanvas(512, 512);
  g.fillStyle = '#8c8b87'; g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 46; i++) {
    const y = Math.random() * 560 - 24, h = 6 + Math.random() * 26;
    g.fillStyle = `rgba(${Math.random() < 0.5 ? '40,42,46' : '190,190,186'},${0.05 + Math.random() * 0.12})`;
    g.beginPath();
    g.moveTo(0, y);
    g.bezierCurveTo(170, y - 30 + Math.random() * 60, 340, y - 30 + Math.random() * 60, 512, y);
    g.lineTo(512, y + h);
    g.bezierCurveTo(340, y + h + Math.random() * 30, 170, y + h - Math.random() * 30, 0, y + h);
    g.fill();
  }
  for (let i = 0; i < 9000; i++) {
    const x = Math.random() * 512, y = Math.random() * 512;
    const v = Math.random() < 0.6 ? 30 + Math.random() * 50 : 150 + Math.random() * 80;
    g.fillStyle = `rgba(${v},${v},${v + 3},${0.08 + Math.random() * 0.22})`;
    g.fillRect(x, y, 1 + Math.random() * 3, 1 + Math.random() * 2);
  }
  const t = toTexture(c, {anisotropy: 8});
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(1 / 70, 1 / 70);
  return t;
}

function rtoRock(geometry) {
  const p = geometry.attributes.position, col = [];
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const h = Math.min(1, Math.max(0, y / 170));
    const n = Math.sin(x * 0.11 + z * 0.07) * Math.sin(x * 0.031 - z * 0.053 + y * 0.09);
    const v = (0.3 + 0.55 * h) * (0.85 + 0.15 * n);
    col.push(v, v, v * 1.03);
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return geometry;
}

const arch = (path, r, bottom, spring) => {
  path.moveTo(-r, bottom); path.lineTo(r, bottom); path.lineTo(r, spring);
  path.absarc(0, spring, r, 0, Math.PI, false); path.lineTo(-r, bottom);
  return path;
};
const lean = (geometry, k) => {
  const p = geometry.attributes.position;
  for (let i = 0; i < p.count; i++) p.setZ(i, p.getZ(i) - Math.max(0, p.getY(i)) * k);
  geometry.computeVertexNormals();
  return geometry;
};

/* A textured rock mountain with a lit tunnel mouth where the train first appears. */
function tunnel(route, s, glow) {
  const group = new THREE.Group();
  group.matrixAutoUpdate = false;
  group.matrix.copy(basisAt(route, s));

  const outline = new THREE.Shape();
  outline.moveTo(-1100, -12); outline.lineTo(1100, -12);
  for (let x = 1100; x >= -1100; x -= 25) {
    const h = 18 + 150 * Math.exp(-(((x + 60) / 340) ** 2)) + 26 * Math.sin(x * 0.013 + 1) + 12 * Math.sin(x * 0.041);
    outline.lineTo(x, Math.max(6, h));
  }
  outline.holes.push(arch(new THREE.Path(), 4.3, -9, 6.3));
  const slab = new THREE.ExtrudeGeometry(outline, {depth: 420, bevelEnabled: false, curveSegments: 18});
  slab.translate(0, 0, -420);
  const mountain = new THREE.Mesh(
    rtoRock(lean(slab, 0.55)),
    new THREE.MeshStandardMaterial({color: '#d2cfc7', map: rtoRockMap(), vertexColors: true, roughness: 1, flatShading: true, fog: false})
  );

  const frameShape = arch(new THREE.Shape(), 6.2, -1.5, 6.3);
  frameShape.holes.push(arch(new THREE.Path(), 4.3, -1.2, 6.3));
  const frame = new THREE.Mesh(lean(new THREE.ExtrudeGeometry(frameShape, {depth: 1.6, bevelEnabled: false, curveSegments: 24}), 0.55),
    new THREE.MeshStandardMaterial({color: '#1c2a3d', roughness: 0.8}));

  const ringShape = arch(new THREE.Shape(), 4.75, -1, 6.3);
  ringShape.holes.push(arch(new THREE.Path(), 4.42, -0.95, 6.3));
  const ringGeometry = lean(new THREE.ShapeGeometry(ringShape, 24), 0.55);
  ringGeometry.translate(0, 0, 1.62);
  const ring = new THREE.Mesh(ringGeometry, new THREE.MeshBasicMaterial({color: hdr('#3d8dff', 3)}));

  const lamps = new THREE.InstancedMesh(new THREE.BoxGeometry(0.1, 0.22, 1.4), new THREE.MeshBasicMaterial({color: hdr('#ffd9a3', 2.2)}), 26);
  const m = new THREE.Matrix4();
  for (let i = 0; i < 26; i++) {
    const side = i % 2 ? 1 : -1, z = -10 - Math.floor(i / 2) * 17;
    lamps.setMatrixAt(i, m.makeTranslation(side * 4.15, 3.8, z - 3.8 * 0.55));
  }
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({map: glow, color: '#2f7bff', transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false}));
  halo.position.set(0, 5, 3);
  halo.scale.setScalar(30);

  group.add(onLayer(mountain, LAYER.solid), onLayer(frame, LAYER.solid), onLayer(ring, LAYER.scenery), onLayer(lamps, LAYER.scenery), onLayer(halo, LAYER.scenery));
  return group;
}

function station(route, s, num, word, glow, materials) {
  const group = new THREE.Group();
  const p0 = s - 152, p1 = s + 14, c0 = s - 124, c1 = s - 8;
  const deck = [[1.78, 0], [9.6, 0], [9.6, 1.18], [1.78, 1.18]];
  group.add(
    new THREE.Mesh(sweep(route, p0, p1, [[[1.78, 1.18], [1.78, 0]], [[9.6, 1.18], [1.78, 1.18]], [[9.6, 0], [9.6, 1.18]]], 3), materials.platform),
    new THREE.Mesh(cap(route, p0, deck, false), materials.platform),
    new THREE.Mesh(cap(route, p1, deck, true), materials.platform),
  );
  const roof = [[2.5, 6.6], [10.4, 6.6], [10.4, 6.92], [2.5, 6.92]];
  group.add(
    new THREE.Mesh(sweep(route, c0, c1, [[[2.5, 6.6], [10.4, 6.6]], [[10.4, 6.6], [10.4, 6.92]], [[10.4, 6.92], [2.5, 6.92]], [[2.5, 6.92], [2.5, 6.6]]], 3), materials.canopy),
    new THREE.Mesh(cap(route, c0, roof, false), materials.canopy),
    new THREE.Mesh(cap(route, c1, roof, true), materials.canopy),
  );
  const columns = [];
  for (let x = c0 + 6; x < c1; x += 11) columns.push({s: x, right: 7.4, y: 1.18 + 2.71});
  group.add(instancesAlong(route, new THREE.BoxGeometry(0.28, 5.42, 0.28), materials.canopy, columns));
  onLayer(group, LAYER.solid);

  const lit = new THREE.Group();
  lit.add(
    new THREE.Mesh(sweep(route, p0, p1, [[[2.05, 1.19], [1.84, 1.19]]], 3), materials.edge),
    new THREE.Mesh(sweep(route, c0 + 2, c1 - 2, [[[3.0, 6.58], [3.5, 6.58]], [[7.6, 6.58], [8.1, 6.58]]], 3), materials.strip),
  );
  for (let x = c0 + 10; x < c1; x += 21) {
    const pool = new THREE.Sprite(materials.pool);
    const {p, r} = route.frame(x);
    pool.position.set(p.x + r.x * 5.2, 5.4, p.z + r.z * 5.2);
    pool.scale.set(16, 9, 1);
    lit.add(pool);
  }
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(10.5, 1.31).rotateY(Math.PI / 2), new THREE.MeshBasicMaterial({map: signTexture(num, word)}));
  sign.matrixAutoUpdate = false;
  sign.matrix.copy(basisAt(route, s - 66, 2.7, 5.75));
  lit.add(sign);
  onLayer(lit, LAYER.scenery);
  group.add(lit);
  return group;
}

function signal(route, s, glow, materials) {
  const group = new THREE.Group();
  const post = instancesAlong(route, new THREE.BoxGeometry(0.2, 5.3, 0.2), materials.under, [{s, right: 3.0, y: 2.65}]);
  const head = instancesAlong(route, new THREE.BoxGeometry(0.5, 1.3, 0.62), materials.under, [{s, right: 3.0, y: 5.75}]);
  group.add(onLayer(post, LAYER.solid), onLayer(head, LAYER.solid));
  const lamps = [5.45, 6.05].map(y => {
    const {p, r} = route.frame(s);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.17, 16, 10), new THREE.MeshBasicMaterial({color: '#200'}));
    lamp.position.set(p.x + r.x * 2.68, y, p.z + r.z * 2.68);
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({map: glow, color: '#000', transparent: true, blending: THREE.AdditiveBlending, depthWrite: false}));
    halo.position.copy(lamp.position);
    halo.scale.setScalar(2.6);
    group.add(onLayer(lamp, LAYER.scenery), onLayer(halo, LAYER.scenery));
    return {lamp, halo};
  });
  return {group, s, stop: lamps[0], go: lamps[1], level: 0};
}

function motes() {
  const N = 700, pos = [];
  for (let i = 0; i < N; i++) pos.push(Math.random() * 160 - 80, 0.5 + Math.random() * 26, Math.random() * 160 - 80);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: {uCenter: {value: new THREE.Vector3()}, uTime: {value: 0}, uColor: {value: new THREE.Color('#8fbfff')}, uScale: {value: 1}},
    vertexShader: `uniform vec3 uCenter; uniform float uTime; uniform float uScale; varying float vA;
      void main(){
        vec3 p = position + vec3(uTime * 0.7, sin(uTime * 0.4 + position.x) * 0.6, uTime * 0.25);
        p.xz = mod(p.xz - uCenter.xz + 80.0, 160.0) - 80.0 + uCenter.xz;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        vA = smoothstep(90.0, 20.0, -mv.z) * smoothstep(1.0, 6.0, -mv.z);
        gl_PointSize = uScale * 26.0 / -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `uniform vec3 uColor; varying float vA;
      void main(){ float d = length(gl_PointCoord - 0.5); float a = smoothstep(0.5, 0.0, d) * vA * 0.55; gl_FragColor = vec4(uColor * a, 1.0); }`,
  });
  const points = new THREE.Points(g, material);
  points.frustumCulled = false;
  return points;
}

function guidanceLights(route, from, to) {
  const list = [];
  for (let s = from; s < to; s += 12) for (const right of [-2.35, 2.35]) list.push({s, right, y: 0.3});
  const material = new THREE.ShaderMaterial({
    uniforms: {uHead: {value: 0}, uTime: {value: 0}, uColor: {value: new THREE.Color('#4a9bff')}, uFog: {value: FOG_COLOR}},
    vertexShader: `attribute float aS; uniform float uHead; uniform float uTime; varying float vGlow; varying float vFog;
      void main(){
        vec4 mv = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        float ahead = aS - uHead;
        float lane = smoothstep(-30.0, 0.0, ahead) * (1.0 - smoothstep(160.0, 520.0, ahead));
        float chase = pow(0.5 + 0.5 * cos((ahead - uTime * 70.0) * 0.045), 14.0);
        vGlow = 0.35 + lane * (1.2 + 3.5 * chase);
        vFog = exp(-length(mv.xyz) * 0.0028);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `uniform vec3 uColor; uniform vec3 uFog; varying float vGlow; varying float vFog;
      void main(){ gl_FragColor = vec4(mix(uFog, uColor * vGlow, vFog), 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const mesh = instancesAlong(route, new THREE.BoxGeometry(0.32, 0.09, 0.32), material, list);
  mesh.geometry.setAttribute('aS', new THREE.InstancedBufferAttribute(new Float32Array(list.map(l => l.s)), 1));
  return {mesh, material};
}

export function createWorld(route, stops) {
  const group = new THREE.Group();
  const glow = glowTexture();
  const materials = {
    ballast: new THREE.MeshStandardMaterial({color: '#1b2433', roughness: 1}),
    sleeper: new THREE.MeshStandardMaterial({color: '#2b3546', roughness: 0.9}),
    rail: new THREE.MeshStandardMaterial({color: '#aab8c9', roughness: 0.25, metalness: 0.35}),
    under: new THREE.MeshStandardMaterial({color: '#141c28', roughness: 0.7, metalness: 0.3}),
    platform: new THREE.MeshStandardMaterial({color: '#253448', roughness: 0.85}),
    canopy: new THREE.MeshStandardMaterial({color: '#1a2536', roughness: 0.55, metalness: 0.35}),
    edge: new THREE.MeshBasicMaterial({color: hdr('#cfe3ff', 1.6)}),
    strip: new THREE.MeshBasicMaterial({color: hdr('#ffe2b8', 2.4)}),
    pool: new THREE.SpriteMaterial({map: glow, color: '#ffcf93', transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false}),
    wire: new THREE.LineBasicMaterial({color: '#3c516d'}),
  };

  const skyDome = sky();
  group.add(onLayer(skyDome, LAYER.scenery));
  const grid = gridTexture();
  grid.repeat.set(300, 300);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(12000, 12000).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({color: '#1a2c45', map: grid, roughness: 0.95}));
  ground.position.set(1400, 0, 0);
  group.add(onLayer(ground, LAYER.scenery));
  group.add(onLayer(ridge(1400, 0, 5000, 300, 190, 1.3, '#16191e', '#4b5058'), LAYER.scenery));
  group.add(onLayer(ridge(1400, 0, 3900, 150, 120, 4.1, '#0d0f12', '#30343a'), LAYER.scenery));
  group.add(tunnel(route, stops.portal, glow));

  const end = route.length;
  group.add(onLayer(new THREE.Mesh(sweep(route, 0, end, [[[2.6, -0.05], [1.8, 0.25]], [[1.8, 0.25], [-1.8, 0.25]], [[-1.8, 0.25], [-2.6, -0.05]]], 3), materials.ballast), LAYER.scenery));
  const sleepers = [];
  for (let s = 0.4; s < end; s += 0.75) sleepers.push({s, y: 0.325});
  group.add(onLayer(instancesAlong(route, new THREE.BoxGeometry(0.26, 0.15, 2.5), materials.sleeper, sleepers), LAYER.scenery));
  for (const c of [-HALF_GAUGE, HALF_GAUGE]) {
    const w = 0.037;
    group.add(onLayer(new THREE.Mesh(sweep(route, 0, end, [[[c + w, 0.4], [c + w, RAIL_TOP]], [[c + w, RAIL_TOP], [c - w, RAIL_TOP]], [[c - w, RAIL_TOP], [c - w, 0.4]]], 2), materials.rail), LAYER.scenery));
  }
  const lights = guidanceLights(route, stops.portal + 6, end);
  group.add(onLayer(lights.mesh, LAYER.scenery));

  const masts = [], arms = [];
  for (let s = stops.portal + 24; s < end; s += 55) {
    const side = s > stops.bend.from - 30 && s < stops.bend.to + 30 ? -1 : 1;
    masts.push({s, right: side * 3.4, y: 3.6}); arms.push({s, right: side * 1.7, y: 6.95});
  }
  group.add(onLayer(instancesAlong(route, new THREE.BoxGeometry(0.24, 7.2, 0.24), materials.under, masts), LAYER.solid));
  group.add(onLayer(instancesAlong(route, new THREE.BoxGeometry(0.12, 0.12, 3.5), materials.under, arms), LAYER.solid));
  const wirePoints = [];
  for (let s = stops.portal - 4; s < end; s += 4) { const {p} = route.frame(s); wirePoints.push(new THREE.Vector3(p.x, 6.32, p.z)); }
  group.add(onLayer(new THREE.Line(new THREE.BufferGeometry().setFromPoints(wirePoints), materials.wire), LAYER.scenery));

  stops.stations.forEach((s, i) => group.add(station(route, s, stops.names[i][0], stops.names[i][1], glow, materials)));
  const signals = [stops.hero, ...stops.stations].map(s => signal(route, s + 16, glow, materials));
  for (const sig of signals) group.add(sig.group);

  const dust = motes();
  group.add(onLayer(dust, LAYER.scenery));

  const red = hdr('#ff3b47', 3), green = hdr('#34e39b', 3), dark = new THREE.Color('#1a0b0e'), darkGo = new THREE.Color('#081a12');
  const lit = new THREE.Color();
  return {
    group,
    setAnisotropy(n) { grid.anisotropy = n; grid.needsUpdate = true; },
    setPointScale(k) { dust.material.uniforms.uScale.value = k; },
    update(time, dt, head, speed, camera) {
      skyDome.position.copy(camera.position);
      lights.material.uniforms.uHead.value = head;
      lights.material.uniforms.uTime.value = time;
      dust.material.uniforms.uTime.value = time;
      dust.material.uniforms.uCenter.value.copy(camera.position);
      const k = 1 - Math.exp(-dt * 6);
      for (const sig of signals) {
        const d = sig.s - head;
        const go = d > 0 && (speed > 1.5 || d > 260);
        sig.level += ((go ? 1 : 0) - sig.level) * k;
        sig.stop.lamp.material.color.lerpColors(red, dark, sig.level);
        sig.stop.halo.material.color.copy(lit.set(red).multiplyScalar(0.35 * (1 - sig.level)));
        sig.go.lamp.material.color.lerpColors(darkGo, green, sig.level);
        sig.go.halo.material.color.copy(lit.set(green).multiplyScalar(0.35 * sig.level));
      }
    },
  };
}
