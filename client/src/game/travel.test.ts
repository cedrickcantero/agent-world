import { describe, it, expect } from 'vitest';
import { findPath } from './pathfinding.js';
import { TRAVEL_MAX_MS, TRAVEL_MAX_NODES, travelPlan } from './travel.js';

const wall = (tiles: [number, number][]) => new Set(tiles.map(([x, y]) => `${x},${y}`));

describe('travelPlan', () => {
  // Arriving ON the agent means standing inside its physics body. Arriving beside it puts you
  // within INTERACT_RADIUS, so E works the moment you land.
  it('stops one tile short of the target', () => {
    const plan = travelPlan({ x: 0, y: 0 }, { x: 5, y: 0 }, new Set())!;
    expect(plan.path.at(-1)).toEqual({ x: 4, y: 0 });
  });

  it('returns an empty path when already beside the target', () => {
    const plan = travelPlan({ x: 0, y: 0 }, { x: 1, y: 0 }, new Set())!;
    expect(plan.path).toEqual([]);
    expect(plan.stepMs).toBe(0);
  });

  it('returns an empty path when already on the target tile', () => {
    const plan = travelPlan({ x: 3, y: 3 }, { x: 3, y: 3 }, new Set())!;
    expect(plan.path).toEqual([]);
  });

  it('routes around a wall', () => {
    const blocked = wall([[2, 0], [2, 1]]);
    const plan = travelPlan({ x: 0, y: 0 }, { x: 4, y: 0 }, blocked)!;
    for (const t of plan.path) expect(blocked.has(`${t.x},${t.y}`)).toBe(false);
  });

  // findPath returns null for a destination that is itself blocked. travelPlan must propagate
  // that rather than dropping the last step of a null path and crashing.
  it('returns null when the destination tile is blocked', () => {
    expect(travelPlan({ x: 0, y: 0 }, { x: 4, y: 0 }, wall([[4, 0]]))).toBeNull();
  });

  // The grid is unbounded, so no finite wall can seal a destination off: the search would just walk
  // around it forever. findPath's node budget is what actually ends an unreachable search, and
  // travelPlan has to pass that null through.
  it('returns null when the search gives up before arriving', () => {
    expect(travelPlan({ x: 0, y: 0 }, { x: 500, y: 500 }, new Set(), 10)).toBeNull();
  });

  // The map is 90 by 123 tiles with fourteen cubicle mazes in it, and findPath's own default budget
  // of 4000 expanded nodes does not cover a trip across it. Exhausting the budget returns null, and
  // travel's null branch is the camera-only pan this whole feature exists to replace, so a long
  // walk silently degraded into the old behaviour. A serpentine corridor over a map-sized grid is
  // the cheapest deterministic stand-in for "a long route through a floor full of walls".
  it('plans a route across a map-sized floor that findPath default budget would abandon', () => {
    const blocked = new Set<string>();
    const W = 90, H = 123;
    for (let x = 0; x < W; x++) { blocked.add(`${x},-1`); blocked.add(`${x},${H}`); }
    for (let y = 0; y < H; y++) { blocked.add(`-1,${y}`); blocked.add(`${W},${y}`); }
    // Every other row is a wall with one gap, alternating sides, so the only route is the full
    // snake from the top left to the bottom right.
    for (let y = 2; y < H - 1; y += 2) {
      const gap = y % 4 === 0 ? W - 1 : 0;
      for (let x = 0; x < W; x++) if (x !== gap) blocked.add(`${x},${y}`);
    }
    const from = { x: 0, y: 0 };
    const to = { x: W - 1, y: H - 2 };
    expect(findPath(from, to, blocked)).toBeNull();
    expect(travelPlan(from, to, blocked)).not.toBeNull();
  });

  // No search can expand a tile twice, so a budget above the map's whole tile count can never be
  // what ends a reachable trip. It is left there only to stop an unreachable destination flood
  // filling the unbounded plane forever.
  it('budgets more nodes than the map has tiles', () => {
    expect(TRAVEL_MAX_NODES).toBeGreaterThan(90 * 123);
  });

  it('caps a long trip so it stays usable', () => {
    const plan = travelPlan({ x: 0, y: 0 }, { x: 89, y: 0 }, new Set())!;
    expect(Math.round(plan.path.length * plan.stepMs)).toBe(TRAVEL_MAX_MS);
  });

  // A trip short enough to be honest stays honest. One tile is TILE / WALK_SPEED, or 200ms.
  it('leaves a short trip at its honest walking duration', () => {
    const plan = travelPlan({ x: 0, y: 0 }, { x: 2, y: 0 }, new Set())!;
    expect(plan.path).toHaveLength(1);
    expect(plan.stepMs).toBeCloseTo(200);
  });

  it('never lets a trip exceed the cap, however far it is', () => {
    for (const distance of [2, 4, 10, 30, 60, 120]) {
      const plan = travelPlan({ x: 0, y: 0 }, { x: distance, y: 0 }, new Set())!;
      expect(plan.path.length * plan.stepMs).toBeLessThanOrEqual(TRAVEL_MAX_MS + 1);
    }
  });
});
