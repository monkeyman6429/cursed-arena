/**
 * Cursed Arena: online 1v1 over Photon Realtime.
 *
 * Authority model (no server code needed, works on the free Photon Cloud):
 *   - Each client OWNS its own fighter: position, HP, CE and status. It broadcasts a
 *     STATE snapshot at 20 Hz; the other client renders it as a "proxy" fighter.
 *   - The ATTACKER decides hits. Local combat runs against the proxy exactly as it does
 *     against the practice dummy; every hit it lands becomes a HIT event the owner
 *     applies to itself. Knockback/pull the local physics gives the proxy is captured and
 *     sent as PUSH (the owner adds it to its own movement).
 *   - Domains run on the caster's client (trap + sure-hit against the proxy, slice
 *     damage as batched HIT ticks). The victim runs a mirror DomainSystem that draws the
 *     barrier around them, traps them inside and applies the stun locally.
 *
 * Rooms are private 4-letter codes: one player hosts, the friend types the code.
 */
import * as THREE from 'three';
import Photon from './vendor/photon-realtime.js';

export const PHOTON_APP_ID = '9fb80271-5d5f-4a9c-b23e-3aa2296acf9b';
const NET_VERSION = 'ca-net-1';   // clients only match others with the same netcode version
const REGION = 'us';              // everyone must share a region to find each other's rooms
const LBC = Photon.LoadBalancing.LoadBalancingClient;
const OP_JOIN = 226, OP_CREATE = 227;
const ERR = Photon.LoadBalancing.Constants.ErrorCode;

export const EV = { HELLO: 1, STATE: 2, HIT: 3, PUSH: 4, CAST: 5, DOMAIN: 6, KO: 7, BLOCK: 8 };
export const CODE_CHARS ='ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O, which read like 1/0

/* =====================================================================
   LOBBY: connection, private rooms and the character handshake
   ===================================================================== */
export class Lobby {
  /**
   * @param {object} p
   * @param {(text: string) => void} p.onStatus      human-readable progress / errors
   * @param {(info: {opponentChar: string, isHost: boolean}) => void} p.onReady  both players are in
   * @param {() => void} [p.onOpponentLeft]
   */
  constructor({ onStatus, onReady, onOpponentLeft }) {
    Object.assign(this, { onStatus, onReady, onOpponentLeft });
    this.handlers = new Set();   // battle-time event listeners: fn(code, data)
    this.client = null;
    this.code = null;
    this.charId = null;
    this.isHost = false;
    this.opponentChar = null;
    this.pending = null;         // 'host' | 'join' once connected to master
  }

  get connected() { return !!this.client?.isJoinedToRoom(); }

  host(charId) {
    this.code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
    this._start('host', charId);
    return this.code;
  }

  join(code, charId) {
    this.code = code.trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(this.code)) { this.onStatus?.('Room codes are 4 letters.'); return false; }
    this._start('join', charId);
    return true;
  }

  _start(mode, charId) {
    this.leave();
    this.charId = charId;
    this.pending = mode;
    this.isHost = mode === 'host';
    this.opponentChar = null;
    const c = this.client = new LBC(Photon.ConnectionProtocol.Wss, PHOTON_APP_ID, NET_VERSION);
    c.setLogLevel?.(Photon.LogLevel.WARN);
    c.onStateChange = (s) => this._state(s);
    c.onError = (code, msg) => this.onStatus?.(`Connection error ${code}: ${msg}`);
    c.onOperationResponse = (err, msg, op) => {
      if (!err || (op !== OP_JOIN && op !== OP_CREATE)) return;
      if (err === ERR.GameDoesNotExist) this.onStatus?.(`No match with code ${this.code}. Check the code with your friend.`);
      else if (err === ERR.GameFull) this.onStatus?.(`Match ${this.code} is already full.`);
      else if (err === ERR.GameIdAlreadyExists) this.onStatus?.('That code is taken, press Host again.');
      else if (err === ERR.MaxCcuReached) this.onStatus?.('The free Photon plan is full right now. Try again soon.');
      else this.onStatus?.(`Could not join (${err}: ${msg})`);
      this.leave();
    };
    c.onJoinRoom = () => {
      this.onStatus?.(this.isHost ? `Hosting. Tell your friend the code: ${this.code}` : 'Joined, waiting for host…');
      this._hello();
    };
    c.onActorJoin = (actor) => { if (actor.actorNr !== c.myActor().actorNr) this._hello(); };
    c.onActorLeave = (actor) => {
      if (actor.actorNr === c.myActor()?.actorNr) return;
      this.opponentChar = null;
      this.onStatus?.('Your opponent left the match.');
      this.onOpponentLeft?.();
    };
    c.onEvent = (code, data) => {
      if (code === EV.HELLO) {
        const first = !this.opponentChar;
        this.opponentChar = data.char;
        if (first) {
          this._hello();                 // make sure they have ours, even if theirs arrived first
          this.onReady?.({ opponentChar: data.char, isHost: this.isHost, opponentVersion: data.v });
        }
        return;
      }
      for (const h of this.handlers) h(code, data);
    };
    this.onStatus?.('Connecting to Photon…');
    c.connectToRegionMaster(REGION);
  }

  _state(s) {
    const c = this.client;
    if (s === LBC.State.JoinedLobby && this.pending) {
      const name = `CA-${this.code}`;
      if (this.pending === 'host') c.createRoom(name, { maxPlayers: 2, isVisible: false, emptyRoomLiveTime: 0 });
      else c.joinRoom(name);
      this.pending = null;
    } else if (s === LBC.State.Error) {
      this.onStatus?.('Could not reach Photon. Check your internet connection.');
    } else if (s === LBC.State.Disconnected && this.client === c && this.code) {
      this.onStatus?.('Disconnected from Photon.');
    }
  }

  _hello() {
    this.send(EV.HELLO, { char: this.charId, v: this.version ?? '' });
  }

  send(code, data) {
    if (this.connected) this.client.raiseEvent(code, data); // default receivers: the other player
  }

  leave() {
    const c = this.client;
    this.client = null;
    this.pending = null;
    if (!c) return;
    c.onStateChange = c.onEvent = c.onActorLeave = c.onActorJoin = c.onJoinRoom = c.onError = c.onOperationResponse = () => {};
    try { if (c.isJoinedToRoom()) c.leaveRoom(); } catch { /* already gone */ }
    try { c.disconnect(); } catch { /* already closed */ }
  }
}

