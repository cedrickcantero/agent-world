// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { Minimap, ATTENTION_DOT, colorForStatus, containsPoint, dotColorFor, fitZoom, worldPointIn } from './Minimap.js';
import { Store } from '../state/store.js';

// The minimap is a second camera drawn over the world, so WorldScene has to know when a click
// belongs to it. Without this check a click on the panel also reached the floor behind it and
// walked the avatar there (measured against the running app: 177px).
describe('containsPoint', () => {
  const cam = { x: 1050, y: 670, width: 220, height: 120 };

  it('accepts a point inside the panel', () => {
    expect(containsPoint(cam, 1160, 730)).toBe(true);
  });

  it('accepts the top-left corner and rejects the bottom-right one', () => {
    // Half open, like every other rectangle test: the pixel at x + width belongs to what is next
    // to the panel, not to the panel.
    expect(containsPoint(cam, 1050, 670)).toBe(true);
    expect(containsPoint(cam, 1270, 790)).toBe(false);
  });

  it('rejects points outside on every side', () => {
    expect(containsPoint(cam, 1049, 730)).toBe(false);
    expect(containsPoint(cam, 1160, 669)).toBe(false);
    expect(containsPoint(cam, 1271, 730)).toBe(false);
    expect(containsPoint(cam, 1160, 791)).toBe(false);
  });
});

describe('worldPointIn', () => {
  const cam = { x: 100, y: 50, width: 220, height: 120, zoom: 0.5, worldView: { x: 0, y: 0 } };

  it('maps the panel top-left to the top-left of what it is showing', () => {
    expect(worldPointIn(cam, 100, 50)).toEqual({ x: 0, y: 0 });
  });

  it('divides the offset within the panel by the minimap zoom', () => {
    expect(worldPointIn(cam, 210, 110)).toEqual({ x: 220, y: 120 });
  });

  // The minimap is centred on the map, so its worldView usually starts at a negative coordinate on
  // whichever axis the map does not fill: that offset has to be carried, or every click lands
  // short.
  it('carries a negative worldView origin', () => {
    const offset = { ...cam, worldView: { x: -80, y: -125 } };
    expect(worldPointIn(offset, 100, 50)).toEqual({ x: -80, y: -125 });
    expect(worldPointIn(offset, 210, 110)).toEqual({ x: 140, y: -5 });
  });
});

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

// An agent with an unread event needs to stand out on the minimap the same way it does on the
// floor (see AgentLayer.ts's needs-you class): the dot's own status colour already carries meaning
// (working vs waiting vs idle), so "needs you" has to override it with one colour reserved for
// exactly that, rather than compete for the same visual channel.
describe('dotColorFor', () => {
  it('uses the attention colour for an agent with unread events', () => {
    expect(dotColorFor('idle', true)).toBe(ATTENTION_DOT);
  });

  it('falls back to the status colour otherwise', () => {
    expect(dotColorFor('working', false)).toBe(colorForStatus('working'));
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

function fakeScene() {
  const handlers: { event: string; fn: unknown }[] = [];
  const circles: { x: number; y: number }[] = [];
  const cam = {
    setBackgroundColor: () => cam, setPosition: () => cam, setZoom: () => cam, centerOn: () => cam, zoom: 1,
  };
  const dots = {
    setDepth: () => dots, destroy: () => {}, clear: () => { circles.length = 0; },
    fillStyle: () => dots, fillRect: () => dots, fillCircle: (x: number, y: number) => { circles.push({ x, y }); return dots; },
    lineStyle: () => dots, strokeRect: () => dots,
  };
  return {
    handlers,
    circles,
    cameras: {
      add: () => cam,
      main: { ignore: () => {}, worldView: { x: 0, y: 0, width: 800, height: 600 } },
      remove: () => {},
    },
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

// A Minimap is torn down and rebuilt whenever the scene restarts. Its scale 'resize' listener
// closes over the instance, so leaving it attached in destroy() keeps the dead minimap (and its
// camera) alive and repositioned on every window resize.
describe('Minimap teardown', () => {
  it('removes its scale resize listener on destroy', () => {
    const scene = fakeScene();
    const map = new Minimap(scene as any, new Store());
    expect(scene.handlers.filter((h) => h.event === 'resize')).toHaveLength(1);
    map.destroy();
    expect(scene.handlers.filter((h) => h.event === 'resize')).toHaveLength(0);
  });
});

// FINDING: the minimap drew every agent in its chair, because it read Agent.position -- the seat,
// which the layout owns and which deliberately never changes while a sprite walks. For a `library`
// walk, the one destination the design calls worth crossing the map for precisely BECAUSE the
// sprite's position tells you something the bubble cannot, the dot stayed in the cubicle. The
// feature's headline case was invisible on the one view where position is all you have.
describe('Minimap agent dots', () => {
  const agent = (over: Record<string, unknown> = {}) => ({
    id: 'a1', kind: 'session', name: 'a1', project: 'p', cwd: '/w/p', startedAt: 0, lastActivityAt: 0,
    status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0,
    position: { x: 100, y: 100 }, ...over,
  });

  function withAgents(agents: unknown[], sprites: Record<string, { x: number; y: number }> = {}) {
    const store = new Store();
    store.state = { ...store.state, agents: agents as never };
    const scene = fakeScene();
    const map = new Minimap(scene as any, store, (id) => sprites[id]);
    map.update({ x: 0, y: 0 });
    return scene.circles;
  }

  it('draws an agent where its sprite is, not where it is seated', () => {
    expect(withAgents([agent()], { a1: { x: 900, y: 40 } })).toEqual([{ x: 900, y: 40 }]);
  });

  it('falls back to the seat for an agent with no sprite yet', () => {
    // A snapshot reaches the store before the layer has built anything, and a departing sprite is
    // dropped from the map while its walk-out tween is still running.
    expect(withAgents([agent()])).toEqual([{ x: 100, y: 100 }]);
  });
});
