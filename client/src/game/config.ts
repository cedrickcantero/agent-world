import Phaser from 'phaser';

// TILE and the slot width live in @agent-world/shared and are imported directly wherever they are
// needed: the server places everything on that grid and the client measures label widths against
// it, so a second copy here could only ever drift out of agreement with the positions it is
// measuring.
export const INTERACT_RADIUS = 48;
// Which links LinkLayer draws: a link needs BOTH endpoints within this distance of the avatar to
// be drawn at all (see shouldDrawLink() in LinkLayer.ts). Keeps the library readable at real
// scale (176-288 notes, 2271 wikilink lines in the largest vault) by showing only the connections
// between notes actually near the avatar, not every distant note a nearby hub happens to mention.
// Not used for note *names* any more -- see NOTE_NAME_CAP below and selectVisibleNoteNames() in
// LibraryLayer.ts: real note titles are sentences (not short ids), so a radius wide enough to
// show more than about two names in a dense row smears them together regardless of how tight it
// is. See notesInFocus() in LibraryLayer.ts.
export const LIBRARY_FOCUS_RADIUS = 260;
// Hard ceiling on how many shelf *names* (not links) can be visible at once: the currently
// highlighted shelf, the open panel's note (if any), and the nearest others up to this count.
// Unlike LIBRARY_FOCUS_RADIUS, this is not a distance -- it is a count, so a dense row can never
// smear no matter how close together its shelves are or where the avatar stands. See
// selectVisibleNoteNames() in LibraryLayer.ts.
export const NOTE_NAME_CAP = 4;
export const ZOOM_MIN = 0.75;
export const ZOOM_MAX = 2;
export const ZOOM_DEFAULT = 1.5;
export const PLAYER_CHAR = 8;
export const WALK_SPEED = 160;
export const FRAME_W = 16;
export const FRAME_H = 24;

export const charFrame = (c: number, dir: number, frame: number) => c * 12 + dir * 3 + frame;

export function registerWalkAnims(scene: Phaser.Scene, c: number): void {
  for (let dir = 0; dir < 4; dir++) {
    const key = `c${c}-walk-${dir}`;
    if (scene.anims.exists(key)) continue;
    scene.anims.create({
      key,
      frames: [0, 1, 2, 1].map((f) => ({ key: 'chars', frame: charFrame(c, dir, f) })),
      frameRate: 8,
      repeat: -1,
    });
  }
}

export function dirFromVelocity(vx: number, vy: number, fallback: number): number {
  if (vx === 0 && vy === 0) return fallback;
  if (Math.abs(vx) > Math.abs(vy)) return vx < 0 ? 1 : 2;
  return vy < 0 ? 3 : 0;
}
