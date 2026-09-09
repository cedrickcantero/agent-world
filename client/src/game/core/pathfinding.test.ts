import { describe, it, expect } from 'vitest';
import type { Cubicle, MapDimensions } from '@agent-world/shared';
import { blockedTiles } from './blocked.js';
import { findPath } from './pathfinding.js';

const key = (x: number, y: number) => `${x},${y}`;

describe('findPath', () => {
  it('finds a straight unobstructed path', () => {
    const path = findPath({ x: 0, y: 0 }, { x: 3, y: 0 }, new Set());
    expect(path).toEqual([{ x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }]);
  });

  it('routes around a wall with a single gap', () => {
    // A horizontal wall at y=1 spanning x=0..4, with the only gap at x=2.
    const blocked = new Set<string>();
    for (let x = 0; x <= 4; x++) if (x !== 2) blocked.add(key(x, 1));
    const path = findPath({ x: 0, y: 0 }, { x: 4, y: 2 }, blocked)!;
    expect(path).not.toBeNull();
    // Must pass through the gap tile to cross the wall.
    expect(path.some((t) => t.x === 2 && t.y === 1)).toBe(true);
  });

  it('walks through a cubicle doorway into its interior', () => {
    const map: MapDimensions = { width: 60, height: 40, dividerX: 40 };
    const cubicle: Cubicle = { projectId: 'p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19 };
    const blocked = blockedTiles(map, [cubicle]);
    // Just outside the doorway, one tile below it (doorY is the bottom wall row itself).
    const from = { x: cubicle.doorX, y: cubicle.doorY + 1 };
    // Deep in the interior.
    const to = { x: cubicle.x + 6, y: cubicle.y + 8 };
    const path = findPath(from, to, blocked);
    expect(path).not.toBeNull();
    expect(path!.some((t) => t.x === cubicle.doorX && t.y === cubicle.doorY)).toBe(true);
    expect(path![path!.length - 1]).toEqual(to);
  });

  it('returns null when the destination is enclosed with no doorway', () => {
    // A sealed 5x5 box: every border tile blocked, no gap anywhere.
    const blocked = new Set<string>();
    for (let x = 10; x <= 14; x++) { blocked.add(key(x, 10)); blocked.add(key(x, 14)); }
    for (let y = 10; y <= 14; y++) { blocked.add(key(10, y)); blocked.add(key(14, y)); }
    const path = findPath({ x: 0, y: 0 }, { x: 12, y: 12 }, blocked, 500);
    expect(path).toBeNull();
  });

  it('returns null when the destination tile is itself blocked', () => {
    const blocked = new Set<string>([key(2, 0)]);
    const path = findPath({ x: 0, y: 0 }, { x: 2, y: 0 }, blocked);
    expect(path).toBeNull();
  });

  it('never returns a path that steps on a blocked tile', () => {
    const blocked = new Set<string>();
    for (let x = 0; x <= 6; x++) if (x !== 3) blocked.add(key(x, 1));
    const path = findPath({ x: 0, y: 0 }, { x: 6, y: 2 }, blocked)!;
    expect(path).not.toBeNull();
    for (const t of path) expect(blocked.has(key(t.x, t.y))).toBe(false);
  });

  it('starts with a neighbour of the origin and ends at the destination', () => {
    const blocked = new Set<string>();
    for (let x = 0; x <= 6; x++) if (x !== 3) blocked.add(key(x, 1));
    const from = { x: 0, y: 0 };
    const to = { x: 6, y: 2 };
    const path = findPath(from, to, blocked)!;
    expect(path).not.toBeNull();
    const first = path[0];
    const manhattanToStart = Math.abs(first.x - from.x) + Math.abs(first.y - from.y);
    expect(manhattanToStart).toBe(1);
    expect(path[path.length - 1]).toEqual(to);
  });

  it('is bounded by maxNodes and gives up rather than exhausting memory', () => {
    // Nothing blocking a direct route, but the node budget is far too small to ever reach a
    // destination this far away: the bound must win, not the (technically reachable) path.
    const path = findPath({ x: 0, y: 0 }, { x: 500, y: 500 }, new Set(), 10);
    expect(path).toBeNull();
  });

  it('returns an empty path when already standing on the destination', () => {
    const path = findPath({ x: 5, y: 5 }, { x: 5, y: 5 }, new Set());
    expect(path).toEqual([]);
  });
});
