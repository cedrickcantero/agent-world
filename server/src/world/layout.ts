import { join } from 'node:path';
import { LIBRARY_GAP, SLOT_W, TILE, normalizePathForCompare } from '@agent-world/shared';
import type { Activity, Agent, Cubicle, Desk, MapDimensions, Note, Position, Vault } from '@agent-world/shared';
import { pathKey } from '../paths.js';

const FLOOR_X = 2, FLOOR_Y = 3, FLOOR_COLS = 8, DIVIDER_X_MIN = 23, SHELVES_PER_ROW = 24, MIN_H = 20;

// The subagent fan under one seat (see assignAgents below): 4 columns of TILE/2, wrapping onto a
// second row of TILE after that, capped at 2 rows total (a session's 9th+ subagent starts reusing
// the same 8 points -- a pre-existing phase 4 property this file does not change). So relative to
// its own parent seat, a subagent's offset is always one of exactly 8 points: x in
// {0, TILE/2, TILE, 3*TILE/2}, y in {TILE, 2*TILE}. Together with the seat's own point (its own
// offset (0, 0) from itself), that is the complete, bounded set of points one seat -- itself plus
// every subagent it will ever have -- can ever occupy, relative to where that seat sits. Read here
// so the cubicle sizing below can reason about it precisely.
const SUBAGENT_FAN_COLS = 4;
const SUBAGENT_MAX_DX = (SUBAGENT_FAN_COLS - 1) * (TILE / 2); // widest a subagent fan reaches, x
const SUBAGENT_MAX_DY = TILE * 2; // deepest a subagent fan reaches, y

// Cubicle geometry: one office room per configured project, arranged in its own grid on the floor
// (a wider grid than the desk-only layout it replaces, because a room needs wall tiles and a
// corridor to walk through, not just a bare slot). `CUB_W`/`CUB_H` include the surrounding wall
// ring; the desk sits DESK_OFFSET tiles in from the top-left corner, which leaves one clear tile
// above and to its left.
const CUB_W = 13, CUB_H = 16;
// Corridor tiles between adjacent cubicles (and between the cubicle block and the library
// divider), wide enough to stand in and walk through a doorway.
const CUB_GAP = 2;
const CUBICLE_COLS = 4;
const DESK_OFFSET_X = 2, DESK_OFFSET_Y = 2;

// How far right/down of the desk a seat (or its subagent fan) can sit and still keep one clear
// tile before the far wall: the wall column/row itself, plus the interior tile touching it, plus
// the clearance tile, are all off limits, which is 3 tiles from the wall; DESK_OFFSET_X/Y of that
// is already spent getting from the corner to the desk.
const MAX_FAN_DX = (CUB_W - 3 - DESK_OFFSET_X) * TILE;
const MAX_FAN_DY = (CUB_H - 3 - DESK_OFFSET_Y) * TILE;

// A second concurrent session at one desk is not walked out along a diagonal from the first
// (phase 4's original approach, and this file's own first cubicle-sizing attempt): both put
// unrelated seats close enough together that one seat's subagent fan (up to SUBAGENT_MAX_DX/DY
// away from ITS seat) could land exactly on a neighbouring seat's own point, or on that
// neighbour's subagent fan -- two sessions in one project with a couple of subagents between them
// is already enough to trigger it, which is this codebase's own definition of the ordinary case,
// not an edge case. (Two different seats' subagent fans landing on each other was never actually
// safe once the seat fan is wrapped to fit a fixed-size room -- see the wrap below -- because
// wrapping breaks the single-diagonal argument phase 4 relied on to rule this out.)
//
// SEAT_CELL_W/H fixes this by treating each seat's full reachable set -- its own point plus its
// entire subagent fan, the bounded 9-point set described above, spanning x in [0, SUBAGENT_MAX_DX]
// and y in [0, SUBAGENT_MAX_DY] relative to the seat -- as one indivisible cell, and spacing
// seats far enough apart that no two cells can ever overlap: SEAT_CELL_W is strictly more than
// SUBAGENT_MAX_DX, and SEAT_CELL_H strictly more than SUBAGENT_MAX_DY. Two seats at grid positions
// (c1, r1) != (c2, r2) then only share a point if c1 * SEAT_CELL_W + dx1 = c2 * SEAT_CELL_W + dx2
// for some dx1, dx2 in the seat's local x-range, which -- because that range is strictly narrower
// than SEAT_CELL_W -- forces c1 = c2, and likewise r1 = r2 for y; that is, two DISTINCT seats can
// never collide, at any local offset either one of them is fanning out to. (SEAT_DX/SEAT_DY, the
// old close diagonal step, are gone: seats are visibly further apart now, which is the direct,
// necessary cost of this guarantee -- there is no way to keep sessions "compact" near the desk and
// also keep their subagent fans provably disjoint from a neighbour's.)
const SEAT_CELL_W = TILE * 2; // 64px, > SUBAGENT_MAX_DX (48px)
const SEAT_CELL_H = TILE * 3; // 96px, > SUBAGENT_MAX_DY (64px)

