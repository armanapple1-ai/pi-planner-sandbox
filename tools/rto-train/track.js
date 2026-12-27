/* The route: one long curve that everything (train, rails, stations, camera) is placed along by arc length. */
import * as THREE from 'three';

export const UP = new THREE.Vector3(0, 1, 0);
export const RAIL_TOP = 0.56;
export const HALF_GAUGE = 0.7175;
/* 0: solid world (also occludes the train), 1: the train (front canvas), 2: background-only scenery. */
export const LAYER = {solid: 0, train: 1, scenery: 2};

/* After the last platform the line swings through a left-hand horseshoe, so the whole
   train can be seen at once from outside the curve. */
function horseshoe([px, pz], [dx, dz], radius, lead) {
  const len = Math.hypot(dx, dz), hx = dx / len, hz = dz / len;
  const lx = hz, lz = -hx;
  const ax = px + hx * lead, az = pz + hz * lead;
  const cx = ax + lx * radius, cz = az + lz * radius;
  const points = [[px + hx * lead / 2, pz + hz * lead / 2], [ax, az]];
  for (let i = 1; i <= 12; i++) {
    const a = i / 12 * Math.PI;
    points.push([cx - lx * radius * Math.cos(a) + hx * radius * Math.sin(a), cz - lz * radius * Math.cos(a) + hz * radius * Math.sin(a)]);
  }
  const [ex, ez] = points[points.length - 1];
  for (const d of [60, 150, 400, 700, 1000]) points.push([ex - hx * d, ez - hz * d]);
  return {points, apex: [cx + hx * radius, cz + hz * radius]};
}
const BEND = horseshoe([1480, 30], [150, 72], 85, 108);

// Plan view (x, z). The first leg is straight so the tunnel bore stays straight.
const ROUTE = [
  [-600, 560], [-510, 476],
  [-420, 392], [-330, 308], [-240, 224], [-150, 134], [-72, 52], [0, 0], [120, -30], [260, -26],
  [400, 20], [540, 74], [700, 84], [860, 32], [1010, -40], [1170, -72], [1330, -42], [1480, 30],
  ...BEND.points,
];

export function createRoute() {
  const curve = new THREE.CatmullRomCurve3(ROUTE.map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
  curve.arcLengthDivisions = 4000;
  const length = curve.getLength();
  const frame = (s, out = {p: new THREE.Vector3(), t: new THREE.Vector3(), r: new THREE.Vector3()}) => {
    const u = Math.min(1, Math.max(0, s / length));
    curve.getPointAt(u, out.p);
    curve.getTangentAt(u, out.t);
    out.t.y = 0; out.t.normalize();
    out.r.crossVectors(out.t, UP).normalize();
    return out;
  };
  const nearestS = (x, z) => {
    let best = 0, bestD = Infinity;
    const f = frame(0);
    for (let s = 0; s <= length; s += 1) {
      frame(s, f);
      const d = (f.p.x - x) ** 2 + (f.p.z - z) ** 2;
      if (d < bestD) { bestD = d; best = s; }
    }
    return best;
  };
  const apex = nearestS(...BEND.apex);
  const halfTurn = Math.PI * 85 / 2;
  return {curve, length, frame, nearestS, bend: {apex, from: apex - halfTurn, to: apex + halfTurn}};
}

/* Sweep flat faces along the route. Each face is a segment [[x0,y0],[x1,y1]] in (right offset, height);
   traverse the outline counter-clockwise as seen from behind so normals face outward. */
export function sweep(route, s0, s1, faces, step = 2) {
  const n = Math.max(1, Math.ceil((s1 - s0) / step));
  const frames = [];
  for (let i = 0; i <= n; i++) frames.push(route.frame(s0 + (s1 - s0) * i / n));
  const pos = [], uv = [], idx = [];
  for (const [[ax, ay], [bx, by]] of faces) {
    const base = pos.length / 3;
    frames.forEach(({p, r}, i) => {
      pos.push(p.x + r.x * ax, ay, p.z + r.z * ax, p.x + r.x * bx, by, p.z + r.z * bx);
      const along = (s1 - s0) * i / n;
      uv.push(along, 0, along, 1);
    });
    for (let i = 0; i < n; i++) {
      const a = base + i * 2;
      idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(idx);
  geometry.computeVertexNormals();
  return geometry;
}

/* A flat convex end cap for a swept outline (points counter-clockwise as seen from behind). */
export function cap(route, s, outline, facingForward) {
  const {p, r} = route.frame(s);
  const pos = outline.flatMap(([x, y]) => [p.x + r.x * x, y, p.z + r.z * x]);
  const idx = [];
  for (let i = 1; i < outline.length - 1; i++) idx.push(...(facingForward ? [0, i + 1, i] : [0, i, i + 1]));
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setIndex(idx);
  geometry.computeVertexNormals();
  return geometry;
}

/* Matrix placing an object at arc length s: local x along the track, local z to the right. */
export function placeAt(route, s, right, y, out = new THREE.Matrix4(), scale) {
  const {p, t} = route.frame(s);
  const q = new THREE.Quaternion().setFromAxisAngle(UP, Math.atan2(-t.z, t.x));
  const r = new THREE.Vector3().crossVectors(t, UP);
  const position = new THREE.Vector3(p.x + r.x * right, y, p.z + r.z * right);
  return out.compose(position, q, scale ?? new THREE.Vector3(1, 1, 1));
}

export function instancesAlong(route, geometry, material, list) {
  const mesh = new THREE.InstancedMesh(geometry, material, list.length);
  const m = new THREE.Matrix4();
  list.forEach(({s, right = 0, y = 0, scale}, i) => mesh.setMatrixAt(i, placeAt(route, s, right, y, m, scale)));
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();
  return mesh;
}

/* A basis at arc length s: local x = left of travel, y = up, z = forward. */
export function basisAt(route, s, right = 0, y = 0) {
  const {p, t, r} = route.frame(s);
  const left = r.clone().negate();
  return new THREE.Matrix4().makeBasis(left, UP, t).setPosition(p.x + r.x * right, y, p.z + r.z * right);
}

export function onLayer(object, layer) {
  object.traverse(o => o.layers.set(layer));
  return object;
}
