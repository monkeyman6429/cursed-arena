/* =====================================================================
   domain.js: Domain Expansion
   ---------------------------------------------------------------------
   idle ──(both hands hold the sign 0.6 s, CE ≥ cost)──▶ expanding (1.6 s)
     ▲                                                     │ sphere + floor grow from the caster,
     │                                                     │ world fades behind the barrier,
     │                                                     ▼ environment & lights cross-fade
   collapsing (1.4 s) ◀──────(15 s elapse)────────── active
     noise-dissolve shader,                               trap: target clamped inside the barrier
     environment restored,                                sure-hit: homing, ignores defense/Infinity
     caster burnout                                       Gojo → Stun · Sukuna → continuous slicing
   ===================================================================== */
import * as THREE from 'three';
import { computeDamage } from './combat.js';

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smoothstep = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
const below = (x, t, w = 0.1) => 1 - smoothstep((x - (t - w / 2)) / w);
const easeOutExpo = (p) => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p));
const rand = (a, b) => a + Math.random() * (b - a);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
function randUnit(v) {
  const u = Math.random() * 2 - 1, th = Math.random() * 2 * Math.PI, s = Math.sqrt(1 - u * u);
  return v.set(s * Math.cos(th), u, s * Math.sin(th));
}

/* =====================================================================
   1. TWO-HAND SIGNS: score in [0, 1] from both tracked hands (combat.js)
   ===================================================================== */
export const DOMAIN_SIGNS = {
  gojo: {
    describe: 'Both hands: middle finger crossed over the index',
    score: (L, R) => Math.min(L.recognizer.score('CROSSED'), R.recognizer.score('CROSSED')),
  },
  sukuna: {
    describe: 'Enma mudra: palms pressed together, index + pinky up, middle + ring folded',
    score: (L, R) => {
      const shape = Math.min(L.recognizer.score('ENMA_HALF'), R.recognizer.score('ENMA_HALF'));
      const facing = below(L.features.palmNormal.dot(R.features.palmNormal), -0.5, 0.3); // palms oppose
      const touching = below(L.features.palmCenter.distanceTo(R.features.palmCenter), 0.15, 0.06); // metres
      return shape * facing * touching;
    },
  },
};

/* =====================================================================
   2. SHADERS
   ===================================================================== */
const NOISE_GLSL = /* glsl */`
  float hash31(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
  float vnoise(vec3 p) {
    vec3 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash31(i), hash31(i + vec3(1,0,0)), f.x), mix(hash31(i + vec3(0,1,0)), hash31(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(hash31(i + vec3(0,0,1)), hash31(i + vec3(1,0,1)), f.x), mix(hash31(i + vec3(0,1,1)), hash31(i + vec3(1,1,1)), f.x), f.y), f.z);
  }
  float fbm(vec3 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; } return s; }
`;

const VERT = /* glsl */`
  varying vec3 vWorld;
  void main() {
    vec4 w = modelMatrix * vec4(position, 1.0);
    vWorld = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;
  }
`;