// Wrapping the seat index into a SEAT_COLS x SEAT_ROWS grid (rather than growing one row or column
// forever) keeps every seat, and every seat's own subagent fan, strictly inside the cubicle for
// any seat count up to SEAT_COLS * SEAT_ROWS -- reserving SUBAGENT_MAX_DX/DY of room past the last
// seat's own grid cell for that seat's own subagent fan to land in. That capacity comfortably
// exceeds what this codebase's own "two terminals in one repository is ordinary" case ever
// anticipates; a burst beyond it starts reusing seat cells, which reintroduces the phase 4 defect
// this whole file exists to avoid, but only for a number of *concurrent* sessions at one desk that
// is far outside ordinary use.
const SEAT_COLS = Math.max(1, Math.floor((MAX_FAN_DX - SUBAGENT_MAX_DX) / SEAT_CELL_W) + 1);
const SEAT_ROWS = Math.max(1, Math.floor((MAX_FAN_DY - SUBAGENT_MAX_DY) / SEAT_CELL_H) + 1);

export interface LayoutResult { agents: Agent[]; notes: Note[]; desks: Desk[]; cubicles: Cubicle[]; map: MapDimensions }

export type ProjectInput = { id: string; name: string; path: string };

const center = (tx: number, ty: number) => ({ x: tx * TILE + TILE / 2, y: ty * TILE + TILE / 2 });

interface Group { project: string; slots: (string | null)[] }
// Seats at one desk, in the same shape (and with the same stability guarantee) a Group's slots
// have: seat 0 is the desk itself, every later seat is a fan offset from it. An id keeps its seat
// until it stops matching this desk, so a neighbour leaving does not shuffle the others.
interface DeskSeats { key: string; seats: (string | null)[] }

// Agents keep their slot until removed; notes are laid out deterministically from the current
// note set (folder, then title), so a note can move when a sibling is added or removed, and the
// store broadcasts moves.
export class Layout {
  private groups: Group[] = [];
  private deskSeats: DeskSeats[] = [];
  // Cache for the note-path lookup resolveActivity uses (see noteIndex below). Same shape as
  // WorldStore.graphCache in world.ts -- build once, keep it until the thing it is derived from
  // changes, rebuild once then -- because assign() runs on every agent:upsert, which world.ts's
  // own comment states fires roughly once per second per live agent, not only when a note or
  // vault actually changes. Rebuilding noteIdByPath on every call means one pathKey call per note,
  // which shells out to realpathSync (see paths.ts); a few hundred notes and a handful of live
  // agents turns into hundreds of blocking realpathSync calls a second, worse still on a vault
  // synced through iCloud or Dropbox, for no reason at all on the common agent-only tick.
  // WorldStore invalidates graphCache off the note events VaultTracker emits, because it hears
  // them directly. Layout never sees an event, only whatever notes/vaults an assign() call hands
  // it, so it invalidates by comparing a cheap signature of this call's notes/vaults (ids and raw
  // paths, no filesystem access) against the one the cached map was last built from.
  private noteIndexCache: { signature: string; noteIdByPath: Map<string, string> } | null = null;

