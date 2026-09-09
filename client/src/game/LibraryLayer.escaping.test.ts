// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { LIBRARY_GAP, TILE, type Note, type Vault, type WorldState } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { LibraryLayer } from './LibraryLayer.js';

// A scene stub with just the surface LibraryLayer's constructor touches: a static group whose
// create() hands back a fake sprite (so ShelfSprite can wrap it) and a graphics object (so
// LinkLayer can wrap it). Same pattern as Avatar.test.ts's and Minimap.test.ts's fakeScene().
function fakeScene() {
  const sprite: any = {
    setDepth() { return sprite; }, refreshBody() { return sprite; }, setPosition() { return sprite; },
    setFrame() { return sprite; }, destroy() {}, x: 0, y: 0,
  };
  const group = { create: () => sprite };
  const graphics: any = {
    setDepth() { return graphics; }, clear() {}, lineStyle() {}, lineBetween() {}, destroy() {},
  };
  return { physics: { add: { staticGroup: () => group } }, add: { graphics: () => graphics } } as any;
}

const note = (over: Partial<Note> = {}): Note => ({
  id: 'n1', vaultId: 'v1', title: 'n1', folder: '', relPath: 'n1.md', frontmatter: {}, position: { x: 0, y: 0 }, ...over,
});

const vault = (over: Partial<Vault> = {}): Vault => ({ id: 'v1', name: 'v1', path: '/v1', noteCount: 0, ...over });

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

function newOverlay() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  return { root, overlay: new Overlay(root) };
}

// Real-world trigger: `wiki/entities/Margaret O'Donnell.md` exists in the Beta vault, and folder
// and vault names can just as plausibly carry an apostrophe, an ampersand or an angle bracket. An
// earlier version of relabel() ran the label and title through esc() before handing them to
// Overlay.set(), whose sinks are textContent/the title property -- plain text, never innerHTML --
// so the escaped entities showed up literally on screen instead of the real characters. This
// reproduces that path end to end: computeLibraryLabels -> relabel() -> Overlay.set() -> the DOM.
describe('LibraryLayer label/title escaping', () => {
  it('renders a folder label with markup-special characters unchanged, not HTML-escaped', () => {
    const store = new Store();
    const state: WorldState = {
      agents: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 },
      vaults: [vault({ name: "Beta's Wiki & <Vault>" })],
      // A second, unrelated folder so shortFolderLabel's shared-prefix trim (see labels.ts) has
      // more than one sibling to compare against -- with only one non-root folder in a vault, it
      // trivially "shares" its own full prefix with itself and trims to the bare leaf segment,
      // which is a real but separate corner case from what this test is guarding.
      notes: [note({ folder: "wiki/O'Brien & <Sons>" }), note({ id: 'n2', title: 'n2', folder: 'prompts', position: { x: 0, y: 100 } })],
    };
    store.state = state;
    const { root, overlay } = newOverlay();
    new LibraryLayer(fakeScene(), store, overlay);

    const labelNames = [...root.querySelectorAll('.ov.label-item .name')] as HTMLElement[];
    const labelName = labelNames.find((el) => el.textContent?.includes("O'Brien"))!;
    const labelItem = labelName.closest('.ov') as HTMLElement;
    expect(labelName.textContent).toBe("wiki/O'Brien & <Sons>");
    expect(labelItem.title).toBe("wiki/O'Brien & <Sons>");

    const signName = root.querySelector('.ov.sign-item .name') as HTMLElement;
    expect(signName.textContent).toBe("Beta's Wiki & <Vault>");

    // The bug this guards against: escaped entities appearing as literal visible text.
    for (const text of [labelName.textContent, signName.textContent]) {
      expect(text).not.toContain('&#39;');
      expect(text).not.toContain('&amp;');
      expect(text).not.toContain('&lt;');
    }
  });
});

// Real-world trigger: two or more configured projects grow the server's dividerX past its phase 4
// minimum (23), which moves the library column with it (dividerX + LIBRARY_GAP, see
// server/src/world/layout.ts). relabel() used to pass a module-level `LIB_X = 25` constant to
// computeLibraryLabels() instead of deriving it from the current map state, which only agreed
// with the server by coincidence at zero or one configured projects: with more, the shelves (laid
// out by the server, at their true position) moved but the vault sign stayed behind at tile 25,
// floating over the office floor instead of sitting over its own shelves.
describe('LibraryLayer library column', () => {
  it('places the vault sign at dividerX + LIBRARY_GAP, following a divider that has grown past the default', () => {
    const store = new Store();
    const state: WorldState = {
      agents: [], desks: [], cubicles: [], links: [], parseFailures: 0,
      map: { width: 90, height: 30, dividerX: 40 }, // well past the phase 4 default of 23
      vaults: [vault({ name: 'Beta' })],
      notes: [note({ folder: 'Trades' })],
    };
    store.state = state;
    const { root, overlay } = newOverlay();
    new LibraryLayer(fakeScene(), store, overlay);

    // Overlay only writes screen positions into the DOM from layout(), which needs a camera; a
    // fixed, wide-open fake one is enough to read back where relabel() actually placed the sign,
    // without needing a real Phaser scene.
    overlay.layout({ worldView: { x: 0, y: 0 }, zoom: 1, width: 5000, height: 5000 } as any);

    const signEl = root.querySelector('.ov.sign-item') as HTMLElement;
    const [, sx] = signEl.style.transform.match(/translate\((-?\d+)px/)!;
    expect(Number(sx)).toBe(Math.round((state.map.dividerX + LIBRARY_GAP) * TILE + TILE / 2));
  });
});
