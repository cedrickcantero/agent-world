import Phaser from 'phaser';
import { PLAYER_CHAR, WALK_SPEED, charFrame, dirFromVelocity, registerWalkAnims } from './config.js';
import { isTextEntryFocused } from '../ui/textEntry.js';

// Below this many world pixels of movement in one frame, the sprite counts as standing still.
// Arcade physics nudges a resting body by sub-pixel amounts while it rests against a collider, and
// that must never read as walking. A tween at WALK_SPEED covers about 2.7px per frame at 60fps, so
// real glide movement clears this by a wide margin.
const GLIDE_EPSILON = 0.5;

export class Avatar {
  readonly sprite: Phaser.Physics.Arcade.Sprite;
  private dir = 0;
  private readonly cursors: Phaser.Types.Input.Keyboard.CursorKeys;
  private readonly wasd: Record<'W' | 'A' | 'S' | 'D', Phaser.Input.Keyboard.Key>;
  // Set by WorldScene once both the avatar and its WalkDriver exist (they cannot be constructed in
  // either order without one needing the other first). Called every frame a movement key is held,
  // not just on the transition into being held, so the keyboard keeps winning over a walk that gets
  // (re)started while a key is already down. See WalkDriver.cancel() in clickToMove.ts.
  onMovementKey?: () => void;
  // Where the sprite was at the end of the previous update(), so this one can tell whether anything
  // moved it. See the glide branch in update().
  private lastX: number;
  private lastY: number;

  constructor(scene: Phaser.Scene, x: number, y: number) {
    registerWalkAnims(scene, PLAYER_CHAR);
    this.sprite = scene.physics.add.sprite(x, y, 'chars', charFrame(PLAYER_CHAR, 0, 1));
    this.sprite.setSize(12, 10).setOffset(2, 14).setCollideWorldBounds(true).setDepth(10);
    this.cursors = scene.input.keyboard!.createCursorKeys();
    // createCursorKeys() takes no enableCapture argument and always captures, so the arrow keys it
    // registers called preventDefault on every arrow press and the caret in a focused input could
    // not be moved. addKeys is asked not to capture, and clearCaptures() drops what the cursor keys
    // registered; the keys themselves keep reporting isDown exactly as before.
    this.wasd = scene.input.keyboard!.addKeys('W,A,S,D', false) as Avatar['wasd'];
    scene.input.keyboard!.clearCaptures();
    this.lastX = this.sprite.x;
    this.lastY = this.sprite.y;
  }

  get position() { return { x: this.sprite.x, y: this.sprite.y }; }

  update(): void {
    // How far the sprite actually moved since the last frame, whoever moved it. Read before
    // anything below writes velocity, and refreshed on every path out of this method so a frame
    // spent with focus in a text field cannot leave a stale reading behind for the next one.
    const movedX = this.sprite.x - this.lastX;
    const movedY = this.sprite.y - this.lastY;
    this.lastX = this.sprite.x;
    this.lastY = this.sprite.y;
    // The world holds still while the user types: Phaser's key state is live whatever has focus,
    // so without this a `d` typed into the launch form or a message box walked the avatar.
    if (isTextEntryFocused()) {
      this.sprite.setVelocity(0, 0);
      this.sprite.anims.stop();
      this.sprite.setFrame(charFrame(PLAYER_CHAR, this.dir, 1));
      return;
    }
    const left = this.cursors.left.isDown || this.wasd.A.isDown;
    const right = this.cursors.right.isDown || this.wasd.D.isDown;
    const up = this.cursors.up.isDown || this.wasd.W.isDown;
    const down = this.cursors.down.isDown || this.wasd.S.isDown;
    // Holding any movement key cancels an in-flight click-to-move walk immediately: the keyboard
    // always wins. Fires every frame a key is held (not just on press), so it also catches a walk
    // that started after the key was already down.
    if (left || right || up || down) this.onMovementKey?.();
    let vx = (right ? 1 : 0) - (left ? 1 : 0);
    let vy = (down ? 1 : 0) - (up ? 1 : 0);
    if (vx && vy) { vx *= Math.SQRT1_2; vy *= Math.SQRT1_2; }
    this.sprite.setVelocity(vx * WALK_SPEED, vy * WALK_SPEED);
    this.dir = dirFromVelocity(vx, vy, this.dir);
    if (vx || vy) this.sprite.anims.play(`c${PLAYER_CHAR}-walk-${this.dir}`, true);
    // Nothing held, yet the sprite moved: something else is tweening it -- a click-to-move walk
    // (WalkDriver, clickToMove.ts) or walkToNote's glide. Both write x/y directly and leave
    // velocity at zero, so without this branch the character slides across the floor frozen in its
    // idle frame. Reading the facing back out of the movement that actually happened means neither
    // of those callers has to tell the Avatar anything about itself.
    else if (Math.abs(movedX) > GLIDE_EPSILON || Math.abs(movedY) > GLIDE_EPSILON) {
      this.dir = dirFromVelocity(movedX, movedY, this.dir);
      this.sprite.anims.play(`c${PLAYER_CHAR}-walk-${this.dir}`, true);
    }
    else { this.sprite.anims.stop(); this.sprite.setFrame(charFrame(PLAYER_CHAR, this.dir, 1)); }
  }
}
