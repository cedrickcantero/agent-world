import { describe, it, expect } from 'vitest';
import { computeLibraryLabels } from './LibraryLayer.js';

const n = (vaultId: string, folder: string, x: number, y: number) => ({ vaultId, folder, position: { x, y } });

describe('computeLibraryLabels', () => {
  it('picks the topmost note in a folder group, breaking ties by leftmost x', () => {
    const notes = [
      n('alpha', 'Projects', 100, 200),
      n('alpha', 'Projects', 50, 100), // topmost (smaller y) -> wins outright
      n('alpha', 'Projects', 80, 300),
    ];
    const { labels } = computeLibraryLabels(notes, new Map([['alpha', 'Alpha']]), 25, 32);
    expect(labels).toHaveLength(1);
    expect(labels[0]).toMatchObject({ x: 50, y: 100 - 32, name: 'Projects' });
  });

  it('breaks a y tie by leftmost x', () => {
    const notes = [
      n('alpha', 'Projects', 100, 200),
      n('alpha', 'Projects', 40, 200), // same y, smaller x -> wins
      n('alpha', 'Projects', 70, 200),
    ];
    const { labels } = computeLibraryLabels(notes, new Map([['alpha', 'Alpha']]), 25, 32);
    expect(labels).toHaveLength(1);
    expect(labels[0]).toMatchObject({ x: 40, y: 200 - 32 });
  });

  it('gives a vault sign only when the vault has at least one non-root folder', () => {
    const rootOnly = [n('notes', '', 10, 10), n('notes', '', 20, 20)];
    const { signs: rootSigns } = computeLibraryLabels(rootOnly, new Map([['notes', 'Notes']]), 25, 32);
    expect(rootSigns).toHaveLength(0);

    const withFolder = [n('beta', '', 10, 10), n('beta', 'Trades', 20, 20)];
    const { signs: folderSigns } = computeLibraryLabels(withFolder, new Map([['beta', 'Beta']]), 25, 32);
    expect(folderSigns).toHaveLength(1);
    expect(folderSigns[0]).toMatchObject({ name: 'Beta' });
  });

  it('falls back to the vault name for the root folder label', () => {
    const notes = [n('notes', '', 10, 50)];
    const { labels } = computeLibraryLabels(notes, new Map([['notes', 'Notes']]), 25, 32);
    expect(labels).toHaveLength(1);
    expect(labels[0].name).toBe('Notes');
  });

  it('falls back to the vault id when the vault name is unknown', () => {
    const notes = [n('mystery', '', 10, 50)];
    const { labels } = computeLibraryLabels(notes, new Map(), 25, 32);
    expect(labels[0].name).toBe('mystery');
  });

  it('places the sign two tiles above the vault group at the library left column', () => {
    const notes = [n('beta', 'Trades', 20, 100)];
    const { signs } = computeLibraryLabels(notes, new Map([['beta', 'Beta']]), 25, 32);
    expect(signs[0]).toMatchObject({ x: 25 * 32 + 32 / 2, y: 100 - 2 * 32 });
  });

  it('only signs a vault once even with multiple non-root folders', () => {
    const notes = [n('beta', 'Trades', 20, 100), n('beta', 'Journal', 40, 150)];
    const { signs } = computeLibraryLabels(notes, new Map([['beta', 'Beta']]), 25, 32);
    expect(signs).toHaveLength(1);
  });
});