/* =====================================================================
   NET BATTLE: per-match sync between the local fighter and the proxy
   ===================================================================== */
const SEND_HZ = 20;
const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _q = new THREE.Vector3();
const round = (n) => Math.round(n * 1000) / 1000;
const vec = (v) => [round(v.x), round(v.y), round(v.z)];

export class NetBattle {
  /**
   * @param {object} p
   * @param {Lobby} p.lobby
   * @param {object} p.player      local runtime fighter (authoritative here)
   * @param {object} p.opponent    proxy runtime fighter (mirrors the remote's STATE)
   * @param {object} p.oppBody     combat Body of the proxy
   * @param {THREE.Object3D} p.oppMesh
   * @param {object} p.combat      CombatSystem
   * @param {object} p.locomotion  HandLocomotion (for pushes)
   * @param {object} p.mirrorDomain DomainSystem in mirror mode, or null if the opponent has none
   * @param {(text: string) => void} p.onMessage   HUD banner
   * @param {(hex: number) => void} p.onFlash
   * @param {(won: boolean) => void} p.onResult
   */
  constructor(p) {
    Object.assign(this, p);
    this.sendTimer = 0;
    this.hitsSent = 0;       // HIT events we sent (the owner echoes the count back as ack)
    this.ackFromRemote = 0;  // how many of our hits the opponent has applied
    this.hitsApplied = 0;    // how many of theirs we applied (we echo this)
    this.tickAcc = 0;        // batched domain slice damage
    this.tickAtk = null;
    this.tickTimer = 0;
    this.push = new THREE.Vector3();
    this.netPos = this.oppBody.pos.clone();
    this.netYaw = this.oppMesh.rotation.y;
    this.haveState = false;
    this.over = false;
    this.fx = [];            // remote cast effects in flight

    // The proxy's hands: two glowing spheres that follow the remote player's palms
    const mat = new THREE.MeshStandardMaterial({ color: this.opponent.def.color, emissive: this.opponent.def.color, emissiveIntensity: 0.6 });
    this.hands = ['l', 'r'].map(() => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.07, 16, 12), mat);
      m.visible = false;
      m.userData.target = new THREE.Vector3();
      this.combat.scene.add(m);
      return m;
    });
    this._handler = (code, data) => this._receive(code, data);
    this.lobby.handlers.add(this._handler);
  }

  /* ---------- hooks the battle calls from combat / domain callbacks ---------- */
  localHit({ target, amount, attack, tick }) {
    if (target !== this.opponent || this.over) return;
    if (tick) { this.tickAcc += amount; this.tickAtk = attack?.id; return; } // sent in batches
    this.lobby.send(EV.HIT, { a: round(amount), id: attack?.id, n: ++this.hitsSent });
  }

  localBlocked({ target, drain }) {
    if (target === this.opponent) this.lobby.send(EV.BLOCK, { d: drain });
  }

  localCast({ attack, charge, blackFlash }) {
    this.lobby.send(EV.CAST, { id: attack.id, c: round(charge ?? 1), bf: blackFlash ? 1 : 0 });
  }

  localDomain(phase, domain) {
    if (phase === 'expanding') {
      this.lobby.send(EV.DOMAIN, { ph: 'x', x: round(domain.center.x), z: round(domain.center.z), f: round(domain.ceFraction ?? 1) });
    } else if (phase === 'collapsing') {
      this.lobby.send(EV.DOMAIN, { ph: 'c' });
    }
  }

  /* ---------- per frame (after combat, locomotion and domain updates) ---------- */
  update(dt) {
    const { oppBody, oppMesh } = this;

    // 1. Whatever velocity local physics gave the proxy this frame (Red, Blue's pull,
    //    punches) is a push for its owner. The proxy itself only goes where STATE says.
    this.push.add(oppBody.vel);
    oppBody.vel.set(0, 0, 0);
    if (this.haveState) {
      const k = 1 - Math.exp(-14 * dt);
      oppBody.pos.x += (this.netPos.x - oppBody.pos.x) * k;
      oppBody.pos.z += (this.netPos.z - oppBody.pos.z) * k;
      oppBody.pos.y = 0;
      let dy = this.netYaw - oppMesh.rotation.y;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      oppMesh.rotation.y += dy * k;
      for (const h of this.hands) h.position.lerp(h.userData.target, k);
    }

    // 2. Batched slice ticks (10 Hz)
    this.tickTimer -= dt;
    if (this.tickTimer <= 0) {
      this.tickTimer = 0.1;
      if (this.tickAcc > 0) {
        this.lobby.send(EV.HIT, { a: round(this.tickAcc), id: this.tickAtk, n: ++this.hitsSent, t: 1 });
        this.tickAcc = 0;
      }
    }

    // 3. Our snapshot + pushes at SEND_HZ
    this.sendTimer -= dt;
    if (this.sendTimer <= 0) {
      this.sendTimer = 1 / SEND_HZ;
      if (Math.hypot(this.push.x, this.push.z) > 0.05) {
        this.lobby.send(EV.PUSH, { x: round(this.push.x), z: round(this.push.z) });
      }
      this.push.set(0, 0, 0);
      this._sendState();
    }

    // 4. Remote cast effects
    this.fx = this.fx.filter((f) => f.update(dt) || (f.dispose(), false));
  }

  _sendState() {
    const { combat, player } = this;
    const head = combat.camera.getWorldPosition(_v);
    combat.camera.getWorldDirection(_w);
    const msg = {
      p: [round(head.x), round(head.z)],
      yaw: round(Math.atan2(_w.x, _w.z)),
      hp: round(player.hp), ce: round(player.ce),
      ack: this.hitsApplied,
      st: player.status?.stunned ? 1 : 0,
    };
    for (const side of ['left', 'right']) {
      const h = combat.hands[side];
      if (h.valid) msg[side[0]] = vec(combat._handWorld(h, h.joints[9], _w)); // middle knuckle ≈ palm
    }
    this.lobby.send(EV.STATE, msg);
  }

  _receive(code, d) {
    const { player, opponent } = this;
    switch (code) {
      case EV.STATE: {
        this.netPos.set(d.p[0], 0, d.p[1]);
        this.netYaw = d.yaw + Math.PI; // camera looks down -z; the capsule's front is +z
        if (!this.haveState) { this.oppBody.pos.copy(this.netPos); this.haveState = true; }
        this.ackFromRemote = Math.max(this.ackFromRemote, d.ack ?? 0);
        // Our hits are predicted locally; take the owner's HP once it has applied all of them
        opponent.hp = this.ackFromRemote >= this.hitsSent ? d.hp : Math.min(opponent.hp, d.hp);
        opponent.ce = d.ce;
        opponent.status ??= {};
        opponent.status.stunned = !!d.st;
        ['l', 'r'].forEach((k, i) => {
          const m = this.hands[i];
          if (d[k]) { if (!m.visible) m.position.fromArray(d[k]); m.userData.target.fromArray(d[k]); }
          m.visible = !!d[k];
        });
        break;
      }
      case EV.HIT: {
        this.hitsApplied = Math.max(this.hitsApplied, d.n);
        if (this.over || player.hp <= 0) break;
        player.hp = Math.max(0, player.hp - d.a);
        if (!d.t) this.onFlash?.(0x7f1d1d);
        if (player.hp === 0) this._ko(false);
        break;
      }
      case EV.BLOCK:
        player.ce = Math.max(0, player.ce - d.d);
        break;
      case EV.PUSH: {
        const v = this.locomotion?.velocity;
        if (!v) break;
        v.x += d.x; v.z += d.z;
        if (Math.hypot(v.x, v.z) > 25) v.setLength(25);
        break;
      }
      case EV.CAST:
        this._castFx(d);
        break;
      case EV.DOMAIN:
        if (!this.mirrorDomain) break;
        if (d.ph === 'x') this.mirrorDomain.expandAt(d.x, d.z, d.f);
        else if (d.ph === 'c') this.mirrorDomain.collapse();
        break;
      case EV.KO:
        if (!this.over) this._ko(true);
        break;
    }
  }

  _ko(won) {
    this.over = true;
    if (!won) this.lobby.send(EV.KO, {});
    this.onResult?.(won);
  }

  /* ---------- what the remote player's techniques look like from here ---------- */
  _castFx({ id, c, bf }) {
    const cs = this.combat;
    const from = this.oppBody.center(new THREE.Vector3());
    const hand = this.hands[1].visible ? this.hands[1].position.clone() : from.clone().setY(1.3);
    const to = cs.camera.getWorldPosition(new THREE.Vector3()).setY(1.2);
    const atk = this.opponent.def.attacks.find((a) => a.id === id);
    this.onMessage?.(`${this.opponent.def.name.split(' ').pop()}: ${(atk?.name ?? id).toUpperCase()}${bf ? '!' : ''}`);

    if (id === 'purple') {
      this.fx.push(new Bolt(cs, from.clone().setY(1.3), to, 0xa855f7, 0.6, cs.o.purple.radius));
    } else if (id === 'manji') {
      cs._burst(from.clone().setY(0.5), 0xf59e0b, 150, 4, 3);
    } else if (id === 'blue' || id === 'red') {
      const blue = id === 'blue';
      this.fx.push(new Bolt(cs, hand, to, blue ? 0x60a5fa : 0xef4444, blue ? 0.7 : 0.3, 0.15 + 0.2 * c));
    } else if (id === 'dismantle' || id === 'cleave') {
      this.fx.push(new Streak(cs, hand, to, id === 'cleave'));
    } else if (id === 'divergent' || id === 'blackflash') {
      cs._burst(hand, bf ? 0x111111 : 0x60a5fa, 80, 3, 4);
      if (bf) { cs._blackLightning?.(hand); if (hand.distanceTo(to) < 3) this.onFlash?.(0x000000); }
    } else {
      cs._burst(hand, this.opponent.def.color, 60, 2, 4);
    }
  }

  dispose() {
    this.lobby.handlers.delete(this._handler);
    for (const f of this.fx) f.dispose();
    this.fx = [];
    for (const m of this.hands) { this.combat.scene.remove(m); m.geometry.dispose(); }
    this.hands[0].material.dispose();
  }
}

