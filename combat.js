/* =====================================================================
   combat.js: gesture recognition + cursed technique combat
   ---------------------------------------------------------------------
   Pipeline (every rendered frame):

     PoseSource.read()      21 joints per hand (rig frame), from XR hands,
           │                MediaPipe webcam, or the keyboard simulator
           ▼
     computeFeatures()      scale-free numbers: finger curl (joint angles),
           │                fingertip distances / palm size, palm normal
           ▼
     GestureRecognizer      soft-scored static signs (PINCH, FIST, OPEN, BLADE)
           │                with debounce + hysteresis → start/end events
           ▼
     TECHNIQUES[character]  sequences + motion → Blue / Red / Dismantle / Cleave
           │                (cooldown + CE checks, CE-scaled damage)
           ▼
     projectiles, fields,   fixed-step physics for enemies and rubble,
     particles              Three.js point-particle effects
   ===================================================================== */
import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _home = new THREE.Vector3();

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smoothstep = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
const smoothAlpha = (dt, tau) => (tau <= 0 ? 1 : 1 - Math.exp(-dt / tau));
/** Soft predicates: 1 when clearly satisfied, 0 when clearly not, smooth over width w. */
const below = (x, t, w = 0.1) => 1 - smoothstep((x - (t - w / 2)) / w);
const above = (x, t, w = 0.1) => smoothstep((x - (t - w / 2)) / w);
const rand = (a, b) => a + Math.random() * (b - a);
function randUnit(v) {
  const u = Math.random() * 2 - 1, th = Math.random() * 2 * Math.PI, s = Math.sqrt(1 - u * u);
  return v.set(s * Math.cos(th), u, s * Math.sin(th));
}

/* =====================================================================
   1. HAND SKELETON: MediaPipe's 21-point layout is the common format
   ===================================================================== */
export const J = {
  WRIST: 0,
  THUMB_CMC: 1, THUMB_MCP: 2, THUMB_IP: 3, THUMB_TIP: 4,
  INDEX_MCP: 5, INDEX_PIP: 6, INDEX_DIP: 7, INDEX_TIP: 8,
  MIDDLE_MCP: 9, MIDDLE_PIP: 10, MIDDLE_DIP: 11, MIDDLE_TIP: 12,
  RING_MCP: 13, RING_PIP: 14, RING_DIP: 15, RING_TIP: 16,
  PINKY_MCP: 17, PINKY_PIP: 18, PINKY_DIP: 19, PINKY_TIP: 20,
};

/** WebXR joint names in the same order (XR's extra metacarpal joints are skipped). */
export const XR_JOINT_NAMES = [
  'wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  ...['index', 'middle', 'ring', 'pinky'].flatMap((f) => [
    `${f}-finger-phalanx-proximal`, `${f}-finger-phalanx-intermediate`,
    `${f}-finger-phalanx-distal`, `${f}-finger-tip`,
  ]),
];

