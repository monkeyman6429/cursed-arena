/* =====================================================================
   locomotion.js: hand-driven locomotion for the camera rig
   ---------------------------------------------------------------------
   Pipeline (every rendered frame):

     HandSource.read()  ->  HandTracker  ->  gesture analysis  ->  fixed-step physics
     (XR / webcam / kbd)    (pos, vel in       (arm swing ρ,         (drive, drag,
                             body frame)        dash detector)        friction, bounds)

   Coordinate frames
     rig frame  : local space of the camera rig (hands, head and grips are its
                  children). Moving the rig does NOT move hands in this frame,
                  so locomotion never feeds back into hand velocity.
     body frame : rig frame rotated by -yaw of the head. x = right, y = up,
                  -z = where the player is facing. Gestures are judged here.
   ===================================================================== */
import * as THREE from 'three';

export const LOCOMOTION_DEFAULTS = {
  // Physics integration
  fixedStep: 1 / 120,        // s; independent of headset refresh (72/90/120 Hz)
  maxSubSteps: 8,
  mass: 70,                  // kg; impulses are divided by this
  gravity: 9.81,

  // Arm swinger
  swingWindow: 0.35,         // s; time constant of the swing statistics (≈ one half-stride)
  swingDeadzone: 0.4,        // m/s RMS vertical hand speed ignored (idle jitter, gesturing)
  swingGain: 2.2,            // target ground speed (m/s) per m/s of RMS above the deadzone
  minAlternation: 0.25,      // correlation must be below -this before any drive
  maxRunSpeed: 6.0,          // m/s
  driveResponse: 6.0,        // 1/s; acceleration = response × speed error
  maxDriveAccel: 9.0,        // m/s²; caps how hard legs can push (gives weight)
  lateralGrip: 8.0,          // 1/s; sideways slip decay while running
  brakeBand: 0.25,           // m/s; overspeed beyond target before friction engages

  // Friction / damping
  linearDamping: 0.3,        // 1/s; viscous drag, always on
  frictionCoef: 0.55,        // μ; Coulomb ground friction when not driving
  stopSpeed: 0.02,           // m/s; snap to rest below this

  // Cursed Dash
  dashCost: 10,              // Cursed Energy
  dashSpeedThreshold: 2.0,   // m/s forward hand speed, each hand
  dashSyncWindow: 0.12,      // s; both hands must cross the threshold this close together
  dashMinReach: 0.2,         // m; hands must be at least this far in front of the head
  dashImpulse: 490,          // N·s → Δv = 7 m/s at 70 kg
  maxDashSpeed: 10,          // m/s
  dashGlide: 0.25,           // s of reduced friction after the impulse
  glideFrictionScale: 0.15,
  dashCooldown: 0.9,         // s

  // Arena bounds (null = unbounded)
  arenaRadius: null,
  arenaMargin: 0.5,
};

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _fwd = new THREE.Vector3();

/** Exponential smoothing factor for a time constant tau, frame-rate independent. */
const smoothAlpha = (dt, tau) => (tau <= 0 ? 1 : 1 - Math.exp(-dt / tau));
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smoothstep = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };

/** Yaw (rotation about +Y) of a quaternion's forward (-Z) axis. */
export function yawFromQuaternion(q) {
  _fwd.set(0, 0, -1).applyQuaternion(q);
  return Math.atan2(-_fwd.x, -_fwd.z);
}

function headFromCamera(camera, head) {
  head.pos.copy(camera.position);            // rig-local (camera is a child of the rig)
  head.yaw = yawFromQuaternion(camera.quaternion);
}

/** Sample object every HandSource fills in. Positions are rig-frame metres. */
export function createHandSample() {
  return {
    sourceId: null,
    time: 0,              // seconds; must change only when there is new data
    tau: 0.03,            // velocity smoothing time constant suited to this source
    head: { pos: new THREE.Vector3(), yaw: 0 },
    left: { valid: false, pos: new THREE.Vector3() },
    right: { valid: false, pos: new THREE.Vector3() },
  };
}

/* =====================================================================
   HAND SOURCES: each implements read(sample) -> boolean
   ===================================================================== */

/** WebXR: articulated hands (XRHand joints), falling back to controller grips. */
export class XRHandSource {
  constructor(renderer, camera, { joint = 'middle-finger-metacarpal' } = {}) {
    this.id = 'xr';
    this.renderer = renderer;
    this.camera = camera;
    this.joint = joint; // palm centre: stable, unaffected by finger curl
    this.index = { left: -1, right: -1 };
    for (let i = 0; i < 2; i++) {
      const c = renderer.xr.getController(i);
      c.addEventListener('connected', (e) => {
        if (e.data.handedness in this.index) this.index[e.data.handedness] = i;
        this.kind = e.data.hand ? 'xr-hands' : 'xr-controllers';
      });
      c.addEventListener('disconnected', () => {
        for (const k in this.index) if (this.index[k] === i) this.index[k] = -1;
      });
    }
  }

