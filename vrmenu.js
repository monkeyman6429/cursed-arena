/* =====================================================================
   In-VR UI: flat panels drawn on a 2D canvas, shown as textured planes,
   and laser pointers from the XR controllers / tracked hands.
   HTML menus are invisible inside an immersive session, so everything the
   player needs in VR is drawn here. Trigger or pinch ('select') clicks.
   ===================================================================== */
import * as THREE from 'three';

export class CanvasPanel {
  /** @param {{width:number, height:number, meters:number, interval?:number}} o  canvas px, panel width in metres, redraw period (s) */
  constructor({ width, height, meters, interval = 0.25 }) {
    this.W = width; this.H = height; this.interval = interval;
    this.canvas = document.createElement('canvas');
    this.canvas.width = width; this.canvas.height = height;
    this.g = this.canvas.getContext('2d');
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(meters, (meters * height) / width),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, fog: false, toneMapped: false })
    );
    this.mesh.renderOrder = 10;
    this.mesh.visible = false;
    this.buttons = [];          // rebuilt on every redraw: {id, x, y, w, h, enabled}
    this.hovered = new Set();   // button ids under any pointer
    this.render = null;         // (panel) => void: draws and declares buttons
    this.onClick = null;        // (id) => void
    this._last = -Infinity;
    this.dirty = true;
  }

  update(now) {
    if (!this.mesh.visible || !this.render) return;
    if (!this.dirty && now - this._last < this.interval) return;
    this._last = now; this.dirty = false;
    this.buttons = [];
    this.g.clearRect(0, 0, this.W, this.H);
    this.render(this);
    this.texture.needsUpdate = true;
  }

  buttonAt(x, y) {
    for (let i = this.buttons.length - 1; i >= 0; i--) {
      const b = this.buttons[i];
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b;
    }
    return null;
  }

  click(id) {
    const b = this.buttons.find((x) => x.id === id);
    if (b?.enabled) { this.onClick?.(id); this.dirty = true; }
  }

  /* ---------- drawing helpers ---------- */
  rect(x, y, w, h, r, fill, stroke, lw = 3) {
    const g = this.g;
    g.beginPath(); g.roundRect(x, y, w, h, r);
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw; g.stroke(); }
  }

  text(str, x, y, size, color = '#e2e8f0', align = 'left', weight = 600, maxW) {
    const g = this.g;
    g.font = `${weight} ${size}px system-ui, sans-serif`;
    g.fillStyle = color; g.textAlign = align; g.textBaseline = 'alphabetic';
    let s = String(str);
    if (maxW) while (s.length > 1 && g.measureText(s).width > maxW) s = s.slice(0, -2) + '…';
    g.fillText(s, x, y);
  }

  background(fill = 'rgba(11,11,20,0.92)', stroke = '#6d28d9') {
    this.rect(4, 4, this.W - 8, this.H - 8, 28, fill, stroke, 4);
  }

  /** A clickable box. `draw` is a label string or (panel, box, state) => void for custom content. */
  button(id, x, y, w, h, draw, { enabled = true, selected = false, accent = '#7c3aed', size = 36 } = {}) {
    this.buttons.push({ id, x, y, w, h, enabled });
    const hov = enabled && this.hovered.has(id);
    const fill = !enabled ? 'rgba(51,65,85,0.45)' : selected ? 'rgba(76,29,149,0.85)' : hov ? 'rgba(71,85,105,0.95)' : 'rgba(30,41,59,0.95)';
    this.rect(x, y, w, h, 18, fill, selected || hov ? accent : '#475569', selected ? 6 : 3);
    if (typeof draw === 'function') draw(this, { x, y, w, h }, { hov, enabled, selected });
    else this.text(draw, x + w / 2, y + h / 2 + size * 0.36, size, enabled ? '#f8fafc' : '#64748b', 'center', 700, w - 20);
  }
}

/** Laser pointers from both XR input sources; 'select' (trigger or pinch) clicks the button under the ray. */
export class XRPointers {
  constructor(renderer, panels) {
    this.renderer = renderer;
    this.panels = panels;
    this.raycaster = new THREE.Raycaster();
    this.pointers = [];
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
    for (let i = 0; i < 2; i++) {
      const ctrl = renderer.xr.getController(i);
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0xc4b5fd, transparent: true, opacity: 0.7 }));
      line.visible = false;
      ctrl.add(line);
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.008, 12, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      dot.visible = false;
      ctrl.add(dot);
      const p = { ctrl, line, dot, hit: null };
      ctrl.addEventListener('select', () => { if (p.hit?.id) p.hit.panel.click(p.hit.id); });
      this.pointers.push(p);
    }
  }

  /** @param {boolean} alwaysShow draw the rays even when they miss every panel (menus) */
  update(alwaysShow) {
    const live = this.panels.filter((p) => p.mesh.visible);
    const hovered = new Map(live.map((p) => [p, new Set()]));
    for (const p of this.pointers) {
      p.hit = null;
      if (!this.renderer.xr.isPresenting || !live.length) { p.line.visible = p.dot.visible = false; continue; }
      this.raycaster.setFromXRController(p.ctrl);
      const hit = this.raycaster.intersectObjects(live.map((x) => x.mesh), false)[0];
      if (hit) {
        const panel = live.find((x) => x.mesh === hit.object);
        const b = panel.buttonAt(hit.uv.x * panel.W, (1 - hit.uv.y) * panel.H);
        p.hit = { panel, id: b?.enabled ? b.id : null };
        if (p.hit.id) hovered.get(panel).add(b.id);
      }
      const len = hit ? hit.distance : 3;
      p.line.scale.z = len;
      p.line.visible = alwaysShow || !!hit;
      p.dot.visible = !!hit;
      p.dot.position.set(0, 0, -len);
    }
    for (const [panel, set] of hovered) {
      const before = [...panel.hovered].sort().join();
      if (before !== [...set].sort().join()) { panel.hovered = set; panel.dirty = true; }
    }
  }
}
