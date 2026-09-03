import type Phaser from 'phaser';
import type { Note } from '@agent-world/shared';

export class ShelfSprite {
  readonly id: string;
  readonly sprite: Phaser.Physics.Arcade.Sprite;
  note: Note;
  constructor(group: Phaser.Physics.Arcade.StaticGroup, note: Note) {
    this.id = note.id; this.note = note;
    this.sprite = group.create(note.position.x, note.position.y, 'shelves', 0) as Phaser.Physics.Arcade.Sprite;
    this.sprite.setDepth(4).refreshBody();
  }
  apply(note: Note) {
    this.note = note;
    if (note.position.x !== this.sprite.x || note.position.y !== this.sprite.y) this.sprite.setPosition(note.position.x, note.position.y).refreshBody();
  }
  setHighlight(on: boolean) { this.sprite.setFrame(on ? 1 : 0); }
  destroy() { this.sprite.destroy(); }
}