  read(out) {
    const xr = this.renderer.xr;
    if (!xr.isPresenting) return false;
    out.sourceId = this.id;
    out.time = performance.now() / 1000;
    out.tau = 0.03;
    headFromCamera(this.camera, out.head);
    let any = false;
    for (const side of ['left', 'right']) {
      const h = out[side];
      h.valid = false;
      const i = this.index[side];
      if (i < 0) continue;
      // Hand group sits at the rig origin with identity transform, so joint
      // positions are already rig-local.
      const j = xr.getHand(i).joints?.[this.joint];
      if (j && j.visible) { h.pos.copy(j.position); h.valid = true; }
      else {
        const grip = xr.getControllerGrip(i);
        if (grip.visible) { h.pos.copy(grip.position); h.valid = true; }
      }
      any ||= h.valid;
    }
    return any;
  }
}

/**
 * Webcam fallback using MediaPipe HandLandmarker.
 * Depth comes from apparent palm size (pinhole model), so z is noisier than x/y;
 * the tracker smooths it harder (tau 0.06 s).
 */
export class MediaPipeHandSource {
  static MODULE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
  static WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
  static MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

  constructor(camera, { hFovDeg = 60, palmLength = 0.09, camDistance = 0.8 } = {}) {
    this.id = 'webcam';
    this.camera = camera;
    this.focal = 0.5 / Math.tan(THREE.MathUtils.degToRad(hFovDeg) / 2); // in image-width units
    this.palmLength = palmLength;   // wrist → middle MCP, metres (adult average)
    this.camDistance = camDistance; // head → webcam distance, metres; see calibrate()
    this.running = false;
    this.latestTime = 0;
    this.rel = { left: null, right: null }; // body-frame positions from the last detection
    this.pose = { left: null, right: null }; // body-frame 21-joint hands from the last detection
  }

  async start() {
    const { FilesetResolver, HandLandmarker } = await import(MediaPipeHandSource.MODULE);
    const vision = await FilesetResolver.forVisionTasks(MediaPipeHandSource.WASM);
    this.landmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: MediaPipeHandSource.MODEL, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numHands: 2,
    });
    this.video = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, frameRate: { ideal: 60 } },
    });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.running = true;
    this._schedule();
  }

  stop() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.landmarker?.close();
    this.rel.left = this.rel.right = null;
    this.pose.left = this.pose.right = null;
  }

  /** Call while the player holds both hands relaxed at chest height (~15 cm in front of the head). */
  calibrate() {
    const d = ['left', 'right'].map((s) => this.rel[s]?.depth).filter(Number.isFinite);
    if (d.length) this.camDistance = d.reduce((a, b) => a + b) / d.length + 0.15;
  }

  _schedule() {
    if (!this.running) return;
    const v = this.video;
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => this._detect());
    else requestAnimationFrame(() => this._detect());
  }

  _detect() {
    if (!this.running) return;
    const now = performance.now();
    const res = this.landmarker.detectForVideo(this.video, now);
    const labels = res.handedness ?? res.handednesses ?? [];
    const aspect = this.video.videoHeight / this.video.videoWidth;
    this.rel.left = this.rel.right = null;
    this.pose.left = this.pose.right = null;

    res.landmarks.forEach((lm, i) => {
      // MediaPipe labels assume a mirrored (selfie) image; raw webcam frames are not mirrored.
      const side = labels[i]?.[0]?.categoryName === 'Left' ? 'right' : 'left';
      const w = lm[0], m = lm[9]; // wrist, middle-finger MCP
      const palm = Math.hypot(m.x - w.x, (m.y - w.y) * aspect);
      if (palm < 1e-3) return;
      const depth = (this.focal * this.palmLength) / palm;     // Z = f·L / l
      const cx = (w.x + m.x) / 2, cy = (w.y + m.y) / 2;
      this.rel[side] = {
        depth,
        x: -((cx - 0.5) / this.focal) * depth,                 // mirror: player's right = +x
        y: -((cy - 0.5) * aspect / this.focal) * depth,        // webcam assumed near eye height
        z: -(this.camDistance - depth),                        // closer to webcam = further forward
      };

      // Full 21-joint pose for gesture recognition (combat.js). worldLandmarks are metres
      // around the hand's centre in image axes (x right, y down, z away from camera);
      // (−x, −y, z) un-mirrors them into the body frame (a rotation, so chirality is kept).
      const wl = res.worldLandmarks?.[i];
      if (wl) {
        const r = this.rel[side];
        const c = { x: (wl[0].x + wl[9].x) / 2, y: (wl[0].y + wl[9].y) / 2, z: (wl[0].z + wl[9].z) / 2 };
        this.pose[side] = wl.map((p) => ({ x: r.x - (p.x - c.x), y: r.y - (p.y - c.y), z: r.z + (p.z - c.z) }));
      }
    });
    this.latestTime = now / 1000;
    this._schedule();
  }

  read(out) {
    if (!this.running || !this.latestTime) return false;
    out.sourceId = this.id;
    out.time = this.latestTime; // unchanged between detections → tracker waits for new data
    out.tau = 0.06;
    headFromCamera(this.camera, out.head);
    for (const side of ['left', 'right']) {
      const r = this.rel[side];
      out[side].valid = !!r;
      if (r) toRig(out[side].pos, out.head, r.x, r.y, r.z);
    }
    return true;
  }
}