const FINGER_CHAINS = [[5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];

/* =====================================================================
   2. FEATURES: joint angles and fingertip distances
   ===================================================================== */

/** Angle (rad) between bone p0→p1 and bone p1→p2: 0 = straight. */
function bendAngle(p0, p1, p2) {
  _a.subVectors(p1, p0);
  _b.subVectors(p2, p1);
  const d = _a.length() * _b.length();
  return d < 1e-9 ? 0 : Math.acos(clamp(_a.dot(_b) / d, -1, 1));
}

/**
 * All distances are divided by palm size (wrist → middle MCP), so thresholds
 * work for any hand size and any webcam distance.
 */
export function computeFeatures(j, side, f = {}) {
  const palm = Math.max(j[J.WRIST].distanceTo(j[J.MIDDLE_MCP]), 1e-3);
  f.palmSize = palm;
  f.curl ??= [0, 0, 0, 0];
  f.curlAngle ??= [0, 0, 0, 0];
  f.curlReach ??= [0, 0, 0, 0];
  FINGER_CHAINS.forEach(([m, p, d, t], i) => {
    // (a) Joint angles: sum of flexion at MCP, PIP, DIP. Straight ≈ 0.25 rad (wrist→MCP offset), fist ≈ 4 rad.
    const total = bendAngle(j[J.WRIST], j[m], j[p]) + bendAngle(j[m], j[p], j[d]) + bendAngle(j[p], j[d], j[t]);
    f.curlAngle[i] = clamp((total - 0.25) / 3.5, 0, 1);
    // (b) Reach: MCP→tip straight-line distance over finger length. 1 = straight, ≈0.4 = fist.
    //     Angles on 2 cm bones amplify jitter; this ratio doesn't, so the two are fused.
    const len = j[m].distanceTo(j[p]) + j[p].distanceTo(j[d]) + j[d].distanceTo(j[t]);
    f.curlReach[i] = clamp((1 - j[m].distanceTo(j[t]) / Math.max(len, 1e-4)) / 0.55, 0, 1);
    f.curl[i] = 0.5 * f.curlAngle[i] + 0.5 * f.curlReach[i];
  });
  f.pinch = j[J.THUMB_TIP].distanceTo(j[J.INDEX_TIP]) / palm;      // thumb tip ↔ index tip
  f.thumbTuck = j[J.THUMB_TIP].distanceTo(j[J.MIDDLE_PIP]) / palm; // thumb wrapped over fingers
  f.thumbOut = j[J.THUMB_TIP].distanceTo(j[J.INDEX_MCP]) / palm;   // thumb abducted
  f.spread = j[J.INDEX_TIP].distanceTo(j[J.PINKY_TIP]) / palm;

  f.palmCenter ??= new THREE.Vector3();
  f.palmCenter.copy(j[J.WRIST]).add(j[J.MIDDLE_MCP]).multiplyScalar(0.5);
  f.pinchPoint ??= new THREE.Vector3();
  f.pinchPoint.copy(j[J.THUMB_TIP]).add(j[J.INDEX_TIP]).multiplyScalar(0.5);

  // Palm normal (direction the palm faces): (index MCP − wrist) × (pinky MCP − wrist), mirrored for left
  _a.subVectors(j[J.INDEX_MCP], j[J.WRIST]);
  _b.subVectors(j[J.PINKY_MCP], j[J.WRIST]);
  f.palmNormal ??= new THREE.Vector3();
  if (side === 'right') f.palmNormal.crossVectors(_a, _b); else f.palmNormal.crossVectors(_b, _a);
  f.palmNormal.normalize();

  // Finger crossing: project (middle tip − index tip) on the hand's lateral axis (pinky → index side).
  // Normally the middle tip sits on the pinky side (negative); crossed over the index it flips positive.
  _a.subVectors(j[J.INDEX_MCP], j[J.PINKY_MCP]).normalize();
  f.cross = _b.subVectors(j[J.MIDDLE_TIP], j[J.INDEX_TIP]).dot(_a) / palm;
  f.tipGap = j[J.MIDDLE_TIP].distanceTo(j[J.INDEX_TIP]) / palm;
  return f;
}

/**
 * One Euro filter (Casiez et al. 2012) for a 3D point: heavy smoothing when the
 * joint is still (kills jitter), light smoothing when it moves fast (no lag).
 *   α(fc) = 1 / (1 + 1/(2π·fc·dt)),   fc = minCutoff + β·|ẋ|
 */
class OneEuroVec {
  constructor(beta = 4, dCutoff = 1) {
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = new THREE.Vector3();
    this.dx = new THREE.Vector3();
    this.ready = false;
  }
  static alpha(dt, fc) { return 1 / (1 + 1 / (2 * Math.PI * fc * dt)); }
  reset() { this.ready = false; }
  filter(v, dt, minCutoff) {
    if (!this.ready || dt <= 0) {
      if (!this.ready) { this.x.copy(v); this.dx.set(0, 0, 0); this.ready = true; }
      return this.x;
    }
    _d.subVectors(v, this.x).divideScalar(dt);
    this.dx.lerp(_d, OneEuroVec.alpha(dt, this.dCutoff));
    const fc = minCutoff + this.beta * this.dx.length();
    return this.x.lerp(v, OneEuroVec.alpha(dt, fc));
  }
}

/* =====================================================================
   3. STATIC SIGNS: each returns a confidence in [0, 1]
   Every constraint is soft, and they multiply, so one clearly wrong
   finger drives the whole score to 0.
   ===================================================================== */
export const GESTURES = {
  // Gojo "Blue": index and thumb tips touching, other three fingers relaxed or out
  PINCH: (f) =>
    below(f.pinch, 0.25, 0.12) *
    above(f.curl[0], 0.2, 0.15) *
    below(f.curl[1], 0.5, 0.2) * below(f.curl[2], 0.55, 0.2) * below(f.curl[3], 0.6, 0.2),

  // Closed fist: all four fingers curled, thumb wrapped over them
  FIST: (f) =>
    above(f.curl[0], 0.65, 0.15) * above(f.curl[1], 0.65, 0.15) *
    above(f.curl[2], 0.65, 0.15) * above(f.curl[3], 0.6, 0.15) *
    below(f.thumbTuck, 0.7, 0.2),

  // Open palm: all fingers straight, thumb out
  OPEN: (f) =>
    below(f.curl[0], 0.3, 0.15) * below(f.curl[1], 0.3, 0.15) *
    below(f.curl[2], 0.3, 0.15) * below(f.curl[3], 0.35, 0.15) *
    above(f.thumbOut, 0.5, 0.15),

  // Sukuna's knife hand: four fingers straight (thumb free)
  BLADE: (f) =>
    below(f.curl[0], 0.3, 0.15) * below(f.curl[1], 0.3, 0.15) *
    below(f.curl[2], 0.3, 0.15) * below(f.curl[3], 0.35, 0.15),

  // Gojo's domain sign (per hand): index + middle up with the middle crossed over the index,
  // ring + pinky folded
  CROSSED: (f) =>
    below(f.curl[0], 0.35, 0.15) * below(f.curl[1], 0.35, 0.15) *
    above(f.curl[2], 0.55, 0.15) * above(f.curl[3], 0.55, 0.15) *
    above(f.cross, 0.05, 0.08) * below(f.tipGap, 0.4, 0.15),

  // Half of Sukuna's Enma mudra (per hand): index + pinky up, middle + ring folded.
  // The two-hand part (palms facing, touching) is checked in domain.js.
  ENMA_HALF: (f) =>
    below(f.curl[0], 0.35, 0.15) * above(f.curl[1], 0.55, 0.15) *
    above(f.curl[2], 0.55, 0.15) * below(f.curl[3], 0.4, 0.15),
};

/**
 * Debounce + hysteresis. A sign becomes active only after its score stays ≥ enter
 * for minSamples consecutive samples AND minHold seconds; it ends when the score
 * stays below exit for exitSamples samples. Emits {type:'start'|'end', gesture, duration, lost}.
 */
export class GestureRecognizer {
  constructor({ enter = 0.85, exit = 0.5, minSamples = 3, minHold = 0.06, exitSamples = 2 } = {}) {
    Object.assign(this, { enter, exit, minSamples, minHold, exitSamples });
    this.tracks = Object.fromEntries(Object.keys(GESTURES).map((g) =>
      [g, { score: 0, streak: 0, since: 0, active: false, activeSince: 0, lowStreak: 0 }]));
  }

  update(features, t) {
    const events = [];
    for (const [name, fn] of Object.entries(GESTURES)) {
      const tr = this.tracks[name];
      const s = (tr.score = fn(features));
      if (!tr.active) {
        if (s >= this.enter) {
          if (tr.streak === 0) tr.since = t;
          tr.streak++;
          if (tr.streak >= this.minSamples && t - tr.since >= this.minHold) {
            tr.active = true;
            tr.activeSince = tr.since;
            events.push({ type: 'start', gesture: name, time: t });
          }
        } else tr.streak = 0;
      } else if (s < this.exit) {
        if (++tr.lowStreak >= this.exitSamples) {
          tr.active = false;
          tr.streak = tr.lowStreak = 0;
          events.push({ type: 'end', gesture: name, time: t, duration: t - tr.activeSince });
        }
      } else tr.lowStreak = 0;
    }
    return events;
  }

  /** Hand lost or source switched: end everything, flagged so charges are cancelled not fired. */
  reset(t) {
    const events = [];
    for (const [name, tr] of Object.entries(this.tracks)) {
      if (tr.active) events.push({ type: 'end', gesture: name, time: t, duration: t - tr.activeSince, lost: true });
      Object.assign(tr, { score: 0, streak: 0, active: false, lowStreak: 0 });
    }
    return events;
  }

  isActive(name) { return this.tracks[name].active; }
  heldFor(name, t) { const tr = this.tracks[name]; return tr.active ? t - tr.activeSince : 0; }
  score(name) { return this.tracks[name].score; }
}

/* =====================================================================
   4. DAMAGE: Cursed Energy scaling
   D = B · c^0.8 · (0.75 + 0.5·e) · falloff / defense  +  adaptive · targetMaxHP · c^0.8
     B = attack base damage, c = charge (0..1), e = caster CE fraction BEFORE paying
   A full-CE sorcerer hits 1.25×, a drained one 0.75×. Charging is sub-linear
   so a half charge is still worth ~57 %.
   ===================================================================== */
export function computeDamage(base, { charge = 1, ceFraction = 1, targetDefense = 1, falloff = 1, adaptive = 0, targetMaxHP = 0 } = {}) {
  const c = Math.pow(clamp(charge, 0, 1), 0.8);
  const ceMult = 0.75 + 0.5 * clamp(ceFraction, 0, 1);
  return (base * c * ceMult * falloff) / targetDefense + adaptive * targetMaxHP * c;
}

/* =====================================================================
   5. POSE SOURCES: read(sample) fills 21 rig-frame joints per hand
   ===================================================================== */
export function createPoseSample() {
  const hand = () => ({ valid: false, joints: Array.from({ length: 21 }, () => new THREE.Vector3()) });
  return { sourceId: null, time: 0, tau: 0.03, head: { pos: new THREE.Vector3(), yaw: 0 }, left: hand(), right: hand() };
}

function readHead(camera, head) {
  head.pos.copy(camera.position);
  _a.set(0, 0, -1).applyQuaternion(camera.quaternion);
  head.yaw = Math.atan2(-_a.x, -_a.z);
}
/** body frame (x right, y up, -z facing; origin at head) → rig frame */
function bodyToRig(target, head, x, y, z) {
  return target.set(x, y, z).applyAxisAngle(UP, head.yaw).add(head.pos);
}

/**
 * Controllers have no fingers, so their buttons choose a hand shape and the grip pose places it:
 *   nothing held = open hand · trigger = pinch · trigger + grip = fist · grip only = relaxed
 *   A / X (or B / Y) = the character's domain hand sign (crossed fingers, or Enma mudra facing in)
 * The real recogniser then runs on these joints, so every technique works the same way.
 */
export function controllerShape(gamepad, domainStyle) {
  const b = gamepad?.buttons ?? [];
  const on = (i) => !!b[i] && (b[i].pressed || b[i].value > 0.5);
  if (on(4) || on(5)) {
    if (domainStyle === 'gojo') return { shape: HAND_SHAPES.CROSSED, orient: 'up' };
    if (domainStyle === 'sukuna') return { shape: HAND_SHAPES.ENMA, orient: 'facein' };
  }
  if (on(0) && on(1)) return { shape: HAND_SHAPES.FIST, orient: 'up' };
  if (on(0)) return { shape: HAND_SHAPES.PINCH, orient: 'up' };
  if (on(1)) return { shape: HAND_SHAPES.RELAXED, orient: 'up' };
  return { shape: HAND_SHAPES.OPEN, orient: 'up' };
}

/** WebXR articulated hands, or controllers turned into hand poses. Reuses XRHandSource's handedness → index map. */
export class XRPoseSource {
  constructor(renderer, camera, xrHandSource) {
    this.id = 'xr';
    this.domainStyle = null; // set per battle: which domain sign A / X makes
    this.gamepads = { left: null, right: null };
    Object.assign(this, { renderer, camera, xrHandSource });
    for (let i = 0; i < 2; i++) {
      const c = renderer.xr.getController(i);
      c.addEventListener('connected', (e) => {
        if (e.data.handedness in this.gamepads) this.gamepads[e.data.handedness] = e.data.hand ? null : e.data.gamepad ?? null;
      });
      c.addEventListener('disconnected', (e) => {
        if (e.data?.handedness in this.gamepads) this.gamepads[e.data.handedness] = null;
      });
    }
  }
  read(out) {
    const xr = this.renderer.xr;
    if (!xr.isPresenting) return false;
    out.sourceId = this.id;
    out.time = performance.now() / 1000;
    out.tau = 0.03;
    readHead(this.camera, out.head);
    for (const side of ['left', 'right']) {
      const h = out[side];
      h.valid = false;
      const i = this.xrHandSource.index[side];
      if (i < 0) continue;
      const gp = this.gamepads[side];
      if (gp) { // controller: synthesise the hand around the grip
        const grip = xr.getControllerGrip(i);
        if (!grip.visible) continue;
        const { shape, orient } = controllerShape(gp, this.domainStyle);
        // The grip origin is the centre of the closed hand; the wrist sits ~5 cm below it
        placeHandAt(h.joints, shape, side, _a.copy(grip.position).add(_b.set(0, -0.05, 0)), orient, out.head.yaw);
        h.valid = true;
        continue;
      }
      const joints = xr.getHand(i).joints;
      if (!joints) continue;
      let ok = true;
      for (let k = 0; k < 21 && ok; k++) {
        const jn = joints[XR_JOINT_NAMES[k]];
        if (!jn || !jn.visible) ok = false;
        else h.joints[k].copy(jn.position); // hand group is identity under the rig → rig-local
      }
      h.valid = ok;
    }
    // Two controllers can't press "palms together" as closely as bare hands. For the Enma mudra
    // (both in the face-in sign) within 35 cm, close the gap so the palms meet between them.
    const L = out.left, R = out.right;
    if (this.gamepads.left && this.gamepads.right && L.valid && R.valid
      && controllerShape(this.gamepads.left, this.domainStyle).orient === 'facein'
      && controllerShape(this.gamepads.right, this.domainStyle).orient === 'facein') {
      const gap = _a.subVectors(R.joints[J.MIDDLE_MCP], L.joints[J.MIDDLE_MCP]);
      const d = gap.length();
      if (d < 0.35 && d > 0.06) {
        gap.multiplyScalar((d - 0.06) / (2 * d)); // move each hand half the excess toward the other
        for (const p of L.joints) p.add(gap);
        for (const p of R.joints) p.sub(gap);
      }
    }
    return true; // in VR, never fall back to keyboard even if hands are momentarily lost
  }
}

/** Webcam joints from MediaPipeHandSource (locomotion.js), which stores body-frame poses. */
export class WebcamPoseSource {
  constructor(mediaPipeSource, camera) {
    this.id = 'webcam';
    this.mp = mediaPipeSource;
    this.camera = camera;
  }
  read(out) {
    const mp = this.mp;
    if (!mp.running || !mp.latestTime) return false;
    out.sourceId = this.id;
    out.time = mp.latestTime;
    out.tau = 0.06;
    readHead(this.camera, out.head);
    for (const side of ['left', 'right']) {
      const p = mp.pose[side];
      out[side].valid = !!p;
      if (p) p.forEach((q, k) => bodyToRig(out[side].joints[k], out.head, q.x, q.y, q.z));
    }
    return true;
  }
}

/* ---------- Procedural hand (forward kinematics) for the simulator ---------- */
// Right hand, local frame: wrist at origin, fingers along +y, palm facing -z.
const FINGER_MODEL = [ // MCP x, MCP y, phalanx lengths (m)
  [-0.022, 0.090, [0.040, 0.025, 0.020]],
  [-0.002, 0.093, [0.045, 0.028, 0.022]],
  [0.018, 0.088, [0.042, 0.026, 0.021]],
  [0.035, 0.080, [0.033, 0.020, 0.019]],
];
const FLEX_DEG = [85, 100, 70]; // MCP, PIP, DIP at full curl
const THUMB_CMC = new THREE.Vector3(-0.025, 0.025, -0.01);
const THUMB_OPEN_DIR = new THREE.Vector3(-0.7, 0.7, -0.15).normalize();
const THUMB_LEN = [0.04, 0.032, 0.025];

export const HAND_SHAPES = {
  RELAXED: { curls: [0.35, 0.4, 0.45, 0.5], thumb: 0.5 },
  PINCH: { curls: [0.45, 0.1, 0.1, 0.1], pinch: 1 },
  FIST: { curls: [1, 1, 1, 1], thumb: 1 },
  OPEN: { curls: [0, 0, 0, 0], thumb: 0, spread: 1 },
  BLADE: { curls: [0.05, 0.05, 0.05, 0.05], thumb: 0.6 },
  CROSSED: { curls: [0.05, 0.05, 1, 1], thumb: 1, cross: 1 },
  ENMA: { curls: [0.05, 0.9, 0.9, 0.05], thumb: 0.3 },
};

/** Builds 21 joints for a shape. thumb: 0 open → 1 tucked over fingers; pinch: thumb tip → index tip;
 *  cross: middle finger laid over the back of the index. */
export function buildHandPose(out, { curls, thumb = 0, pinch = 0, spread = 0, cross = 0 }) {
  out[0].set(0, 0, 0);
  FINGER_MODEL.forEach(([mx, my, len], f) => {
    const base = 5 + f * 4;
    const splay = (f - 1.5) * spread * 0.15;
    out[base].set(mx, my, 0);
    let phi = 0;
    for (let k = 0; k < 3; k++) {
      phi += FLEX_DEG[k] * DEG * curls[f];
      _a.set(Math.cos(phi) * Math.sin(splay), Math.cos(phi) * Math.cos(splay), -Math.sin(phi));
      out[base + k + 1].copy(out[base + k]).addScaledVector(_a, len[k]);
    }
  });
  if (cross > 0) { // bend the middle finger across to the thumb side of the index tip, over its back (+z)
    const tipX = out[J.INDEX_TIP].x - 0.014;
    [[J.MIDDLE_PIP, 0.35], [J.MIDDLE_DIP, 0.75], [J.MIDDLE_TIP, 1]].forEach(([k, w]) => {
      out[k].x += (tipX - out[k].x) * w * cross;
      out[k].z += 0.008 * w * cross;
    });
  }
  // Thumb: blend an open chain with a chain that ends on a target (index tip or over the fingers)
  const w = Math.max(thumb, pinch);
  const target = pinch > 0
    ? _b.copy(out[J.INDEX_TIP])
    : _b.copy(out[J.INDEX_PIP]).add(out[J.MIDDLE_PIP]).multiplyScalar(0.5).add(_c.set(0, -0.01, -0.015));
  out[1].copy(THUMB_CMC);
  let acc = 0;
  for (let k = 1; k <= 3; k++) {
    acc += THUMB_LEN[k - 1];
    const open = _c.copy(THUMB_CMC).addScaledVector(THUMB_OPEN_DIR, acc);
    const bow = Math.sin((Math.PI * k) / 3) * 0.012;
    const closed = _d.copy(THUMB_CMC).lerp(target, k / 3).add(_a.set(-bow, 0, -bow));
    out[1 + k].copy(open).lerp(closed, w);
  }
  return out;
}

const _local = Array.from({ length: 21 }, () => new THREE.Vector3());
const _wrist = new THREE.Vector3();
/** Places a right-hand-local pose in the rig frame. orient 'up' = palm forward, 'forward' = fingers forward,
 *  'facein' = fingers up, palm facing the other hand. */
function placeHand(outJoints, shape, side, wristIn, orient, head) {
  const wristBody = _wrist.copy(wristIn); // buildHandPose uses the shared scratch vectors
  buildHandPose(_local, shape);
  for (let k = 0; k < 21; k++) {
    const v = _local[k];
    let x = side === 'left' ? -v.x : v.x, y = v.y, z = v.z;
    if (orient === 'forward') { const ty = y; y = z; z = -ty; } // rotate -90° about x
    if (orient === 'facein') { const tx = x; if (side === 'right') { x = z; z = -tx; } else { x = -z; z = tx; } } // ±90° about y
    bodyToRig(outJoints[k], head, wristBody.x + x, wristBody.y + y, wristBody.z + z);
  }
}

/** Same as placeHand, but the wrist is given directly in the rig frame (controller grips). */
function placeHandAt(outJoints, shape, side, wristRig, orient, yaw) {
  const w = _wrist.copy(wristRig);
  buildHandPose(_local, shape);
  for (let k = 0; k < 21; k++) {
    const v = _local[k];
    let x = side === 'left' ? -v.x : v.x, y = v.y, z = v.z;
    if (orient === 'facein') { const tx = x; if (side === 'right') { x = z; z = -tx; } else { x = -z; z = tx; } }
    outJoints[k].set(x, y, z).applyAxisAngle(UP, yaw).add(w);
  }
}

/**
 * Desktop simulator. Generates full 21-joint hands so the REAL recogniser runs:
 *   hold Q = right-hand pinch (Blue) · hold F, release = fist → open palm (Red)
 *   E = horizontal knife-hand swing (Dismantle) · R = overhead chop (Cleave)
 *   hold G = both hands form the domain sign for domainStyle ('gojo' | 'sukuna')
 *   T = punch with a closed fist (Divergent Fist) · Y = punch, clench at the last instant (Black Flash)
 */
export class KeyboardPoseSource {
  constructor(camera, { domainStyle = null } = {}) {
    this.id = 'keyboard';
    this.camera = camera;
    this.domainStyle = domainStyle;
    this.held = new Set();
    this.fistReleasedAt = -Infinity;
    this.slashAt = -Infinity;
    this.chopAt = -Infinity;
    this.punchAt = -Infinity;
    this.punchLate = false;
    this.purpleMergeAt = -Infinity;
    this.kickAt = -Infinity;
    this._down = (e) => {
      if (e.repeat) return;
      const now = performance.now() / 1000;
      if (e.code === 'KeyK') this.kickAt = now;
      if (e.code === 'KeyE') this.slashAt = now;
      if (e.code === 'KeyR') this.chopAt = now;
      if (e.code === 'KeyT') { this.punchAt = now; this.punchLate = false; }
      if (e.code === 'KeyY') { this.punchAt = now; this.punchLate = true; }
      this.held.add(e.code);
    };
    this._up = (e) => {
      if (e.code === 'KeyF') this.fistReleasedAt = performance.now() / 1000;
      if (e.code === 'KeyP') this.purpleMergeAt = performance.now() / 1000;
      this.held.delete(e.code);
    };
    addEventListener('keydown', this._down);
    addEventListener('keyup', this._up);
  }
  dispose() { removeEventListener('keydown', this._down); removeEventListener('keyup', this._up); }

  read(out, now = performance.now() / 1000) {
    out.sourceId = this.id;
    out.time = now;
    out.tau = 0.015;
    readHead(this.camera, out.head);
    out.left.valid = out.right.valid = true;

    if (this.held.has('KeyG') && this.domainStyle === 'gojo') { // both hands: crossed fingers, raised
      placeHand(out.left.joints, HAND_SHAPES.CROSSED, 'left', _d.set(-0.15, -0.2, -0.35), 'up', out.head);
      placeHand(out.right.joints, HAND_SHAPES.CROSSED, 'right', _d.set(0.15, -0.2, -0.35), 'up', out.head);
      return true;
    }
    if (this.held.has('KeyG') && this.domainStyle === 'sukuna') { // Enma mudra: palms together at chest
      placeHand(out.left.joints, HAND_SHAPES.ENMA, 'left', _d.set(-0.04, -0.3, -0.3), 'facein', out.head);
      placeHand(out.right.joints, HAND_SHAPES.ENMA, 'right', _d.set(0.04, -0.3, -0.3), 'facein', out.head);
      return true;
    }
    // Hollow Purple: hold P = Blue (left pinch) and Red (right fist) held wide apart;
    // release P = the hands slam together over 0.2 s
    const um = now - this.purpleMergeAt;
    if (this.held.has('KeyP') || (um >= 0 && um < 0.7)) {
      const x = this.held.has('KeyP') ? 0.3 : THREE.MathUtils.lerp(0.3, 0.07, smoothstep(Math.min(1, um / 0.2)));
      placeHand(out.left.joints, HAND_SHAPES.PINCH, 'left', _d.set(-x, -0.25, -0.35), 'up', out.head);
      placeHand(out.right.joints, HAND_SHAPES.FIST, 'right', _d.set(x, -0.25, -0.35), 'up', out.head);
      return true;
    }
    // Manji Kick: K = both fists up in guard for 0.15 s, then both thrown down 0.4 m in 0.12 s
    const uk = now - this.kickAt;
    if (uk >= 0 && uk < 0.45) {
      const y = -0.2 - 0.4 * (uk < 0.15 ? 0 : smoothstep((uk - 0.15) / 0.12));
      placeHand(out.left.joints, HAND_SHAPES.FIST, 'left', _d.set(-0.15, y, -0.3), 'up', out.head);
      placeHand(out.right.joints, HAND_SHAPES.FIST, 'right', _d.set(0.15, y, -0.3), 'up', out.head);
      return true;
    }
    placeHand(out.left.joints, HAND_SHAPES.RELAXED, 'left', _d.set(-0.22, -0.4, -0.3), 'up', out.head);

    // Swings: 0.15 s ready pose (so the sign registers), 0.22 s swing, then hold
    const swing = (u) => (u < 0.15 ? 0 : smoothstep((u - 0.15) / 0.22));
    const us = now - this.slashAt, uc = now - this.chopAt, up = now - this.punchAt;
    let shape = HAND_SHAPES.RELAXED, orient = 'up';
    const wrist = _d.set(0.2, -0.3, -0.35);
    if (up >= 0 && up < 0.45) {
      // Punch: 0.15 s ready, 0.12 s extension (peak ≈ 6 m/s), hold. T = fist closed from the start
      // (Divergent Fist); Y = open hand that clenches 40 ms into the extension (Black Flash).
      const s = up < 0.15 ? 0 : smoothstep((up - 0.15) / 0.12);
      wrist.set(0.2, -0.3 + 0.1 * s, -0.35 - 0.5 * s);
      shape = this.punchLate && up < 0.19 ? HAND_SHAPES.RELAXED : HAND_SHAPES.FIST;
    } else if (us >= 0 && us < 0.5) {
      shape = HAND_SHAPES.BLADE; orient = 'forward';
      wrist.set(THREE.MathUtils.lerp(0.5, -0.4, swing(us)), -0.15, -0.3);
    } else if (uc >= 0 && uc < 0.5) {
      shape = HAND_SHAPES.BLADE; orient = 'forward';
      wrist.set(0.15, THREE.MathUtils.lerp(0.15, -0.5, swing(uc)), -0.3);
    } else if (this.held.has('KeyQ')) shape = HAND_SHAPES.PINCH;
    else if (this.held.has('KeyF')) shape = HAND_SHAPES.FIST;
    else if (now - this.fistReleasedAt < 0.5) shape = HAND_SHAPES.OPEN;
    placeHand(out.right.joints, shape, 'right', wrist, orient, out.head);
    return true;
  }
}

/* =====================================================================
   6. PARTICLES: pooled THREE.Points with per-particle physics
   ===================================================================== */
function makeSpriteTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.4, 'rgba(255,255,255,0.5)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

export class ParticleSystem {
  constructor(scene, capacity = 6000) {
    this.cap = capacity;
    this.pos = new Float32Array(capacity * 3);
    this.vel = new Float32Array(capacity * 3);
    this.col = new Float32Array(capacity * 3);
    this.base = new Float32Array(capacity * 3);
    this.life = new Float32Array(capacity);
    this.maxLife = new Float32Array(capacity);
    this.drag = new Float32Array(capacity);
    this.grav = new Float32Array(capacity);
    this.next = 0;
    this.alive = 0;
    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.pos, 3);
    this.colAttr = new THREE.BufferAttribute(this.col, 3);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('color', this.colAttr);
    this.material = new THREE.PointsMaterial({
      size: 0.07, map: makeSpriteTexture(), vertexColors: true, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
    });
    this.points = new THREE.Points(geo, this.material);
    this.points.frustumCulled = false;
    this.scene = scene;
    scene.add(this.points);
  }

  /** color: 0xRRGGBB. drag in 1/s, gravity as a multiple of g. */
  emit(p, v, color, life, drag = 0, gravity = 0) {
    const i = this.next;
    this.next = (this.next + 1) % this.cap; // ring buffer: oldest particle is recycled
    const i3 = i * 3;
    this.pos[i3] = p.x; this.pos[i3 + 1] = p.y; this.pos[i3 + 2] = p.z;
    this.vel[i3] = v.x; this.vel[i3 + 1] = v.y; this.vel[i3 + 2] = v.z;
    this.base[i3] = ((color >> 16) & 255) / 255;
    this.base[i3 + 1] = ((color >> 8) & 255) / 255;
    this.base[i3 + 2] = (color & 255) / 255;
    this.life[i] = this.maxLife[i] = life;
    this.drag[i] = drag;
    this.grav[i] = gravity;
  }

  update(dt) {
    let alive = 0;
    for (let i = 0; i < this.cap; i++) {
      if (this.life[i] <= 0) continue;
      const i3 = i * 3;
      this.life[i] -= dt;
      if (this.life[i] <= 0) { this.col[i3] = this.col[i3 + 1] = this.col[i3 + 2] = 0; continue; }
      alive++;
      const k = Math.exp(-this.drag[i] * dt);           // v ← v·e^(−c·dt)
      this.vel[i3] *= k; this.vel[i3 + 1] = this.vel[i3 + 1] * k - 9.81 * this.grav[i] * dt; this.vel[i3 + 2] *= k;
      this.pos[i3] += this.vel[i3] * dt; this.pos[i3 + 1] += this.vel[i3 + 1] * dt; this.pos[i3 + 2] += this.vel[i3 + 2] * dt;
      const fade = this.life[i] / this.maxLife[i];       // additive blending: dimmer = more transparent
      this.col[i3] = this.base[i3] * fade; this.col[i3 + 1] = this.base[i3 + 1] * fade; this.col[i3 + 2] = this.base[i3 + 2] * fade;
    }
    this.alive = alive;
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
  }

  dispose() {
    this.scene.remove(this.points);
    this.points.geometry.dispose();
    this.material.map?.dispose();
    this.material.dispose();
  }
}

