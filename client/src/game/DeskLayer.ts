import type Phaser from 'phaser';
import { SLOT_SPACING, samePath, type Agent, type Desk } from '@agent-world/shared';
import type { Store, StoreEvent } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';

// Small and dim on purpose: a desk has to read as quieter than a character (see the module doc
// below) so a floor of mostly idle desks does not look busy. Well under a character's 16x24
// frame or a shelf's 32x32 tile.
const DESK_W = 18, DESK_H = 12;
// On-screen spacing between two desks at zoom 1 is SLOT_SPACING (@agent-world/shared): the slot
// width the server actually lays desks out on, imported rather than restated, so the width cap
// can never be sized to a spacing the desks do not have. Passed as OverlayItem.spacingPx below so
// a desk label gets the same zoom-aware width cap shelf names use (see scaledNameWidth() in
// overlay.ts) -- sized to this spacing rather than one tile, since desks sit two tiles apart, not
// one. A fixed cap here has the identical failure mode a fixed shelf-name cap had: measured live
// with the user's real 14 project directories at zoom 0.85 (54px on-screen desk spacing), the
// general 90px .ov .name cap left 8 of 14 labels colliding.
const DESK_FILL = 0x1c202c, DESK_LINE = 0x2a3040;
const DESK_ALPHA = 0.55;
// Below shelves (depth 4) and agents (depth 5): a desk is floor furniture, not something that
// should ever visually compete with the character standing at it.
const DESK_DEPTH = 3;

// Pure decision behind DeskLayer's occupied/idle read, extracted so it is testable without
// Phaser. A desk reads as occupied when a live *session* agent's cwd equals its project path --
// the same match server/src/world/layout.ts uses to seat that session at the desk instead of a group
// slot, so the client's read of "occupied" always agrees with where the layout actually put the
// character. A subagent's cwd is deliberately not checked: only a session gets seated at a desk.
export function isDeskOccupied(desk: Pick<Desk, 'path'>, agents: readonly Pick<Agent, 'kind' | 'cwd'>[]): boolean {
  // samePath, not ===: the server matches a session to a desk on the same terms (a trailing
  // separator ignored, and case folded where the filesystem folds it), so an exact string compare
  // here would show a desk idle while a character is standing at it. Symlinks are already
  // resolved on both sides before either path gets this far.
  return agents.some((a) => a.kind === 'session' && samePath(a.cwd, desk.path));
}

// Plain graphics, not a sprite off shelves.png or sprites.png: reusing either asset here would
// have to be tinted and re-scaled to read as clearly quieter than the shelf/character art it
// shares a texture with, which ends up doing more work than drawing the (smaller, dimmer)
// rectangle directly. No new asset is added either way.
class DeskMarker {
  private readonly gfx: Phaser.GameObjects.Graphics;
  constructor(scene: Phaser.Scene, desk: Desk) {
    this.gfx = scene.add.graphics({ x: desk.position.x, y: desk.position.y });
    this.gfx.fillStyle(DESK_FILL, 1).fillRect(-DESK_W / 2, -DESK_H / 2, DESK_W, DESK_H);
    this.gfx.lineStyle(1, DESK_LINE, 1).strokeRect(-DESK_W / 2, -DESK_H / 2, DESK_W, DESK_H);
    this.gfx.setDepth(DESK_DEPTH);
    this.gfx.setAlpha(DESK_ALPHA);
  }
  // Desk positions are a pure function of the sorted project list, so adding a project that sorts
  // early shifts every desk after it. The client reconnects on its own and the README documents
  // restarting the server to pick up a new project directory, so that really happens: without
  // this the label slid to the new position (sync() re-set it every time) and the marker stayed
  // behind. Same shape as ShelfSprite.apply, which LibraryLayer.sync already calls.
  apply(desk: Desk) { this.gfx.setPosition(desk.position.x, desk.position.y); }
  destroy() { this.gfx.destroy(); }
}

/**
 * Desks are presentation only: scenery marking where a project lives on the floor. This layer
 * never feeds `nearest()` into WorldScene's interaction search and exposes no such method itself,
 * so a desk is never highlighted, E never opens anything for one, and it is never a panel target.
 * It only draws from `store.state.desks` and dims a desk's own label when a live session is
 * sitting there, so the character's name (drawn by AgentLayer) is what gets read, not the desk's.
 */
export class DeskLayer {
  private readonly markers = new Map<string, DeskMarker>();
  private off: () => void;

  constructor(private scene: Phaser.Scene, private store: Store, private overlay: Overlay) {
    this.off = store.on((e) => this.onEvent(e));
    this.sync();
  }

  private onEvent(e: StoreEvent) {
    // 'replay' belongs here for the same reason the agent events do: whether a desk reads as
    // occupied is a fact about the agent list, and replay swaps which list that is. Without it the
    // nameplates keep lighting up for the sessions running RIGHT NOW while you watch a past day,
    // and the desks that day's agents are actually sitting at read as empty.
    if (e.type === 'snapshot' || e.type === 'map' || e.type === 'agent:upsert' || e.type === 'agent:remove' || e.type === 'replay') this.sync();
  }

  private sync() {
    const desks = this.store.state.desks;
    const live = new Set(desks.map((d) => d.id));
    for (const [id, m] of this.markers) {
      if (live.has(id)) continue;
      m.destroy();
      this.markers.delete(id);
      this.overlay.remove(`desk:${id}`);
    }
    for (const d of desks) {
      const existing = this.markers.get(d.id);
      if (existing) existing.apply(d); else this.markers.set(d.id, new DeskMarker(this.scene, d));
      // agentsForRender, not state.agents: the desks have to agree with the sprites the world is
      // actually drawing. See onEvent above.
      const occupied = isDeskOccupied(d, this.store.agentsForRender());
      // name and title pass through raw, matching every other overlay.set() call in this codebase
      // (LibraryLayer.ts, AgentLayer.ts): Overlay's sinks are textContent/the title property,
      // both plain text, never innerHTML, so pre-escaping here would show literal `&#39;` etc.
      // instead of the real character. title carries the project's full path, since two projects
      // under different roots can share a directory name and the label is short by design.
      this.overlay.set(`desk:${d.id}`, { x: d.position.x, y: d.position.y, name: d.name, title: d.path, dy: DESK_H / 2 + 2, cls: `desk ${occupied ? 'occupied' : ''}`, spacingPx: SLOT_SPACING });
    }
  }

  destroy() {
    this.off();
    // Overlay items too, matching what sync() removes for a desk that goes away: leaving them
    // behind would strand every desk label on screen with nothing drawing or moving it.
    for (const [id, m] of this.markers) { m.destroy(); this.overlay.remove(`desk:${id}`); }
    this.markers.clear();
  }
}
