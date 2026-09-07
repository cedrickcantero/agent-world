// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { TILE, type Agent } from '@agent-world/shared';
import { Store } from '../state/store.js';
import type { WorldScene as WorldSceneType } from './WorldScene.js';

// Phaser is mocked away entirely. Importing the real one boots its device detection, which needs a
// canvas 2d context jsdom does not provide, and none of it is reachable from travelTo: the only
// thing needed at import time is a base class for WorldScene to extend.
vi.mock('phaser', () => ({ default: { Scene: class { constructor(_key?: unknown) {} } } }));

const { WorldScene } = await import('./WorldScene.js');

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', kind: 'session', name: 'demo-ab12', project: 'demo', cwd: '/w/demo',
  startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [],
  messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 }, ...over,
});

const at = (tx: number, ty: number) => ({ x: tx * TILE + TILE / 2, y: ty * TILE + TILE / 2 });

/**
 * travelTo without a Phaser game.
 *
 * WorldScene extends Phaser.Scene and cannot be constructed outside a running game, but travelTo
 * itself only reads the store, the agent layer's sprite map and the avatar's position, and only
 * writes through the walker and the camera helpers. Building the instance off the prototype and
 * filling in those collaborators is what makes the routing decision testable at all: the choice of
 * WHICH point to route to is the whole of finding 5, and no pure module sees it.
 */
function harness(opts: { agents: Agent[]; spritePositions: Record<string, { x: number; y: number }>; avatar: { x: number; y: number } }) {
  const store = new Store();
  store.state.agents = opts.agents;
  // A floor big enough to walk across, with no divider column in the way (dividerX -1 matches no
  // tile) so the routing assertions are about the target point and nothing else.
  store.state.map = { width: 40, height: 20, dividerX: -1 };
  const scene = Object.create(WorldScene.prototype) as any;
  scene.store = store;
  scene.agentLayer = {
    sprites: new Map(Object.entries(opts.spritePositions).map(([id, p]) => [id, { sprite: { x: p.x, y: p.y } }])),
  };
  scene.avatarRef = { position: opts.avatar };
  scene.walker = { walk: vi.fn(), cancel: vi.fn() };
  scene.panel = { open: vi.fn() };
  // Own properties shadowing the prototype's private methods: both touch a camera this instance
  // does not have.
  scene.followAvatar = vi.fn();
  scene.lookAt = vi.fn();
  return { scene: scene as WorldSceneType, store, walker: scene.walker, panel: scene.panel, lookAt: scene.lookAt };
}

describe('WorldScene.travelTo', () => {
  // The bug: AgentSprite spawns at the map edge and tweens to its desk, re-tweening on every
  // position change, so sprite.sprite.x/y during that walk-in is the doorway it came through.
  // Routing there landed the avatar nowhere near the agent, outside INTERACT_RADIUS, so E did
  // nothing on arrival, which is the one thing travel promises.
  it('routes to the agent settled position, not to where its sprite happens to be mid-tween', () => {
    const { scene, walker } = harness({
      agents: [agent({ id: 'a1', position: at(20, 10) })],
      spritePositions: { a1: at(1, 1) },
      avatar: at(2, 10),
    });
    scene.travelTo('a1');
    const path = walker.walk.mock.calls[0][0];
    // One tile short of the settled tile, which is what puts the avatar inside INTERACT_RADIUS.
    expect(path.at(-1)).toEqual({ x: 19, y: 10 });
  });

  it('opens the agent panel on arrival', () => {
    const { scene, walker, panel } = harness({
      agents: [agent({ id: 'a1', position: at(10, 10) })],
      spritePositions: { a1: at(10, 10) },
      avatar: at(2, 10),
    });
    scene.travelTo('a1');
    walker.walk.mock.calls[0][1].onArrive();
    expect(panel.open).toHaveBeenCalledWith({ kind: 'agent', id: 'a1' });
  });

  // How N clears the pill: arriving is what reads the events, and main.ts hands the callback in.
  // Without it N walked you through the whole backlog and left every count exactly as it was, so a
  // second press with one needy agent went straight back to the same one.
  it('calls the caller arrival hook once the panel is open', () => {
    const onArrive = vi.fn();
    const { scene, walker, panel } = harness({
      agents: [agent({ id: 'a1', position: at(10, 10) })],
      spritePositions: { a1: at(10, 10) },
      avatar: at(2, 10),
    });
    scene.travelTo('a1', onArrive);
    walker.walk.mock.calls[0][1].onArrive();
    expect(panel.open).toHaveBeenCalled();
    expect(onArrive).toHaveBeenCalledTimes(1);
  });

  // A session can end mid-trip. Nothing was read, because nothing was shown.
  it('opens nothing and reads nothing when the agent has left by the time you arrive', () => {
    const onArrive = vi.fn();
    const { scene, walker, panel } = harness({
      agents: [agent({ id: 'a1', position: at(10, 10) })],
      spritePositions: { a1: at(10, 10) },
      avatar: at(2, 10),
    });
    scene.travelTo('a1', onArrive);
    (scene as any).agentLayer.sprites.delete('a1');
    walker.walk.mock.calls[0][1].onArrive();
    expect(panel.open).not.toHaveBeenCalled();
    expect(onArrive).not.toHaveBeenCalled();
  });

  it('does nothing at all for an agent the store has never heard of', () => {
    const { scene, walker, lookAt } = harness({ agents: [], spritePositions: {}, avatar: at(2, 10) });
    scene.travelTo('gone');
    expect(walker.walk).not.toHaveBeenCalled();
    expect(lookAt).not.toHaveBeenCalled();
  });
});
