import { describe, it, expect } from 'vitest';
import { TRAVEL_MAX_MS, travelPlan } from './travel.js';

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