/* =====================================================================
   7. PHYSICS BODIES: fighters (ground-locked capsules) and rubble (spheres)
   ===================================================================== */
class Body {
  constructor({ mesh, mass, radius, height = 0, fighter = null }) {
    Object.assign(this, { mesh, mass, radius, height, fighter });
    this.pos = mesh.position;
    this.vel = new THREE.Vector3();
    this.spin = new THREE.Vector3();
  }
  applyImpulse(J, maxSpeed = 25) {
    this.vel.addScaledVector(J, 1 / this.mass); // Δv = J / m
    if (this.vel.length() > maxSpeed) this.vel.setLength(maxSpeed);
  }
  center(out) { return out.copy(this.pos).add(_c.set(0, this.fighter ? this.height / 2 : 0, 0)); }
  /** Signed distance from point to the body surface. */
  distanceTo(p) {
    if (!this.fighter) return p.distanceTo(this.pos) - this.radius;
    const y = clamp(p.y, this.pos.y + this.radius, this.pos.y + this.height - this.radius);
    return Math.hypot(p.x - this.pos.x, p.y - y, p.z - this.pos.z) - this.radius;
  }
}

/* =====================================================================
   8. PROJECTILES
   ===================================================================== */
class BlueOrb {
  constructor(cs, origin, dir, travel, charge, ceFraction, atk) {
    const o = cs.o.blue;
    Object.assign(this, { cs, charge, ceFraction, atk });
    this.pos = origin.clone();
    this.vel = dir.clone().multiplyScalar(o.speed);
    this.travelLeft = travel;
    this.hover = o.hoverTime;
    this.core = cs._makeCore(0x60a5fa, 0.12 + 0.18 * charge, origin);
    this.field = { pos: this.pos, strength: o.pullStrength * charge };
    cs.fields.push(this.field);
  }
  update(dt) {
    const cs = this.cs, o = cs.o.blue;
    if (this.travelLeft > 0) {
      const step = Math.min(this.travelLeft, o.speed * dt);
      this.pos.addScaledVector(this.vel, step / (o.speed || 1));
      this.travelLeft -= step;
    } else this.hover -= dt;

    // Damage over time: 70 % of the hit spread across the hover, scaled by proximity
    if (this.travelLeft <= 0) {
      for (const b of cs.bodies) {
        if (!b.fighter || cs._infinityBlocks(b)) continue;
        const r = b.distanceTo(this.pos);
        if (r > o.damageRadius) continue;
        const full = cs._damageFor(this.atk, b, { charge: this.charge, ceFraction: this.ceFraction });
        cs._damage(b, (0.7 * full * dt / o.hoverTime) * (1 - Math.max(0, r) / o.damageRadius), this.atk, true);
      }
    }
    // Visual: particles spiralling inward
    const n = Math.ceil(400 * dt * (0.5 + this.charge));
    for (let i = 0; i < n; i++) {
      const r = rand(0.4, 1.0) * (0.6 + this.charge);
      const p = _a.copy(this.pos).addScaledVector(randUnit(_b), r);
      const v = _c.subVectors(this.pos, p).multiplyScalar(1 / 0.35).add(_d.crossVectors(UP, _b).multiplyScalar(2));
      cs.particles.emit(p, v, i % 3 ? 0x3b82f6 : 0xbfdbfe, 0.3, 1.5, 0);
    }
    this.core.position.copy(this.pos);
    this.core.scale.setScalar((0.12 + 0.18 * this.charge) * (1 + 0.1 * Math.sin(cs.time * 30)));

    if (this.hover <= 0) { this._implode(); return false; }
    return true;
  }
  _implode() {
    const cs = this.cs, o = cs.o.blue;
    for (const b of cs.bodies) {
      if (!b.fighter || cs._infinityBlocks(b)) continue;
      const r = b.distanceTo(this.pos);
      if (r > o.damageRadius * 2) continue;
      const falloff = 1 - Math.max(0, r) / (o.damageRadius * 2);
      cs._damage(b, 0.3 * cs._damageFor(this.atk, b, { charge: this.charge, ceFraction: this.ceFraction, falloff }), this.atk);
    }
    cs._burst(this.pos, 0x93c5fd, 250, 6, 2.5);
  }
  dispose() {
    this.cs.fields.splice(this.cs.fields.indexOf(this.field), 1);
    this.cs._removeCore(this.core);
  }
}

