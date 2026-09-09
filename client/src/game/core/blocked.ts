import type { Cubicle, MapDimensions } from '@agent-world/shared';

/**
 * The single source of truth for what a walker cannot cross: the map border, the library divider
 * except its doorway, and every cubicle wall tile except its own doorway. Phaser free on purpose,
 * so both the renderer (WorldScene.buildMap, CubicleLayer) and task 3's pathfinder can read it
 * without ever disagreeing about where a wall is.
 *
 * The divider's doorway (doorTop = floor(height / 2) - 1, three rows tall, centered on the map's
 * own height) is carried over unchanged from WorldScene's own original inline computation:
 * MapDimensions carries no doorway field of its own, so this reproduces the exact formula that is
 * actually drawn rather than inventing a second one that could drift out of agreement with it.
 *
 * Keys are `"x,y"` tile coordinates, not packed numbers, so a caller can check membership with a
 * plain template string and never has to know the packing scheme.
 */
export function blockedTiles(map: MapDimensions, cubicles: readonly Cubicle[]): Set<string> {
  const blocked = new Set<string>();
  const add = (x: number, y: number) => blocked.add(`${x},${y}`);

  const doorTop = Math.floor(map.height / 2) - 1;
  for (let y = 0; y < map.height; y++) {
    for (let x = 0; x < map.width; x++) {
      const border = x === 0 || y === 0 || x === map.width - 1 || y === map.height - 1;
      const divider = x === map.dividerX && !(y >= doorTop && y < doorTop + 3);
      if (border || divider) add(x, y);
    }
  }

  for (const c of cubicles) {
    const isDoor = (x: number, y: number) => x === c.doorX && y === c.doorY;
    for (let x = c.x; x < c.x + c.w; x++) {
      if (!isDoor(x, c.y)) add(x, c.y);
      if (!isDoor(x, c.y + c.h - 1)) add(x, c.y + c.h - 1);
    }
    for (let y = c.y; y < c.y + c.h; y++) {
      if (!isDoor(c.x, y)) add(c.x, y);
      if (!isDoor(c.x + c.w - 1, y)) add(c.x + c.w - 1, y);
    }
  }
  return blocked;
}
