import Phaser from 'phaser';
import { LIBRARY_GAP, TILE, type Note } from '@agent-world/shared';
import type { Store, StoreEvent } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';
import { ShelfSprite } from './ShelfSprite.js';
import { LinkLayer } from './LinkLayer.js';
import { LIBRARY_FOCUS_RADIUS, NOTE_NAME_CAP } from './config.js';
import { pickNearest } from './AgentLayer.js';
import { shortFolderLabel } from '../ui/core/labels.js';

// `title` carries the folder's full path (or the vault name, for the root group), so relabel()
// can put it on a title attribute for hover -- `name` alone is the short, collision-resolved
// label from shortFolderLabel() and is not always enough to identify the folder on sight.
export interface LabelSpec { id: string; x: number; y: number; name: string; title: string; cls: 'label-item' }
export interface SignSpec { id: string; x: number; y: number; name: string; cls: 'sign-item' }

// Pure grouping decision behind relabel(), extracted so it is testable without Phaser: for each
// (vaultId, folder) pair, the label sits one tile above the topmost note in that group, breaking
// ties by leftmost x. A root folder ('') has no name of its own, so its label falls back to the
// vault name (or the vault id if the vault is unknown). Every other folder's label is shortened
// by shortFolderLabel() against every folder sharing its vault, which is what keeps the largest
// vault's twelve `projects/...` groups (see labels.ts) apart instead of collapsing into the same
// truncated text.
// A vault gets a sign, two tiles above its first folder group at the library's left column, only
// when it has at least one non-root folder -- a vault with only a root folder has nothing to
// distinguish, so no sign is shown.
export function computeLibraryLabels(
  notes: Pick<Note, 'vaultId' | 'folder' | 'position'>[],
  vaultName: Map<string, string>,
  libX: number,
  tile: number,
): { labels: LabelSpec[]; signs: SignSpec[] } {
  const groups = new Map<string, { vaultId: string; folder: string; x: number; y: number }>();
  for (const n of notes) {
    const key = `${n.vaultId} ${n.folder}`;
    const g = groups.get(key);
    if (!g || n.position.y < g.y || (n.position.y === g.y && n.position.x < g.x)) groups.set(key, { vaultId: n.vaultId, folder: n.folder, x: n.position.x, y: n.position.y });
  }
  const foldersByVault = new Map<string, string[]>();
  for (const g of groups.values()) {
    const list = foldersByVault.get(g.vaultId);
    if (list) { if (!list.includes(g.folder)) list.push(g.folder); } else foldersByVault.set(g.vaultId, [g.folder]);
  }
  const labels: LabelSpec[] = [];
  const firstByVault = new Map<string, number>();
  const hasFolders = new Set<string>();
  for (const [key, g] of groups) {
    const vaultDisplayName = vaultName.get(g.vaultId) ?? g.vaultId;
    const siblings = foldersByVault.get(g.vaultId) ?? [g.folder];
    const name = shortFolderLabel(g.folder, siblings, vaultDisplayName);
    labels.push({ id: `label:${key}`, x: g.x, y: g.y - tile, name, title: g.folder || vaultDisplayName, cls: 'label-item' });
    firstByVault.set(g.vaultId, Math.min(firstByVault.get(g.vaultId) ?? Infinity, g.y));
    if (g.folder) hasFolders.add(g.vaultId);
  }
  const signs: SignSpec[] = [];
  for (const [vaultId, y] of firstByVault) {
    if (!hasFolders.has(vaultId)) continue;
    signs.push({ id: `sign:${vaultId}`, x: libX * tile + tile / 2, y: y - 2 * tile, name: vaultName.get(vaultId) ?? vaultId, cls: 'sign-item' });
  }
  return { labels, signs };
}

// Pure distance filter behind LibraryLayer's focus tracking, extracted so it is testable without
// Phaser: which notes sit within `radius` world px of (x, y). Inclusive at the boundary, same
// convention as pickNearest()'s radius check in AgentLayer.ts. A link (see LinkLayer.redraw) is
// only a candidate to draw when both its endpoints are in this set (plus whatever is pinned --
// see LibraryLayer.updateFocus). Note *names* are gated separately, by selectVisibleNoteNames()
// below, not by this set -- see that function's comment for why. Folder labels and vault signs
// are unaffected by either, since they are the map and stay visible however far the avatar is.
export function notesInFocus(notes: Pick<Note, 'id' | 'position'>[], x: number, y: number, radius: number): Set<string> {
  const ids = new Set<string>();
  for (const n of notes) if (Math.hypot(n.position.x - x, n.position.y - y) <= radius) ids.add(n.id);
  return ids;
}

