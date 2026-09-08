// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { TILE, type Agent, type WorldEvent } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { AgentLayer, pickNearest, truncateName, shouldRemoveOverlay } from './agentLayer.js';
import { propPoint, RETURN_MS, SETTLE_MS } from './props.js';

describe('pickNearest', () => {
  it('returns the closest item inside the radius', () => {
    const items = [{ x: 10, y: 0 }, { x: 3, y: 0 }];
    expect(pickNearest(items, 0, 0, 20)).toBe(items[1]);
  });

  it('returns null when everything is outside the radius', () => {
    const items = [{ x: 100, y: 0 }, { x: -100, y: 0 }];
    expect(pickNearest(items, 0, 0, 10)).toBeNull();
  });

  it('picks the closer of two candidates', () => {
    const near = { x: 5, y: 0 };
    const far = { x: 9, y: 0 };
    expect(pickNearest([far, near], 0, 0, 20)).toBe(near);
  });
});

describe('truncateName', () => {
  it('returns a short name unchanged', () => {
    expect(truncateName('short')).toBe('short');
  });

  it('keeps names sharing a long prefix distinguishable by truncating in the middle', () => {
    const a = truncateName('warehouse-tools-26');
    const b = truncateName('warehouse-tools-27');
    expect(a).toBe('warehous…s-26');
    expect(b).toBe('warehous…s-27');
    expect(a).not.toBe(b);
  });
});

describe('shouldRemoveOverlay', () => {
  it('removes when nothing currently owns the id', () => {
    const departing = { id: 'a' };
    expect(shouldRemoveOverlay(departing, undefined)).toBe(true);
  });

  it('removes when the current owner is still the departing sprite', () => {
    const departing = { id: 'a' };
    expect(shouldRemoveOverlay(departing, departing)).toBe(true);
  });

  it('does not remove when a different sprite now owns the id', () => {
    const departing = { id: 'a' };
    const replacement = { id: 'a' };
    expect(shouldRemoveOverlay(departing, replacement)).toBe(false);
  });
});

// A scene stub with just the surface AgentSprite's constructor touches: a static physics group
// whose create() hands back a fake sprite, and an anims registry, so AgentSprite can be built
// without a real Phaser scene. Same pattern as deskLayer.test.ts's fakeScene(), widened to cover
// what AgentSprite additionally needs (physics group, anims, tweens). The agent's position is set
// to exactly match edgeFor()'s spawn point below, so walkTo()'s initial call finds a distance under
// 1 and takes its synchronous branch rather than starting a tween scene.tweens.add would have to
// fake the completion of.
function fakeScene() {
  const sprites: any[] = [];
  const tweenTargets: { x: number; y: number }[] = [];
  const animKeys = new Set<string>();
  const scene: any = {
    anims: {
      exists: (key: string) => animKeys.has(key),
      create: (cfg: { key: string }) => { animKeys.add(cfg.key); },
    },
    physics: {
      add: {
        staticGroup: () => ({
          create: (x: number, y: number) => {
            const sprite: any = {
              x, y,
              setDepth() { return sprite; },
              setScale() { return sprite; },
              refreshBody() { return sprite; },
              setAlpha() { return sprite; },
              setPosition(nx: number, ny: number) { sprite.x = nx; sprite.y = ny; return sprite; },
              setFrame() { return sprite; },
              setTint() { return sprite; },
              clearTint() { return sprite; },
              anims: { play() {}, stop() {} },
              body: { enable: true },
              destroy() {},
            };
            sprites.push(sprite);
            return sprite;
          },
        }),
      },
    },
    tweens: {
      add: (cfg: any) => {
        // Recorded so a test can see where a walk was aimed, and applied immediately so the
        // sprite's own x/y is the destination on the next line. Real Phaser interpolates over
        // time; nothing in AgentLayer depends on the journey, only on where it was sent.
        tweenTargets.push({ x: cfg.x, y: cfg.y });
        cfg.targets.x = cfg.x; cfg.targets.y = cfg.y;
        cfg.onComplete?.();
        return { stop() {} };
      },
    },
  };
  scene.madeSprites = sprites;
  scene.tweenTargets = tweenTargets;
  return scene;
}

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

function newOverlay() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  return { root, overlay: new Overlay(root) };
}

// Positioned at edgeFor()'s spawn point (TILE * 1.5, y) so AgentSprite's initial walkTo takes its
// synchronous under-1-pixel branch instead of needing a real tween.
const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', kind: 'session', name: 'a1', project: 'p', cwd: '/w/p1', startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0,
  position: { x: TILE * 1.5, y: 100 }, ...over,
});

const worldEvent = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'a1', project: 'p', owned: true, at: 0, ...over,
});

