import Phaser from 'phaser';
import { TILE, type MapDimensions } from '@agent-world/shared';
import type { Store } from '../state/store.js';

const W = 220, H = 120;
// Distinct from the world's floor tile color (0x07080c, the same value as the page background),
// so the minimap panel reads as a panel rather than blending into the map behind it. Reuses the
// existing UI chrome palette (the border/divider color used by #topbar and #panel) rather than
// inventing a new one.
const BG = 0x1d2230;
const COLOR: Record<string, number> = { working: 0x8fe388, waiting: 0xffd166, idle: 0x8f97ab, starting: 0x8ec5ff, finished: 0x6a6a6a, offline: 0x4a4a4a };

// Pure helpers, extracted so they are testable without a Phaser scene.
export function colorForStatus(status: string): number {
  return COLOR[status] ?? 0xffffff;
}

export function fitZoom(map: MapDimensions): number {
  const w = map.width * TILE, h = map.height * TILE;
  return Math.min(W / w, H / h);
}

export class Minimap {
  private cam: Phaser.Cameras.Scene2D.Camera;
  private dots: Phaser.GameObjects.Graphics;
  private off: () => void;
  // A Phaser camera cannot draw its own border, and the camera's background alone is not enough
  // contrast against the world to read as a panel (see task-19-findings.md). A DOM frame drawn
  // over the canvas gives the minimap a visible edge without needing a second in-world graphics
  // object to track the camera's screen-space rectangle. It tracks the camera's bottom-right
  // placement for free: both use a fixed 10px margin from the viewport edge, and `position: fixed`
  // keeps the frame there across resizes with no JS needed.
  private frame: HTMLDivElement;
  private onResize: () => void;

  constructor(private scene: Phaser.Scene, private store: Store) {
    this.cam = scene.cameras.add(0, 0, W, H, false, 'minimap').setBackgroundColor(BG);
    this.dots = scene.add.graphics().setDepth(50);
    scene.cameras.main.ignore(this.dots);
    this.frame = document.createElement('div');
    this.frame.className = 'minimap-frame';
    document.body.appendChild(this.frame);
    this.off = store.on((e) => { if (e.type === 'snapshot' || e.type === 'map') this.resize(store.state.map); });
    this.resize(store.state.map);
    this.onResize = () => this.place();
    scene.scale.on('resize', this.onResize);
    this.place();
  }

  private place() { this.cam.setPosition(this.scene.scale.width - W - 10, this.scene.scale.height - H - 10); }

  resize(map: MapDimensions) {
    const w = map.width * TILE, h = map.height * TILE;
    this.cam.setZoom(fitZoom(map)).centerOn(w / 2, h / 2);
  }

  update(avatar: { x: number; y: number }) {
    const g = this.dots;
    g.clear();
    const z = this.cam.zoom;
    const r = Math.max(2, 3 / z);
    for (const n of this.store.state.notes) { g.fillStyle(0x5a4a2a, 1); g.fillRect(n.position.x - r, n.position.y - r, r * 2, r * 2); }
    for (const a of this.store.state.agents) { g.fillStyle(colorForStatus(a.status), 1); g.fillCircle(a.position.x, a.position.y, r * 1.4); }
    g.fillStyle(0xffffff, 1); g.fillRect(avatar.x - r * 1.5, avatar.y - r * 1.5, r * 3, r * 3);
  }

  // The resize listener closes over this instance, so leaving it attached would keep a destroyed
  // minimap (and its camera) alive and repositioned on every window resize.
  destroy() {
    this.off();
    this.scene.scale.off('resize', this.onResize);
    this.dots.destroy();
    this.scene.cameras.remove(this.cam);
    this.frame.remove();
  }
}
