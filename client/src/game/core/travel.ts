import { TILE } from '@agent-world/shared';
import { WALK_SPEED } from '../config.js';
import { findPath, type Tile } from './pathfinding.js';

/**
 * The ceiling on how long a trip takes, whatever its length.
 *
 * The map is 90 by 123 tiles, about 2880 by 3936 world pixels, and crossing it at WALK_SPEED takes
 * over thirty seconds. That is why reaching an agent used to move the camera and leave the avatar
 * behind. Capping the total is what makes moving the avatar viable at all.
 *
 * There is deliberately no floor. One tile of honest walking is TILE / WALK_SPEED, or 200ms, so any
 * non-empty path already takes at least that long and a floor could never bind. A constant that can
 * never trigger is a constant that will one day be wrong for a reason nobody remembers.
 */
export const TRAVEL_MAX_MS = 900;

/**
 * How many tiles the search may expand before it gives up on a travel route.
 *
 * findPath's own default is 4000, which is a fine budget for a click on a tile you can see. It is
 * not one for travel: this map is 90 by 123 tiles, 11,070 of them, and the fourteen cubicle mazes
 * mean a cross-floor trip expands far more nodes than its path is long. Exhausting the budget
 * returns null, and travel's null branch is the camera-only pan this whole feature exists to
 * replace, so an honest long walk would silently degrade into the old behaviour with nothing on
 * screen to explain why.
 *
 * 12000 is deliberately above the map's entire tile count: the search cannot expand a tile twice
 * (it closes them), so no route on any map this size can hit this ceiling, and the budget goes back
 * to being purely what stops an unreachable destination flood filling the unbounded plane forever.
 */
export const TRAVEL_MAX_NODES = 12000;

export interface TravelPlan {
  /** Tiles from the first step to one short of the destination. Empty when already there. */
  path: Tile[];
  /** How long each step of that path should take. Zero for an empty path. */
  stepMs: number;
}

/**
 * How to get from `from` to beside `to`, and how fast to walk it.
 *
 * Stops one tile short deliberately: the destination tile holds the agent's own sprite, which the
 * avatar collides with, and standing beside it is what puts you inside INTERACT_RADIUS so E works
 * on arrival.
 *
 * Phaser free, like pathfinding.ts, so the budget arithmetic that this whole feature's feel depends
 * on can be tested without a scene. Returns null, never throws, when there is no route: the caller
 * falls back to panning the camera so the feature degrades instead of silently doing nothing.
 */
export function travelPlan(from: Tile, to: Tile, blocked: Set<string>, maxNodes = TRAVEL_MAX_NODES): TravelPlan | null {
  // Always passed, and defaulted here rather than left to findPath's own default: every caller of
  // travelPlan is travelling, and travelling across this map needs the bigger budget above.
  const full = findPath(from, to, blocked, maxNodes);
  if (full === null) return null;
  const path = full.slice(0, -1);
  if (path.length === 0) return { path: [], stepMs: 0 };
  // What honest walking would cost, then capped. Dividing the capped total evenly across the steps
  // is what makes a long trip speed up rather than take longer. A short trip is left alone.
  const honestMs = (path.length * TILE / WALK_SPEED) * 1000;
  const total = Math.min(TRAVEL_MAX_MS, honestMs);
  return { path, stepMs: total / path.length };
}
