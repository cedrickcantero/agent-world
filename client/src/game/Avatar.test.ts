// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Avatar } from './Avatar.js';
import { WALK_SPEED } from './config.js';

// A scene stub with just the surface Avatar touches: the anims registry (already populated, so
// registerWalkAnims short circuits), a physics sprite that records the velocity it was given, and
// a keyboard plugin whose key objects the test flips by hand.
function fakeScene() {
  const cursors = { left: { isDown: false }, right: { isDown: false }, up: { isDown: false }, down: { isDown: false } };
  const wasd = { W: { isDown: false }, A: { isDown: false }, S: { isDown: false }, D: { isDown: false } };
  const sprite: any = {
    x: 0, y: 0, velocity: { x: 0, y: 0 },
    setSize() { return sprite; }, setOffset() { return sprite; },
    setCollideWorldBounds() { return sprite; }, setDepth() { return sprite; },
    setVelocity(x: number, y: number) { sprite.velocity = { x, y }; return sprite; },
    setFrame: vi.fn(() => sprite),
    anims: { play: vi.fn(), stop: vi.fn() },
  };
  const keyboard = {
    createCursorKeys: () => cursors,
    addKeys: () => wasd,
    addKey: () => ({ isDown: false }),
    clearCaptures: vi.fn(),
  };
  const scene: any = {
    anims: { exists: () => true, create: vi.fn() },
    physics: { add: { sprite: () => sprite } },
    input: { keyboard },
  };
  return { scene, cursors, wasd, sprite, keyboard };
}

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

describe('Avatar.update', () => {
  it('walks at the normal speed when no text field has focus', () => {
    const { scene, wasd, sprite } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    wasd.D.isDown = true;
    avatar.update();
    expect(sprite.velocity).toEqual({ x: WALK_SPEED, y: 0 });
    expect(sprite.anims.play).toHaveBeenCalled();
  });

  // The bug this pins: Phaser keeps its key state up to date while the user types into a form, so
  // typing a `d` into the launch form's directory field walked the avatar across the map.
  it('applies zero velocity and plays no walk animation while a text field has focus', () => {
    const { scene, wasd, sprite } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    const input = document.createElement('input');
    document.body.appendChild(input);
    made.push(input);
    input.focus();

    wasd.D.isDown = true;
    avatar.update();

    expect(sprite.velocity).toEqual({ x: 0, y: 0 });
    expect(sprite.anims.play).not.toHaveBeenCalled();
    expect(sprite.anims.stop).toHaveBeenCalled();
  });

  it('resumes walking once focus leaves the text field', () => {
    const { scene, wasd, sprite } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    const input = document.createElement('input');
    document.body.appendChild(input);
    made.push(input);
    input.focus();
    wasd.A.isDown = true;
    avatar.update();
    expect(sprite.velocity).toEqual({ x: 0, y: 0 });

    input.blur();
    avatar.update();
    expect(sprite.velocity).toEqual({ x: -WALK_SPEED, y: 0 });
  });

  // capture is what makes Phaser call preventDefault on a key, which is why arrow presses never
  // reached the caret of a focused input. The keys are still registered, just never captured.
  it('clears the keyboard captures it registered', () => {
    const { scene, keyboard } = fakeScene();
    new Avatar(scene, 0, 0);
    expect(keyboard.clearCaptures).toHaveBeenCalled();
  });
});