class RedShot {
  constructor(cs, origin, dir, charge, ceFraction, atk) {
    Object.assign(this, { cs, charge, ceFraction, atk });
    this.pos = origin.clone();
    this.dir = dir.clone();
    this.traveled = 0;
    this.core = cs._makeCore(0xef4444, 0.1 + 0.1 * charge, origin);
  }
  update(dt) {
    const cs = this.cs, o = cs.o.red;
    cs._home(this.pos, this.dir, dt, false);
    const dist = o.speed * dt;
    const steps = Math.max(1, Math.ceil(dist / 0.15)); // swept: never tunnels through a body
    for (let s = 0; s < steps; s++) {
      this.pos.addScaledVector(this.dir, dist / steps);
      this.traveled += dist / steps;
      for (const b of cs.bodies) {
        const d = b.distanceTo(this.pos);
        if (d < 0.6 && cs._infinityBlocks(b)) { cs._blocked(b, this.pos, this.atk); return false; } // stopped short
        if (d < o.radius) { cs._explodeRed(this, b); return false; }
      }
      if (this.pos.y < 0.05 || this.traveled > o.range || Math.hypot(this.pos.x, this.pos.z) > cs.o.arenaRadius) {
        cs._explodeRed(this, null);
        return false;
      }
    }
    for (let i = 0; i < Math.ceil(300 * dt); i++) {
      cs.particles.emit(_a.copy(this.pos).addScaledVector(randUnit(_b), 0.08),
        _c.copy(this.dir).multiplyScalar(-2).addScaledVector(_b, 1.5), i % 2 ? 0xef4444 : 0xfca5a5, 0.25, 3, 0);
    }
    this.core.position.copy(this.pos);
    return true;
  }
  dispose() { this.cs._removeCore(this.core); }
}

/**
 * Hollow Purple: Blue's attraction and Red's repulsion collide into imaginary mass.
 * A huge, slow-ish sphere that erases everything it passes through: rubble is deleted
 * outright, fighters are hit once each (it pierces and keeps going). Nothing stops it;
 * not even Infinity, since it erases the space Infinity lives in.
 */
class PurpleOrb {
  constructor(cs, origin, dir, ceFraction, atk) {
    Object.assign(this, { cs, ceFraction, atk });
    this.pos = origin.clone();
    this.dir = dir.clone();
    this.traveled = 0;
    this.hit = new Set();
    this.core = cs._makeCore(0xa855f7, cs.o.purple.radius * 0.6, origin);
    this.shell = cs._makeCore(0xf0abfc, cs.o.purple.radius, origin);
    this.shell.material.opacity = 0.25;
  }
  update(dt) {
    const cs = this.cs, o = cs.o.purple;
    const dist = o.speed * dt;
    const steps = Math.max(1, Math.ceil(dist / 0.3));
    for (let s = 0; s < steps; s++) {
      this.pos.addScaledVector(this.dir, dist / steps);
      this.traveled += dist / steps;
      for (const b of [...cs.bodies]) {
        if (this.hit.has(b) || b.distanceTo(this.pos) > o.radius) continue;
        this.hit.add(b);
        if (b.fighter) {
          cs._damage(b, cs._damageFor(this.atk, b, { ceFraction: this.ceFraction }), this.atk);
          b.applyImpulse(_b.copy(this.dir).setY(0.25).normalize().multiplyScalar(o.impulse));
          cs._burst(b.center(_a), 0xc084fc, 300, 7, 2.5);
        } else {
          cs._erase(b); // matter in its path simply stops existing
        }
      }
    }
    // Swirl of red and blue motes being torn into the violet core
    for (let i = 0; i < Math.ceil(700 * dt); i++) {
      const p = _a.copy(this.pos).addScaledVector(randUnit(_b), o.radius * rand(0.9, 1.6));
      const v = _c.subVectors(this.pos, p).multiplyScalar(1 / 0.3).addScaledVector(this.dir, o.speed);
      cs.particles.emit(p, v, i % 3 === 0 ? 0x3b82f6 : i % 3 === 1 ? 0xef4444 : 0xe9d5ff, 0.3, 1, 0);
    }
    const pulse = 1 + 0.08 * Math.sin(cs.time * 40);
    this.core.position.copy(this.pos);
    this.shell.position.copy(this.pos);
    this.core.scale.setScalar(o.radius * 0.6 * pulse);
    this.shell.scale.setScalar(o.radius * pulse);
    if (this.traveled > o.range || Math.hypot(this.pos.x, this.pos.z) > cs.o.arenaRadius + 2) {
      cs._burst(this.pos, 0xa855f7, 300, 6, 2);
      return false;
    }
    return true;
  }
  dispose() { this.cs._removeCore(this.core); this.cs._removeCore(this.shell); }
}

