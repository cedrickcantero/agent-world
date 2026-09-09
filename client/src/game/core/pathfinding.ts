/**
 * A star over the four-connected tile grid, Phaser free on purpose so it is unit testable without
 * a scene (see pathfinding.test.ts) and reusable by anything that only has a blocked-tile set --
 * WorldScene's click handler today, potentially a context menu's "walk here" later.
 *
 * `blocked` is exactly the shape blockedTiles() (blocked.ts) returns: `"x,y"` keys. That function
 * stays the single source of truth for WALL geometry; callers that also want the pathfinder to
 * steer around something blockedTiles() does not know about (a static shelf, say) union their own
 * keys into the set they pass in here -- this file has no opinion on what "blocked" means, only on
 * how to route around whatever set it is given.
 */
export interface Tile { x: number; y: number }

const key = (t: Tile): string => `${t.x},${t.y}`;

const heuristic = (a: Tile, b: Tile): number => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

const NEIGHBOUR_DELTAS: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
];

// Reconstructs the path from `cameFrom` (goal back to start), then drops the start tile itself:
// findPath's contract is "tiles from the first step to the destination", not including where the
// walker already stands. cameFrom never has an entry for the start (nothing ever discovers it as
// a neighbour), so the walk back naturally stops there.
function reconstruct(cameFrom: Map<string, Tile>, goal: Tile): Tile[] {
  const path: Tile[] = [];
  let cur: Tile | undefined = goal;
  while (cur) {
    path.unshift(cur);
    cur = cameFrom.get(key(cur));
  }
  path.shift();
  return path;
}

/**
 * Finds a walkable route from `from` to `to` on the four-connected grid, treating every tile in
 * `blocked` as impassable. Returns the tiles from the first step onward (never including `from`
 * itself), or an empty array when `from` and `to` are the same tile. Returns null, never throws,
 * when `to` is itself blocked or when no route exists.
 *
 * Bounded by `maxNodes`: once that many tiles have been expanded without reaching the destination,
 * the search gives up and returns null rather than continuing to grow its open/closed sets without
 * limit. This matters because the caller has no map bounds to hand in -- `blocked` is just a set of
 * forbidden tiles over an otherwise unbounded plane, so an unreachable destination (sealed behind a
 * wall with no doorway, say) would otherwise mean flood filling an ever-expanding frontier forever.
 */
export function findPath(from: Tile, to: Tile, blocked: Set<string>, maxNodes = 4000): Tile[] | null {
  if (blocked.has(key(to))) return null;
  if (from.x === to.x && from.y === to.y) return [];

  const startKey = key(from);
  const cameFrom = new Map<string, Tile>();
  const gScore = new Map<string, number>([[startKey, 0]]);
  const closed = new Set<string>();
  // Open set as a plain array: findPath runs once per click, not per frame, and maxNodes caps it
  // at a few thousand entries, so a linear scan for the lowest f score is simple and fast enough
  // without pulling in a heap implementation for what is, in practice, a bounded one-shot search.
  const open: Array<{ tile: Tile; f: number }> = [{ tile: from, f: heuristic(from, to) }];

  let expanded = 0;
  while (open.length > 0) {
    let bestIndex = 0;
    for (let i = 1; i < open.length; i++) if (open[i].f < open[bestIndex].f) bestIndex = i;
    const current = open.splice(bestIndex, 1)[0].tile;
    const currentKey = key(current);

    if (current.x === to.x && current.y === to.y) return reconstruct(cameFrom, current);
    if (closed.has(currentKey)) continue;
    closed.add(currentKey);

    expanded++;
    if (expanded > maxNodes) return null;

    const g = gScore.get(currentKey)!;
    for (const [dx, dy] of NEIGHBOUR_DELTAS) {
      const neighbour: Tile = { x: current.x + dx, y: current.y + dy };
      const neighbourKey = key(neighbour);
      if (blocked.has(neighbourKey) || closed.has(neighbourKey)) continue;
      const tentativeG = g + 1;
      const known = gScore.get(neighbourKey);
      if (known === undefined || tentativeG < known) {
        gScore.set(neighbourKey, tentativeG);
        cameFrom.set(neighbourKey, current);
        open.push({ tile: neighbour, f: tentativeG + heuristic(neighbour, to) });
      }
    }
  }
  return null;
}