/** A glowing orb that flies from the caster toward the local player, then bursts. */
class Bolt {
  constructor(cs, from, to, color, time, size) {
    Object.assign(this, { cs, from: from.clone(), to: to.clone(), color, time, t: 0 });
    this.core = cs._makeCore(color, size, from);
  }
  update(dt) {
    this.t += dt;
    const k = Math.min(1, this.t / this.time);
    this.core.position.lerpVectors(this.from, this.to, k);
    this.cs.particles.emit(this.core.position, _v.set(0, 0, 0), this.color, 0.25, 0, 0);
    if (k >= 1) { this.cs._burst(this.to, this.color, 90, 4, 3); return false; }
    return true;
  }
  dispose() { this.cs._removeCore(this.core); }
}

/** Dismantle / Cleave: a flat blade of particles sweeping from the caster. */
class Streak {
  constructor(cs, from, to, vertical) {
    Object.assign(this, { cs, from: from.clone(), to: to.clone(), t: 0 });
    this.dir = _v.subVectors(to, from).normalize().clone();
    this.side = vertical ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3().crossVectors(this.dir, new THREE.Vector3(0, 1, 0)).normalize();
    this.time = Math.max(0.15, from.distanceTo(to) / 22);
  }
  update(dt) {
    this.t += dt;
    const k = Math.min(1, this.t / this.time);
    const mid = _w.lerpVectors(this.from, this.to, k);
    for (let i = 0; i < 24; i++) {
      const s = (i / 23 - 0.5) * 1.6;
      this.cs.particles.emit(_q.copy(mid).addScaledVector(this.side, s),
        this.dir.clone().multiplyScalar(4), i % 3 ? 0xffffff : 0xf43f5e, 0.15, 3, 0);
    }
    return k < 1;
  }
  dispose() {}
}