/** Dismantle (horizontal) / Cleave (vertical) blade made of particles. */
class Slash {
  constructor(cs, kind, origin, dir, ceFraction, atk) {
    const cfg = cs.o[kind];
    Object.assign(this, { cs, kind, cfg, ceFraction, atk });
    this.pos = origin.clone();
    this.dir = dir.clone();
    this.axis = kind === 'dismantle' ? new THREE.Vector3().crossVectors(UP, dir).normalize() : UP.clone();
    this.half = cfg.width / 2;
    this.traveled = 0;
    this.hit = new Set();
    this.color = kind === 'dismantle' ? 0xfda4af : 0xffffff;
  }
  /** Point on the crescent, s ∈ [-1, 1]; bows forward in the middle. */
  pointAt(s, out) {
    return out.copy(this.pos).addScaledVector(this.axis, s * this.half).addScaledVector(this.dir, 0.3 * this.half * (1 - s * s));
  }
  update(dt) {
    const cs = this.cs, cfg = this.cfg;
    if (cs._home(this.pos, this.dir, dt, true) && this.kind === 'dismantle') this.axis.crossVectors(UP, this.dir).normalize();
    const dist = cfg.speed * dt;
    const steps = Math.max(1, Math.ceil(dist / 0.2));
    for (let s = 0; s < steps; s++) {
      this.pos.addScaledVector(this.dir, dist / steps);
      this.traveled += dist / steps;
      for (const b of cs.bodies) {
        if (this.hit.has(b)) continue;
        const blocks = cs._infinityBlocks(b);
        for (let k = 0; k <= 6; k++) {
          const p = this.pointAt(-1 + k / 3, _a);
          const d = b.distanceTo(p);
          if (blocks && d < 0.6) { this.hit.add(b); cs._blocked(b, p, this.atk); break; }
          if (d < cfg.hitPad) { this.hit.add(b); cs._slashHit(this, b, p); break; }
        }
      }
    }
    if (this.traveled > cfg.range || Math.hypot(this.pos.x, this.pos.z) > cs.o.arenaRadius) {
      for (let k = 0; k < 60; k++) {
        cs.particles.emit(this.pointAt(rand(-1, 1), _a), randUnit(_b).multiplyScalar(2), this.color, 0.3, 3, 0.2);
      }
      return false;
    }
    // Edge: dense, short-lived particles riding with the blade → reads as a solid crescent
    for (let i = 0; i < Math.ceil(900 * dt); i++) {
      const p = this.pointAt(rand(-1, 1), _a);
      cs.particles.emit(p, _b.copy(this.dir).multiplyScalar(cfg.speed * 0.9).addScaledVector(randUnit(_c), 0.3),
        i % 4 ? this.color : 0xf43f5e, rand(0.06, 0.12), 0, 0);
    }
    // Wake: slower particles shed behind, with drag and a little gravity
    for (let i = 0; i < Math.ceil(250 * dt); i++) {
      const p = this.pointAt(rand(-1, 1), _a);
      cs.particles.emit(p, _b.copy(this.dir).multiplyScalar(-1).addScaledVector(randUnit(_c), 0.8),
        0xf43f5e, rand(0.25, 0.45), 4, 0.3);
    }
    return true;
  }
  dispose() {}
}

/* =====================================================================
   9. CHARACTER TECHNIQUES: map recognised signs + motion to attacks
   ===================================================================== */
const TECHNIQUES = {
  gojo: {
    // Lapse: Blue: right-hand pinch charges, releasing the pinch launches
    // Reversal: Red: right fist held ≥ armTime, then burst open within releaseWindow
    onGestureEvent(cs, h, e) {
      if (h.side !== 'right') return;
      const o = cs.o.red;
      if (e.gesture === 'PINCH') {
        if (e.type === 'start') cs._beginBlueCharge(h);
        else cs._releaseBlue(e.lost);
      }
      if (e.gesture === 'FIST' && e.type === 'end' && cs.fistSpent) { cs.fistSpent = false; return; } // went into Purple
      if (e.gesture === 'FIST' && e.type === 'end' && !e.lost && e.duration >= o.armTime) {
        cs.redWindow = { until: e.time + o.releaseWindow, charge: clamp(e.duration / o.fullChargeTime, 0.3, 1) };
      }
      if (e.gesture === 'OPEN' && e.type === 'start' && cs.redWindow && e.time <= cs.redWindow.until) {
        cs._castRed(h, cs.redWindow.charge);
        cs.redWindow = null;
      }
    },
    frame(cs, dt) {
      cs._updateBlueCharge(dt);
      cs._updatePurple(dt);
      const r = cs.hands.right;
      const held = r.valid ? r.recognizer.heldFor('FIST', cs.poseTime) : 0;
      cs.chargeLevel = cs.blueCharge ? cs.blueCharge.charge
        : cs.purple ? clamp((cs.poseTime - cs.purple.since) / cs.o.purple.armTime, 0, 1)
        : clamp(held / cs.o.red.fullChargeTime, 0, 1);
      if (held >= cs.o.red.armTime && !cs.purple?.armed) { // armed Red: crackling red sparks around the fist
        cs._handWorld(r, r.features.palmCenter, _d);
        for (let i = 0; i < Math.ceil(250 * dt); i++) {
          cs.particles.emit(_a.copy(_d).addScaledVector(randUnit(_b), 0.1), _b.multiplyScalar(0.6), 0xef4444, 0.2, 2, 0);
        }
      }
    },
  },

  sukuna: {
    // Knife hand + fast lateral swing → Dismantle; overhead knife-hand chop → Cleave
    onHandSample(cs, h) {
      const o = cs.o.slash, v = h.velBody;
      const ax = Math.abs(v.x), ay = Math.abs(v.y), az = Math.abs(v.z);
      // One attack per swing: re-arm only after the hand has been still for rearmDwell
      // (so the return stroke of a slash never counts as a second slash)
      if (Math.hypot(ax, ay, az) < o.rearmSpeed) {
        h.stillSince ??= cs.poseTime;
        if (cs.poseTime - h.stillSince >= o.rearmDwell) h.swingArmed = true;
      } else h.stillSince = null;
      if (!h.swingArmed || !h.recognizer.isActive('BLADE')) return;
      if (ax > o.minSpeed && ay < o.maxOffAxis * ax && az < o.maxOffAxis * ax) {
        h.swingArmed = false;
        cs._castSlash('dismantle', h);
      } else if (-v.y > o.minSpeed && ax < o.maxOffAxis * ay && az < o.maxOffAxis * ay
        && h.peakY > o.chopMinStartY && !cs.isLocomoting()) {
        h.swingArmed = false;
        cs._castSlash('cleave', h);
      }
    },
  },

  yuji: {
    // Divergent Fist: a fast one-handed punch with a fist that was ALREADY closed → two impacts
    //   (body, then a delayed cursed-energy wave).
    // Black Flash: the same punch, but the fist clenches at the last instant, within
    //   blackFlashWindow of the punch reaching speed. Rewarded with 2.5× power + "the zone".
    // Manji Kick: from a two-fist guard, both fists thrown down together (see _checkKick)
    onHandSample(cs, h) {
      if (h.side === 'right') cs._checkKick(); // right is sampled after left: both are fresh
      const o = cs.o.punch, v = h.velBody, t = cs.poseTime;
      const other = cs.hands[h.side === 'left' ? 'right' : 'left'];
      const fwd = -v.z;
      if (Math.hypot(v.x, v.y, v.z) < o.rearmSpeed) {
        h.stillSince ??= t;
        if (t - h.stillSince >= o.rearmDwell) { h.swingArmed = true; h.punchStart = null; }
      } else h.stillSince = null;
      if (!h.swingArmed) return;

      const isPunch = fwd > o.minSpeed && fwd > 2 * Math.abs(v.y) && fwd > 1.5 * Math.abs(v.x)
        && !(other.valid && -other.velBody.z > o.dashGuardSpeed); // both hands = Cursed Dash, not a punch
      if (isPunch) h.punchStart ??= t;                            // when this punch first reached speed
      if (h.punchStart == null) return;
      if (t - h.punchStart > o.maxFistDelay) { h.swingArmed = false; h.punchStart = null; return; } // never clenched
      if (!h.recognizer.isActive('FIST')) return;                 // wait for the fist (it may close mid-punch)

      h.swingArmed = false;
      const fistSince = h.recognizer.tracks.FIST.activeSince;
      const window = cs.time < cs.zoneUntil ? o.zoneWindow : o.blackFlashWindow;
      const lateClench = fistSince >= h.punchStart - o.earlyTolerance && fistSince <= h.punchStart + window;
      cs._castPunch(h, lateClench);
    },
  },
};

/* =====================================================================
   10. COMBAT SYSTEM
   ===================================================================== */
export const COMBAT_DEFAULTS = {
  arenaRadius: 12,
  aimAssistDeg: 25,
  fixedStep: 1 / 120,
  blue: { minCharge: 0.25, chargeTime: 1.5, speed: 7, maxTravel: 9, hoverTime: 2.5, standoff: 1.8,
    pullStrength: 12000, pullRadius: 7, softening: 0.7, maxAccel: 40, damageRadius: 1.4 },
  red: { armTime: 0.25, releaseWindow: 0.45, fullChargeTime: 1.0, speed: 22, range: 30,
    radius: 0.25, blastRadius: 4.5, impulse: 900 },
  slash: { minSpeed: 2.5, maxOffAxis: 0.6, rearmSpeed: 1.0, rearmDwell: 0.2, chopMinStartY: -0.1 },
  punch: {
    minSpeed: 3.0,          // m/s forward fist speed
    rearmSpeed: 1.0, rearmDwell: 0.15,
    dashGuardSpeed: 1.5,    // other hand moving forward this fast too → it's a dash
    maxFistDelay: 0.25,     // s after reaching speed for the fist to close
    earlyTolerance: 0.05,   // fist closed up to 50 ms before reaching speed still counts as "late"
    blackFlashWindow: 0.10, // s; the clench window for Black Flash
    zoneWindow: 0.18,       // wider window while in the zone
    zoneTime: 10, zoneRegen: 20, // s, CE/s
    reach: 2.5, coneDeg: 40,// melee reach from the head (m) and aim cone
    divergentDelay: 0.18,   // s between the body hit and the cursed-energy wave
    impulse: 400, blackFlashImpulse: 900,
  },
  purple: {
    apart: 0.30,            // m between palms while holding Blue (left) + Red (right)
    armTime: 0.4,           // s both must be held apart before they ignite
    merge: 0.18,            // m: palms this close = the two collide → Purple
    graceTime: 0.25,        // s a sign may flicker off before the arming is lost
    speed: 14, range: 30, radius: 1.1, impulse: 1400,
  },
  kick: {
    minSpeed: 2.0,          // m/s both fists must drop at simultaneously
    maxOffAxis: 0.9,        // horizontal speed allowed relative to the drop
    rearmSpeed: 1.0, rearmDwell: 0.2,
    reach: 2.8, coneDeg: 50,
    impulse: 650, lift: 0.3,// hard knockback (fighters stay grounded; rubble does fly)
  },
  dismantle: { speed: 18, range: 24, width: 1.6, hitPad: 0.15 },
  cleave: { speed: 12, range: 10, width: 2.0, hitPad: 0.2 },
  physics: { gravity: 9.81, fighterFriction: 0.8, rubbleFriction: 0.6, restitution: 0.25, airDrag: 0.2 },
};

