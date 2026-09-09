import { TILE } from '@agent-world/shared';
import type { Activity, ActivityKind, Cubicle, Position } from '@agent-world/shared';

/** How long one activity must hold before it is worth crossing the room for.
 *  The tracker polls at 1 Hz and a busy agent changes tools every few seconds; without this the
 *  office flickers and no walk ever finishes before the next one starts it over. */
export const SETTLE_MS = 2000;

/** How long an agent lingers at a prop after its activity stops before walking back to its seat.
 *  Used by AgentLayer, not by destinationFor: an ended activity is absent from the wire, so there
 *  is no timestamp here to measure from, and the layer already keeps per-sprite state. Without the
 *  linger, an agent alternating between a tool and a text reply walks back to its chair between
 *  every single one. */
export const RETURN_MS = 4000;

// Which column of the room the furniture stands in, in tiles from the cubicle's left wall. The
// binding constraint is not the wall ring or the desk on their own, it is the seat grid: the
// server (server/src/world/layout.ts) seats every session, the desk itself included, starting at the
// desk's own column (DESK_OFFSET_X = 2 tiles in from the left wall) and fans further seats to the
// right and down from there in SEAT_CELL_W/H steps. That means the one column of the room the
// server can never place a seat in is the strip between the left wall and the desk: tile index 1,
// PROP_DX 1.5 here. All three props stand in that column, clear of every current and future seat
// by construction rather than by checking each seat position by hand, and clear of the doorway on
// the bottom wall (which sits mid-wall, nowhere near this column). Furniture against the left wall
// also just reads better than furniture stranded on the floor.
const PROP_DX = 1.5;

// Where each prop stands DOWN the room, as a fraction of the interior height rather than as a tile
// count. The tile counts this replaced (3.5 / 6.5 / 9.5) were tuned by hand against the server's
// only cubicle size, CUB_H = 16, and were silently wrong for anything shorter: the e2e fixture
// declares a 6 by 9 room (client/e2e/fixtureServer.ts) and the `search` prop landed BELOW its
// bottom wall, where CubicleLayer.drawProps duly drew it. A fraction of the room cannot do that:
// whatever `h` is, quarter, half and three quarters of the way down the interior are three
// distinct points strictly inside it, evenly spaced, in that order.
const PROP_FRACTION: Record<ActivityKind, number> = {
  terminal: 0.25,
  files: 0.5,
  search: 0.75,
  // Never used: a library activity walks to a real shelf across the map, not to a prop. Present so
  // this table is total over ActivityKind and adding a kind is a compile error here rather than a
  // silent fallthrough.
  library: 0.25,
};

/** The interior of the room, in tiles: everything strictly between the top and bottom wall rows. */
const interiorH = (cubicle: Cubicle) => cubicle.h - 2;

/** The gap between two neighbouring props, in tiles. The three fractions above are a quarter apart,
 *  so this is a quarter of the interior height. Read by the fan below, which has to stay well
 *  inside it. */
const propGap = (cubicle: Cubicle) => interiorH(cubicle) / 4;

/**
 * Where one of a cubicle's props is DRAWN, as a world point. Same shape as nameplatePoint in
 * CubicleLayer.ts: a pure function of the cubicle rectangle, so the client can place scenery
 * without the server layout learning that any of this exists.
 *
 * This is the furniture, not where anybody stands. Agents stand at standPoint below, which fans
 * them out around this point.
 */
export function propPoint(cubicle: Cubicle, kind: ActivityKind): Position {
  return {
    x: (cubicle.x + PROP_DX) * TILE,
    y: (cubicle.y + 1 + interiorH(cubicle) * PROP_FRACTION[kind]) * TILE,
  };
}

// THE FAN, AND THE DEFECT IT EXISTS TO PREVENT.
//
// propPoint is a function of the cubicle and the kind alone, and AgentLayer.cubicleFor matches on
// cwd, so every session in one repository AND every subagent (which inherits its parent's cwd)
// resolves to the same three points. Two terminals in /w/demo both running Bash used to tween to
// exactly the same pixel, and pickNearest (AgentLayer.ts) breaks an exact tie in favour of the
// first sprite in map order: the second could never be highlighted, opened with E, read or
// messaged while both were there, and its overlay label sat exactly under the first's. A parent
// running Bash while its subagent runs Bash is the ordinary subagent flow, not an edge case.
//
// This is precisely the defect server/src/world/layout.ts spends forty lines of comment and its whole
// SEAT_CELL_W/SEAT_CELL_H design preventing for SEATS, and the fix is the same shape: give each
// agent its own point near the thing it is using. Two differences from the server's version, both
// forced by where the props are:
//
//  - The offsets are small. The props stand in the one column the server never seats anybody in,
//    and that column is exactly one tile wide, so the horizontal spread has to fit inside it
//    (FAN_DX below) and the vertical spread has to stay well clear of the neighbouring prop's own
//    fan (fanDy below, derived from the gap between props so it holds at any room height).
//  - The slot is claimed and held per agent (see claimStandSlot), not derived from a hash of the
//    id. A hash is stable but collides, which is the very thing being fixed; the sticky slot table
//    is the shape layout.ts's own DeskSeats already uses, and it gives both properties at once --
//    distinct points for everyone present, and no reshuffle when a neighbour arrives or leaves.
const FAN_DX = 0.4;
// A quarter of the gap to the next prop. Derived rather than fixed so the fan is provably inside
// the room and provably clear of the neighbouring props for ANY cubicle height: the topmost prop
// sits a full gap below the top wall and the bottommost a full gap above the bottom one, and
// neighbouring fans are left half a gap of clear floor between them.
const fanDy = (cubicle: Cubicle) => propGap(cubicle) / 4;

