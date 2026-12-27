/* Scroll position -> ride state. Pure functions so the route can be tested without WebGL. */

export const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));

export function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/* T = k when stop k's centre sits in the middle of the viewport; fractional in between. */
export function timelineFromCenters(centers, viewportCenter) {
  const last = centers.length - 1;
  if (viewportCenter <= centers[0]) return 0;
  if (viewportCenter >= centers[last]) return last;
  let k = 0;
  while (k < last - 1 && viewportCenter >= centers[k + 1]) k++;
  return k + (viewportCenter - centers[k]) / (centers[k + 1] - centers[k]);
}

/* The train rests near each stop so its card can be read, then travels between stops. */
export function sampleTimeline(keys, T) {
  const t = clamp(T, 0, keys.length - 1);
  const k = Math.min(keys.length - 2, Math.floor(t));
  return {k, a: keys[k], b: keys[k + 1], f: smoothstep(0.08, 0.92, t - k)};
}

export function lerpKey(a, b, f) {
  if (typeof a === 'number') return a + (b - a) * f;
  const out = {};
  for (const name of Object.keys(a)) out[name] = lerpKey(a[name], b[name], f);
  return out;
}

/* Polar-angle camera interpolation (5.1 enhancement) so swings around the train stay smooth. */
export function rtoShot(a, b, f) {
  const out = lerpKey(a, b, f);
  const af = a.eye.f - a.look.f, al = a.eye.l - a.look.l;
  const bf = b.eye.f - b.look.f, bl = b.eye.l - b.look.l;
  const angA = Math.atan2(al, af);
  let dAng = Math.atan2(bl, bf) - angA;
  if (dAng > Math.PI) dAng -= 2 * Math.PI;
  else if (dAng < -Math.PI) dAng += 2 * Math.PI;
  const rA = Math.hypot(af, al);
  const r = rA + (Math.hypot(bf, bl) - rA) * f;
  const ang = angA + dAng * f;
  const uCurve = b.eye.u > a.eye.u ? 1 - (1 - f) * (1 - f) : f * f;
  out.eye = {
    f: out.look.f + Math.cos(ang) * r,
    l: out.look.l + Math.sin(ang) * r,
    u: Math.max(1.4, a.eye.u + (b.eye.u - a.eye.u) * uCurve),
  };
  return out;
}