/** Inside of the barrier sphere. uStyle 0 = Unlimited Void, 1 = Malevolent Shrine. */
const SKY_FRAG = /* glsl */`
  uniform float uTime, uStyle, uEdge, uDissolve, uOpacity;
  uniform vec3 uCenter, uEdgeColor;
  varying vec3 vWorld;
  ${NOISE_GLSL}

  vec3 voidSky(vec3 d) {
    // deep space: violet nebula, blue filaments, three parallax layers of twinkling stars
    float n = fbm(d * 2.5 + vec3(0.0, uTime * 0.03, 0.0));
    float swirl = fbm(vec3(atan(d.z, d.x) * 2.0, d.y * 4.0, uTime * 0.05));
    vec3 col = mix(vec3(0.0, 0.0, 0.02), vec3(0.08, 0.05, 0.25), smoothstep(0.35, 0.8, n));
    col += vec3(0.2, 0.45, 1.0) * pow(smoothstep(0.5, 0.9, swirl), 3.0) * 0.6;
    for (int l = 0; l < 3; l++) {
      float sc = 60.0 * float(l + 1);
      vec3 cell = floor(d * sc);
      float h = hash31(cell + float(l) * 17.0);
      if (h > 0.985) {
        vec3 jitter = vec3(hash31(cell + 1.0), hash31(cell + 2.0), hash31(cell + 3.0)) - 0.5;
        float dist = length(d - normalize((cell + 0.5 + jitter * 0.6) / sc)) * sc;
        col += vec3(0.8, 0.9, 1.0) * smoothstep(0.5, 0.0, dist) * (0.6 + 0.4 * sin(uTime * 3.0 + h * 100.0));
      }
    }
    col += vec3(0.6, 0.8, 1.0) * exp(-abs(d.y) * 18.0) * 0.5; // the endless horizon of light
    return col;
  }

  vec3 shrineSky(vec3 d) {
    // blood sky: churning clouds, drifting smoke bands, a burning red eye, flickering sky cuts
    float clouds = fbm(d * 3.0 + vec3(uTime * 0.04, 0.0, uTime * 0.02));
    float band = fbm(vec3(d.x * 1.5, d.y * 8.0 - uTime * 0.1, d.z * 1.5));
    vec3 col = mix(vec3(0.05, 0.0, 0.0), vec3(0.45, 0.02, 0.02), smoothstep(-0.2, 0.6, d.y) * 0.6 + clouds * 0.4);
    col = mix(col, vec3(0.02, 0.0, 0.0), smoothstep(0.55, 0.75, band));
    col += vec3(1.0, 0.15, 0.05) * pow(max(dot(d, normalize(vec3(0.0, 0.6, -1.0))), 0.0), 60.0) * 1.5;
    float a = atan(d.z, d.x) * 12.0;
    float cut = step(0.97, hash31(vec3(floor(a), floor(uTime * 6.0), 0.0))) * smoothstep(0.08, 0.0, abs(fract(a) - 0.5));
    col += vec3(1.0, 0.8, 0.8) * cut * smoothstep(-0.1, 0.4, d.y);
    return col;
  }

  void main() {
    vec3 d = normalize(vWorld - uCenter);
    float n = fbm(d * 5.0);
    if (n < uDissolve) discard;                                  // collapse: burn away in noise
    vec3 col = uStyle < 0.5 ? voidSky(d) : shrineSky(d);
    col = mix(col, uEdgeColor * 2.0, uEdge);                      // expansion: barrier glows hot
    col += uEdgeColor * 3.0 * smoothstep(uDissolve + 0.06, uDissolve, n) * step(0.001, uDissolve);
    gl_FragColor = vec4(col, uOpacity);
  }
`;

/** Domain floor disc: void mirror / blood pool, glowing rim at the barrier edge. */
const FLOOR_FRAG = /* glsl */`
  uniform float uTime, uStyle, uRadius, uDissolve;
  uniform vec3 uCenter, uEdgeColor;
  varying vec3 vWorld;
  ${NOISE_GLSL}
  void main() {
    vec2 p = vWorld.xz - uCenter.xz;
    float r = length(p);
    if (fbm(vec3(p * 1.5, 1.0)) < uDissolve) discard;
    float ripple = sin(r * 6.0 - uTime * 2.0) * 0.5 + 0.5;
    vec3 col;
    if (uStyle < 0.5) {
      col = vec3(0.0, 0.0, 0.015) + vec3(0.1, 0.2, 0.5) * pow(ripple, 8.0) * 0.25 * exp(-r * 0.08);
      col += vec3(0.6, 0.8, 1.0) * step(0.995, hash31(vec3(floor(p * 40.0), 0.0))) * 0.5;
    } else {
      float n = fbm(vec3(p * 0.6, uTime * 0.1));
      col = mix(vec3(0.12, 0.0, 0.0), vec3(0.35, 0.01, 0.01), n) + vec3(0.6, 0.05, 0.05) * pow(ripple, 12.0) * 0.3;
    }
    col += uEdgeColor * 2.0 * smoothstep(0.25, 0.0, abs(r - uRadius * 0.98));
    gl_FragColor = vec4(col, 1.0);
  }
`;

