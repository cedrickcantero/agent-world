// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { Note, WorldState } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { LibraryLayer } from './libraryLayer.js';

// Same stub surface as libraryLayer.escaping.test.ts's fakeScene(): a static group whose create()
// hands back a fake sprite, and a graphics object for LinkLayer.
function fakeScene() {
  const sprite: any = {
    setDepth() { return sprite; }, refreshBody() { return sprite; }, setPosition() { return sprite; },
    setFrame() { return sprite; }, destroy() {}, x: 0, y: 0,
  };
  const group = { create: () => sprite };
  const graphics: any = { setDepth() { return graphics; }, clear() {}, lineStyle() {}, lineBetween() {}, destroy() {} };
  return { physics: { add: { staticGroup: () => group } }, add: { graphics: () => graphics } } as any;
}

const note = (id: string, x: number): Note =>
  ({ id, vaultId: 'v1', title: id, folder: '', relPath: `${id}.md`, frontmatter: {}, position: { x, y: 0 } });

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

function harness(notes: Note[]) {
  const store = new Store();
  const state: WorldState = {
    agents: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 },
    vaults: [{ id: 'v1', name: 'v1', path: '/v1', noteCount: notes.length }], notes,
  };
  store.state = state;
  // Counts reads of store.state, so "did this frame do any work at all" is observable without
  // reaching into LibraryLayer's private fields.
  let held = state;
  let stateReads = 0;
  Object.defineProperty(store, 'state', {
    configurable: true,
    get() { stateReads++; return held; },
    set(v: WorldState) { held = v; },
  });
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const overlay = new Overlay(root);
  const layer = new LibraryLayer(fakeScene(), store, overlay);
  return { layer, overlay, store: { get stateReads() { return stateReads; } } };
}

// updateFocus runs every frame. It used to do two O(notes) scans and, whenever the visible name
// set moved at all, rewrite the overlay item of every note in the library (up to 288 in the real
// Beta vault) even though at most a couple had entered or left the set.
describe('LibraryLayer.updateFocus cost', () => {
  // Standing still is the common case, and it used to cost two full O(notes) distance scans plus
  // a sort of every note in the library on every single frame. Observed through the store: a
  // frame that has nothing to do must not even read the note list.
  it('does no work at all when the avatar, the note count and the pinned ids are unchanged', () => {
    const { layer, store, overlay } = harness([note('n0', 0), note('n1', 50), note('n2', 100)]);
    layer.updateFocus(0, 0, []);
    const set = vi.spyOn(overlay, 'set');
    const before = store.stateReads;
    layer.updateFocus(0, 0, []);
    layer.updateFocus(0, 0, []);
    expect(store.stateReads).toBe(before);
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
  });

  it('starts working again as soon as the avatar moves', () => {
    const { layer, store } = harness([note('n0', 0), note('n1', 50), note('n2', 100)]);
    layer.updateFocus(0, 0, []);
    const before = store.stateReads;
    layer.updateFocus(1, 0, []);
    expect(store.stateReads).toBeGreaterThan(before);
  });

  it('still reacts when only the pinned ids change', () => {
    const { layer, overlay } = harness([note('n0', 0), note('n1', 50), note('n2', 100), note('n3', 150), note('n4', 200), note('n5', 250)]);
    layer.updateFocus(0, 0, []);
    const set = vi.spyOn(overlay, 'set');
    layer.updateFocus(0, 0, ['n5']);
    expect(set).toHaveBeenCalled();
    set.mockRestore();
  });

  it('rewrites only the notes that entered or left the visible name set, not every note', () => {
    const notes = [note('n0', 0), note('n1', 50), note('n2', 100), note('n3', 150), note('n4', 200), note('n5', 250)];
    const { layer, overlay } = harness(notes);
    layer.updateFocus(0, 0, []);   // nearest four of six: n0 n1 n2 n3
    const set = vi.spyOn(overlay, 'set');
    layer.updateFocus(250, 0, []); // nearest four of six: n5 n4 n3 n2 -- n4/n5 in, n0/n1 out
    const touched = set.mock.calls.map((c) => c[0]).sort();
    expect(touched).toEqual(['note:n0', 'note:n1', 'note:n4', 'note:n5']);
    set.mockRestore();
  });

  it('shows exactly the entered names and drops the ones that left', () => {
    const notes = [note('n0', 0), note('n1', 50), note('n2', 100), note('n3', 150), note('n4', 200), note('n5', 250)];
    const { layer } = harness(notes);
    layer.updateFocus(0, 0, []);
    layer.updateFocus(250, 0, []);
    const shown = [...document.querySelectorAll('.ov.shelf .name')]
      .filter((el) => !(el as HTMLElement).hidden)
      .map((el) => el.textContent)
      .sort();
    expect(shown).toEqual(['n2', 'n3', 'n4', 'n5']);
  });
});
