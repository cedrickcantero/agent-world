import type Phaser from 'phaser';
import { TILE, type Cubicle, type Desk } from '@agent-world/shared';
import type { Store, StoreEvent } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';
import { blockedTiles } from './core/blocked.js';
import { propPoint } from './core/props.js';

// Lighter than the outer wall/divider texture (0x1a1f2e fill, WorldScene.create()'s tile 1) so a
// cubicle reads as a quiet partition around one project's desk, not another stretch of the same
// outer wall. Still fully opaque -- "clearly solid" (constraints.md) -- only the color differs,
// never the alpha, unlike DeskMarker's deliberately dim DESK_ALPHA.
const WALL_FILL = 0x2a3350, WALL_LINE = 0x3c4770;
// Above the bare tilemap floor (depth 0) but below shelves (4) and agents (5), the same band
// DeskLayer's markers (depth 3) sit in: floor furniture and walls, never drawn over a character.
const WALL_DEPTH = 2;

// The room's own floor, one step lighter than the bare tilemap floor (0x07080c, WorldScene's tile
// 0) and far darker than the wall above: the three read as floor < room < wall, in that order.
// A cubicle is 13x16 tiles and the camera is usually zoomed in past the point where a whole one
// fits on screen, so standing inside a room with no wall in frame gave no signal at all that you
// were in someone's office; the tint is what carries that when the walls are off screen.
const ROOM_FILL = 0x131a2e, ROOM_ALPHA = 0.6;
// Below the walls (2) and the desk marker (3), above the tilemap floor (0): the tint is the floor
// of the room, so everything that stands on that floor draws over it.
const ROOM_DEPTH = 1;

// The three activities that get a piece of furniture drawn in the room. 'library' is left out on
// purpose: a library activity walks an agent to a real shelf across the map (see props.ts), not to
// anything this layer owns, so drawing a fourth prop here would just be an unused rectangle nobody
// ever stands at.
const PROP_KINDS = ['terminal', 'files', 'search'] as const;
type PropKind = (typeof PROP_KINDS)[number];

// Roughly three quarters of a tile: big enough to read as an object sitting on the floor, small
// enough to stay clearly smaller than a wall segment (a full TILE square) and the floor tint (the
// whole room), which is what lets a test -- or a person glancing at the screen -- tell a prop
// apart from either without measuring pixels.
const PROP_SIZE = TILE * 0.75;

// Same band as DeskLayer's markers (depth 3): above the wall ring (2) so a prop against the left
// wall is never swallowed by it, below shelves (4) and, critically, below AgentSprite's depth 5 --
// an agent standing at its prop must render on top of the furniture, not under it.
const PROP_DEPTH = 3;

// One colour per kind, chosen only to be visibly different from each other against ROOM_FILL and
// from each other: not meant to resemble the tool they stand for, just to say "different activity"
// at a glance before the sprite is close enough to read.
const PROP_COLORS: Record<PropKind, number> = {
  terminal: 0x4ade80, // green
  files: 0x60a5fa, // blue
  search: 0xfbbf24, // amber
};

// One Graphics object per cubicle, redrawn wholesale on every sync() rather than diffed tile by
// tile: a cubicle is at most 13x16 tiles, and this only ever runs on a snapshot or map event, not
// per frame.
class CubicleWalls {
  private readonly gfx: Phaser.GameObjects.Graphics;
  private readonly floor: Phaser.GameObjects.Graphics;
  private readonly props: Phaser.GameObjects.Graphics;
  constructor(scene: Phaser.Scene) {
    this.floor = scene.add.graphics();
    this.floor.setDepth(ROOM_DEPTH);
    this.gfx = scene.add.graphics();
    this.gfx.setDepth(WALL_DEPTH);
    this.props = scene.add.graphics();
    this.props.setDepth(PROP_DEPTH);
  }

  // `blocked` is the exact set WorldScene.buildMap feeds into the tilemap's own collision layer
  // (both call blockedTiles with the same map and cubicles), so a tile drawn lighter here is
  // always a tile the avatar actually collides with, and the doorway gap drawn here is always the
  // one tile wide enough to walk through.
  draw(cubicle: Cubicle, blocked: ReadonlySet<string>) {
    // The interior only: the wall ring is inset by one tile on every side, so the tint stops where
    // the walls start and never paints over (or lightens) a wall tile.
    this.floor.clear();
    this.floor.fillStyle(ROOM_FILL, ROOM_ALPHA).fillRect(
      (cubicle.x + 1) * TILE, (cubicle.y + 1) * TILE, (cubicle.w - 2) * TILE, (cubicle.h - 2) * TILE,
    );
    this.gfx.clear();
    this.gfx.fillStyle(WALL_FILL, 1).lineStyle(1, WALL_LINE, 1);
    for (let x = cubicle.x; x < cubicle.x + cubicle.w; x++) {
      this.tile(blocked, x, cubicle.y);
      this.tile(blocked, x, cubicle.y + cubicle.h - 1);
    }
    for (let y = cubicle.y; y < cubicle.y + cubicle.h; y++) {
      this.tile(blocked, cubicle.x, y);
      this.tile(blocked, cubicle.x + cubicle.w - 1, y);
    }
    this.drawProps(cubicle);
  }