// The nine stand points around one prop, as multiples of FAN_DX and fanDy. Slot 0 is the prop
// point itself, so the ordinary case -- one agent at a piece of furniture -- is unchanged and the
// sprite stands on its own prop; the ring fills in around it only once somebody else is there.
const FAN: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [-1, 0], [1, 0],
  [0, -1], [0, 1],
  [-1, -1], [1, -1],
  [-1, 1], [1, 1],
];

/** How many agents one prop can hold before slots start being reused. */
export const FAN_SLOTS = FAN.length;

/**
 * Where the agent holding `slot` stands to use one of its cubicle's props, as a world point.
 *
 * Wraps rather than throwing past FAN_SLOTS. Note the ceiling is nine agents in one ROOM, not
 * nine at one prop: a slot is claimed for every agent in the room, seated ones included, because
 * the claim is what keeps it stable while it walks. One session with nine subagents reaches it.
 * Past that, the tenth concurrent agent at one prop in one room
 * reuses the first slot and the stacking comes back, exactly as layout.ts's own seat wrap
 * reintroduces its defect past SEAT_COLS * SEAT_ROWS. Both numbers are far outside what this
 * codebase's own "two terminals in one repository is ordinary" case ever anticipates.
 */
export function standPoint(cubicle: Cubicle, kind: ActivityKind, slot: number): Position {
  const p = propPoint(cubicle, kind);
  const [fx, fy] = FAN[fanIndex(slot)];
  return { x: p.x + fx * FAN_DX * TILE, y: p.y + fy * fanDy(cubicle) * TILE };
}

// Wraps, and survives a slot that is somehow not a whole number: a NaN index would read undefined
// out of FAN and destructure a crash out of it, on the frame loop, for every sprite.
const fanIndex = (slot: number): number =>
  (Number.isFinite(slot) ? ((Math.trunc(slot) % FAN_SLOTS) + FAN_SLOTS) % FAN_SLOTS : 0);

// How far the same fan spreads agents around a library SHELF, in tiles. The shelf is the one
// destination that is not a prop, and two agents reading the same note stack on it for exactly the
// same reason two agents at the same terminal used to. The numbers are smaller and their own:
// shelves are laid out one tile apart across a row and two tiles apart between rows (see
// Layout.assignNotes), so this spread has to stay well inside a single shelf's own tile rather
// than inside a cubicle's prop column.
const SHELF_FAN_DX = 0.3, SHELF_FAN_DY = 0.3;

/** Where the agent holding `slot` stands to read a note, given the shelf's own point. Wraps past
 *  FAN_SLOTS exactly as standPoint does. */
export function shelfStandPoint(shelf: Position, slot: number): Position {
  const [fx, fy] = FAN[fanIndex(slot)];
  return { x: shelf.x + fx * SHELF_FAN_DX * TILE, y: shelf.y + fy * SHELF_FAN_DY * TILE };
}

/**
 * The stand slot an agent holds in one room, in the sticky shape server/src/world/layout.ts uses for
 * desk seats: an id keeps its slot for as long as it is in the table, so a neighbour arriving or
 * leaving never shuffles anybody else onto a different point. Mutates `slots`, exactly as
 * Layout.assignAgents mutates its own DeskSeats.seats, and is the only writer of it.
 *
 * The slot is per ROOM, not per prop: two agents in one cubicle then stand apart whatever tools
 * they happen to be running, and an agent's own point never shifts as it moves between its three
 * props, which would be a second, pointless source of motion.
 */
export function claimStandSlot(slots: (string | null)[], id: string): number {
  const held = slots.indexOf(id);
  if (held >= 0) return held;
  const free = slots.indexOf(null);
  if (free >= 0) { slots[free] = id; return free; }
  slots.push(id);
  return slots.length - 1;
}

/**
 * Where this agent's sprite belongs right now.
 *
 * A function of current state rather than a queued animation, called every frame, which is what
 * makes the awkward cases fall out for free: a relayout that moves the seat mid-walk just changes
 * the answer on the next frame, and every failure (no cubicle, a deleted note, the toggle off)
 * resolves to the seat instead of throwing.
 *
 * `slot` is the agent's stand slot in its own room (see claimStandSlot). It is a required argument
 * rather than a defaulted one on purpose: a default would silently mean "slot 0", which is the
 * stacking this feature had to be fixed for, and the compiler is a better guard against that than
 * a comment.
 */
export function destinationFor(
  seat: Position,
  activity: Activity | undefined,
  cubicle: Cubicle | undefined,
  slot: number,
  noteAt: (noteId: string) => Position | undefined,
  now: number,
  enabled: boolean,
): Position {
  if (!enabled || !activity) return seat;
  if (now - activity.since < SETTLE_MS) return seat;
  // Checked before the cubicle, because this is the one destination that is not in the room: an
  // agent whose project is not a configured root has no cubicle, and its notes exist regardless.
  if (activity.kind === 'library') {
    const shelf = activity.noteId ? noteAt(activity.noteId) : undefined;
    return shelf ? shelfStandPoint(shelf, slot) : seat;
  }
  return cubicle ? standPoint(cubicle, activity.kind, slot) : seat;
}
