// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import type { Cubicle, Desk } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { CubicleLayer, nameplatePoint, nameplateText } from './CubicleLayer.js';
import { propPoint } from './core/props.js';

const cubicle = (over: Partial<Cubicle> = {}): Cubicle => ({ projectId: '/w/p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19, ...over });
const desk = (over: Partial<Desk> = {}): Desk => ({ id: '/w/p1', name: 'p1', path: '/w/p1', position: { x: 128, y: 192 }, ...over });

describe('nameplatePoint', () => {
  // The doorway is always on the bottom wall (server/src/world/layout.ts), so the top wall is the only
  // edge guaranteed to be unbroken and facing the corridor.
  it('centres the plate on the top wall of the room', () => {
    expect(nameplatePoint(cubicle())).toEqual({ x: (2 + 13 / 2) * 32, y: (4 + 0.5) * 32 });
  });
});

describe('nameplateText', () => {
  it('reads the name off the desk sharing the cubicle projectId', () => {
    expect(nameplateText(cubicle(), [desk({ name: 'pickleball' })])).toBe('pickleball');
  });

  // A cubicle arrives in the same snapshot as its desk today, but the plate must never render
  // blank if that ever stops being true.
  it('falls back to the last path segment when no desk matches', () => {
    expect(nameplateText(cubicle({ projectId: '/w/agent-world' }), [])).toBe('agent-world');
  });

  it('ignores a trailing separator in the fallback', () => {
    expect(nameplateText(cubicle({ projectId: '/w/agave/' }), [])).toBe('agave');
  });
});

// A scene stub with just the surface CubicleWalls touches, recording every fillRect so the tint's
// own rectangle is observable. Same pattern as DeskLayer.test.ts's fakeScene().
function fakeScene() {
  const made: any[] = [];
  const graphics = () => {
    const gfx: any = {
      depth: 0, rects: [] as any[], destroyed: false, alpha: 1, fill: 0,
      fillStyle(c: number, a = 1) { gfx.fill = c; gfx.alpha = a; return gfx; },
      fillRect(x: number, y: number, w: number, h: number) { gfx.rects.push({ x, y, w, h, fill: gfx.fill, alpha: gfx.alpha }); return gfx; },
      lineStyle() { return gfx; }, strokeRect() { return gfx; },
      setDepth(d: number) { gfx.depth = d; return gfx; },
      clear() { gfx.rects.length = 0; return gfx; },
      destroy() { gfx.destroyed = true; },
    };
    made.push(gfx);
    return gfx;
  };
  const scene = { add: { graphics } } as any;
  scene.madeGraphics = made;
  return scene;
}

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

function harness(cubicles: Cubicle[], desks: Desk[]) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const overlay = new Overlay(root);
  const store = new Store();
  store.state = { ...store.state, cubicles, desks };
  const scene = fakeScene();
  const layer = new CubicleLayer(scene, store, overlay);
  return { root, overlay, store, scene, layer };
}

describe('CubicleLayer', () => {
  it('tints the room interior only, inset one tile from every wall', () => {
    const { scene } = harness([cubicle()], [desk()]);
    // The floor graphics is created before the wall graphics, so it is the first one made.
    const floor = scene.madeGraphics[0];
    expect(floor.depth).toBe(1);
    expect(floor.rects).toHaveLength(1);
    expect(floor.rects[0]).toMatchObject({ x: 3 * 32, y: 5 * 32, w: 11 * 32, h: 14 * 32 });
    // Never opaque: the room reads as a lighter floor, not as another wall.
    expect(floor.rects[0].alpha).toBeLessThan(1);
  });

  it('hangs a nameplate carrying the project name and its full path', () => {
    const { root } = harness([cubicle()], [desk({ name: 'p1', path: '/w/p1' })]);
    const plate = root.querySelector('.ov.cubicle') as HTMLElement;
    expect(plate).not.toBeNull();
    expect(plate.querySelector('.name')!.textContent).toBe('p1');
    expect(plate.title).toBe('/w/p1');
  });

  it('removes a nameplate when its cubicle goes away', () => {
    const { root, store } = harness([cubicle()], [desk()]);
    expect(root.querySelectorAll('.ov.cubicle')).toHaveLength(1);
    store.state = { ...store.state, cubicles: [] };
    store.apply({ type: 'map', map: store.state.map, agents: [], notes: [], desks: [], cubicles: [], links: [], vaults: [], parseFailures: 0 });
    expect(root.querySelectorAll('.ov.cubicle')).toHaveLength(0);
  });

  it('drops both graphics objects and the nameplate on destroy', () => {
    const { root, scene, layer } = harness([cubicle()], [desk()]);
    layer.destroy();
    expect(scene.madeGraphics.every((g: any) => g.destroyed)).toBe(true);
    expect(root.querySelectorAll('.ov.cubicle')).toHaveLength(0);
  });
});

// The two other rectangles this layer draws are both a full tile or larger: the floor tint is the
// room interior (11x14 tiles here), and every wall segment is exactly one tile (32x32). A prop is
// smaller than a whole tile on both axes, which is enough to tell it apart from either without
// hard-coding a specific prop size here.
function isPropSized(r: { w: number; h: number }): boolean {
  return r.w < 32 && r.h < 32;
}

describe('CubicleLayer props', () => {
  const PROPS = ['terminal', 'files', 'search'] as const;

  it('draws one prop per kind, centred on the point agents are walked to', () => {
    // The two have to be derived from the same function. If the drawing used its own offsets,
    // agents would stand a tile away from their furniture and every test that checked only one
    // side of it would still pass.
    const { scene } = harness([cubicle()], [desk()]);
    const props = scene.madeGraphics.flatMap((g: any) => g.rects).filter(isPropSized);
    expect(props).toHaveLength(3);
    for (const kind of PROPS) {
      const p = propPoint(cubicle(), kind);
      expect(props.some((r: any) => r.x <= p.x && p.x <= r.x + r.w && r.y <= p.y && p.y <= r.y + r.h)).toBe(true);
    }
  });

  it('draws props behind the agent sprites', () => {
    // Sprites sit at depth 5 (AgentSprite). Furniture drawn on top of that would hide the agent
    // standing at it, which is the one moment the prop exists to explain.
    const { scene } = harness([cubicle()], [desk()]);
    for (const g of scene.madeGraphics) expect(g.depth).toBeLessThan(5);
  });

  it('destroys its props when the cubicles are replaced', () => {
    // A relayout replaces every cubicle, and a note edit triggers a relayout. Without teardown
    // this leaks three graphics per cubicle per note edit for the life of the page.
    const { store, scene } = harness([cubicle()], [desk()]);
    const before = scene.madeGraphics.length;
    store.apply({ type: 'snapshot', state: { ...store.state, cubicles: [] } as any });
    expect(scene.madeGraphics.filter((g: any) => !g.destroyed).length).toBeLessThan(before);
  });
});