const STYLES = {
  void: {
    id: 0, edge: 0x9cc4ff, background: 0x000006, fog: 0x02030a, fogNear: 25, fogFar: 70,
    light: 0x9bb8ff, lightIntensity: 25, ambientScale: 0.45,
  },
  shrine: {
    id: 1, edge: 0xff2a14, background: 0x120000, fog: 0x2a0303, fogNear: 6, fogFar: 32,
    light: 0xff3020, lightIntensity: 40, ambientScale: 0.35,
  },
};

/* =====================================================================
   3. SHRINE (mesh built from primitives, rises out of the blood pool)
   ===================================================================== */
function buildShrine() {
  const g = new THREE.Group();
  const wood = new THREE.MeshStandardMaterial({ color: 0x1c0a0a, roughness: 0.85, emissive: 0x200000 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x0d0505, roughness: 0.6 });
  const glow = new THREE.MeshBasicMaterial({ color: 0xff2a14 });
  const bone = new THREE.MeshStandardMaterial({ color: 0xd6cfc4, roughness: 0.9 });
  const add = (geo, mat, x, y, z, ry = 0) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.rotation.y = ry; m.castShadow = true; g.add(m); return m; };

  add(new THREE.BoxGeometry(6, 0.6, 4), wood, 0, 0.3, 0);
  add(new THREE.BoxGeometry(6.6, 0.25, 4.6), roofMat, 0, 0.05, 0);
  for (const [x, z] of [[-2.4, -1.5], [2.4, -1.5], [-2.4, 1.5], [2.4, 1.5]]) add(new THREE.CylinderGeometry(0.2, 0.24, 3.2), wood, x, 2.2, z);
  add(new THREE.BoxGeometry(4.2, 2.4, 0.1), glow, 0, 2.0, -1.3);          // burning inner sanctum
  const roof1 = add(new THREE.ConeGeometry(4.6, 1.6, 4), roofMat, 0, 4.5, 0, Math.PI / 4);
  roof1.scale.set(1, 1, 0.75);
  add(new THREE.BoxGeometry(2.6, 1.2, 2.0), wood, 0, 5.6, 0);
  const roof2 = add(new THREE.ConeGeometry(2.8, 1.3, 4), roofMat, 0, 6.8, 0, Math.PI / 4);
  roof2.scale.set(1, 1, 0.75);
  // skull piles around the base
  for (let i = 0; i < 40; i++) {
    const a = rand(0, Math.PI * 2), r = rand(3.6, 5.5);
    const s = rand(0.12, 0.25);
    add(new THREE.SphereGeometry(s, 8, 6), bone, Math.cos(a) * r, s * 0.7 + rand(0, 0.3), Math.sin(a) * r * 0.8);
  }
  return g;
}

/* =====================================================================
   4. DOMAIN SYSTEM
   ===================================================================== */
export const DOMAIN_DEFAULTS = {
  radius: 14,        // visual barrier radius (m)
  trapRadius: 8,     // target is confined within this horizontal radius of the centre
  pullInSpeed: 8,    // m/s the trap boundary closes on a target caught outside it
  expandTime: 1.6,
  collapseTime: 1.4,
  signHold: 0.6,     // s the two-hand sign must be held
  signEnter: 0.8, signExit: 0.5,
  burnout: 3,        // s all techniques are locked after the domain ends
  // Online: a mirror shows a remote opponent's domain closing around the local player.
  // It never pays CE or deals damage (the caster's client does); it traps and stuns
  // the local player, whose { pos, vel, center(), fighter } stand-in is the target.
  mirror: false,
};