  private tile(blocked: ReadonlySet<string>, x: number, y: number) {
    if (!blocked.has(`${x},${y}`)) return; // the doorway: blockedTiles left it open
    this.gfx.fillRect(x * TILE, y * TILE, TILE, TILE).strokeRect(x * TILE, y * TILE, TILE, TILE);
  }

  // One rectangle per activity kind, centred on propPoint(cubicle, kind) -- the same function
  // AgentLayer calls to decide where an agent walks. Importing it here rather than re-deriving the
  // offsets is the whole point: if this drawing and the walking ever computed their own numbers,
  // the two would be free to drift apart and an agent would end up standing a tile from the
  // furniture that is supposed to explain what it is doing.
  private drawProps(cubicle: Cubicle) {
    this.props.clear();
    for (const kind of PROP_KINDS) {
      const p = propPoint(cubicle, kind);
      this.props.fillStyle(PROP_COLORS[kind], 1).fillRect(
        p.x - PROP_SIZE / 2, p.y - PROP_SIZE / 2, PROP_SIZE, PROP_SIZE,
      );
    }
  }

  destroy() { this.gfx.destroy(); this.floor.destroy(); this.props.destroy(); }
}

/**
 * Where a cubicle's nameplate hangs: centred on its top wall, which is the one edge of the ring
 * that always faces the corridor above rather than the doorway (the doorway is always on the
 * bottom wall, see server/src/world/layout.ts). Returned as a world point so the caller can hand it
 * straight to Overlay.set, which projects world to screen itself.
 */
export function nameplatePoint(cubicle: Cubicle): { x: number; y: number } {
  return { x: (cubicle.x + cubicle.w / 2) * TILE, y: (cubicle.y + 0.5) * TILE };
}

/**
 * What a cubicle's nameplate reads. The name comes from the desk sharing its projectId, which is
 * the same value on both (see the Cubicle doc in shared/src/types.ts). Falls back to the last
 * segment of the id, so a cubicle whose desk has not arrived in the same snapshot still gets a
 * readable plate instead of an empty one.
 */
export function nameplateText(cubicle: Cubicle, desks: readonly Desk[]): string {
  const desk = desks.find((d) => d.id === cubicle.projectId);
  return desk?.name ?? cubicle.projectId.split('/').filter(Boolean).pop() ?? cubicle.projectId;
}

/**
 * Draws each project's cubicle wall ring as a quiet partition, doorway left open. Purely visual:
 * collision comes from WorldScene's own tilemap, which marks the same tiles blocked via
 * blockedTiles() (blocked.ts) -- reusing the existing tilemap collision rather than standing up a
 * second Arcade physics group for cubicle walls, and guaranteeing the wall this layer draws and
 * the wall the avatar actually collides with can never disagree (see blocked.ts's own doc).
 *
 * Each room also gets a floor tint and a nameplate on its top wall. The desk's own label
 * (DeskLayer) is deliberately kept as well rather than replaced: the two answer different
 * questions at different distances. The desk label is small, dim and capped to the desk spacing,
 * so it is only readable standing next to the desk, and it fades further when a session is sitting
 * there so the character's name wins. The nameplate is for the other case, walking a corridor and
 * needing to know whose office this is without going in.
 */
export class CubicleLayer {
  private readonly walls = new Map<string, CubicleWalls>();
  private off: () => void;

  constructor(private scene: Phaser.Scene, private store: Store, private overlay: Overlay) {
    this.off = store.on((e) => this.onEvent(e));
    this.sync();
  }

  private onEvent(e: StoreEvent) {
    if (e.type === 'snapshot' || e.type === 'map') this.sync();
  }

  private overlayId(projectId: string) { return `cubicle:${projectId}`; }

  private sync() {
    const { cubicles, desks, map } = this.store.state;
    const blocked = blockedTiles(map, cubicles);
    const live = new Set(cubicles.map((c) => c.projectId));
    for (const [id, w] of this.walls) {
      if (live.has(id)) continue;
      w.destroy();
      this.walls.delete(id);
      this.overlay.remove(this.overlayId(id));
    }
    for (const c of cubicles) {
      let w = this.walls.get(c.projectId);
      if (!w) { w = new CubicleWalls(this.scene); this.walls.set(c.projectId, w); }
      w.draw(c, blocked);
      // name and title pass through raw, like every other overlay.set() in this codebase: Overlay
      // writes textContent and the title property, never innerHTML, so pre-escaping would show the
      // entities literally. title carries the full project path, since two projects under
      // different roots can share a directory name.
      const desk = desks.find((d) => d.id === c.projectId);
      this.overlay.set(this.overlayId(c.projectId), {
        ...nameplatePoint(c), name: nameplateText(c, desks), title: desk?.path ?? c.projectId, cls: 'cubicle',
      });
    }
  }

  destroy() {
    this.off();
    // Overlay items too, matching what sync() removes for a cubicle that goes away: leaving them
    // behind strands every nameplate on screen with nothing drawing or moving it.
    for (const [id, w] of this.walls) { w.destroy(); this.overlay.remove(this.overlayId(id)); }
    this.walls.clear();
  }
}