// Pure selection behind LibraryLayer's note-*name* gating, extracted so it is testable without
// Phaser. Deliberately separate from notesInFocus() above, which still gates the wikilink lines
// by distance and is unchanged: a radius cannot gate names, because real note titles are
// sentences, not short ids ("Account takeover prevention" renders roughly 190px wide at the
// default zoom, on shelves 48px apart), so any radius wide enough to show more than about two
// names in a dense row smears them into each other regardless of how tight it is. This instead
// always includes the pinned ids (the currently highlighted shelf, the open panel's note, in
// whatever order the caller passes them) that actually exist among `notes`, then fills any
// remaining slots with the nearest other notes to (x, y), nearest first, until `cap` is reached.
// A dense row can therefore never show more than `cap` names, however many notes it actually has.
export function selectVisibleNoteNames(
  notes: Pick<Note, 'id' | 'position'>[],
  x: number,
  y: number,
  pinned: Iterable<string>,
  cap: number,
): Set<string> {
  const known = new Set(notes.map((n) => n.id));
  const ids = new Set<string>();
  for (const id of pinned) {
    if (ids.size >= cap) break;
    if (known.has(id)) ids.add(id);
  }
  const rest = notes
    .filter((n) => !ids.has(n.id))
    .map((n) => ({ id: n.id, d: Math.hypot(n.position.x - x, n.position.y - y) }))
    .sort((a, b) => a.d - b.d);
  for (const n of rest) {
    if (ids.size >= cap) break;
    ids.add(n.id);
  }
  return ids;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export class LibraryLayer {
  readonly group: Phaser.Physics.Arcade.StaticGroup;
  readonly shelves = new Map<string, ShelfSprite>();
  private links: LinkLayer;
  private labelIds = new Set<string>();
  private off: () => void;
  // Notes currently in focus: within LIBRARY_FOCUS_RADIUS of the avatar, plus whatever updateFocus()
  // was last told to pin (the highlighted shelf, the open panel's note target). Drives which links
  // draw (see LinkLayer.redraw); never touches store.state.notes or the shelves/group themselves.
  private focusIds = new Set<string>();
  // Notes whose *name* is currently shown: the cap-limited selectVisibleNoteNames() result, kept
  // deliberately separate from focusIds above -- see that function's own comment for why a radius
  // cannot do this job. Drives which shelf names draw.
  private nameIds = new Set<string>();
  // What the last updateFocus() call was given: avatar position, note count and pinned ids. The
  // answer is a pure function of those three, so a frame where none of them moved -- standing
  // still, which is most frames -- can return without touching anything at all. Cleared in sync()
  // because the note list itself can change under a stable count (a note renamed, or laid out at
  // a new position), which would otherwise leave both sets stale until the avatar next moved.
  private lastInput: string | null = null;
  // Note count as of the last sync(), so the early return above can be decided without reading
  // the store at all. The count can only change through a store event, which always runs sync().
  private noteCount = 0;

  constructor(scene: Phaser.Scene, private store: Store, private overlay: Overlay) {
    this.group = scene.physics.add.staticGroup();
    this.links = new LinkLayer(scene);
    this.off = store.on((e) => this.onEvent(e));
    this.sync();
  }

  private onEvent(e: StoreEvent) {
    if (e.type === 'snapshot' || e.type === 'map' || e.type === 'note:upsert' || e.type === 'note:remove') this.sync();
  }

  private sync() {
    this.lastInput = null;
    const notes = this.store.state.notes;
    this.noteCount = notes.length;
    const live = new Set(notes.map((n) => n.id));
    for (const [id, s] of this.shelves) if (!live.has(id)) { s.destroy(); this.shelves.delete(id); this.overlay.remove(`note:${id}`); }
    for (const n of notes) {
      let s = this.shelves.get(n.id);
      if (!s) { s = new ShelfSprite(this.group, n); this.shelves.set(n.id, s); } else s.apply(n);
      this.overlay.set(`note:${n.id}`, { x: n.position.x, y: n.position.y, name: this.nameIds.has(n.id) ? n.title : undefined, dy: 4, cls: 'shelf', spacingPx: TILE });
    }
    this.links.redraw(notes, this.store.state.links, this.focusIds);
    this.relabel(notes);
  }

  // Called every frame from WorldScene.update() with the avatar's position and the note ids that
  // must stay visible regardless of distance (the currently highlighted shelf, the open panel's
  // note target). Three tiers of work, each skipped when its own input has not moved:
  //
  //  1. Nothing at all when the avatar, the note count and the pinned ids are all unchanged --
  //     standing still is most frames, and it used to cost two O(notes) scans plus a sort of the
  //     whole library (288 notes in the largest vault) on every one of them.
  //  2. notesInFocus() still gates the links exactly as before, redrawing them (up to 2271
  //     segments) only when the focus set itself changed.
  //  3. selectVisibleNoteNames() separately gates the names, and only the notes that actually
  //     entered or left the visible set are rewritten -- at most a couple, where the whole
  //     library used to be rewritten for a one-note change.
  updateFocus(x: number, y: number, pinned: Iterable<string>): void {
    const pinnedIds = [...pinned];
    const input = `${x},${y},${this.noteCount},${pinnedIds.join(' ')}`;
    if (input === this.lastInput) return;
    this.lastInput = input;
    const notes = this.store.state.notes;

    const nextFocus = notesInFocus(notes, x, y, LIBRARY_FOCUS_RADIUS);
    for (const id of pinnedIds) nextFocus.add(id);
    if (!setsEqual(nextFocus, this.focusIds)) {
      this.focusIds = nextFocus;
      this.links.redraw(notes, this.store.state.links, this.focusIds);
    }

    const nextNames = selectVisibleNoteNames(notes, x, y, pinnedIds, NOTE_NAME_CAP);
    if (!setsEqual(nextNames, this.nameIds)) {
      const changed = new Set<string>();
      for (const id of nextNames) if (!this.nameIds.has(id)) changed.add(id);
      for (const id of this.nameIds) if (!nextNames.has(id)) changed.add(id);
      this.nameIds = nextNames;
      for (const n of notes) {
        if (!changed.has(n.id) || !this.shelves.has(n.id)) continue;
        this.overlay.set(`note:${n.id}`, { x: n.position.x, y: n.position.y, name: this.nameIds.has(n.id) ? n.title : undefined, dy: 4, cls: 'shelf', spacingPx: TILE });
      }
    }
  }

  private relabel(notes: Note[]) {
    for (const id of this.labelIds) this.overlay.remove(id);
    this.labelIds.clear();
    const vaultName = new Map(this.store.state.vaults.map((v) => [v.id, v.name]));
    // The library sits at dividerX + LIBRARY_GAP, not a fixed tile index: the divider itself
    // moves when the server's office cubicle block grows past its minimum width (more than one
    // or two configured projects), and a hardcoded column here silently detaches the vault signs
    // from their shelves once that happens, since the shelves themselves come from the server at
    // their true position.
    const libX = this.store.state.map.dividerX + LIBRARY_GAP;
    const { labels, signs } = computeLibraryLabels(notes, vaultName, libX, TILE);
    // name/title pass through raw, matching every other overlay.set() call in this file (see
    // sync()): Overlay's sinks are textContent/the title property, both plain text, never
    // innerHTML, so pre-escaping here would show literal `&#39;` etc. instead of the real
    // character (see Overlay's own comment).
    for (const l of labels) { this.overlay.set(l.id, { x: l.x, y: l.y, name: l.name, title: l.title, cls: l.cls }); this.labelIds.add(l.id); }
    for (const s of signs) { this.overlay.set(s.id, { x: s.x, y: s.y, name: s.name, cls: s.cls }); this.labelIds.add(s.id); }
  }

  nearest(x: number, y: number, radius: number): ShelfSprite | null {
    const candidates = [...this.shelves.values()].map((s) => ({ x: s.sprite.x, y: s.sprite.y, sprite: s }));
    return pickNearest(candidates, x, y, radius)?.sprite ?? null;
  }

  destroy() { this.off(); this.links.destroy(); }
}