  assign(agents: Agent[], notes: Note[], vaults: Vault[], projects: ProjectInput[] = []): LayoutResult {
    // Desks are scenery for every discovered project, one to a cubicle, laid out first on the
    // floor's cubicle grid, ordered by name so the block does not reshuffle between polls. They
    // never persist any state of their own: their position is a pure function of the sorted
    // project list's index, which is fixed for the life of the server (re-scanning is out of
    // scope for this phase).
    const sortedProjects = [...projects].sort((a, b) => a.name.localeCompare(b.name));
    const cubicleTop = FLOOR_Y + 1;
    // Keyed on the comparison key, not the raw string: a session reports its physical working
    // directory, so a desk discovered through a symlink, written with a trailing separator, or
    // cased differently from the way the session states it would otherwise never match anything.
    const deskPosByPath = new Map<string, Position>();
    const cubicles: Cubicle[] = [];
    const desks: Desk[] = sortedProjects.map((p, i) => {
      const col = i % CUBICLE_COLS, row = Math.floor(i / CUBICLE_COLS);
      const cx = FLOOR_X + col * (CUB_W + CUB_GAP);
      const cy = cubicleTop + row * (CUB_H + CUB_GAP);
      // The doorway defaults to the bottom wall, centered: every cubicle in this grid has an open
      // corridor below it (the next cubicle row, or open floor past the last one), so the bottom
      // edge always faces the open floor. floor(CUB_W / 2) keeps it off both bottom corners for
      // any CUB_W the grid is tuned to.
      const doorX = cx + Math.floor(CUB_W / 2);
      const doorY = cy + CUB_H - 1;
      cubicles.push({ projectId: p.id, x: cx, y: cy, w: CUB_W, h: CUB_H, doorX, doorY });
      const position = center(cx + DESK_OFFSET_X, cy + DESK_OFFSET_Y);
      deskPosByPath.set(pathKey(p.path), position);
      return { id: p.id, name: p.name, path: p.path, position };
    });

    // How far right and down the cubicle block actually reaches, so the divider, the library and
    // the map itself can grow to clear it. Computed from the built rectangles rather than derived
    // arithmetically, so it can never drift out of sync with how they were actually placed above.
    const cubicleRight = cubicles.length ? Math.max(...cubicles.map((c) => c.x + c.w - 1)) : FLOOR_X - 1;
    const cubicleBottom = cubicles.length ? Math.max(...cubicles.map((c) => c.y + c.h - 1)) : cubicleTop - 1;
    // At least one clear tile past the last cubicle wall, then a corridor, before the divider
    // wall; never smaller than the phase 4 divider, so a server with no configured projects (no
    // cubicles at all) keeps exactly the old, already-tested floor width.
    const dividerX = Math.max(DIVIDER_X_MIN, cubicleRight + 1 + CUB_GAP);
    const libX = dividerX + LIBRARY_GAP;
    const mapW = libX + SHELVES_PER_ROW + 2;

    // Unmatched-project groups are laid out after the cubicle block, so today's behavior (no
    // configured roots, no desks) is exactly the old floor starting at FLOOR_Y.
    const groupsBaseY = sortedProjects.length ? cubicleBottom + 2 : FLOOR_Y;
    // Built once per assign call, and reused across calls when the notes/vaults have not changed
    // (see noteIndex and noteIndexCache above): a hundred notes against a dozen agents is a
    // hundred realpath calls either way the first time, but rebuilding it on every assign, agent
    // upserts included, would repeat that hundred every second regardless of whether anything
    // this map depends on ever moved.
    const noteIdByPath = this.noteIndex(notes, vaults);
    const outAgents = this.assignAgents(agents, deskPosByPath, groupsBaseY, noteIdByPath);
    const floorH = this.floorHeight(groupsBaseY);
    const { notes: outNotes, height: libH } = this.assignNotes(notes, vaults, libX);
    const height = Math.max(MIN_H, floorH + 2, libH + 2);
    return { agents: outAgents, notes: outNotes, desks, cubicles, map: { width: mapW, height, dividerX } };
  }

  /**
   * The note-path lookup resolveActivity keys on, rebuilt only when the notes or vaults it is
   * derived from have actually changed since the last call.
   *
   * The signature below is deliberately cheap: it touches only ids and the raw strings already
   * sitting on each Note/Vault, never the filesystem. That is what makes it safe to compute on
   * every assign() call, including the agent-only ones this cache exists to short-circuit --
   * comparing it against noteIndexCache costs nothing next to the realpathSync a cache miss pays
   * for. A signature match does not guarantee the notes/vaults are the *same* objects, only that
   * every id, vaultId, relPath and vault path is identical to what built the cached map, which is
   * exactly the input resolveActivity's lookup can ever depend on.
   */
  private noteIndex(notes: Note[], vaults: Vault[]): Map<string, string> {
    // JSON.stringify over fixed-shape tuples, not a manual join: an id or a filesystem path is
    // free-form text that could contain any character a hand-picked separator might also use,
    // which would let two different note/vault sets serialize to the same string and falsely hit
    // the cache. JSON's own string escaping and array boundaries make the encoding unambiguous
    // without this file having to reason about which characters a path can and cannot contain.
    const signature = JSON.stringify([vaults.map((v) => [v.id, v.path]), notes.map((n) => [n.id, n.vaultId, n.relPath])]);
    if (this.noteIndexCache && this.noteIndexCache.signature === signature) return this.noteIndexCache.noteIdByPath;
    const vaultPathById = new Map(vaults.map((v) => [v.id, v.path]));
    const noteIdByPath = new Map<string, string>();
    for (const n of notes) {
      const root = vaultPathById.get(n.vaultId);
      if (root) noteIdByPath.set(pathKey(join(root, n.relPath)), n.id);
    }
    this.noteIndexCache = { signature, noteIdByPath };
    return noteIdByPath;
  }

