// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { Overlay, scaledNameWidth } from './overlay.js';

// Roots created by every test in this file, so afterEach can remove them all (same convention as
// panel.dom.test.ts) rather than leaking DOM nodes across tests.
const roots: HTMLElement[] = [];
afterEach(() => { for (const r of roots) r.remove(); roots.length = 0; });

function newRoot(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  roots.push(el);
  return el;
}

describe('Overlay.set', () => {
  // Regression test: a note filename containing an apostrophe produces a folder
  // label built from a name containing an apostrophe. name/title are DOM text sinks (textContent
  // and the title property), which never interpret markup, so a caller must pass the raw string --
  // passing it through an HTML escaper first (as an earlier version of libraryLayer.ts's relabel()
  // did) makes the escaped entities show up literally on screen instead of the real characters.
  it('renders name and title raw: markup-special characters reach the DOM unchanged, not HTML-escaped', () => {
    const root = newRoot();
    const overlay = new Overlay(root);
    const raw = "O'Brien & <bracket>";
    overlay.set('label:test', { x: 0, y: 0, name: raw, title: raw, cls: 'label-item' });

    const item = root.querySelector('.ov') as HTMLElement;
    const name = root.querySelector('.ov .name') as HTMLElement;
    expect(name.textContent).toBe(raw);
    expect(item.title).toBe(raw);
    // Escaped entities must never appear as literal text -- that is exactly the bug this guards.
    expect(name.textContent).not.toContain('&#39;');
    expect(name.textContent).not.toContain('&amp;');
    expect(name.textContent).not.toContain('&lt;');
  });
});

describe('Overlay.move', () => {
  // AgentLayer calls this once per frame for every agent, so it must move the point and touch
  // nothing else: going through set() would rewrite the name, bubble and class of every label on
  // every frame purely to change two numbers.
  it('moves an item without disturbing its name or bubble', () => {
    const root = newRoot();
    const overlay = new Overlay(root);
    overlay.set('a1', { x: 10, y: 20, name: 'agent', bubble: 'thinking', cls: 'sub' });

    overlay.move('a1', 111, 222);
    overlay.layout({ worldView: { x: 0, y: 0 }, zoom: 1, width: 800, height: 600 } as any);

    const el = root.querySelector('.ov') as HTMLElement;
    expect(el.style.transform).toBe('translate(111px, 222px)');
    expect((root.querySelector('.ov .name') as HTMLElement).textContent).toBe('agent');
    expect((root.querySelector('.ov .bubble') as HTMLElement).textContent).toBe('thinking');
    expect(el.className).toBe('ov sub');
  });

  // A sprite can outlive its overlay item: a departing agent's item is removed when its walk-out
  // tween finishes. A per-frame caller must not have to track that to avoid resurrecting a label.
  it('ignores an unknown id rather than creating an item for it', () => {
    const root = newRoot();
    const overlay = new Overlay(root);
    expect(() => overlay.move('ghost', 5, 5)).not.toThrow();
    expect(root.querySelector('.ov')).toBeNull();
  });
});

describe('scaledNameWidth', () => {
  it('scales with zoom: the same spacing yields a wider cap at a higher zoom', () => {
    const at1 = scaledNameWidth(32, 1.0);
    const at1_5 = scaledNameWidth(32, 1.5);
    const at2 = scaledNameWidth(32, 2.0);
    expect(at1).toBeLessThan(at1_5);
    expect(at1_5).toBeLessThan(at2);
  });

  // The controller's own measured table: shelf spacing on screen is TILE * zoom (32 world px per
  // shelf), and the cap must stay under that spacing (minus a margin) at every zoom in the
  // supported 0.75-2 range, not only the default 1.5, or neighbouring names collide again.
  it('never exceeds the on-screen shelf spacing, at every supported zoom', () => {
    for (const zoom of [0.75, 1.0, 1.5, 2.0]) {
      const spacingPx = 32 * zoom;
      expect(scaledNameWidth(32, zoom)).toBeLessThan(spacingPx);
    }
  });

  it('never goes negative even at an extreme small zoom', () => {
    expect(scaledNameWidth(32, 0.01)).toBeGreaterThanOrEqual(0);
  });

  it('leaves a margin: the cap is strictly less than the raw spacing, not equal to it', () => {
    const zoom = 1.5;
    expect(scaledNameWidth(32, zoom)).toBeLessThan(32 * zoom);
  });
});

describe('Overlay.layout applying the zoom-aware shelf name width', () => {
  function fakeCam(zoom: number) {
    return { worldView: { x: 0, y: 0 }, zoom, width: 2000, height: 2000 } as any;
  }

  it('sets an inline max-width on a shelf item (spacingPx given), scaled by the camera zoom', () => {
    const root = newRoot();
    const overlay = new Overlay(root);
    overlay.set('note:a', { x: 100, y: 100, name: 'Some long note title here', cls: 'shelf', spacingPx: 32 });
    overlay.layout(fakeCam(1.5));
    const name = root.querySelector('.ov .name') as HTMLElement;
    expect(name.style.maxWidth).toBe(`${scaledNameWidth(32, 1.5)}px`);
  });

  it('does not set an inline max-width on an item with no spacingPx (folder labels, agent names)', () => {
    const root = newRoot();
    const overlay = new Overlay(root);
    overlay.set('label:a', { x: 100, y: 100, name: 'a folder label', cls: 'label-item' });
    overlay.layout(fakeCam(1.5));
    const name = root.querySelector('.ov .name') as HTMLElement;
    expect(name.style.maxWidth).toBe('');
  });
});