describe('AgentLayer needs-you marker', () => {
  // The marker has to clear on a read, not only appear on a new event: EventStore.markRead fires
  // its own listeners (EventStore.on), separate from Store's own event bus (Store.on only sees a
  // brand new 'event' StoreEvent when Store.apply({type:'event'}) runs, never a markRead). So
  // AgentLayer must react to EventStore directly, re-deriving every sprite's class, or a read event
  // would leave a stale marker on screen until something else happened to resync the layer.
  it('adds the needs-you class for an agent with an unread event, and drops it once the event is read', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [agent({ id: 'a1' })] };
    const { root, overlay } = newOverlay();
    new AgentLayer(fakeScene(), store, overlay);

    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(false);

    store.events.add(worldEvent({ id: 'e1', agentId: 'a1' }));
    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(true);

    store.events.markRead('e1');
    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(false);
  });
});

// Overlay.layout projects a world point through the camera; with the camera at the origin and
// zoom 1 the element's transform carries the sprite's own world coordinates, which is what makes
// "the label followed the sprite" observable from a test.
const originCam = (): any => ({ worldView: { x: 0, y: 0 }, zoom: 1, width: 800, height: 600 });

describe('AgentLayer motion', () => {
  const cub = { projectId: '/w/p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19 };
  const busy = (since: number) => agent({ activity: { kind: 'terminal', since } });

  function motionHarness(a: Agent) {
    const store = new Store();
    store.state = { ...store.state, agents: [a], cubicles: [cub] };
    const { root, overlay } = newOverlay();
    const scene = fakeScene();
    const layer = new AgentLayer(scene, store, overlay);
    return { store, root, overlay, scene, layer };
  }

  // Records every point update() aims a sprite at. The tween list alone cannot see a re-aim: the
  // fake tween lands the sprite on its destination instantly, so a second walkTo to the point the
  // sprite already stands on takes walkTo's own under-1-pixel shortcut and starts no tween at all.
  // Real Phaser interpolates over hundreds of milliseconds, so there the sprite would still be in
  // transit and every re-aim would stop the walk in flight and start it over from wherever it had
  // got to, which is the bug this guards.
  function aimSpy(layer: AgentLayer, id: string) {
    const s = layer.sprites.get(id)!;
    const aims: { x: number; y: number }[] = [];
    const real = s.walkTo.bind(s);
    s.walkTo = (x: number, y: number, onDone?: () => void) => { aims.push({ x, y }); real(x, y, onDone); };
    return aims;
  }

  it('walks a settled agent to its prop, and does not re-aim on later frames', () => {
    const { scene, layer } = motionHarness(busy(0));
    const aims = aimSpy(layer, 'a1');
    const before = scene.tweenTargets.length;

    layer.update(SETTLE_MS - 1, true);
    expect(scene.tweenTargets.length).toBe(before);

    layer.update(SETTLE_MS, true);
    expect(scene.tweenTargets.at(-1)).toEqual(propPoint(cub, 'terminal'));

    // update() runs every frame. Re-aiming at the point it is already heading to would stop and
    // restart the tween on each one, and the sprite would never arrive at all.
    const after = aims.length;
    layer.update(SETTLE_MS + 16, true);
    layer.update(SETTLE_MS + 32, true);
    expect(aims.length).toBe(after);
    expect(scene.tweenTargets.length).toBe(before + 1);
  });

  it('lingers at the prop, then walks back when the activity stops', () => {
    const { store, scene, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, true);
    const seat = agent().position;

    store.apply({ type: 'agent:upsert', agent: agent() });
    layer.update(SETTLE_MS + RETURN_MS - 1, true);
    expect(scene.tweenTargets.at(-1)).toEqual(propPoint(cub, 'terminal'));

    layer.update(SETTLE_MS + RETURN_MS, true);
    expect(scene.tweenTargets.at(-1)).toEqual(seat);
  });

  it('keeps the name and bubble over the sprite rather than over the empty chair', () => {
    const { root, overlay, scene, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, true);
    const sprite = scene.madeSprites[0];
    overlay.layout(originCam());
    const el = root.querySelector('.ov') as HTMLElement;
    expect(sprite.x).toBe(propPoint(cub, 'terminal').x);
    expect(sprite.y).toBe(propPoint(cub, 'terminal').y);
    // The seat is (48, 100), so this transform is one a sprite left behind on its chair could
    // never produce.
    expect(el.style.transform).toBe(`translate(${sprite.x}px, ${sprite.y}px)`);
  });

  it('holds an agent at its seat when motion is disabled', () => {
    const { scene, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, false);
    expect(scene.tweenTargets).toEqual([]);
  });

  it('leaves an agent with no cubicle at its seat rather than throwing', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [busy(0)], cubicles: [] };
    const { overlay } = newOverlay();
    const scene = fakeScene();
    const layer = new AgentLayer(scene, store, overlay);
    expect(() => layer.update(SETTLE_MS, true)).not.toThrow();
    expect(scene.tweenTargets).toEqual([]);
  });

  it('drops its per-sprite motion state when an agent leaves, so nothing accumulates', () => {
    const { store, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, true);
    store.apply({ type: 'agent:remove', id: 'a1' });
    // Reaching into the private maps is the only way to see a leak that is otherwise invisible
    // until a long-lived world has churned through thousands of sessions.
    expect((layer as any).aimed.size).toBe(0);
    expect((layer as any).lastActivity.size).toBe(0);
  });
});