  private group(project: string): Group {
    let g = this.groups.find((x) => x.project === project);
    if (!g) { g = { project, slots: [] }; this.groups.push(g); }
    return g;
  }

  private seatsFor(key: string): DeskSeats {
    let s = this.deskSeats.find((x) => x.key === key);
    if (!s) { s = { key, seats: [] }; this.deskSeats.push(s); }
    return s;
  }

  private rowsFor(g: Group) { return Math.max(1, Math.ceil(g.slots.length / FLOOR_COLS)); }

  private groupTop(index: number, baseY: number): number {
    let y = baseY;
    for (let i = 0; i < index; i++) y += 1 + this.rowsFor(this.groups[i]) * 3;  // label + (session row + subagent row + gap) per row
    return y;
  }

  private floorHeight(baseY: number): number { return this.groupTop(this.groups.length, baseY); }

  private assignAgents(
    agents: Agent[],
    deskPosByPath: Map<string, Position>,
    groupsBaseY: number,
    noteIdByPath: Map<string, string>,
  ): Agent[] {
    const sessions = agents.filter((a) => a.kind === 'session');
    // A session whose cwd names a known project sits at that project's desk instead of taking a
    // fresh slot in a project group. Its id is kept out of the group slot machinery entirely, so
    // it never reserves (or keeps reserving) a group seat it does not use.
    const deskKeyOf = new Map<string, string>();
    for (const a of sessions) {
      const key = pathKey(a.cwd);
      if (deskPosByPath.has(key)) deskKeyOf.set(a.id, key);
    }
    const matchedIds = new Set(deskKeyOf.keys());

    const live = new Set(agents.map((a) => a.id));
    for (const g of this.groups) g.slots = g.slots.map((id) => (id && live.has(id) && !matchedIds.has(id) ? id : null));

    // Seat every matching session at its desk. The first one gets the desk itself; the rest fan
    // off it, because seating them all at the same point made every session after the first
    // unreachable: pickNearest (client/src/game/AgentLayer.ts) breaks an exact tie in favour of
    // the first sprite, so the second could never be highlighted, opened, read or messaged, and
    // its name label sat exactly under the first's. Two terminals in one repository is ordinary.
    // Desk seats are keyed by project path (see seatsFor above), and projects are no longer fixed
    // at boot now that they are discovered live (server/src/projects/projectWatcher.ts): a project that
    // has since gone away leaves its seats entry with nothing left that could ever match it, so it
    // would sit here forever, one more entry for every project the process has ever seen across
    // its whole lifetime. Dropping entries whose desk is not among the ones this call was given
    // keeps the array bounded by the current project count again, the way it was before projects
    // could disappear. Filtering by key rather than clearing seats in place also means a project
    // that reappears later starts with a clean desk, not stale occupants from before it left.
    this.deskSeats = this.deskSeats.filter((s) => deskPosByPath.has(s.key));
    const pos = new Map<string, Position>();
    for (const s of this.deskSeats) {
      s.seats = s.seats.map((id) => (id && deskKeyOf.get(id) === s.key ? id : null));
    }
    for (const a of sessions) {
      const key = deskKeyOf.get(a.id);
      if (!key) continue;
      const s = this.seatsFor(key);
      if (s.seats.includes(a.id)) continue;
      const free = s.seats.indexOf(null);
      if (free >= 0) s.seats[free] = a.id; else s.seats.push(a.id);
    }
    for (const s of this.deskSeats) {
      const deskPos = deskPosByPath.get(s.key);
      if (!deskPos) continue;
      s.seats.forEach((id, i) => {
        if (!id) return;
        // Wrapped into the SEAT_COLS x SEAT_ROWS grid, one SEAT_CELL_W x SEAT_CELL_H cell per
        // seat (see the constants above): a cubicle is a fixed-size room, so a diagonal fan that
        // just grows forever eventually seats a session on, or past, the far wall, and cells any
        // closer together than SEAT_CELL_W/H let one seat's subagent fan reach into a
        // neighbouring seat's own cell.
        const wrapped = i % (SEAT_COLS * SEAT_ROWS);
        const col = wrapped % SEAT_COLS, row = Math.floor(wrapped / SEAT_COLS);
        pos.set(id, { x: deskPos.x + col * SEAT_CELL_W, y: deskPos.y + row * SEAT_CELL_H });
      });
    }
    for (const a of sessions) {
      if (matchedIds.has(a.id)) continue;
      const g = this.group(a.project);
      if (g.slots.includes(a.id)) continue;
      const free = g.slots.indexOf(null);
      if (free >= 0) g.slots[free] = a.id; else g.slots.push(a.id);
    }
    this.groups.forEach((g, gi) => {
      const top = this.groupTop(gi, groupsBaseY) + 1;
      g.slots.forEach((id, si) => {
        if (!id) return;
        const row = Math.floor(si / FLOOR_COLS), col = si % FLOOR_COLS;
        pos.set(id, center(FLOOR_X + col * SLOT_W, top + row * 3));
      });
    });
    const subCount = new Map<string, number>();
    const out: Agent[] = [];
    for (const a of agents) {
      // Every agent leaving this loop goes through resolveActivity, session or subagent, matched
      // or unmatched, activity or none: this is the one seam all output agents pass through, so
      // there is nowhere else the internal `path` could slip out unresolved.
      const activity = this.resolveActivity(a, noteIdByPath);
      if (a.kind === 'session') { out.push({ ...a, position: pos.get(a.id) ?? center(FLOOR_X, FLOOR_Y), activity }); continue; }
      const parent = a.parentId ? pos.get(a.parentId) : undefined;
      const n = subCount.get(a.parentId ?? '') ?? 0;
      subCount.set(a.parentId ?? '', n + 1);
      const base = parent ?? center(FLOOR_X, FLOOR_Y);
      out.push({ ...a, position: { x: base.x + (n % SUBAGENT_FAN_COLS) * (TILE / 2), y: base.y + TILE * (1 + Math.min(1, Math.floor(n / SUBAGENT_FAN_COLS))) }, activity });
    }
    return out;
  }

