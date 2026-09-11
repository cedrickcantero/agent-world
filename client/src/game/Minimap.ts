import Phaser from 'phaser';
import { TILE, type MapDimensions, type Position } from '@agent-world/shared';
import type { Store } from '../state/store.js';

const W = 220, H = 120;
// Distinct from the world's floor tile color (0x07080c, the same value as the page background),
// so the minimap panel reads as a panel rather than blending into the map behind it. Reuses the
// existing UI chrome palette (the border/divider color used by #topbar and #panel) rather than
// inventing a new one.
const BG = 0x1d2230;
const COLOR: Record<string, number> = { working: 0x8fe388, waiting: 0xffd166, idle: 0x8f97ab, starting: 0x8ec5ff, finished: 0x6a6a6a, offline: 0x4a4a4a };
// The box showing what the main camera is currently looking at. Bright enough to find at a glance
// against the minimap's own dark panel, but not brighter than the white avatar marker, which stays
// the thing the eye should land on first.
const VIEW_BOX = 0xd7dcea;

/** The minimap camera's own screen rectangle, in game canvas coordinates. */
export interface CamRect { x: number; y: number; width: number; height: number }

// Pure helpers, extracted so they are testable without a Phaser scene.

/**
 * Whether a pointer landed on the minimap panel. WorldScene asks this BEFORE it does anything with
 * a click, because the minimap is a second camera drawn over the world: without the check, a click
 * meant for the minimap also reached the world underneath it and walked the avatar to whatever
 * happened to be behind the panel (measured: a click on the far corner of the minimap walked the
 * avatar 177px).
 */
export function containsPoint(cam: CamRect, screenX: number, screenY: number): boolean {
  return screenX >= cam.x && screenX < cam.x + cam.width && screenY >= cam.y && screenY < cam.y + cam.height;
}

/**
 * The world point under a pointer on the minimap. `worldView` is the world rectangle the minimap
 * camera is showing (the whole map, since fitZoom sizes it to fit), so subtracting the camera's own
 * screen offset and dividing by its zoom turns a click on the panel into the place on the map it
 * points at. Pure and taking a plain object rather than calling Phaser's Camera.getWorldPoint, so
 * the conversion this whole feature rests on is testable without a scene.
 */
export function worldPointIn(
  cam: CamRect & { zoom: number; worldView: { x: number; y: number } },
  screenX: number,
  screenY: number,
): { x: number; y: number } {
  return {
    x: cam.worldView.x + (screenX - cam.x) / cam.zoom,
    y: cam.worldView.y + (screenY - cam.y) / cam.zoom,
  };
}

export function colorForStatus(status: string): number {
  return COLOR[status] ?? 0xffffff;
}

// Reuses the same 0xffd166 the 'waiting' status already draws with (it happens to sit in the same
// warm-yellow range that reads as "look here"), but it is its own constant rather than an alias for
// COLOR.waiting: the two mean different things (one agent status, one "you have an unread event")
// and must not accidentally drift together if either palette changes later.
export const ATTENTION_DOT = 0xffd166;

/**
 * The colour for one agent's minimap dot. An unread event always wins over the status colour: the
 * dot's colour is already how a status reads at a glance (working/waiting/idle/...), so layering a
 * second meaning onto the same colour would make "needs you" and "is waiting" indistinguishable at
 * dot size. Overriding, rather than blending, keeps the one colour that means "this one wants
 * something" unambiguous no matter what status the agent happens to be in.
 */
export function dotColorFor(status: string, needsYou: boolean): number {
  return needsYou ? ATTENTION_DOT : colorForStatus(status);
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

  /**
   * `agentPointAt` reports where an agent's SPRITE currently is, which is not the same thing as
   * where the layout seated it. Injected as a function rather than by handing the minimap the
   * agent layer, so this class keeps knowing nothing about Phaser sprites and stays constructible
   * from a test with no layer at all; it defaults to knowing nothing, in which case every dot
   * falls back to the seat exactly as it used to.
   *
   * Without it the minimap drew every agent in its chair. That was right while sprites never
   * moved. It is wrong now for the one destination the whole feature says is worth crossing the
   * map for: a `library` walk puts a session at the shelf of the note it is reading, on the far
   * side of the divider, and the dot stayed in the cubicle -- so the headline case was invisible
   * on the one view of the world where position, rather than a speech bubble, is all you have.
   */
  constructor(
    private scene: Phaser.Scene,
    private store: Store,
    private agentPointAt: (id: string) => Position | undefined = () => undefined,
  ) {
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

  /** True when a pointer at these game-canvas coordinates is over the minimap panel. */
  contains(screenX: number, screenY: number): boolean { return containsPoint(this.cam, screenX, screenY); }

  /** The world point a pointer on the minimap panel is pointing at. */
  worldPointAt(screenX: number, screenY: number): { x: number; y: number } { return worldPointIn(this.cam, screenX, screenY); }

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
    // The sprite's own point where there is one, the seat otherwise: an agent walking out of the
    // world has already been dropped from the sprite map while its leaving tween finishes, and a
    // brand new agent is drawn from the snapshot before the layer has built anything for it.
    //
    // Reads through the same accessor AgentLayer.sync() does (ghosts while replay is open, live
    // agents otherwise -- see Store.agentsForRender), rather than state.agents directly: the two
    // layers drawing from different lists is exactly how the minimap could show today's dots under
    // a world full of yesterday's ghosts.
    for (const a of this.store.agentsForRender()) {
      const p = this.agentPointAt(a.id) ?? a.position;
      // Suppressed during replay for the same reason AgentLayer suppresses the needs-you badge:
      // a ghost's id is a live session id, so an attention coloured dot here would be reporting a
      // prompt outstanding TODAY on top of a day you are only watching.
      const needsYou = !this.store.replay && this.store.events.unreadFor(a.id);
      g.fillStyle(dotColorFor(a.status, needsYou), 1);
      g.fillCircle(p.x, p.y, r * 1.4);
    }
    g.fillStyle(0xffffff, 1); g.fillRect(avatar.x - r * 1.5, avatar.y - r * 1.5, r * 3, r * 3);
    // What the main camera is looking at. Drawn last so it sits over the dots, and drawn always,
    // not only while the camera is detached: the box is how you tell the two apart at a glance,
    // since a following camera keeps it centred on the white avatar marker and a detached one does
    // not. Line width is divided by the minimap's own zoom, which is tiny (the whole map is
    // squeezed into 220x120), so a plain 1px line would render thinner than a pixel and vanish.
    const view = this.scene.cameras.main.worldView;
    g.lineStyle(Math.max(1, 2 / z), VIEW_BOX, 0.85).strokeRect(view.x, view.y, view.width, view.height);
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
