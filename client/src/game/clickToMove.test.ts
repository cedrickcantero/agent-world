import { describe, it, expect, vi } from 'vitest';
import { TILE } from '@agent-world/shared';
import { WALK_SPEED } from './config.js';
import { WalkDriver, stepDuration } from './clickToMove.js';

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

// A sprite with only what WalkDriver touches: an x/y it tweens, and a scene whose tween factory
// records the config instead of running it, so a test drives each step's completion by hand.
function fakeAvatar() {
  const added: any[] = [];
  const stopped: any[] = [];
  const sprite: any = {
    x: 0, y: 0,
    scene: { tweens: { add: (cfg: any) => { added.push(cfg); const t = { stop: () => stopped.push(cfg) }; return t; } } },
  };
  return { avatar: { sprite } as any, added, stopped };
}

/**
 * These pin the arrival-callback invariants the whole feature rests on. Travel opens the agent's
 * panel from onArrive and, since this fix wave, marks that agent's events read from it too, so a
 * callback that survives a cancel would open a panel for somewhere the user chose not to go and
 * clear a count they never looked at. walk() and cancel() are a pure state machine, which is why
 * they can be pinned here with no Phaser scene in sight.
 */
describe('WalkDriver', () => {
  const path = [{ x: 1, y: 0 }, { x: 2, y: 0 }];

  it('fires onArrive once the last step completes', () => {
    const { avatar, added } = fakeAvatar();
    const onArrive = vi.fn();
    const driver = new WalkDriver(avatar);
    driver.walk(path, { onArrive });
    added[0].onComplete();
    expect(onArrive).not.toHaveBeenCalled();
    added[1].onComplete();
    expect(onArrive).toHaveBeenCalledTimes(1);
    expect(driver.walking).toBe(false);
  });

  // The keyboard always wins, and a text field taking focus cancels too. Neither is a request to
  // open a panel somewhere you deliberately walked away from.
  it('drops onArrive on cancel without ever firing it', () => {
    const { avatar, added } = fakeAvatar();
    const onArrive = vi.fn();
    const driver = new WalkDriver(avatar);
    driver.walk(path, { onArrive });
    driver.cancel();
    // Even a tween completion that lands after the cancel (the stop and the callback can race)
    // must not resurrect it.
    added[0].onComplete();
    expect(onArrive).not.toHaveBeenCalled();
    expect(driver.walking).toBe(false);
  });

  it('drops the first walk onArrive when a second walk replaces it', () => {
    const { avatar, added } = fakeAvatar();
    const first = vi.fn();
    const second = vi.fn();
    const driver = new WalkDriver(avatar);
    driver.walk(path, { onArrive: first });
    driver.walk([{ x: 5, y: 5 }], { onArrive: second });
    const last = added[added.length - 1];
    last.onComplete();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('stops the in-flight tween when a second walk replaces it', () => {
    const { avatar, added, stopped } = fakeAvatar();
    const driver = new WalkDriver(avatar);
    driver.walk(path);
    driver.walk([{ x: 5, y: 5 }]);
    expect(stopped).toContain(added[0]);
  });

  // travelPlan returns an empty path when you are already beside the agent. Arriving is instant,
  // but it still has to count as arriving, or the panel would never open from there.
  it('fires onArrive immediately for an empty path, and starts no tween', () => {
    const { avatar, added } = fakeAvatar();
    const onArrive = vi.fn();
    new WalkDriver(avatar).walk([], { onArrive });
    expect(onArrive).toHaveBeenCalledTimes(1);
    expect(added).toHaveLength(0);
  });

  it('uses the step duration it was given for every step', () => {
    const { avatar, added } = fakeAvatar();
    const driver = new WalkDriver(avatar);
    driver.walk(path, { stepMs: 40 });
    added[0].onComplete();
    expect(added.map((t) => t.duration)).toEqual([40, 40]);
  });
});
