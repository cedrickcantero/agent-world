import { describe, it, expect } from 'vitest';
import { TILE } from '@agent-world/shared';
import { WALK_SPEED } from './config.js';
import { stepDuration } from './clickToMove.js';

describe('stepDuration', () => {
  // Click to move keeps reading at the same pace as holding a direction key, which is what makes a
  // walk you asked for and a walk you drove look like the same thing.
  it('derives the duration from WALK_SPEED when nothing overrides it', () => {
    expect(stepDuration(TILE)).toBeCloseTo((TILE / WALK_SPEED) * 1000);
  });

  it('never returns zero, so a tween always has a duration to run for', () => {
    expect(stepDuration(0)).toBe(1);
  });

  // Travel hands its own budget in, because honest walking speed across this map takes over thirty
  // seconds and the trip has to be bounded instead.
  it('uses the override when one is given, whatever the distance', () => {
    expect(stepDuration(TILE, 40)).toBe(40);
    expect(stepDuration(9999, 40)).toBe(40);
  });

  it('still floors an override at one', () => {
    expect(stepDuration(TILE, 0)).toBe(1);
  });
});
