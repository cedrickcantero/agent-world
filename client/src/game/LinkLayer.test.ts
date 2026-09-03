import { describe, it, expect } from 'vitest';
import type { Note, NoteLink } from '@agent-world/shared';
import { LinkLayer, shouldDrawLink } from './LinkLayer.js';

describe('shouldDrawLink', () => {
  it('draws when both endpoints are in focus', () => {
    expect(shouldDrawLink({ from: 'a', to: 'b' }, new Set(['a', 'b']))).toBe(true);
  });

  it('does not draw when only the from endpoint is in focus', () => {
    expect(shouldDrawLink({ from: 'a', to: 'b' }, new Set(['a']))).toBe(false);
  });

  it('does not draw when only the to endpoint is in focus', () => {
    expect(shouldDrawLink({ from: 'a', to: 'b' }, new Set(['b']))).toBe(false);
  });

  it('does not draw when neither endpoint is in focus', () => {
    expect(shouldDrawLink({ from: 'a', to: 'b' }, new Set(['c']))).toBe(false);
  });
});

// A fake Phaser graphics object that records every lineBetween call, so LinkLayer.redraw's
// filtering can be asserted end to end without a real scene -- same pattern as
// libraryLayer.escaping.test.ts's fakeScene().
function fakeScene() {
  const calls: [number, number, number, number][] = [];
  const graphics: any = {
    setDepth() { return graphics; }, clear() {}, lineStyle() {},
    lineBetween(x1: number, y1: number, x2: number, y2: number) { calls.push([x1, y1, x2, y2]); },
    destroy() {},
  };
  return { scene: { add: { graphics: () => graphics } } as any, calls };
}

const note = (id: string, x: number, y: number): Note => ({ id, vaultId: 'V', title: id, folder: '', relPath: `${id}.md`, frontmatter: {}, position: { x, y } });

describe('LinkLayer.redraw', () => {
  // The scenario measured directly in the real Beta vault: standing near a hub note with well
  // over a hundred links, the either-endpoint rule fanned 439 lines across the entire library.
  // Requiring both endpoints in focus turns it into a readable local neighbourhood (27 lines at
  // that same spot) and a more useful picture: how the notes near you connect to each other,
  // rather than every distant note a nearby hub happens to mention.
  it('draws a link only when both endpoints are in focus', () => {
    const notes = [note('a', 0, 0), note('b', 10, 0), note('c', 20, 0), note('d', 30, 0)];
    const links: NoteLink[] = [
      { from: 'a', to: 'b', resolved: true }, // a focused pair
      { from: 'a', to: 'c', resolved: true }, // a focused note linking to an unfocused one
      { from: 'c', to: 'd', resolved: true }, // a link between two unfocused notes
    ];
    const { scene, calls } = fakeScene();
    const layer = new LinkLayer(scene);
    layer.redraw(notes, links, new Set(['a', 'b']));
    expect(calls).toEqual([[0, -8, 10, -8]]);
  });

  it('still skips an unresolved link even when both endpoints are in focus', () => {
    const notes = [note('a', 0, 0), note('b', 10, 0)];
    const links: NoteLink[] = [{ from: 'a', to: 'b', resolved: false }];
    const { scene, calls } = fakeScene();
    const layer = new LinkLayer(scene);
    layer.redraw(notes, links, new Set(['a', 'b']));
    expect(calls).toEqual([]);
  });
});
