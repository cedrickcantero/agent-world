// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import type { Cubicle, Desk } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { CubicleLayer, nameplatePoint, nameplateText } from './cubicleLayer.js';

const cubicle = (over: Partial<Cubicle> = {}): Cubicle => ({ projectId: '/w/p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19, ...over });
const desk = (over: Partial<Desk> = {}): Desk => ({ id: '/w/p1', name: 'p1', path: '/w/p1', position: { x: 128, y: 192 }, ...over });

describe('nameplatePoint', () => {
  // The doorway is always on the bottom wall (server/src/layout.ts), so the top wall is the only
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
// own rectangle is observable. Same pattern as deskLayer.test.ts's fakeScene().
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
