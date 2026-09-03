import { describe, it, expect } from 'vitest';
import type { Note } from '@agent-world/shared';
import { selectVisibleNoteNames } from './libraryLayer.js';

const note = (id: string, x: number, y: number): Pick<Note, 'id' | 'position'> => ({ id, position: { x, y } });

describe('selectVisibleNoteNames', () => {
  it('returns at most the cap', () => {
    const notes = Array.from({ length: 10 }, (_, i) => note(`n${i}`, i * 10, 0));
    const ids = selectVisibleNoteNames(notes, 0, 0, [], 4);
    expect(ids.size).toBeLessThanOrEqual(4);
  });

  it('always includes the highlighted note and the open panel note when given, even far from the avatar', () => {
    const notes = [
      note('highlighted', 1000, 1000),
      note('panel', -1000, -1000),
      ...Array.from({ length: 10 }, (_, i) => note(`near${i}`, i, 0)),
    ];
    const ids = selectVisibleNoteNames(notes, 0, 0, ['highlighted', 'panel'], 4);
    expect(ids.has('highlighted')).toBe(true);
    expect(ids.has('panel')).toBe(true);
  });

  it('prefers nearer notes over further ones when filling the remaining slots', () => {
    const notes = [note('far', 1000, 0), note('near', 10, 0), note('mid', 100, 0)];
    const ids = selectVisibleNoteNames(notes, 0, 0, [], 2);
    expect(ids).toEqual(new Set(['near', 'mid']));
  });

  // The real trigger: real note titles are sentences ("Account takeover prevention"), not short
  // ids, so a dense row (real folder rows run well past 20 notes) at one tile spacing (32px) must
  // never show more than the cap, however many notes are actually in the row -- no radius can do
  // this, since any radius wide enough to show more than about two names in a row smears them.
  it('caps a dense row of twenty notes at one tile spacing to no more than the cap', () => {
    const notes = Array.from({ length: 20 }, (_, i) => note(`row${i}`, i * 32, 0));
    const ids = selectVisibleNoteNames(notes, 300, 0, [], 4);
    expect(ids.size).toBeLessThanOrEqual(4);
  });

  it('ignores a pinned id that does not exist among the notes', () => {
    const notes = [note('a', 0, 0)];
    const ids = selectVisibleNoteNames(notes, 0, 0, ['ghost'], 4);
    expect(ids.has('ghost')).toBe(false);
  });

  it('does not double count a pinned id that would also be selected as a nearest note', () => {
    const notes = [note('a', 0, 0), note('b', 100, 0)];
    const ids = selectVisibleNoteNames(notes, 0, 0, ['a'], 2);
    expect(ids).toEqual(new Set(['a', 'b']));
  });
});