export class DomainSystem {
  /**
   * @param {object} p
   * @param {THREE.Scene} p.scene
   * @param {THREE.Object3D} p.rig
   * @param {import('./combat.js').CombatSystem} p.combat
   * @param {object} p.player       runtime fighter (def.domain read from CHARACTERS)
   * @param {object} p.target       combat Body of the opponent
   * @param {object} [p.env]        { lights: Light[], hide: Object3D[] } to dim / hide while active
   */
  constructor({ scene, rig, combat, player, target, env = {}, onPhase, onFlash, ...overrides }) {
    this.o = { ...DOMAIN_DEFAULTS, ...overrides };
    Object.assign(this, { scene, rig, combat, player, target, env, onPhase, onFlash });
    this.def = player.def.domain;
    this.sign = DOMAIN_SIGNS[player.def.id];
    this.style = STYLES[this.def?.style] ?? STYLES.void;
    this.phase = 'idle';
    this.t = 0;
    this.time = 0;
    this.timeLeft = 0;
    this.cooldown = 0;
    this.signTime = 0;
    this.signProgress = 0;
    this.center = new THREE.Vector3();

    // A light that exists for the whole battle at intensity 0: adding lights later forces
    // every material to recompile (a visible hitch).
    this.light = new THREE.PointLight(this.style.light, 0, 40);
    scene.add(this.light);
  }

  /* ---------------- per-frame ---------------- */
  update(dt) {
    this.time += dt;
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (this.skyMat) this.skyMat.uniforms.uTime.value = this.floorMat.uniforms.uTime.value = this.time;

    switch (this.phase) {
      case 'idle': if (!this.o.mirror) this._watchSign(dt); break;
      case 'expanding': this._expanding(dt); break;
      case 'active': this._active(dt); break;
      case 'collapsing': this._collapsing(dt); break;
    }
  }

  /** The trigger: both hands must hold the character's sign for signHold seconds. */
  _watchSign(dt) {
    const { left: L, right: R } = this.combat.hands;
    if (!this.def || !this.sign || this.cooldown > 0 || !L.valid || !R.valid) { this.signTime = 0; this.signProgress = 0; return; }
    const s = this.sign.score(L, R);
    if (s >= this.o.signEnter) this.signTime += dt;
    else if (s < this.o.signExit) this.signTime = 0; // hysteresis: brief dips between the two don't reset
    this.signProgress = clamp(this.signTime / this.o.signHold, 0, 1);
    if (this.signTime >= this.o.signHold) { this.signTime = 0; this.expand(); }
  }

  /** Phase 1: pay, snapshot the environment, build the barrier, start growing. */
  expand() {
    if (this.phase !== 'idle') return false;
    if (this.player.ce < this.def.ceCost) {
      this.onPhase?.('denied', this.def);
      this.cooldown = 1;
      return false;
    }
    this.ceFraction = this.player.ce / this.player.def.stats.maxCE;
    this.player.ce -= this.def.ceCost;
    this.combat._headWorld(this.center).setY(0); // head pose is rig-local; the rig may be turned
    this._beginExpansion();
    return true;
  }

  /** Mirror only: the remote caster expanded at (x, z). */
  expandAt(x, z, ceFraction = 1) {
    if (this.phase !== 'idle' || !this.def) return false;
    this.ceFraction = ceFraction;
    this.center.set(x, 0, z);
    this._beginExpansion();
    return true;
  }

  _beginExpansion() {
    this._snapshotEnv();
    this._buildVisuals();
    this.phase = 'expanding';
    this.t = 0;
    this.onFlash?.(this.style.edge);
    this.onPhase?.('expanding', this.def);
  }

  _expanding(dt) {
    this.t += dt;
    const p = clamp(this.t / this.o.expandTime, 0, 1);
    const r = Math.max(0.3, this.o.radius * easeOutExpo(p));
    this._setRadius(r);
    const u = this.skyMat.uniforms;
    u.uEdge.value = (1 - p) ** 2;
    u.uOpacity.value = 0.35 + 0.65 * p * p;      // the outside world dims behind the barrier
    this._blendEnv(smoothstep(p));
    if (this.shrine) this.shrine.position.y = THREE.MathUtils.lerp(-8, 0, easeOutExpo(p));
    if (p >= 1) this._activate();
  }

