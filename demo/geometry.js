// Axioplex Layer 1 — measurement geometry (pure functions, no DOM).
// All angles are returned in the CLINICAL GONIOMETER CONVENTION:
// degrees from anatomical neutral (e.g. straight knee = 0° flexion).
// Landmarks follow the 33-point body layout of the on-device pose engine.

export const LM = {
  NOSE: 0, L_EYE: 2, R_EYE: 5, L_EAR: 7, R_EAR: 8,
  L_SH: 11, R_SH: 12, L_EL: 13, R_EL: 14, L_WR: 15, R_WR: 16,
  L_INDEX: 19, R_INDEX: 20,
  L_HIP: 23, R_HIP: 24, L_KNEE: 25, R_KNEE: 26, L_ANK: 27, R_ANK: 28,
  L_HEEL: 29, R_HEEL: 30, L_FOOT: 31, R_FOOT: 32,
};

// Left/right landmark pairs (used to swap sides when the engine mislabels them).
export const LR_PAIRS = [
  [1, 4], [2, 5], [3, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 16],
  [17, 18], [19, 20], [21, 22], [23, 24], [25, 26], [27, 28], [29, 30], [31, 32],
];

export const VIS_MIN = 0.5;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], (a[2] ?? 0) - (b[2] ?? 0)];
const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
const norm = (u) => Math.hypot(u[0], u[1], u[2]);
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, ((a[2] ?? 0) + (b[2] ?? 0)) / 2];
const DEG = 180 / Math.PI;

/** Unsigned angle between two vectors, degrees [0, 180]. */
export function vecAngle(u, v) {
  const n = norm(u) * norm(v);
  if (n === 0) return NaN;
  return Math.acos(Math.max(-1, Math.min(1, dot(u, v) / n))) * DEG;
}

/** Inner angle at b formed by a-b-c, degrees [0, 180]. */
export function innerAngle(a, b, c) {
  return vecAngle(sub(a, b), sub(c, b));
}

/** Clinical flexion from an inner 3-point angle: straight limb (180°) → 0°. */
export function flexionFromInner(inner) {
  return 180 - inner;
}

/** Image "up" in both image and world coordinates (y grows downward). */
export const UP = [0, -1, 0];

/**
 * Put the engine's landmarks into the person's anatomical left/right for the selected view.
 * pts: array of {x, y, z, v} in RAW (unmirrored) image coordinates.
 * Front view: the person's left appears on the image's right.
 * Back view: the person's left appears on the image's left.
 * Returns {pts, swapped}.
 */
export function correctSides(pts, view) {
  if (view !== 'front' && view !== 'back') return { pts, swapped: false };
  const { L_SH, R_SH, L_HIP, R_HIP } = LM;
  const ok = (i) => pts[i] && pts[i].v >= VIS_MIN;
  let lx = 0, rx = 0, n = 0;
  if (ok(L_SH) && ok(R_SH)) { lx += pts[L_SH].x; rx += pts[R_SH].x; n++; }
  if (ok(L_HIP) && ok(R_HIP)) { lx += pts[L_HIP].x; rx += pts[R_HIP].x; n++; }
  if (n === 0) return { pts, swapped: false };
  const leftIsOnImageRight = lx > rx;
  const expectLeftOnRight = view === 'front';
  if (leftIsOnImageRight === expectLeftOnRight) return { pts, swapped: false };
  const out = pts.slice();
  for (const [a, b] of LR_PAIRS) { out[a] = pts[b]; out[b] = pts[a]; }
  return { pts: out, swapped: true };
}

/**
 * Check that the person's orientation matches the selected view.
 * Returns null if fine, otherwise a short hint.
 */
export function orientationHint(pts, view) {
  const face = [LM.NOSE, LM.L_EYE, LM.R_EYE].map((i) => pts[i]?.v ?? 0);
  const faceVis = Math.min(...face);
  if (view === 'back' && faceVis > 0.85) return 'Check view: face away from the camera';
  // Side views: shoulders look wide when the person faces (or turns away from) the camera.
  const { L_SH, R_SH, L_HIP, R_HIP } = LM;
  if ((view === 'left' || view === 'right') && [L_SH, R_SH, L_HIP, R_HIP].every((i) => (pts[i]?.v ?? 0) >= VIS_MIN)) {
    const shW = Math.abs(pts[L_SH].x - pts[R_SH].x);
    const trunkH = Math.abs((pts[L_SH].y + pts[R_SH].y) / 2 - (pts[L_HIP].y + pts[R_HIP].y) / 2);
    if (trunkH > 0 && shW > 0.6 * trunkH) return 'Check view: turn sideways to the camera';
  }
  if (view === 'front' && Math.max(...face) < 0.3) return 'Check view: face the camera';
  return null;
}

