// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { TILE, type Agent, type WorldEvent } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { AgentLayer, pickNearest, truncateName, shouldRemoveOverlay } from './agentLayer.js';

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
    tweens: { add: () => ({ stop() {} }) },
  };
  scene.madeSprites = sprites;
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
