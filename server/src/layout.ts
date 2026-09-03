import { SLOT_W, TILE, normalizePathForCompare } from '@agent-world/shared';
import type { Agent, Desk, MapDimensions, Note, Position, Vault } from '@agent-world/shared';
import { pathKey } from './paths.js';

const FLOOR_X = 2, FLOOR_Y = 3, FLOOR_COLS = 8, DIVIDER_X = 23, LIB_X = 25, SHELVES_PER_ROW = 24, MIN_H = 20;
const MAP_W = LIB_X + SHELVES_PER_ROW + 2;

// How far each extra session at one desk is offset from the desk, per seat: a diagonal fan, the
// same idea the subagent fan already uses, so the second terminal open in a repository gets its
// own point instead of being stacked invisibly under the first. Deliberately a half tile across
// and a quarter tile down rather than a whole slot: a whole slot would land on the neighbouring
// desk. Because both steps are non-zero and strictly increasing with the seat index, no two
// seats, and no two seats' subagent fans, can ever land on the same point -- the subagent fan is
// 4 columns of TILE/2 starting at its parent, so two seats' fans only share a row when their
// indices differ by 4, at which point their columns are a full 4 * (TILE / 2) apart.
const SEAT_DX = TILE / 2, SEAT_DY = TILE / 4;

export interface LayoutResult { agents: Agent[]; notes: Note[]; desks: Desk[]; map: MapDimensions }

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

  assign(agents: Agent[], notes: Note[], vaults: Vault[], projects: ProjectInput[] = []): LayoutResult {
    // Desks are scenery for every discovered project, laid out first on the floor grid, ordered
    // by name so the block does not reshuffle between polls. They never persist any state of
    // their own: their position is a pure function of the sorted project list's index, which is
    // fixed for the life of the server (re-scanning is out of scope for this phase).
    const sortedProjects = [...projects].sort((a, b) => a.name.localeCompare(b.name));
    const deskRows = sortedProjects.length ? Math.ceil(sortedProjects.length / FLOOR_COLS) : 0;
    // Same shape as a project group's own block: one label row, then (session row + subagent row
    // + gap) per row of desks, so a session sitting at a desk has the same room below it for
    // subagents that a grouped session has.
    const deskBlockHeight = sortedProjects.length ? 1 + deskRows * 3 : 0;
    const deskTop = FLOOR_Y + 1;
    // Keyed on the comparison key, not the raw string: a session reports its physical working
    // directory, so a desk discovered through a symlink, written with a trailing separator, or
    // cased differently from the way the session states it would otherwise never match anything.
    const deskPosByPath = new Map<string, Position>();
    const desks: Desk[] = sortedProjects.map((p, i) => {
      const row = Math.floor(i / FLOOR_COLS), col = i % FLOOR_COLS;
      const position = center(FLOOR_X + col * SLOT_W, deskTop + row * 3);
      deskPosByPath.set(pathKey(p.path), position);
      return { id: p.id, name: p.name, path: p.path, position };
    });

    // Unmatched-project groups are laid out after the desks, so today's behavior (no configured
    // roots, no desks) is exactly the old floor starting at FLOOR_Y.
    const groupsBaseY = FLOOR_Y + deskBlockHeight;
    const outAgents = this.assignAgents(agents, deskPosByPath, groupsBaseY);
    const floorH = this.floorHeight(groupsBaseY);
    const { notes: outNotes, height: libH } = this.assignNotes(notes, vaults);
    const height = Math.max(MIN_H, floorH + 2, libH + 2);
    return { agents: outAgents, notes: outNotes, desks, map: { width: MAP_W, height, dividerX: DIVIDER_X } };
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

  private assignAgents(agents: Agent[], deskPosByPath: Map<string, Position>, groupsBaseY: number): Agent[] {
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
    // unreachable: pickNearest (client/src/game/agentLayer.ts) breaks an exact tie in favour of
    // the first sprite, so the second could never be highlighted, opened, read or messaged, and
    // its name label sat exactly under the first's. Two terminals in one repository is ordinary.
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
        pos.set(id, { x: deskPos.x + i * SEAT_DX, y: deskPos.y + i * SEAT_DY });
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
      if (a.kind === 'session') { out.push({ ...a, position: pos.get(a.id) ?? center(FLOOR_X, FLOOR_Y) }); continue; }
      const parent = a.parentId ? pos.get(a.parentId) : undefined;
      const n = subCount.get(a.parentId ?? '') ?? 0;
      subCount.set(a.parentId ?? '', n + 1);
      const base = parent ?? center(FLOOR_X, FLOOR_Y);
      out.push({ ...a, position: { x: base.x + (n % 4) * (TILE / 2), y: base.y + TILE * (1 + Math.min(1, Math.floor(n / 4))) } });
    }
    return out;
  }

  private assignNotes(notes: Note[], vaults: Vault[]): { notes: Note[]; height: number } {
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
          out.push({ ...n, position: center(LIB_X + col, y + 1 + row * 2) });
        });
        y += Math.max(1, Math.ceil(list.length / SHELVES_PER_ROW)) * 2;
      }
      y += 2; // wall gap with doorway
    }
    for (const n of notes) if (!out.some((o) => o.id === n.id)) out.push({ ...n, position: center(LIB_X, FLOOR_Y) });
    return { notes: out, height: y };
  }
}