/** Desktop test rig: W = alternate arm pumping, Space = two-hand thrust. Drives the real detectors. */
export class KeyboardHandSource {
  constructor(camera, { swingKey = 'KeyW', dashKey = 'Space', swingHz = 1.8, swingAmp = 0.22 } = {}) {
    this.id = 'keyboard';
    this.camera = camera;
    Object.assign(this, { swingKey, dashKey, swingHz, swingAmp });
    this.swinging = false;
    this.amp = 0;
    this.phase = 0;
    this.thrustStart = -Infinity;
    this.lastT = null;
    this._down = (e) => {
      if (e.code === swingKey) this.swinging = true;
      if (e.code === dashKey) { e.preventDefault(); if (!e.repeat) this.thrustStart = performance.now() / 1000; }
    };
    this._up = (e) => { if (e.code === swingKey) this.swinging = false; };
    addEventListener('keydown', this._down);
    addEventListener('keyup', this._up);
  }

  dispose() {
    removeEventListener('keydown', this._down);
    removeEventListener('keyup', this._up);
  }

  read(out, now = performance.now() / 1000) {
    const dt = this.lastT === null ? 0 : Math.min(now - this.lastT, 0.1);
    this.lastT = now;
    this.amp += ((this.swinging ? this.swingAmp : 0) - this.amp) * smoothAlpha(dt, 0.15);
    this.phase += 2 * Math.PI * this.swingHz * dt;
    const s = Math.sin(this.phase) * this.amp;

    const u = now - this.thrustStart; // punch out in 0.12 s, recover in 0.3 s
    const push = u < 0 ? 0 : u < 0.12 ? smoothstep(u / 0.12) : u < 0.42 ? 1 - smoothstep((u - 0.12) / 0.3) : 0;
    const reach = 0.35 * push;

    out.sourceId = this.id;
    out.time = now;
    out.tau = 0.02;
    headFromCamera(this.camera, out.head);
    out.left.valid = out.right.valid = true;
    toRig(out.left.pos, out.head, -0.2, -0.35 + s, -0.25 - reach);
    toRig(out.right.pos, out.head, 0.2, -0.35 - s, -0.25 - reach);
    return true;
  }
}

/** Tries each source in order and uses the first that has data. */
export class AutoHandSource {
  constructor(sources) { this.sources = sources; this.active = null; }
  read(out) {
    for (const s of this.sources) {
      if (s && s.read(out)) { this.active = s.kind ?? s.id; return true; }
    }
    this.active = null;
    return false;
  }
}

/** body-frame offset (relative to head) → rig-frame position */
function toRig(target, head, x, y, z) {
  return target.set(x, y, z).applyAxisAngle(UP, head.yaw).add(head.pos);
}

/* =====================================================================
   HAND TRACKER: positions → filtered velocities in the body frame
   ===================================================================== */
class HandState {
  constructor() {
    this.valid = false;
    this.hasPrev = false;
    this.pos = new THREE.Vector3();      // rig frame
    this.prevPos = new THREE.Vector3();
    this.vel = new THREE.Vector3();      // rig frame, low-passed
    this.velBody = new THREE.Vector3();  // body frame
    this.rel = new THREE.Vector3();      // body frame, relative to head
    this.thrustTime = -Infinity;
  }
  reset() { this.valid = this.hasPrev = false; this.vel.set(0, 0, 0); this.velBody.set(0, 0, 0); }
}

