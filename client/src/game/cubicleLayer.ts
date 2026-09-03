import type Phaser from 'phaser';
import { TILE, type Cubicle } from '@agent-world/shared';
import type { Store, StoreEvent } from '../state/store.js';
import { blockedTiles } from './blocked.js';

// Lighter than the outer wall/divider texture (0x1a1f2e fill, WorldScene.create()'s tile 1) so a
// cubicle reads as a quiet partition around one project's desk, not another stretch of the same
// outer wall. Still fully opaque -- "clearly solid" (constraints.md) -- only the color differs,
// never the alpha, unlike DeskMarker's deliberately dim DESK_ALPHA.
const WALL_FILL = 0x2a3350, WALL_LINE = 0x3c4770;
// Above the bare tilemap floor (depth 0) but below shelves (4) and agents (5), the same band
// DeskLayer's markers (depth 3) sit in: floor furniture and walls, never drawn over a character.
const WALL_DEPTH = 2;

// One Graphics object per cubicle, redrawn wholesale on every sync() rather than diffed tile by
// tile: a cubicle is at most 13x16 tiles, and this only ever runs on a snapshot or map event, not
// per frame.
class CubicleWalls {
  private readonly gfx: Phaser.GameObjects.Graphics;
  constructor(scene: Phaser.Scene) {
    this.gfx = scene.add.graphics();
    this.gfx.setDepth(WALL_DEPTH);
  }

  // `blocked` is the exact set WorldScene.buildMap feeds into the tilemap's own collision layer
  // (both call blockedTiles with the same map and cubicles), so a tile drawn lighter here is
  // always a tile the avatar actually collides with, and the doorway gap drawn here is always the
  // one tile wide enough to walk through.
  draw(cubicle: Cubicle, blocked: ReadonlySet<string>) {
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
  }

  private tile(blocked: ReadonlySet<string>, x: number, y: number) {
    if (!blocked.has(`${x},${y}`)) return; // the doorway: blockedTiles left it open
    this.gfx.fillRect(x * TILE, y * TILE, TILE, TILE).strokeRect(x * TILE, y * TILE, TILE, TILE);
  }

  destroy() { this.gfx.destroy(); }
}

/**
 * Draws each project's cubicle wall ring as a quiet partition, doorway left open. Purely visual:
 * collision comes from WorldScene's own tilemap, which marks the same tiles blocked via
 * blockedTiles() (blocked.ts) -- reusing the existing tilemap collision rather than standing up a
 * second Arcade physics group for cubicle walls, and guaranteeing the wall this layer draws and
 * the wall the avatar actually collides with can never disagree (see blocked.ts's own doc).
 *
 * The project's desk already carries its own name label (DeskLayer); a cubicle never adds a
 * second one.
 */
export class CubicleLayer {
  private readonly walls = new Map<string, CubicleWalls>();
  private off: () => void;

  constructor(private scene: Phaser.Scene, private store: Store) {
    this.off = store.on((e) => this.onEvent(e));
    this.sync();
  }

  private onEvent(e: StoreEvent) {
    if (e.type === 'snapshot' || e.type === 'map') this.sync();
  }

  private sync() {
    const { cubicles, map } = this.store.state;
    const blocked = blockedTiles(map, cubicles);
    const live = new Set(cubicles.map((c) => c.projectId));
    for (const [id, w] of this.walls) {
      if (live.has(id)) continue;
      w.destroy();
      this.walls.delete(id);
    }
    for (const c of cubicles) {
      let w = this.walls.get(c.projectId);
      if (!w) { w = new CubicleWalls(this.scene); this.walls.set(c.projectId, w); }
      w.draw(c, blocked);
    }
  }

  destroy() {
    this.off();
    for (const [, w] of this.walls) w.destroy();
    this.walls.clear();
  }
}