  /**
   * Turns the raw path the tracker put on a `files` activity into a note, or drops it.
   *
   * This is the one seam in this feature with two owners: the tracker knows the path but not the
   * vaults, and this class knows the vaults but not the tool. Stated plainly because a field owned
   * half by each side is where this project has put its worst bugs. The path never leaves here:
   * it is not part of the Agent contract and no client reads it.
   *
   * Keyed with pathKey, the same helper that matches a session's cwd to a project's path, so a
   * vault reached through a symlink behaves the way a symlinked project already does.
   */
  private resolveActivity(agent: Agent, noteIdByPath: Map<string, string>): Activity | undefined {
    const raw = agent.activity as (Activity & { path?: string }) | undefined;
    if (!raw) return undefined;
    const { path, ...rest } = raw;
    if (rest.kind !== 'files' || !path) return rest;
    const noteId = noteIdByPath.get(pathKey(path));
    return noteId ? { kind: 'library', noteId, since: rest.since } : rest;
  }

  private assignNotes(notes: Note[], vaults: Vault[], libX: number): { notes: Note[]; height: number } {
    const out: Note[] = [];
    let y = FLOOR_Y;
    const ordered = [...vaults].sort((a, b) => a.name.localeCompare(b.name));
    for (const v of ordered) {
      y += 1; // sign row
      const inVault = notes.filter((n) => n.vaultId === v.id);
      const folders = [...new Set(inVault.map((n) => n.folder))].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
      for (const f of folders) {
        y += 1; // folder label row
        const list = inVault.filter((n) => n.folder === f).sort((a, b) => a.title.localeCompare(b.title));
        list.forEach((n, i) => {
          const row = Math.floor(i / SHELVES_PER_ROW), col = i % SHELVES_PER_ROW;
          out.push({ ...n, position: center(libX + col, y + 1 + row * 2) });
        });
        y += Math.max(1, Math.ceil(list.length / SHELVES_PER_ROW)) * 2;
      }
      y += 2; // wall gap with doorway
    }
    for (const n of notes) if (!out.some((o) => o.id === n.id)) out.push({ ...n, position: center(libX, FLOOR_Y) });
    return { notes: out, height: y };
  }
}
