import { describe, it, expect } from 'vitest';
import { pickNearest, truncateName, shouldRemoveOverlay } from './agentLayer.js';

describe('pickNearest', () => {
  it('returns the closest item inside the radius', () => {
    const items = [{ x: 10, y: 0 }, { x: 3, y: 0 }];
    expect(pickNearest(items, 0, 0, 20)).toBe(items[1]);
  });

  it('returns null when everything is outside the radius', () => {
    const items = [{ x: 100, y: 0 }, { x: -100, y: 0 }];
    expect(pickNearest(items, 0, 0, 10)).toBeNull();
  });

  it('picks the closer of two candidates', () => {
    const near = { x: 5, y: 0 };
    const far = { x: 9, y: 0 };
    expect(pickNearest([far, near], 0, 0, 20)).toBe(near);
  });
});

describe('truncateName', () => {
  it('returns a short name unchanged', () => {
    expect(truncateName('short')).toBe('short');
  });

  it('keeps names sharing a long prefix distinguishable by truncating in the middle', () => {
    const a = truncateName('warehouse-tools-26');
    const b = truncateName('warehouse-tools-27');
    expect(a).toBe('warehous…s-26');
    expect(b).toBe('warehous…s-27');
    expect(a).not.toBe(b);
  });
});

describe('shouldRemoveOverlay', () => {
  it('removes when nothing currently owns the id', () => {
    const departing = { id: 'a' };
    expect(shouldRemoveOverlay(departing, undefined)).toBe(true);
  });

  it('removes when the current owner is still the departing sprite', () => {
    const departing = { id: 'a' };
    expect(shouldRemoveOverlay(departing, departing)).toBe(true);
  });

  it('does not remove when a different sprite now owns the id', () => {
    const departing = { id: 'a' };
    const replacement = { id: 'a' };
    expect(shouldRemoveOverlay(departing, replacement)).toBe(false);
  });
});