export class CombatSystem {
  /**
   * @param {object} p
   * @param {THREE.Scene} p.scene
   * @param {THREE.Object3D} p.rig
   * @param {THREE.Camera} p.camera
   * @param {object} p.player   runtime fighter: { def, hp, ce, cooldowns }
   * @param {{read(sample):boolean}} p.poseSource
   */
  constructor({ scene, rig, camera, player, poseSource, isLocomoting = () => false,
    onCast, onHit, onDenied, onKO, onGesture, onBlocked, ...overrides }) {
    this.o = structuredClone(COMBAT_DEFAULTS);
    for (const [k, v] of Object.entries(overrides)) this.o[k] = typeof v === 'object' ? { ...this.o[k], ...v } : v;
    Object.assign(this, { scene, rig, camera, player, poseSource, isLocomoting, onCast, onHit, onDenied, onKO, onGesture, onBlocked });
    this.particles = new ParticleSystem(scene);
    this.bodies = [];
    this.projectiles = [];
    this.fields = [];
    this.cores = [];
    this.pose = createPoseSample();
    this.poseTime = 0;
    this.lastSampleTime = null;
    this.sourceId = null;
    this.time = 0;
    this.accumulator = 0;
    this.chargeLevel = 0;
    this.blueCharge = null;
    this.redWindow = null;
    this.purple = null;     // { since, armed, lastSeen, blue, red } while Blue + Red are held apart
    this.fistSpent = false; // the right fist went into Purple: its release must not also fire Red
    this.kickArmed = true;
    this.timers = [];       // { at, fn } delayed effects (Divergent Fist's second impact)
    this.transients = [];   // { mesh, until } short-lived meshes (black lightning)
    this.zoneUntil = -Infinity;
    this.constraints = [];  // fn(body, h) run after every physics step (domain trap)
    this.sureHit = null;    // { target: Body } while a domain guarantees hits
    this.tech = TECHNIQUES[player.def.id] ?? {};
    this.hands = { left: this._newHand('left'), right: this._newHand('right') };
  }

  _newHand(side) {
    return {
      side, valid: false, hasPrev: false, swingArmed: true, peakY: -Infinity,
      joints: Array.from({ length: 21 }, () => new THREE.Vector3()),
      filters: Array.from({ length: 21 }, () => new OneEuroVec()),
      features: {}, recognizer: new GestureRecognizer(),
      prevPalm: new THREE.Vector3(), vel: new THREE.Vector3(),
      velBody: new THREE.Vector3(), relBody: new THREE.Vector3(),
    };
  }

  /* ---------- world setup ---------- */
  addFighter(mesh, fighter, { mass = 80, radius = 0.45, height = 1.8 } = {}) {
    const b = new Body({ mesh, mass, radius, height, fighter });
    this.bodies.push(b);
    return b;
  }