/**
 * Compute the measurements valid for a view.
 * img: landmarks [{x,y,z,v}] (pixels, sides already corrected), world: [{x,y,z}] or null.
 * dim: '2d' | '3d'. view: 'front' | 'back' | 'left' | 'right'.
 * Returns [{id, label, region, side: 'L'|'R'|'C', value, approx, anchor, valid, note}]
 */
export function measure(img, world, view, dim = '2d') {
  const use3d = dim === '3d' && world;
  const P = (i) => (use3d ? [world[i].x, world[i].y, world[i].z] : [img[i].x, img[i].y, 0]);
  const vis = (...ids) => Math.min(...ids.map((i) => img[i]?.v ?? 0));
  const out = [];
  const push = (m) => out.push({ approx: false, note: '', ...m });

  if (view === 'left' || view === 'right') {
    const near = view === 'left' ? 'L' : 'R';
    const sides = [near, near === 'L' ? 'R' : 'L'];
    const trunkVis = vis(LM.L_SH, LM.R_SH, LM.L_HIP, LM.R_HIP);
    // Trunk line: use the near side's hip->shoulder.
    const nsh = near === 'L' ? LM.L_SH : LM.R_SH;
    const nhip = near === 'L' ? LM.L_HIP : LM.R_HIP;
    const near_ear = near === 'L' ? LM.L_EAR : LM.R_EAR;
    const trunk = sub(P(nsh), P(nhip));
    push({ id: 'trunk_flex', label: 'Trunk flexion', region: 'Neck & trunk', side: 'C',
      value: vecAngle(trunk, UP), anchor: nhip, valid: vis(nsh, nhip) >= VIS_MIN });
    push({ id: 'neck_flex', label: 'Neck flexion', region: 'Neck & trunk', side: near,
      value: vecAngle(trunk, sub(P(near_ear), P(nsh))), anchor: nsh, approx: true,
      valid: vis(nsh, nhip, near_ear) >= VIS_MIN });
    void trunkVis;
    for (const s of sides) {
      const L = s === 'L';
      const sh = L ? LM.L_SH : LM.R_SH, el = L ? LM.L_EL : LM.R_EL, wr = L ? LM.L_WR : LM.R_WR;
      const ix = L ? LM.L_INDEX : LM.R_INDEX;
      const hip = L ? LM.L_HIP : LM.R_HIP, kn = L ? LM.L_KNEE : LM.R_KNEE, an = L ? LM.L_ANK : LM.R_ANK;
      const he = L ? LM.L_HEEL : LM.R_HEEL, ft = L ? LM.L_FOOT : LM.R_FOOT;
      const far = s !== near;
      const ok = (...ids) => vis(...ids) >= VIS_MIN;
      const nm = L ? 'Left' : 'Right';
      const tr = sub(P(sh), P(hip));
      push({ id: `${s}_sh_flex`, label: `${nm} shoulder flexion`, region: 'Upper limb', side: s, far,
        value: vecAngle([-tr[0], -tr[1], -tr[2]], sub(P(el), P(sh))), anchor: sh, valid: ok(sh, hip, el) });
      push({ id: `${s}_el_flex`, label: `${nm} elbow flexion`, region: 'Upper limb', side: s, far,
        value: flexionFromInner(innerAngle(P(sh), P(el), P(wr))), anchor: el, valid: ok(sh, el, wr) });
      push({ id: `${s}_wr_flex`, label: `${nm} wrist flexion/extension`, region: 'Upper limb', side: s, far,
        value: vecAngle(sub(P(wr), P(el)), sub(P(ix), P(wr))), anchor: wr, approx: true, valid: ok(el, wr, ix) });
      push({ id: `${s}_hip_flex`, label: `${nm} hip flexion`, region: 'Lower limb', side: s, far,
        value: flexionFromInner(innerAngle(P(sh), P(hip), P(kn))), anchor: hip, valid: ok(sh, hip, kn) });
      push({ id: `${s}_knee_flex`, label: `${nm} knee flexion`, region: 'Lower limb', side: s, far,
        value: flexionFromInner(innerAngle(P(hip), P(kn), P(an))), anchor: kn, valid: ok(hip, kn, an) });
      push({ id: `${s}_ank_df`, label: `${nm} ankle dorsiflexion`, region: 'Lower limb', side: s, far,
        value: 90 - vecAngle(sub(P(kn), P(an)), sub(P(ft), P(he))), anchor: an, valid: ok(kn, an, he, ft),
        note: 'negative = plantarflexion' });
    }
    // Far side is shown greyed unless clearly visible.
    for (const m of out) if (m.far && m.valid) m.valid = vis(m.anchor) >= VIS_MIN;
    return out;
  }

  // Front or back view (frontal plane).
  const ok = (...ids) => vis(...ids) >= VIS_MIN;
  const msh = mid(P(LM.L_SH), P(LM.R_SH)), mhip = mid(P(LM.L_HIP), P(LM.R_HIP));
  const trunk = sub(msh, mhip);
  const horiz = (a, b) => {
    const v = sub(P(b), P(a));
    const ang = vecAngle(v, [1, 0, 0]);
    return Math.min(ang, 180 - ang);
  };
  push({ id: 'neck_tilt', label: 'Neck side tilt', region: 'Neck & trunk', side: 'C', approx: true,
    value: vecAngle(sub(P(LM.L_EAR), P(LM.R_EAR)), sub(P(LM.L_SH), P(LM.R_SH))), anchor: LM.NOSE,
    valid: ok(LM.L_EAR, LM.R_EAR, LM.L_SH, LM.R_SH) });
  push({ id: 'trunk_lean', label: 'Trunk lean (sideways)', region: 'Neck & trunk', side: 'C',
    value: vecAngle(trunk, UP), anchor: null, valid: ok(LM.L_SH, LM.R_SH, LM.L_HIP, LM.R_HIP) });
  push({ id: 'sh_tilt', label: 'Shoulder line tilt', region: 'Neck & trunk', side: 'C',
    value: horiz(LM.R_SH, LM.L_SH), anchor: null, valid: ok(LM.L_SH, LM.R_SH) });
  push({ id: 'pelvis_tilt', label: 'Pelvis line tilt', region: 'Neck & trunk', side: 'C',
    value: horiz(LM.R_HIP, LM.L_HIP), anchor: null, valid: ok(LM.L_HIP, LM.R_HIP) });
  const kneeVals = {};
  for (const s of ['L', 'R']) {
    const L = s === 'L', nm = L ? 'Left' : 'Right';
    const sh = L ? LM.L_SH : LM.R_SH, el = L ? LM.L_EL : LM.R_EL;
    const hip = L ? LM.L_HIP : LM.R_HIP, kn = L ? LM.L_KNEE : LM.R_KNEE, an = L ? LM.L_ANK : LM.R_ANK;
    const he = L ? LM.L_HEEL : LM.R_HEEL, ft = L ? LM.L_FOOT : LM.R_FOOT;
    push({ id: `${s}_sh_abd`, label: `${nm} shoulder abduction`, region: 'Upper limb', side: s,
      value: vecAngle([-trunk[0], -trunk[1], -trunk[2]], sub(P(el), P(sh))), anchor: sh,
      valid: ok(sh, el) && ok(LM.L_SH, LM.R_SH, LM.L_HIP, LM.R_HIP) });
    push({ id: `${s}_hip_abd`, label: `${nm} hip abduction/adduction`, region: 'Lower limb', side: s,
      value: vecAngle([-trunk[0], -trunk[1], -trunk[2]], sub(P(kn), P(hip))), anchor: hip, valid: ok(hip, kn) && ok(LM.L_SH, LM.R_SH) });
    // Knee in the frontal plane: never called "flexion" (a front view cannot measure true flexion).
    const kv = flexionFromInner(innerAngle(P(hip), P(kn), P(an)));
    // Valgus / varus direction: is the knee inside (toward the midline) of the hip-ankle line?
    const midX = (img[LM.L_HIP].x + img[LM.R_HIP].x) / 2;
    const t = (img[kn].y - img[hip].y) / ((img[an].y - img[hip].y) || 1);
    const lineX = img[hip].x + t * (img[an].x - img[hip].x);
    const inward = Math.abs(img[kn].x - midX) < Math.abs(lineX - midX);
    kneeVals[s] = kv;
    push({ id: `${s}_knee_front`, label: `${nm} knee angle (2D, front)`, region: 'Lower limb', side: s,
      value: kv, anchor: kn, valid: ok(hip, kn, an), note: inward ? 'knee inside hip–ankle line (valgus direction)' : 'knee outside hip–ankle line (varus direction)' });
    push({ id: `${s}_hip_front`, label: `${nm} hip angle (2D, front)`, region: 'Lower limb', side: s,
      value: flexionFromInner(innerAngle(P(sh), P(hip), P(kn))), anchor: null, valid: ok(sh, hip, kn) });
    // Foot turn-out seen from the front: 0° = toes pointing straight at the camera.
    push({ id: `${s}_foot`, label: `${nm} foot turn-out`, region: 'Lower limb', side: s, approx: true,
      value: vecAngle(sub(P(ft), P(he)), [0, 1, 0]), anchor: null, valid: ok(he, ft) });
  }
  if (kneeVals.L !== undefined && kneeVals.R !== undefined) {
    push({ id: 'knee_lr_diff', label: 'Knee left–right difference', region: 'Lower limb', side: 'C',
      value: Math.abs(kneeVals.L - kneeVals.R), anchor: null,
      valid: out.filter((m) => m.id.endsWith('_knee_front')).every((m) => m.valid) });
  }
  return out;
}
