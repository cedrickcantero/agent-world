// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { TILE, type Agent } from '@agent-world/shared';
// Type only: the value comes from the dynamic import below, after the Phaser mock is in place.
import type { AgentSprite as AgentSpriteType } from './AgentSprite.js';

// Phaser is mocked away entirely, the same way WorldScene.travel.test.ts does it: importing the
// real one boots device detection that needs a canvas 2d context jsdom does not provide. Only two
// things are reachable from update() here -- the base class, and the JustDown helper, which is
// pinned to false so no key is ever "just pressed" and the interaction branch under test is the
// only thing the frame does.
vi.mock('phaser', () => ({
  default: {
    Scene: class { constructor(_key?: unknown) {} },
    Input: { Keyboard: { JustDown: () => false } },
  },
}));

const { WorldScene } = await import('./WorldScene.js');
const { AgentSprite } = await import('./AgentSprite.js');

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', kind: 'session', name: 'demo-ab12', project: 'demo', cwd: '/w/demo',
  startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [],
  messageable: false, owned: false, spriteIndex: 0, position: { x: 64, y: 64 }, ...over,
});

/**
 * One frame of WorldScene.update without a Phaser game.
 *
 * Built off the prototype, like WorldScene.travel.test.ts's own harness, with every collaborator
 * update() reaches stubbed. The AgentSprite is likewise built off its prototype rather than
 * constructed: the branch under test is `near instanceof AgentSprite`, so it has to be a real
 * instance, but none of the constructor's Phaser work is wanted here.
 */
function harness(spriteAt: { x: number; y: number }) {
  const sprite = Object.create(AgentSprite.prototype) as AgentSpriteType;
  (sprite as { agent: Agent }).agent = agent();
  (sprite as { sprite: { x: number; y: number } }).sprite = { ...spriteAt };
  (sprite as { setHighlight: (on: boolean) => void }).setHighlight = () => {};

  const overlay = { setHint: vi.fn(), layout: vi.fn() };
  const scene = Object.create(WorldScene.prototype) as never as {
    update: (time: number, delta: number) => void;
  } & Record<string, unknown>;
  Object.assign(scene, {
    ready: true,
    overlay,
    avatarRef: { position: { x: 0, y: 0 }, update: () => {} },
    // Own properties shadowing prototype privates that touch a camera this instance does not have.
    edgePan: () => {},
    walker: { update: () => {} },
    minimap: { update: () => {} },
    agentLayer: { update: () => {}, nearest: () => sprite },
    libraryLayer: { nearest: () => null, updateFocus: () => {} },
    cameras: { main: {} },
    keyE: {}, keyEsc: {}, keySpace: {}, keySlash: {}, keyN: {},
    motionEnabled: () => true,
    // Object.create bypasses WorldScene's own class-field initializer (see WorldScene.ts), so this
    // harness has to stub it directly, same as motionEnabled just above: replayNow is new as of
    // Task 3, and every field update() reads has to be present on this bare prototype object or the
    // call throws instead of falling back to Date.now().
    replayNow: () => null,
  });
  return { scene, sprite: sprite as unknown as { sprite: { x: number; y: number } }, overlay };
}

// FINDING: the interaction hint was written only inside `if (near !== this.highlighted)`, so it was
// pinned to wherever the sprite happened to be standing on the frame it was first highlighted. That
// was harmless while sprites never moved. Now a highlighted agent walks to a prop while it works
// (props.ts), and the "E open X" label detached from it and drifted until the highlight changed.
describe('WorldScene interaction hint', () => {
  it('places the hint under the sprite on the frame it is highlighted', () => {
    const { scene, overlay } = harness({ x: 100, y: 100 });
    scene.update(0, 16);
    expect(overlay.setHint).toHaveBeenLastCalledWith('E  open demo-ab12', 100, 100 + TILE);
  });

  it('keeps the hint under the sprite as it walks, with the highlight unchanged', () => {
    const { scene, sprite, overlay } = harness({ x: 100, y: 100 });
    scene.update(0, 16);

    // The same sprite, still the highlighted one, now somewhere else: this is the frame the old
    // code skipped entirely, because `near === this.highlighted`.
    sprite.sprite.x = 300;
    sprite.sprite.y = 420;
    scene.update(16, 16);

    expect(overlay.setHint).toHaveBeenLastCalledWith('E  open demo-ab12', 300, 420 + TILE);
  });

  it('clears the hint when nothing is in range', () => {
    const { scene, overlay } = harness({ x: 100, y: 100 });
    scene.update(0, 16);
    (scene.agentLayer as { nearest: () => unknown }).nearest = () => null;
    scene.update(16, 16);
    expect(overlay.setHint).toHaveBeenLastCalledWith(null);
  });
});
