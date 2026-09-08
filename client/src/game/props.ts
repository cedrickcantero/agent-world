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

// Where each prop stands, in tiles from the cubicle's top left corner. Inside the wall ring, clear
// of the desk (which sits at DESK_OFFSET 2,2, see server/src/layout.ts) so a straight line from
// the seat does not walk through it, and clear of the doorway on the bottom wall.
const OFFSETS: Record<ActivityKind, { dx: number; dy: number }> = {
  terminal: { dx: 1.5, dy: 5.5 },
  files: { dx: 1.5, dy: 8.5 },
  search: { dx: 4.5, dy: 5.5 },
  // Never used: a library activity walks to a real shelf across the map, not to a prop. Present so
  // this table is total over ActivityKind and adding a kind is a compile error here rather than a
  // silent fallthrough.
  library: { dx: 1.5, dy: 5.5 },
};

/** Where an agent stands to use one of its cubicle's props, as a world point. Same shape as
 *  nameplatePoint in cubicleLayer.ts: a pure function of the cubicle rectangle, so the client can
 *  place scenery without the server layout learning that any of this exists. */
export function propPoint(cubicle: Cubicle, kind: ActivityKind): Position {
  const o = OFFSETS[kind];
  return { x: (cubicle.x + o.dx) * TILE, y: (cubicle.y + o.dy) * TILE };
}

/**
 * Where this agent's sprite belongs right now.
 *
 * A function of current state rather than a queued animation, called every frame, which is what
 * makes the awkward cases fall out for free: a relayout that moves the seat mid-walk just changes
 * the answer on the next frame, and every failure (no cubicle, a deleted note, the toggle off)
 * resolves to the seat instead of throwing.
 */
export function destinationFor(
  seat: Position,
  activity: Activity | undefined,
  cubicle: Cubicle | undefined,
  noteAt: (noteId: string) => Position | undefined,
  now: number,
  enabled: boolean,
): Position {
  if (!enabled || !activity) return seat;
  if (now - activity.since < SETTLE_MS) return seat;
  // Checked before the cubicle, because this is the one destination that is not in the room: an
  // agent whose project is not a configured root has no cubicle, and its notes exist regardless.
  if (activity.kind === 'library') return (activity.noteId && noteAt(activity.noteId)) || seat;
  return cubicle ? propPoint(cubicle, activity.kind) : seat;
}