  /** Phase 2: barrier is closed. Trap + sure-hit start here. */
  _activate() {
    this.phase = 'active';
    this.timeLeft = this.def.duration;
    this.skyMat.depthWrite = true;                // now fully opaque: nothing outside is visible
    this.skyMat.uniforms.uOpacity.value = 1;
    for (const o of this.env.hide ?? []) o.visible = false;

    // Trap: if the target is outside, the boundary closes in on them at pullInSpeed
    this.trapLimit = Math.max(this.o.trapRadius, this._targetDist());
    this._constraint = (b) => {
      if (b !== this.target) return;
      const dx = b.pos.x - this.center.x, dz = b.pos.z - this.center.z;
      const r = Math.hypot(dx, dz);
      if (r <= this.trapLimit) return;
      const nx = dx / r, nz = dz / r;
      b.pos.x = this.center.x + nx * this.trapLimit;
      b.pos.z = this.center.z + nz * this.trapLimit;
      const vn = b.vel.x * nx + b.vel.z * nz;
      if (vn > 0) { b.vel.x -= vn * nx; b.vel.z -= vn * nz; }
    };
    // Sure-hit. A mirror traps the local player directly (in _active) and leaves combat alone.
    if (!this.o.mirror) {
      this.combat.constraints.push(this._constraint);
      this.combat.sureHit = { target: this.target, by: this.player };
    }
    const f = this.target.fighter;
    f.status ??= {};
    if (this.def.sureHit?.type === 'stun') {
      f.status.stunned = true;
      if (!this.o.mirror) this.stunRing = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.025, 8, 48),
        new THREE.MeshBasicMaterial({ color: 0xdbeafe, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
      if (this.stunRing) this.scene.add(this.stunRing);
    }
    if (this.def.sureHit?.type === 'slice') {
      // CE scaling is locked in at cast time; sure-hit ignores the defense stat
      this.sliceDps = computeDamage(this.def.sureHit.dps, { ceFraction: this.ceFraction, targetDefense: 1 });
      this.sliceTimer = 0;
      this.rubbleTimer = 0;
    }
    this.onPhase?.('active', this.def);
  }

  _active(dt) {
    this.timeLeft -= dt;
    this.trapLimit = Math.max(this.o.trapRadius, this.trapLimit - this.o.pullInSpeed * dt);
    const ps = this.combat.particles;
    const tc = this.target.center(_c);
    if (this.o.mirror) this._constraint(this.target);

    if (this.def.sureHit?.type === 'stun') {
      // Unlimited Void: infinite information. Halo spins, light streams into the head.
      if (this.stunRing) {
        this.stunRing.position.set(tc.x, tc.y + 0.85, tc.z);
        this.stunRing.rotation.x = Math.PI / 2 + Math.sin(this.time * 3) * 0.3;
        this.stunRing.rotation.z = this.time * 4;
      }
      for (let i = 0; i < Math.ceil(200 * dt); i++) {
        const p = _a.copy(tc).addScaledVector(randUnit(_b), 1.6);
        ps.emit(p, _b.copy(tc).setY(tc.y + 0.8).sub(p).multiplyScalar(1 / 0.4), i % 2 ? 0xe0f2fe : 0x60a5fa, 0.4, 0, 0);
      }
    }

    if (this.def.sureHit?.type === 'slice') {
      // Malevolent Shrine: Dismantle + Cleave on everything, nonstop. Ticks can't miss.
      if (!this.o.mirror) this.combat._damage(this.target, this.sliceDps * dt, { id: this.def.id, name: this.def.name }, true);
      this.sliceTimer -= dt;
      if (this.sliceTimer <= 0) {
        this.sliceTimer = rand(0.05, 0.12);
        this._slashStreak(_a.copy(tc).add(randUnit(_b).multiplyScalar(rand(0, 0.5))), 1.4);
      }
      this.rubbleTimer -= dt;
      if (this.rubbleTimer <= 0) {
        this.rubbleTimer = 0.3;
        const rubble = this.combat.bodies.filter((b) => !b.fighter && b.pos.distanceTo(this.center) < this.o.radius);
        const b = rubble[Math.floor(Math.random() * rubble.length)];
        if (b) {
          b.applyImpulse(randUnit(_b).setY(Math.abs(_b.y)).multiplyScalar(b.mass * 4));
          b.spin.add(randUnit(_b).multiplyScalar(12));
          this._slashStreak(_a.copy(b.pos), 0.8);
        }
      }
    }

    if (this.timeLeft <= 0) this.collapse();
  }

  _slashStreak(mid, len) {
    const dir = randUnit(_b).clone();
    const side = randUnit(new THREE.Vector3()).cross(dir).normalize();
    for (let i = 0; i < 40; i++) {
      const s = (i / 39 - 0.5) * len;
      this.combat.particles.emit(_a.copy(mid).addScaledVector(dir, s), side.clone().multiplyScalar(rand(0.5, 1.5)),
        i % 3 ? 0xffffff : 0xf43f5e, rand(0.1, 0.2), 4, 0);
    }
  }

  /** Phase 3: release trap + sure-hit, dissolve the barrier, restore the world. */
  collapse() {
    if (this.phase !== 'active' && this.phase !== 'expanding') return;
    this._releaseTarget();
    for (const o of this.env.hide ?? []) o.visible = true;
    this.skyMat.depthWrite = false;
    this.phase = 'collapsing';
    this.t = 0;
    this.onPhase?.('collapsing', this.def);
  }

  _collapsing(dt) {
    this.t += dt;
    const c = clamp(this.t / this.o.collapseTime, 0, 1);
    this.skyMat.uniforms.uDissolve.value = this.floorMat.uniforms.uDissolve.value = smoothstep(c) * 1.05;
    this._blendEnv(1 - smoothstep(c));
    if (this.shrine) this.shrine.position.y = THREE.MathUtils.lerp(0, -8, smoothstep(c));
    if (c >= 1) {
      this._teardown();
      this.phase = 'idle';
      // Burnout: the caster's technique is fried for a moment
      if (!this.o.mirror) for (const a of this.player.def.attacks) this.player.cooldowns[a.id] = Math.max(this.player.cooldowns[a.id] ?? 0, this.o.burnout);
      this.cooldown = this.def.cooldown ?? 30;
      this.onPhase?.('ended', this.def);
    }
  }

  _releaseTarget() {
    const ci = this.combat.constraints.indexOf(this._constraint);
    if (ci >= 0) this.combat.constraints.splice(ci, 1);
    this._constraint = null;
    if (this.combat.sureHit?.by === this.player) this.combat.sureHit = null;
    if (this.target.fighter.status) this.target.fighter.status.stunned = false;
    if (this.stunRing) { this.scene.remove(this.stunRing); this.stunRing.geometry.dispose(); this.stunRing.material.dispose(); this.stunRing = null; }
  }

  /* ---------------- visuals ---------------- */
  _buildVisuals() {
    const st = this.style;
    const common = {
      uTime: { value: this.time }, uStyle: { value: st.id }, uDissolve: { value: 0 },
      uCenter: { value: this.center }, uEdgeColor: { value: new THREE.Color(st.edge) },
    };
    this.skyMat = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: SKY_FRAG,
      uniforms: { ...common, uEdge: { value: 1 }, uOpacity: { value: 0.35 } },
      side: THREE.BackSide, transparent: true, depthWrite: false,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), this.skyMat);
    this.sky.position.copy(this.center);
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -1; // first among transparents, so particles draw over it