  spawnRubble(count = 14) {
    const mat = new THREE.MeshStandardMaterial({ color: 0x4b4b57, roughness: 0.9 });
    for (let i = 0; i < count; i++) {
      const s = rand(0.25, 0.6);
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(s, s, s), mat);
      const a = rand(0, Math.PI * 2), r = rand(3, 9);
      mesh.position.set(Math.cos(a) * r, s / 2, Math.sin(a) * r);
      mesh.castShadow = mesh.receiveShadow = true;
      this.scene.add(mesh);
      this.bodies.push(new Body({ mesh, mass: s * s * s * 600, radius: s / 2 })); // ~600 kg/m³ rubble
    }
  }

  /* ---------- main loop ---------- */
  update(dt) {
    this.time += dt;
    for (const id in this.player.cooldowns) this.player.cooldowns[id] = Math.max(0, this.player.cooldowns[id] - dt);

    // 1. Read hands; only process when the sample is new
    const s = this.pose;
    if (this.poseSource.read(s)) {
      if (s.sourceId !== this.sourceId || this.lastSampleTime === null || s.time - this.lastSampleTime > 0.25) {
        for (const h of Object.values(this.hands)) this._loseHand(h, s.time);
        this.sourceId = s.sourceId;
        this.lastSampleTime = s.time;
      }
      const sdt = s.time - this.lastSampleTime;
      if (sdt > 0 || !this.hands.right.hasPrev) {
        this.lastSampleTime = this.poseTime = s.time;
        for (const side of ['left', 'right']) this._updateHand(this.hands[side], s[side], sdt);
      }
    }

    // 2. Per-frame technique visuals / charging
    this.tech.frame?.(this, dt);

    // 3. Fixed-step body physics
    this.accumulator += Math.min(dt, this.o.fixedStep * 8);
    while (this.accumulator >= this.o.fixedStep) {
      this._stepBodies(this.o.fixedStep);
      this.accumulator -= this.o.fixedStep;
    }

    // 4. Projectiles and particles
    this.projectiles = this.projectiles.filter((p) => p.update(dt) || (p.dispose(), false));
    this.particles.update(dt);

    // 5. Delayed effects, short-lived meshes, the zone
    const due = this.timers.filter((tm) => tm.at <= this.time);
    this.timers = this.timers.filter((tm) => tm.at > this.time);
    due.forEach((tm) => tm.fn());
    this.transients = this.transients.filter((tr) => {
      if (tr.until > this.time) return true;
      this.scene.remove(tr.mesh);
      tr.mesh.geometry.dispose();
      return false;
    });
    if (this.time < this.zoneUntil) {
      this.player.ce = Math.min(this.player.def.stats.maxCE, this.player.ce + this.o.punch.zoneRegen * dt);
    }
  }

  /* ---------- Yuji: Divergent Fist / Black Flash ---------- */
  _castPunch(h, blackFlash) {
    const o = this.o.punch;
    const atk = this._attack(blackFlash ? 'blackflash' : 'divergent');
    const cost = atk?.ceCost ?? 0;
    if (!this._canCast(atk, cost)) return;
    const ceFraction = this._spend(atk, cost);

    const fist = this._handWorld(h, h.features.palmCenter, new THREE.Vector3());
    const dir = this._dirWorld(h.vel, new THREE.Vector3()).setY(0).normalize();
    const head = this._headWorld(new THREE.Vector3());

    // Melee target: nearest living enemy within reach and inside the punch cone (sure-hit: always the trapped one)
    let target = this._sureTarget();
    if (!target) {
      let best = Infinity;
      for (const b of this.bodies) {
        if (!b.fighter || b.fighter.hp <= 0) continue;
        const to = b.center(_b).sub(head).setY(0);
        const reach = to.length() - b.radius;
        if (reach < o.reach && reach < best && dir.angleTo(to) < o.coneDeg * DEG) { best = reach; target = b; }
      }
    }
    this.onCast?.({ attack: atk, charge: 1, ceSpent: cost, blackFlash });
    if (!target) { this._burst(_a.copy(fist).addScaledVector(dir, 0.3), 0xe5e7eb, 25, 2, 6); return; } // whiff
    if (this._infinityBlocks(target)) { this._blocked(target, fist, atk); return; }

    const hitPoint = target.center(new THREE.Vector3()).addScaledVector(dir, -target.radius);
    const knock = new THREE.Vector3().copy(dir);
    if (blackFlash) {
      // Black Flash: one distorted impact, 2.5× damage built into the attack data, black lightning
      knock.y = 0.35;
      target.applyImpulse(knock.normalize().multiplyScalar(o.blackFlashImpulse));
      this._damage(target, this._damageFor(atk, target, { ceFraction }), atk);
      this._blackLightning(hitPoint);
      this._burst(hitPoint, 0xdc2626, 300, 8, 2.5);
      this._burst(hitPoint, 0xffffff, 80, 4, 4);
      this.zoneUntil = this.time + o.zoneTime;
      return;
    }
    // Divergent Fist: body hits first (40 %)…
    const full = this._damageFor(atk, target, { ceFraction });
    this._damage(target, 0.4 * full, atk);
    this._burst(hitPoint, 0xf1f5f9, 60, 3, 5);
    target.applyImpulse(knock.clone().multiplyScalar(o.impulse * 0.3));
    // …then the cursed energy arrives a beat later (60 %) and launches them
    this.timers.push({ at: this.time + o.divergentDelay, fn: () => {
      if (target.fighter.hp <= 0) return;
      const p = target.center(new THREE.Vector3());
      this._damage(target, 0.6 * full, atk);
      target.applyImpulse(knock.clone().multiplyScalar(o.impulse));
      this._burst(p, 0x38bdf8, 200, 6, 3);
    } });
  }

  /** Jagged black bolts (normal-blended meshes: additive particles can't be black). */
  _blackLightning(at) {
    const mat = this._lightningMat ??= new THREE.MeshBasicMaterial({ color: 0x050005 });
    for (let bolt = 0; bolt < 6; bolt++) {
      const p = at.clone();
      const dir = randUnit(new THREE.Vector3());
      for (let s = 0; s < 6; s++) {
        const next = p.clone().addScaledVector(dir, rand(0.12, 0.25)).add(randUnit(_b).multiplyScalar(0.08));
        const len = p.distanceTo(next);
        const seg = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.025, len), mat);
        seg.position.copy(p).add(next).multiplyScalar(0.5);
        seg.lookAt?.(next);
        this.scene.add(seg);
        this.transients.push({ mesh: seg, until: this.time + rand(0.15, 0.3) });
        p.copy(next);
      }
    }
  }

  _updateHand(h, src, dt) {
    if (!src.valid) { this._loseHand(h, this.poseTime); return; }
    // Jitter filter per joint. Base cutoff from the source's noise level: fc_min = 1/(2π·τ)
    const fcMin = 1 / (2 * Math.PI * this.pose.tau);
    for (let k = 0; k < 21; k++) h.joints[k].copy(h.filters[k].filter(src.joints[k], dt, fcMin));
    computeFeatures(h.joints, h.side, h.features);
    const pc = h.features.palmCenter;
    if (h.hasPrev && dt > 0) {
      _a.subVectors(pc, h.prevPalm).divideScalar(dt);       // differentiate in rig frame…
      h.vel.lerp(_a, smoothAlpha(dt, this.pose.tau));
    }
    h.prevPalm.copy(pc);
    h.hasPrev = h.valid = true;
    const yaw = this.pose.head.yaw;
    h.velBody.copy(h.vel).applyAxisAngle(UP, -yaw);          // …then rotate into the body frame
    h.relBody.subVectors(pc, this.pose.head.pos).applyAxisAngle(UP, -yaw);
    h.peakY = Math.max(h.relBody.y, h.peakY - 1.0 * dt);     // recent highest point, decays 1 m/s

    for (const e of h.recognizer.update(h.features, this.poseTime)) this._gestureEvent(h, e);
    this.tech.onHandSample?.(this, h);
  }

  _loseHand(h, t) {
    if (h.valid || h.hasPrev) for (const e of h.recognizer.reset(t)) this._gestureEvent(h, e);
    h.filters.forEach((f) => f.reset());
    h.valid = h.hasPrev = false;
    h.vel.set(0, 0, 0);
    h.velBody.set(0, 0, 0);
    h.peakY = -Infinity;
  }

  _gestureEvent(h, e) {
    this.onGesture?.(h.side, e);
    this.tech.onGestureEvent?.(this, h, e);
  }

  /* ---------- helpers ---------- */
  _handWorld(h, rigPoint, out) { return out.copy(rigPoint).applyQuaternion(this.rig.quaternion).add(this.rig.position); }
  _headWorld(out) { return out.copy(this.pose.head.pos).applyQuaternion(this.rig.quaternion).add(this.rig.position); }
  _headForward(out) {
    const y = this.pose.head.yaw;
    return out.set(-Math.sin(y), 0, -Math.cos(y)).applyQuaternion(this.rig.quaternion);
  }
  _attack(id) { return this.player.def.attacks.find((a) => a.id === id); }

  /** Snap dir to the nearest living enemy inside the assist cone. Returns that distance or null.
   *  Under a domain's sure-hit, always aims at the trapped target. */
  _aim(origin, dir, horizontal) {
    const sure = this._sureTarget();
    if (sure) {
      const to = sure.center(_b).sub(origin);
      if (horizontal) to.y = 0;
      dir.copy(to).normalize();
      return to.length();
    }
    let best = null, bestAngle = this.o.aimAssistDeg * DEG;
    for (const b of this.bodies) {
      if (!b.fighter || b.fighter.hp <= 0) continue;
      const to = b.center(_b).sub(origin);
      if (horizontal) to.y = 0;
      const ang = dir.angleTo(to);
      if (ang < bestAngle) { bestAngle = ang; best = to.clone(); }
    }
    if (!best) return null;
    dir.copy(best).normalize();
    return best.length();
  }

  _canCast(atk, cost) {
    if (!atk) return false;
    if ((this.player.cooldowns[atk.id] ?? 0) > 0) { this.onDenied?.(atk, 'cooldown'); return false; }
    if (this.player.ce < cost) { this.onDenied?.(atk, 'ce'); return false; }
    return true;
  }
  /** Pay CE and start cooldown; returns the CE fraction BEFORE paying (used for damage scaling). */
  _spend(atk, cost) {
    const frac = this.player.ce / this.player.def.stats.maxCE;
    this.player.ce -= cost;
    this.player.cooldowns[atk.id] = atk.cooldown;
    return frac;
  }

  _damageFor(atk, body, extra) {
    const s = body.fighter.def.stats;
    const sure = this._sureTarget() === body; // sure-hit ignores the defense stat
    return computeDamage(atk.damage, { targetDefense: sure ? 1 : s.defense, adaptive: atk.adaptive ?? 0, targetMaxHP: s.maxHP, ...extra });
  }

  _sureTarget() {
    const t = this.sureHit?.target;
    return t && t.fighter && t.fighter.hp > 0 ? t : null;
  }

  /**
   * Collision defense: Gojo's Infinity stops anything from touching him while he has
   * > 20 % CE. Each blocked hit drains 1.5× the attack's CE cost from him, so sustained
   * pressure breaks it. A domain's sure-hit bypasses it entirely.
   */
  _infinityBlocks(b) {
    const f = b.fighter;
    return !!f && f.def.passive?.id === 'infinity' && f.ce > 0.2 * f.def.stats.maxCE && this._sureTarget() !== b;
  }
  _blocked(b, p, atk) {
    const drain = (atk?.ceCost ?? 100) * 1.5;
    b.fighter.ce = Math.max(0, b.fighter.ce - drain);
    this.onBlocked?.({ target: b.fighter, drain, attack: atk });
    this._burst(p, 0xe0f2fe, 60, 2, 5);
    this.onDenied?.(atk, 'infinity');
  }

  /** Sure-hit homing: bend a projectile's direction onto the trapped target. */
  _home(pos, dir, dt, horizontal) {
    const t = this._sureTarget();
    if (!t) return false;
    const to = t.center(_home).sub(pos);
    if (horizontal) to.y = 0;
    dir.lerp(to.normalize(), 1 - Math.exp(-10 * dt)).normalize();
    return true;
  }
  _damage(body, amount, atk, tick = false) {
    const f = body.fighter;
    if (!f || f.hp <= 0 || amount <= 0) return;
    f.hp = Math.max(0, f.hp - amount);
    this.onHit?.({ target: f, amount, attack: atk, tick });
    if (f.hp === 0) this.onKO?.(f);
  }

  _makeCore(color, size, pos) {
    const m = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }));
    m.scale.setScalar(size);
    m.position.copy(pos);
    this.scene.add(m);
    this.cores.push(m);
    return m;
  }
  _removeCore(m) {
    this.scene.remove(m);
    m.geometry.dispose();
    m.material.dispose();
    this.cores.splice(this.cores.indexOf(m), 1);
  }
  _burst(pos, color, n, speed, drag) {
    for (let i = 0; i < n; i++) this.particles.emit(pos, randUnit(_b).multiplyScalar(rand(0.3, 1) * speed), color, rand(0.3, 0.7), drag, 0.2);
  }

  /* ---------- Gojo: Lapse Blue ---------- */
  _beginBlueCharge(h) {
    const atk = this._attack('blue');
    if (!this._canCast(atk, atk?.ceCost * this.o.blue.minCharge)) return;
    const pos = this._handWorld(h, h.features.pinchPoint, new THREE.Vector3());
    this.blueCharge = { hand: h, atk, start: this.poseTime, charge: 0, pos, core: this._makeCore(0x60a5fa, 0.03, pos) };
  }
  _updateBlueCharge(dt) {
    const bc = this.blueCharge;
    if (!bc) return;
    const o = this.o.blue;
    if (bc.hand.valid) {
      this._handWorld(bc.hand, bc.hand.features.pinchPoint, bc.pos);
      bc.pos.addScaledVector(this._dirWorld(bc.hand.features.palmNormal, _a), 0.08);
    }
    bc.charge = Math.min(1, (this.poseTime - bc.start) / o.chargeTime, this.player.ce / bc.atk.ceCost);
    bc.core.position.copy(bc.pos);
    bc.core.scale.setScalar(0.03 + 0.1 * bc.charge);
    for (let i = 0; i < Math.ceil(300 * dt * (0.3 + bc.charge)); i++) { // converging motes
      const p = _a.copy(bc.pos).addScaledVector(randUnit(_b), 0.25 + 0.35 * bc.charge);
      this.particles.emit(p, _c.subVectors(bc.pos, p).multiplyScalar(1 / 0.25), 0x60a5fa, 0.25, 0, 0);
    }
  }
  _releaseBlue(lost) {
    const bc = this.blueCharge;
    if (!bc) return;
    this.blueCharge = null;
    this._removeCore(bc.core);
    const o = this.o.blue;
    if (lost || bc.charge < o.minCharge) { this._burst(bc.pos, 0x60a5fa, 40, 1.5, 3); return; } // fizzle
    const ceFraction = this._spend(bc.atk, bc.atk.ceCost * bc.charge);
    const dir = this._headForward(new THREE.Vector3());
    const dist = this._aim(bc.pos, dir, false);
    // Park the orb short of the target so Blue visibly drags them in
    const travel = dist !== null ? clamp(dist - o.standoff, 1.5, o.maxTravel) : o.maxTravel * 0.6;
    this.projectiles.push(new BlueOrb(this, bc.pos, dir, travel, bc.charge, ceFraction, bc.atk));
    this.onCast?.({ attack: bc.atk, charge: bc.charge, ceSpent: bc.atk.ceCost * bc.charge });
  }

  /* ---------- Gojo: Reversal Red ---------- */
  _castRed(h, charge) {
    const atk = this._attack('red');
    const cost = atk?.ceCost * charge;
    if (!this._canCast(atk, cost)) return;
    const ceFraction = this._spend(atk, cost);
    const origin = this._handWorld(h, h.features.palmCenter, new THREE.Vector3());
    // Fire where the palm faces, biased toward where the player looks
    const dir = this._dirWorld(h.features.palmNormal, new THREE.Vector3()).add(this._headForward(_a)).normalize();
    this._aim(origin, dir, false);
    origin.addScaledVector(dir, 0.15);
    this.projectiles.push(new RedShot(this, origin, dir, charge, ceFraction, atk));
    this._burst(origin, 0xfca5a5, 80, 3, 4);
    this.onCast?.({ attack: atk, charge, ceSpent: cost });
  }
  _explodeRed(shot, direct) {
    const o = this.o.red;
    for (const b of this.bodies) {
      const r = Math.max(0, b.distanceTo(shot.pos));
      if ((r > o.blastRadius && b !== direct) || this._infinityBlocks(b)) continue;
      const falloff = b === direct ? 1 : (1 - r / o.blastRadius) ** 2;
      // Radial impulse, tilted upward so things get launched: Δv = J / m
      const n = b.center(_a).sub(shot.pos);
      n.y = Math.max(n.y, 0) + 0.3 * n.length();
      if (n.lengthSq() < 1e-6) n.copy(shot.dir);
      b.applyImpulse(n.normalize().multiplyScalar(o.impulse * shot.charge * falloff));
      b.spin.add(randUnit(_b).multiplyScalar(8 * falloff));
      if (b.fighter) this._damage(b, this._damageFor(shot.atk, b, { charge: shot.charge, ceFraction: shot.ceFraction, falloff }), shot.atk);
    }
    this._burst(shot.pos, 0xef4444, 400, 9, 2.5);
    this._burst(shot.pos, 0xfff1f2, 120, 5, 3);
  }

  /* ---------- Gojo: Hollow Purple ----------
     1. Left PINCH (Blue) + right FIST (Red), palms ≥ apart: after armTime both ignite
        (a blue core on the left pinch, a red core on the right fist).
     2. Bring the hands together: palms within `merge` → the cores collide → fire.
     Either sign may flicker off for graceTime (webcam noise) without losing the arming. */
  _updatePurple(dt) {
    const o = this.o.purple, t = this.poseTime;
    const L = this.hands.left, R = this.hands.right;
    const signs = L.valid && R.valid && L.recognizer.isActive('PINCH') && R.recognizer.isActive('FIST');
    const gap = signs ? L.features.palmCenter.distanceTo(R.features.palmCenter) : Infinity;
    let p = this.purple;

    if (!p) {
      if (signs && gap >= o.apart && !this.blueCharge && t >= (this.purpleDeniedUntil ?? 0)) {
        p = this.purple = { since: t, armed: false, lastSeen: t };
      }
      else return;
    }
    if (signs) p.lastSeen = t;
    else if (t - p.lastSeen > o.graceTime) { this._cancelPurple(true); return; }

    if (!p.armed && signs) {
      if (gap < o.apart) { p.since = t; return; }        // must be held apart first
      if (t - p.since >= o.armTime) {
        const atk = this._attack('purple');
        if (!this._canCast(atk, atk?.ceCost)) { this._cancelPurple(false); this.purpleDeniedUntil = t + 1.5; return; }
        p.armed = true;
        p.blue = this._makeCore(0x60a5fa, 0.08, this._handWorld(L, L.features.pinchPoint, _a));
        p.red = this._makeCore(0xef4444, 0.08, this._handWorld(R, R.features.palmCenter, _a));
      }
      return;
    }
    if (!p.armed) return;

    // Armed: cores ride the hands, motes spiral in
    if (L.valid) this._handWorld(L, L.features.pinchPoint, p.blue.position);
    if (R.valid) this._handWorld(R, R.features.palmCenter, p.red.position);
    for (const [core, color] of [[p.blue, 0x60a5fa], [p.red, 0xef4444]]) {
      core.scale.setScalar(0.08 * (1 + 0.15 * Math.sin(this.time * 35)));
      for (let i = 0; i < Math.ceil(200 * dt); i++) {
        const q = _a.copy(core.position).addScaledVector(randUnit(_b), 0.2);
        this.particles.emit(q, _c.subVectors(core.position, q).multiplyScalar(1 / 0.2), color, 0.2, 0, 0);
      }
    }
    if (signs && gap <= o.merge) this._firePurple();
  }

  _cancelPurple(fizzle) {
    const p = this.purple;
    if (!p) return;
    this.purple = null;
    for (const core of [p.blue, p.red]) {
      if (!core) continue;
      if (fizzle) this._burst(core.position, 0x9ca3af, 30, 1.5, 3);
      this._removeCore(core);
    }
  }

  _firePurple() {
    const p = this.purple, atk = this._attack('purple');
    if (!this._canCast(atk, atk?.ceCost)) { this._cancelPurple(true); return; }
    const ceFraction = this._spend(atk, atk.ceCost);
    const origin = new THREE.Vector3().addVectors(p.blue.position, p.red.position).multiplyScalar(0.5);
    this._cancelPurple(false);
    this.fistSpent = true;  // releasing this fist later is not a Red
    this.redWindow = null;
    const dir = this._headForward(new THREE.Vector3());
    this._aim(origin, dir, false);
    origin.addScaledVector(dir, this.o.purple.radius + 0.3); // spawn just clear of the caster
    this.projectiles.push(new PurpleOrb(this, origin, dir, ceFraction, atk));
    this._burst(origin, 0xe9d5ff, 250, 6, 3);
    this.onCast?.({ attack: atk, charge: 1, ceSpent: atk.ceCost });
  }

  /** Remove a non-fighter body from the world (Hollow Purple erases matter). */
  _erase(b) {
    this.bodies.splice(this.bodies.indexOf(b), 1);
    this._burst(b.pos, 0xd8b4fe, 60, 3, 3);
    this.scene.remove(b.mesh);
    b.mesh.geometry.dispose();
  }

  /* ---------- Yuji: Manji Kick ----------
     Legs aren't tracked, so the kick is read from the arms: from a two-fist guard, both
     fists are thrown down at the same instant (the counter-swing of a high kick).
     Arm-swing walking alternates hands, so it can't trigger this. */
  _checkKick() {
    const o = this.o.kick, L = this.hands.left, R = this.hands.right, t = this.poseTime;
    if (!L.valid || !R.valid) return;
    const still = Math.max(L.velBody.length(), R.velBody.length()) < o.rearmSpeed;
    if (still) {
      this.kickStillSince ??= t;
      if (t - this.kickStillSince >= o.rearmDwell) this.kickArmed = true;
    } else this.kickStillSince = null;
    if (!this.kickArmed) return;
    if (!L.recognizer.isActive('FIST') || !R.recognizer.isActive('FIST')) return;
    const drop = (v) => -v.y > o.minSpeed && Math.hypot(v.x, v.z) < o.maxOffAxis * -v.y;
    if (drop(L.velBody) && drop(R.velBody)) {
      this.kickArmed = false;
      for (const h of [L, R]) { h.swingArmed = false; h.punchStart = null; } // it's not also a punch
      this._castKick();
    }
  }

  _castKick() {
    const o = this.o.kick, atk = this._attack('manji');
    if (!this._canCast(atk, atk?.ceCost)) return;
    const ceFraction = this._spend(atk, atk.ceCost);
    const head = this._headWorld(new THREE.Vector3());
    const dir = this._headForward(new THREE.Vector3());

    let target = this._sureTarget(), best = Infinity;
    if (!target) for (const b of this.bodies) {
      if (!b.fighter || b.fighter.hp <= 0) continue;
      const to = b.center(_b).sub(head).setY(0);
      const reach = to.length() - b.radius;
      if (reach < o.reach && reach < best && dir.angleTo(to) < o.coneDeg * DEG) { best = reach; target = b; }
    }
    this.onCast?.({ attack: atk, charge: 1, ceSpent: atk.ceCost });

    // The kick's arc: a rising crescent of amber sparks from the floor up in front of you
    const side = new THREE.Vector3().crossVectors(UP, dir).normalize();
    const foot = head.clone().setY(0.1).addScaledVector(dir, 0.6);
    for (let i = 0; i < 160; i++) {
      const a = (i / 159) * Math.PI * 0.75;
      const p = _a.copy(foot).addScaledVector(dir, Math.sin(a) * 1.2).addScaledVector(UP, (1 - Math.cos(a)) * 1.1).addScaledVector(side, rand(-0.1, 0.1));
      this.particles.emit(p, _c.copy(dir).multiplyScalar(2).addScaledVector(UP, 2), i % 4 ? 0xf59e0b : 0xffffff, rand(0.15, 0.3), 3, 0);
    }
    if (!target) return; // whiff
    if (this._infinityBlocks(target)) { this._blocked(target, target.center(_a), atk); return; }

    const hitPoint = target.center(new THREE.Vector3()).addScaledVector(dir, -target.radius);
    this._damage(target, this._damageFor(atk, target, { ceFraction }), atk);
    target.applyImpulse(_b.copy(dir).setY(o.lift).normalize().multiplyScalar(o.impulse));
    this._burst(hitPoint, 0xf59e0b, 220, 6, 3);
    this._burst(hitPoint, 0xffffff, 60, 4, 4);
  }

  /* ---------- Sukuna: Dismantle / Cleave ---------- */
  _castSlash(kind, h) {
    const atk = this._attack(kind);
    if (!this._canCast(atk, atk?.ceCost)) return;
    const ceFraction = this._spend(atk, atk.ceCost);
    const origin = this._handWorld(h, h.features.palmCenter, new THREE.Vector3());
    const dir = this._headForward(new THREE.Vector3());
    this._aim(origin, dir, true);
    origin.y = kind === 'cleave' ? this.o.cleave.width / 2 : clamp(origin.y, 0.9, 1.5);
    origin.addScaledVector(dir, 0.5);
    this.projectiles.push(new Slash(this, kind, origin, dir, ceFraction, atk));
    this.onCast?.({ attack: atk, charge: 1, ceSpent: atk.ceCost });
  }
  _slashHit(sl, b, p) {
    if (b.fighter) {
      this._damage(b, this._damageFor(sl.atk, b, { ceFraction: sl.ceFraction }), sl.atk);
      b.applyImpulse(_b.copy(sl.dir).multiplyScalar(b.mass * 2));
      this._burst(p, 0xf43f5e, 150, 5, 3);
    } else {
      b.applyImpulse(_b.copy(sl.dir).multiplyScalar(b.mass * 5).addScaledVector(UP, b.mass * 2));
      b.spin.add(randUnit(_b).multiplyScalar(10));
      this._burst(p, 0xe5e7eb, 40, 3, 3);
    }
  }

  _dirWorld(v, out) { return out.copy(v).applyQuaternion(this.rig.quaternion); }

  /* ---------- body physics (fixed step h) ---------- */
  _stepBodies(h) {
    const P = this.o.physics, B = this.o.blue;
    for (const b of this.bodies) {
      const c = b.center(_a);
      // Blue attraction: a = K / ((r² + ε²)·m), toward the orb, capped
      for (const f of this.fields) {
        if (this._infinityBlocks(b)) break;
        const d = _b.subVectors(f.pos, c);
        const r = d.length();
        if (r > B.pullRadius || r < 1e-4) continue;
        const acc = Math.min(B.maxAccel, f.strength / ((r * r + B.softening * B.softening) * b.mass));
        b.vel.addScaledVector(d, (acc * h) / r);
        if (r < 0.7) b.vel.multiplyScalar(Math.exp(-4 * h)); // captured: damp instead of slingshotting
      }
      if (b.fighter) b.vel.y = 0; else b.vel.y -= P.gravity * h;
      b.vel.multiplyScalar(Math.exp(-P.airDrag * h));
      b.pos.addScaledVector(b.vel, h);

      // Ground contact
      const floor = b.fighter ? 0 : b.radius;
      let grounded = b.fighter;
      if (b.pos.y <= floor) {
        b.pos.y = floor;
        if (b.vel.y < 0) b.vel.y = Math.abs(b.vel.y) > 0.5 ? -b.vel.y * P.restitution : 0;
        grounded = true;
      }
      if (grounded) { // Coulomb friction on horizontal speed, never reverses it
        const mu = b.fighter ? P.fighterFriction : P.rubbleFriction;
        const sp = Math.hypot(b.vel.x, b.vel.z);
        const k = sp > 1e-6 ? Math.max(0, sp - mu * P.gravity * h) / sp : 0;
        b.vel.x *= k; b.vel.z *= k;
        b.spin.multiplyScalar(Math.exp(-3 * h));
      }
      if (!b.fighter) { // fighters stay upright
        b.mesh.rotation.x += b.spin.x * h;
        b.mesh.rotation.y += b.spin.y * h;
        b.mesh.rotation.z += b.spin.z * h;
      }

      // Arena wall
      const lim = this.o.arenaRadius - b.radius;
      const rr = Math.hypot(b.pos.x, b.pos.z);
      if (rr > lim) {
        const nx = b.pos.x / rr, nz = b.pos.z / rr;
        b.pos.x = nx * lim; b.pos.z = nz * lim;
        const vn = b.vel.x * nx + b.vel.z * nz;
        if (vn > 0) { b.vel.x -= 1.3 * vn * nx; b.vel.z -= 1.3 * vn * nz; }
      }
      for (const c of this.constraints) c(b, h);
    }
  }

  /** Debug snapshot for the HUD. */
  describeHand(side) {
    const h = this.hands[side];
    if (!h.valid) return '—';
    let best = null, bestScore = 0;
    for (const g of Object.keys(GESTURES)) {
      const s = h.recognizer.score(g);
      if (s > bestScore) { bestScore = s; best = g; }
    }
    const active = Object.keys(GESTURES).filter((g) => h.recognizer.isActive(g));
    return active.length ? active.join('+') : best ? `${best}? ${bestScore.toFixed(2)}` : 'none';
  }

  dispose() {
    for (const tr of this.transients) { this.scene.remove(tr.mesh); tr.mesh.geometry.dispose(); }
    this._lightningMat?.dispose();
    this.timers = [];
    for (const p of this.projectiles) p.dispose();
    if (this.blueCharge) this._removeCore(this.blueCharge.core);
    this._cancelPurple(false);
    for (const b of this.bodies) if (!b.fighter) { this.scene.remove(b.mesh); b.mesh.geometry.dispose(); }
    this.particles.dispose();
    this.projectiles = [];
    this.bodies = [];
  }
}