export class HandTracker {
  constructor() {
    this.left = new HandState();
    this.right = new HandState();
    this.sample = createHandSample();
    this.headPos = new THREE.Vector3();
    this.yaw = 0;
    this.time = null;
    this.dt = 0;
    this.sourceId = null;
  }

  /** Returns true when a new sample was ingested (dt > 0). */
  update(source) {
    const s = this.sample;
    if (!source.read(s)) { this.left.reset(); this.right.reset(); this.time = null; return false; }

    // A source switch or long gap would create a bogus velocity spike (and a false dash).
    if (s.sourceId !== this.sourceId || this.time === null || s.time - this.time > 0.25) {
      this.left.reset(); this.right.reset();
      this.sourceId = s.sourceId;
      this.time = s.time;
    }
    const dt = s.time - this.time;
    if (dt <= 0 && this.left.hasPrev) return false; // no new data yet (webcam between frames)
    this.time = s.time;
    this.dt = dt;
    this.headPos.copy(s.head.pos);
    this.yaw = s.head.yaw;
    const a = dt > 0 ? smoothAlpha(dt, s.tau) : 0;

    for (const side of ['left', 'right']) {
      const h = this[side], src = s[side];
      if (!src.valid) { h.reset(); continue; }
      h.valid = true;
      h.pos.copy(src.pos);
      if (h.hasPrev && dt > 0) {
        // Differentiate in the rig frame, THEN rotate. Differentiating body-frame
        // positions would turn head rotation into fake hand velocity (ω × r).
        _v.subVectors(h.pos, h.prevPos).divideScalar(dt);
        h.vel.lerp(_v, a);
      }
      h.prevPos.copy(h.pos);
      h.hasPrev = true;
      h.velBody.copy(h.vel).applyAxisAngle(UP, -this.yaw);
      h.rel.subVectors(h.pos, this.headPos).applyAxisAngle(UP, -this.yaw);
    }
    return dt > 0;
  }
}

/* =====================================================================
   HAND LOCOMOTION: gestures → forces → rig motion
   ===================================================================== */
export class HandLocomotion {
  /**
   * @param {object} p
   * @param {THREE.Object3D} p.rig       camera rig to move
   * @param {{read(sample):boolean}} p.source
   * @param {(amount:number)=>boolean} [p.spendCE]  return false if not enough CE
   * @param {(info:object)=>void} [p.onDash]
   * @param {()=>void} [p.onDashDenied]
   */
  constructor({ rig, source, spendCE = () => true, onDash, onDashDenied, ...overrides }) {
    this.o = { ...LOCOMOTION_DEFAULTS, ...overrides };
    Object.assign(this, { rig, source, spendCE, onDash, onDashDenied });
    this.tracker = new HandTracker();
    this.velocity = new THREE.Vector3(); // world (rig-parent) frame, horizontal
    this.heading = new THREE.Vector3(0, 0, -1);
    this.simTime = 0;
    this.accumulator = 0;
    this.glideUntil = -Infinity;
    this.lastDash = -Infinity;
    // Exponentially weighted second moments of vertical hand velocity
    this.sLL = 0; this.sRR = 0; this.sLR = 0;
    this.state = { speed: 0, targetSpeed: 0, swingRms: 0, alternation: 0, dashing: false };
  }

  update(frameDt) {
    const o = this.o;
    if (this.tracker.update(this.source)) this._analyze(this.tracker.dt);

    this.accumulator += Math.min(frameDt, o.fixedStep * o.maxSubSteps);
    while (this.accumulator >= o.fixedStep) {
      this._step(o.fixedStep);
      this.accumulator -= o.fixedStep;
    }
    this.state.speed = this.velocity.length();
    this.state.dashing = this.simTime < this.glideUntil;
  }

