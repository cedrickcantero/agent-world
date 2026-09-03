import Phaser from 'phaser';
import { PLAYER_CHAR, WALK_SPEED, charFrame, dirFromVelocity, registerWalkAnims } from './config.js';
import { isTextEntryFocused } from '../ui/textEntry.js';

export class Avatar {
  readonly sprite: Phaser.Physics.Arcade.Sprite;
  private dir = 0;
  private readonly cursors: Phaser.Types.Input.Keyboard.CursorKeys;
  private readonly wasd: Record<'W' | 'A' | 'S' | 'D', Phaser.Input.Keyboard.Key>;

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
  }

  get position() { return { x: this.sprite.x, y: this.sprite.y }; }

  update(): void {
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
    let vx = (right ? 1 : 0) - (left ? 1 : 0);
    let vy = (down ? 1 : 0) - (up ? 1 : 0);
    if (vx && vy) { vx *= Math.SQRT1_2; vy *= Math.SQRT1_2; }
    this.sprite.setVelocity(vx * WALK_SPEED, vy * WALK_SPEED);
    this.dir = dirFromVelocity(vx, vy, this.dir);
    if (vx || vy) this.sprite.anims.play(`c${PLAYER_CHAR}-walk-${this.dir}`, true);
    else { this.sprite.anims.stop(); this.sprite.setFrame(charFrame(PLAYER_CHAR, this.dir, 1)); }
  }
}
