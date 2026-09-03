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

  // Click-to-move and walkToNote both tween the sprite's x/y directly and leave velocity at zero,
  // so the keyless branch of update() is the only thing that can animate them. Without this the
  // character slid across the floor in its idle frame for the whole walk.
  it('plays the walk animation in the direction an external tween is moving the sprite', () => {
    const { scene, sprite } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    avatar.update();
    sprite.anims.play.mockClear();
    sprite.anims.stop.mockClear();

    sprite.x = 4; // a tween step to the right, no key held
    avatar.update();

    expect(sprite.anims.play).toHaveBeenCalledWith('c8-walk-2', true);
    expect(sprite.anims.stop).not.toHaveBeenCalled();
  });

  it('faces the way a vertical tween is moving the sprite', () => {
    const { scene, sprite } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    avatar.update();
    sprite.anims.play.mockClear();

    sprite.y = -4; // upward
    avatar.update();

    expect(sprite.anims.play).toHaveBeenCalledWith('c8-walk-3', true);
  });

  // The epsilon exists for this: arcade physics nudges a body resting against a collider by
  // sub-pixel amounts, and a standing avatar must keep standing.
  it('stays idle when the sprite only drifts by a sub-pixel amount', () => {
    const { scene, sprite } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    avatar.update();
    sprite.anims.play.mockClear();

    sprite.x = 0.1;
    avatar.update();

    expect(sprite.anims.play).not.toHaveBeenCalled();
    expect(sprite.anims.stop).toHaveBeenCalled();
  });

  it('lets a held key win over a tween moving the sprite the other way', () => {
    const { scene, wasd, sprite } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    avatar.update();
    sprite.anims.play.mockClear();

    sprite.x = -4;      // a walk still tweening left
    wasd.D.isDown = true; // while the user holds right
    avatar.update();

    expect(sprite.velocity).toEqual({ x: WALK_SPEED, y: 0 });
    expect(sprite.anims.play).toHaveBeenCalledWith('c8-walk-2', true);
  });

  // WorldScene assigns this to WalkDriver.cancel(). It fires on every frame a key is held, not only
  // on the press, so a walk started while the key was already down is cancelled too.
  it('notifies onMovementKey every frame a movement key is held', () => {
    const { scene, wasd } = fakeScene();
    const avatar = new Avatar(scene, 0, 0);
    const cancel = vi.fn();
    avatar.onMovementKey = cancel;

    avatar.update();
    expect(cancel).not.toHaveBeenCalled();

    wasd.W.isDown = true;
    avatar.update();
    avatar.update();
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  // capture is what makes Phaser call preventDefault on a key, which is why arrow presses never
  // reached the caret of a focused input. The keys are still registered, just never captured.
  it('clears the keyboard captures it registered', () => {
    const { scene, keyboard } = fakeScene();
    new Avatar(scene, 0, 0);
    expect(keyboard.clearCaptures).toHaveBeenCalled();
  });
});
