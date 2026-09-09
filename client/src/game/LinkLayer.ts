import Phaser from 'phaser';
import type { Note, NoteLink } from '@agent-world/shared';

// Pure focus rule behind LinkLayer.redraw, extracted so it is testable without Phaser: a link
// draws only when BOTH endpoints are in focus (see LibraryLayer.ts's notesInFocus/updateFocus),
// not merely one. The largest vault's hub notes carry well over a hundred links each, so an
// either-endpoint rule fans lines across the entire library the moment the avatar nears one
// (measured in the real vault: 439 lines drawn standing in projects/meridian/concepts). Requiring
// both endpoints turns
// it into a readable local neighbourhood -- 27 lines at that same spot -- and is also the more
// useful picture: it shows how the notes actually near you connect to each other, rather than
// every distant note a nearby hub happens to mention.
export function shouldDrawLink(link: Pick<NoteLink, 'from' | 'to'>, focusIds: ReadonlySet<string>): boolean {
  return focusIds.has(link.from) && focusIds.has(link.to);
}

export class LinkLayer {
  private g: Phaser.GameObjects.Graphics;
  constructor(scene: Phaser.Scene) { this.g = scene.add.graphics().setDepth(1); }
  redraw(notes: Note[], links: NoteLink[], focusIds: Set<string>) {
    const pos = new Map(notes.map((n) => [n.id, n.position]));
    this.g.clear();
    this.g.lineStyle(1, 0x9c8f70, 0.35);
    for (const l of links) {
      if (!l.resolved) continue;
      if (!shouldDrawLink(l, focusIds)) continue;
      const a = pos.get(l.from), b = pos.get(l.to);
      if (!a || !b) continue;
      this.g.lineBetween(a.x, a.y - 8, b.x, b.y - 8);
    }
  }
  destroy() { this.g.destroy(); }
}
