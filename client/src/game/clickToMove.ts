import Phaser from 'phaser';
import { TILE, type Cubicle, type MapDimensions } from '@agent-world/shared';
import { blockedTiles } from './blocked.js';
import type { Tile } from './pathfinding.js';
import type { Avatar } from './Avatar.js';
import { isTextEntryFocused } from '../ui/textEntry.js';
import { WALK_SPEED } from './config.js';

/** World pixel point to the tile it sits in. Positions from the server are tile centres (see
 * shared/src/geometry.ts and server/src/layout.ts's `center()`), so this is exact, not a rounding
 * guess. */
export function tileForWorldPoint(x: number, y: number): Tile {
  return { x: Math.floor(x / TILE), y: Math.floor(y / TILE) };
}

/**
 * The blocked set findPath should route around for a click-to-move walk: blockedTiles() (walls,
 * the map border, the divider) unioned with the tile under every library shelf.
 *
 * Why shelves and not agents: WorldScene registers two colliders blockedTiles() knows nothing
 * about (see WorldScene.create()) -- the library shelf group and the other live sessions' agent
 * group. A path that lands the avatar on a shelf's tile is a *permanent, repeatable* bug, because
 * a shelf never moves: every single time the walk reached that tile it would fight the same static
 * physics body. Folding shelves into the blocked set here is the coherent fix, and it costs
 * nothing extra: shelf positions are already in store.state.notes.
 *
 * Agents are deliberately left out. They move, so a snapshot taken at click time would already be
 * stale by the time the avatar arrives, and treating a passing session's sprite as a wall could
 * make a whole cubicle doorway briefly unreachable for a reason the user has no way to see. More
 * importantly, WalkDriver below moves the avatar with a fixed-duration tween per tile (the same
 * technique WorldScene.walkToNote already used before this task), not by waiting for arrival the
 * way Avatar's own velocity-driven movement does -- so even a real collision with a moving agent
 * can only ever produce a momentary visual separation bump for that one step, never the indefinite
 * stall a velocity-based walk could suffer. That risk is exactly what makes shelves worth a
 * permanent fix and agents worth accepting as-is.
 */
export function pathfindingBlockedTiles(
  map: MapDimensions,
  cubicles: readonly Cubicle[],
  notes: readonly { position: { x: number; y: number } }[],
): Set<string> {
  const blocked = blockedTiles(map, cubicles);
  for (const n of notes) {
    const t = tileForWorldPoint(n.position.x, n.position.y);
    blocked.add(`${t.x},${t.y}`);
  }
  return blocked;
}

/**
 * Drives the avatar along a path one tile at a time, each step a fixed-duration tween (matching
 * WorldScene.walkToNote's existing technique) rather than physics velocity: a tween always
 * completes on schedule regardless of what it visually overlaps in transit, which is what keeps a
 * stray collision (see pathfindingBlockedTiles's doc above) from ever turning into a hang.
 *
 * Phaser aware by design (unlike pathfinding.ts): it reads and writes the avatar's sprite and
 * schedules tweens on its scene, none of which can be exercised without a Phaser scene, so this
 * class is wired up and exercised through WorldScene rather than unit tested in isolation.
 */
export class WalkDriver {
  private tween?: Phaser.Tweens.Tween;
  private path: Tile[] = [];
  private step = 0;

  constructor(private avatar: Avatar) {}

  get walking(): boolean {
    return this.step < this.path.length;
  }

  walk(path: Tile[]): void {
    this.cancel();
    if (path.length === 0) return;
    this.path = path;
    this.step = 0;
    this.advance();
  }

  cancel(): void {
    this.tween?.stop();
    this.tween = undefined;
    this.path = [];
    this.step = 0;
  }

  /** Called every frame from WorldScene.update() so a walk in progress stops the instant a text
   * field gains focus, the same frame-granularity guarantee Avatar.update() gives the keyboard --
   * see textEntry.ts's own comment for why every place that reads game input asks this first. */
  update(): void {
    if (this.walking && isTextEntryFocused()) this.cancel();
  }

  private advance(): void {
    if (this.step >= this.path.length) { this.path = []; return; }
    const tile = this.path[this.step];
    const target = { x: tile.x * TILE + TILE / 2, y: tile.y * TILE + TILE / 2 };
    const sprite = this.avatar.sprite;
    const dx = target.x - sprite.x;
    const dy = target.y - sprite.y;
    const distance = Math.hypot(dx, dy);
    // WALK_SPEED (config.ts, shared with Avatar's own velocity-driven movement) is world px/sec;
    // a per-tile tween at the same speed keeps a click-to-move walk reading at the same pace as
    // holding a direction key, not visibly faster or slower.
    const duration = Math.max(1, (distance / WALK_SPEED) * 1000);
    this.tween = sprite.scene.tweens.add({
      targets: sprite,
      x: target.x,
      y: target.y,
      duration,
      onComplete: () => { this.step++; this.advance(); },
    });
  }
}
