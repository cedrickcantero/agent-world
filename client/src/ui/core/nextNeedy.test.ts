import { describe, it, expect } from 'vitest';
import { nextNeedy } from './nextNeedy.js';

describe('nextNeedy', () => {
  it('starts at the first when nothing was visited yet', () => {
    expect(nextNeedy(['a', 'b', 'c'], null)).toBe('a');
  });

  it('steps to the one after the last visited', () => {
    expect(nextNeedy(['a', 'b', 'c'], 'a')).toBe('b');
  });

  it('wraps back to the first after the last', () => {
    expect(nextNeedy(['a', 'b', 'c'], 'c')).toBe('a');
  });

  // The needy set changes under you constantly: an agent you visited stops being needy the moment
  // its event is read. Starting over beats refusing to move.
  it('starts over when the last visited is no longer needy', () => {
    expect(nextNeedy(['b', 'c'], 'a')).toBe('b');
  });

  it('returns null when nobody needs you', () => {
    expect(nextNeedy([], 'a')).toBeNull();
  });

  it('returns the only one repeatedly when there is one', () => {
    expect(nextNeedy(['a'], 'a')).toBe('a');
  });
});