    this.floorMat = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FLOOR_FRAG,
      uniforms: { ...common, uRadius: { value: 0 } },
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    this.floor = new THREE.Mesh(new THREE.CircleGeometry(1, 96), this.floorMat);
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.set(this.center.x, 0.006, this.center.z);
    this.floor.frustumCulled = false;
    this.scene.add(this.sky, this.floor);

    if (this.def.style === 'shrine') {
      // Behind the target, facing the caster
      const dir = _a.subVectors(this.target.pos, this.center).setY(0);
      if (dir.lengthSq() < 1e-4) dir.set(0, 0, -1);
      dir.normalize();
      this.shrine = buildShrine();
      this.shrine.position.set(this.center.x + dir.x * 11, -8, this.center.z + dir.z * 11);
      this.shrine.rotation.y = Math.atan2(dir.x, dir.z);
      this.scene.add(this.shrine);
    }
    this.light.color.setHex(st.light);
    this.light.position.set(this.center.x, 6, this.center.z);
  }

  _setRadius(r) {
    this.sky.scale.setScalar(r);
    this.floor.scale.setScalar(r);
    this.floorMat.uniforms.uRadius.value = r;
  }

  _targetDist() { return Math.hypot(this.target.pos.x - this.center.x, this.target.pos.z - this.center.z); }

  _snapshotEnv() {
    const s = this.scene;
    this.envSnap = {
      background: s.background?.clone?.() ?? null,
      fog: s.fog ? { color: s.fog.color.clone(), near: s.fog.near, far: s.fog.far } : null,
      lights: (this.env.lights ?? []).map((l) => l.intensity),
    };
    this._bgA = new THREE.Color(this.envSnap.background ?? 0x000000);
    this._bgB = new THREE.Color(this.style.background);
    this._fogB = new THREE.Color(this.style.fog);
  }

  /** k = 0 → original environment, 1 → domain environment. */
  _blendEnv(k) {
    const s = this.scene, st = this.style, snap = this.envSnap;
    if (s.background?.isColor) s.background.lerpColors(this._bgA, this._bgB, k);
    if (s.fog && snap.fog) {
      s.fog.color.lerpColors(snap.fog.color, this._fogB, k);
      s.fog.near = THREE.MathUtils.lerp(snap.fog.near, st.fogNear, k);
      s.fog.far = THREE.MathUtils.lerp(snap.fog.far, st.fogFar, k);
    }
    (this.env.lights ?? []).forEach((l, i) => { l.intensity = snap.lights[i] * THREE.MathUtils.lerp(1, st.ambientScale, k); });
    this.light.intensity = st.lightIntensity * k;
  }

  _teardown() {
    for (const m of [this.sky, this.floor]) {
      if (!m) continue;
      this.scene.remove(m);
      m.geometry.dispose();
      m.material.dispose();
    }
    this.sky = this.floor = this.skyMat = this.floorMat = null;
    if (this.shrine) {
      this.scene.remove(this.shrine);
      this.shrine.traverse?.((o) => { o.geometry?.dispose(); o.material?.dispose(); });
      this.shrine = null;
    }
    if (this.envSnap) this._blendEnv(0);
    this.light.intensity = 0;
  }

  /** HUD helper */
  describe() {
    if (!this.def) return 'none';
    if (this.phase === 'active') return `${this.def.name}: ${this.timeLeft.toFixed(1)} s`;
    if (this.phase !== 'idle') return `${this.def.name}: ${this.phase}`;
    if (this.cooldown > 0) return `cooldown ${Math.ceil(this.cooldown)} s`;
    return this.signProgress > 0 ? `forming sign ${Math.round(this.signProgress * 100)}%` : `ready (${this.def.ceCost} CE)`;
  }

  dispose() {
    if (this.phase !== 'idle') { this._releaseTarget(); for (const o of this.env.hide ?? []) o.visible = true; this._teardown(); }
    this.scene.remove(this.light);
    this.light.dispose?.();
  }
}
