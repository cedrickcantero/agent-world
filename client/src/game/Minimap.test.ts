// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { Minimap, colorForStatus, fitZoom } from './Minimap.js';
import { Store } from '../state/store.js';

describe('colorForStatus', () => {
  it('maps each known agent status to its minimap dot color', () => {
    expect(colorForStatus('working')).toBe(0x8fe388);
    expect(colorForStatus('waiting')).toBe(0xffd166);
    expect(colorForStatus('idle')).toBe(0x8f97ab);
    expect(colorForStatus('starting')).toBe(0x8ec5ff);
    expect(colorForStatus('finished')).toBe(0x6a6a6a);
    expect(colorForStatus('offline')).toBe(0x4a4a4a);
  });

  it('falls back to white for an unrecognized status', () => {
    expect(colorForStatus('bogus')).toBe(0xffffff);
  });
});

describe('fitZoom', () => {
  it('shrinks a wide map to fit the minimap width', () => {
    // 123 tiles wide * 32px = 3936px world width; minimap is 220px wide.
    const map = { width: 123, height: 51, dividerX: 23 };
    const zoom = fitZoom(map);
    expect(zoom).toBeCloseTo(220 / (123 * 32));
  });

  it('shrinks a tall map to fit the minimap height, not width', () => {
    // 51 tiles wide, 123 tiles tall: height is the binding constraint.
    const map = { width: 51, height: 123, dividerX: 23 };
    const zoom = fitZoom(map);
    expect(zoom).toBeCloseTo(120 / (123 * 32));
  });

  it('picks the smaller of the two ratios so the whole map always fits', () => {
    const map = { width: 51, height: 20, dividerX: 23 };
    const zoom = fitZoom(map);
    const w = 51 * 32, h = 20 * 32;
    expect(zoom).toBeCloseTo(Math.min(220 / w, 120 / h));
  });
});

// A Minimap is torn down and rebuilt whenever the scene restarts. Its scale 'resize' listener
// closes over the instance, so leaving it attached in destroy() keeps the dead minimap (and its
// camera) alive and repositioned on every window resize.
describe('Minimap teardown', () => {
  function fakeScene() {
    const handlers: { event: string; fn: unknown }[] = [];
    const cam = {
      setBackgroundColor: () => cam, setPosition: () => cam, setZoom: () => cam, centerOn: () => cam, zoom: 1,
    };
    const dots = { setDepth: () => dots, destroy: () => {}, clear: () => {}, fillStyle: () => {}, fillRect: () => {}, fillCircle: () => {} };
    return {
      handlers,
      cameras: { add: () => cam, main: { ignore: () => {} }, remove: () => {} },
      add: { graphics: () => dots },
      scale: {
        width: 800, height: 600,
        on(event: string, fn: unknown) { handlers.push({ event, fn }); },
        off(event: string, fn: unknown) {
          const i = handlers.findIndex((h) => h.event === event && h.fn === fn);
          if (i >= 0) handlers.splice(i, 1);
        },
      },
    };
  }

  it('removes its scale resize listener on destroy', () => {
    const scene = fakeScene();
    const map = new Minimap(scene as any, new Store());
    expect(scene.handlers.filter((h) => h.event === 'resize')).toHaveLength(1);
    map.destroy();
    expect(scene.handlers.filter((h) => h.event === 'resize')).toHaveLength(0);
  });
});
