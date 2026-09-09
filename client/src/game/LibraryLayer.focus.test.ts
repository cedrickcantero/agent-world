import { describe, it, expect } from 'vitest';
import { notesInFocus } from './LibraryLayer.js';

const n = (id: string, x: number, y: number) => ({ id, position: { x, y } });

describe('notesInFocus', () => {
  it('includes a note inside the radius', () => {
    const ids = notesInFocus([n('a', 10, 0)], 0, 0, 20);
    expect(ids.has('a')).toBe(true);
  });

  it('excludes a note outside the radius', () => {
    const ids = notesInFocus([n('a', 100, 0)], 0, 0, 20);
    expect(ids.has('a')).toBe(false);
  });

  it('includes a note exactly on the boundary', () => {
    const ids = notesInFocus([n('a', 20, 0)], 0, 0, 20);
    expect(ids.has('a')).toBe(true);
  });

  it('returns an empty set for an empty note list', () => {
    expect(notesInFocus([], 0, 0, 20).size).toBe(0);
  });

  it('returns exactly the ids of the notes given, not more or fewer', () => {
    const notes = [n('a', 0, 0), n('b', 5, 0), n('c', 500, 0)];
    const ids = notesInFocus(notes, 0, 0, 20);
    expect(ids).toEqual(new Set(['a', 'b']));
  });
});