  _analyze(dt) {
    const o = this.o, L = this.tracker.left, R = this.tracker.right;

    // Heading in the rig's parent frame (what the rig.position lives in)
    this.heading.set(0, 0, -1).applyAxisAngle(UP, this.tracker.yaw).applyQuaternion(this.rig.quaternion);
    this.heading.y = 0;
    this.heading.normalize();

    // ---- Arm swing: windowed correlation of vertical velocities -------------
    const a = smoothAlpha(dt, o.swingWindow);
    if (L.valid && R.valid) {
      const yl = L.velBody.y, yr = R.velBody.y;
      this.sLL += a * (yl * yl - this.sLL);
      this.sRR += a * (yr * yr - this.sRR);
      this.sLR += a * (yl * yr - this.sLR);
    } else {
      this.sLL *= 1 - a; this.sRR *= 1 - a; this.sLR *= 1 - a;
    }
    const rms = Math.sqrt((this.sLL + this.sRR) / 2);
    const rho = this.sLR / Math.sqrt(this.sLL * this.sRR + 1e-6); // -1 = perfectly alternating
    const alternation = clamp((-rho - o.minAlternation) / (1 - o.minAlternation), 0, 1);
    const target = o.swingGain * Math.max(0, rms - o.swingDeadzone) * alternation;
    Object.assign(this.state, {
      swingRms: rms,
      alternation,
      targetSpeed: Math.min(o.maxRunSpeed, target),
    });

    // ---- Cursed Dash: synchronous two-hand forward thrust -------------------
    const t = this.tracker.time;
    for (const h of [L, R]) {
      if (!h.valid) continue;
      const forward = -h.velBody.z;
      const isThrust = forward > o.dashSpeedThreshold
        && forward > Math.abs(h.velBody.y)   // mostly forward, not a swing
        && -h.rel.z > o.dashMinReach;       // arm extended in front of the body
      if (isThrust) h.thrustTime = t;
    }
    const synced = Math.abs(L.thrustTime - R.thrustTime) <= o.dashSyncWindow
      && t - Math.min(L.thrustTime, R.thrustTime) <= o.dashSyncWindow;
    if (synced && t - this.lastDash >= o.dashCooldown) {
      L.thrustTime = R.thrustTime = -Infinity;
      this.lastDash = t;
      this._dash(L, R);
    }
  }

  _dash(L, R) {
    const o = this.o;
    if (!this.spendCE(o.dashCost)) { this.onDashDenied?.(); return; }

    // Direction = horizontal mean thrust direction, in the body frame → world
    const dir = _v.addVectors(L.velBody, R.velBody);
    dir.y = 0;
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
    dir.normalize().applyAxisAngle(UP, this.tracker.yaw).applyQuaternion(this.rig.quaternion);
    dir.y = 0;
    dir.normalize();

    // Impulse: Δv = J / m
    this.velocity.addScaledVector(dir, o.dashImpulse / o.mass);
    if (this.velocity.length() > o.maxDashSpeed) this.velocity.setLength(o.maxDashSpeed);
    this.glideUntil = this.simTime + o.dashGlide;
    this.onDash?.({ direction: dir.clone(), cost: o.dashCost });
  }

  /** One fixed physics step: semi-implicit Euler on horizontal velocity. */
  _step(h) {
    const o = this.o, v = this.velocity;
    this.simTime += h;
    const gliding = this.simTime < this.glideUntil;
    let driving = false;

    // 1. Drive force from arm swinging (a = k·(v_target − v∥), capped)
    const target = this.state.targetSpeed;
    if (!gliding && target > 0) {
      const f = this.heading;
      const vPar = v.dot(f);
      const err = target - vPar;
      if (err > 0) {
        const dv = Math.min(Math.min(o.driveResponse * err, o.maxDriveAccel) * h, err);
        v.addScaledVector(f, dv);
      }
      // Grip: bleed sideways velocity so turning your head steers the run
      _v.copy(f).multiplyScalar(v.dot(f));
      const grip = Math.exp(-o.lateralGrip * h);
      v.sub(_v).multiplyScalar(grip).add(_v);
      // Legs keep pushing only while we're near/below target; once the swing
      // fades and we're clearly faster than it, the feet plant and friction brakes.
      driving = err > -o.brakeBand;
    }

    // 2. Viscous damping: v ← v·e^(−c·h)  (exact solution of dv/dt = −c·v)
    v.multiplyScalar(Math.exp(-o.linearDamping * h));

    // 3. Coulomb friction when feet are planted: |Δv| = μ·g·h, never reverses v
    if (!driving) {
      const mu = gliding ? o.frictionCoef * o.glideFrictionScale : o.frictionCoef;
      const speed = v.length();
      const dv = mu * o.gravity * h;
      if (speed <= dv || speed < o.stopSpeed) v.set(0, 0, 0);
      else v.multiplyScalar((speed - dv) / speed);
    }

    // 4. Integrate position
    const p = this.rig.position;
    p.x += v.x * h;
    p.z += v.z * h;

    // 5. Arena wall: project back inside and remove the outward velocity component
    if (o.arenaRadius) {
      const lim = o.arenaRadius - o.arenaMargin;
      const r = Math.hypot(p.x, p.z);
      if (r > lim) {
        const nx = p.x / r, nz = p.z / r;
        p.x = nx * lim; p.z = nz * lim;
        const vn = v.x * nx + v.z * nz;
        if (vn > 0) { v.x -= vn * nx; v.z -= vn * nz; }
      }
    }
  }

  dispose() {
    this.velocity.set(0, 0, 0);
  }
}
