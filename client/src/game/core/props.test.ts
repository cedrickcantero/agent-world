import { describe, it, expect } from 'vitest';
import { TILE } from '@agent-world/shared';
import type { Activity, ActivityKind, Cubicle, Position } from '@agent-world/shared';
import { propPoint, standPoint, shelfStandPoint, claimStandSlot, destinationFor, FAN_SLOTS, SETTLE_MS, RETURN_MS } from './props.js';

const cubicle: Cubicle = { projectId: '/w/demo', x: 10, y: 4, w: 13, h: 16, doorX: 16, doorY: 19 };
const seat: Position = { x: 14 * TILE, y: 8 * TILE };
const noNotes = () => undefined;

const KINDS: readonly ActivityKind[] = ['terminal', 'files', 'search'];

// The room the server actually builds (CUB_W 13 by CUB_H 16, see server/src/world/layout.ts) and the one
// the e2e fixture declares (6 by 9, see client/e2e/fixtureServer.ts). Both are run through every
// geometry test below, because the offsets used to be hand-tuned tile counts that only held for
// the first: the `search` prop fell BELOW the fixture room's bottom wall and CubicleLayer.drawProps
// drew it there, and nothing caught it because this file only ever described a 13 by 16 room.
const ROOMS: ReadonlyArray<[string, Cubicle]> = [
  ['the server room, 13 by 16', cubicle],
  ['the e2e fixture room, 6 by 9', { projectId: '/w/demo', x: 17, y: 10, w: 6, h: 9, doorX: 20, doorY: 18 }],
];

describe('propPoint', () => {
  for (const [label, room] of ROOMS) {
    describe(label, () => {
      it('puts every prop inside the cubicle walls', () => {
        for (const kind of KINDS) {
          const p = propPoint(room, kind);
          expect(p.x).toBeGreaterThan((room.x + 0.5) * TILE);
          expect(p.x).toBeLessThan((room.x + room.w - 0.5) * TILE);
          expect(p.y).toBeGreaterThan((room.y + 0.5) * TILE);
          expect(p.y).toBeLessThan((room.y + room.h - 0.5) * TILE);
        }
      });

      it('gives the three props three different places to stand', () => {
        const points = KINDS.map((k) => `${propPoint(room, k).x},${propPoint(room, k).y}`);
        expect(new Set(points).size).toBe(3);
      });

      // The bounding-box tests above only prove a prop is inside the wall ring, which a prop
      // sitting on the desk or directly on a seat would also satisfy. This test targets the
      // constraint that actually binds: the server (server/src/world/layout.ts) seats every session
      // starting at the desk's own column and fans further seats to the right and down from there,
      // so the desk's column and everything right of it is seatable ground. The one column the
      // server can never seat anyone in is the strip between the left wall and the desk, so every
      // prop must sit strictly left of the desk's column.
      //
      // DESK_OFFSET_X below is copied from server/src/world/layout.ts (DESK_OFFSET_X = 2, the desk's
      // column measured in tiles from the cubicle's left wall) rather than imported, because the
      // client cannot import the server's layout constants; the duplication is deliberate, not an
      // oversight. Deliberately does not assert on the three offsets' actual values: a test that
      // just restates the table would pass no matter where a prop moved to, including onto a seat,
      // and would never have caught the bug this test exists to catch.
      it('keeps every prop strictly left of the desk column, the one column the server never seats', () => {
        const DESK_OFFSET_X = 2;
        for (const kind of KINDS) {
          expect(propPoint(room, kind).x).toBeLessThan((room.x + DESK_OFFSET_X) * TILE);
        }
      });
    });
  }

  // The bug this whole size-independence rewrite exists for, stated as its own case rather than
  // left implicit in the fixture room above: a room short enough that a hardcoded dy of 9.5 tiles
  // is outside it entirely.
  it('keeps the props inside even a very short room', () => {
    const tiny: Cubicle = { projectId: '/w/t', x: 0, y: 0, w: 6, h: 6, doorX: 3, doorY: 5 };
    for (const kind of KINDS) {
      const p = propPoint(tiny, kind);
      expect(p.y).toBeGreaterThan(TILE);
      expect(p.y).toBeLessThan((tiny.h - 1) * TILE);
    }
  });
});

// The whole of finding 1: propPoint is a function of the room and the kind alone, and AgentLayer
// matches a cubicle on cwd, so two sessions in one repository -- or a session and its own subagent,
// which inherits its cwd -- resolve to the same point. Standing them on the same pixel made all but
// the first unreachable, because pickNearest breaks an exact tie in favour of the first sprite in
// map order.
describe('standPoint', () => {
  for (const [label, room] of ROOMS) {
    describe(label, () => {
      const slots = [...Array(FAN_SLOTS).keys()];

      it('gives every slot at one prop its own point', () => {
        for (const kind of KINDS) {
          const points = slots.map((s) => `${standPoint(room, kind, s).x},${standPoint(room, kind, s).y}`);
          expect(new Set(points).size).toBe(FAN_SLOTS);
        }
      });

      it('stands slot 0 exactly on the furniture, so one agent alone is unchanged', () => {
        for (const kind of KINDS) expect(standPoint(room, kind, 0)).toEqual(propPoint(room, kind));
      });

      // Every geometric promise the fan has to keep, checked over the whole fan rather than over
      // the prop points alone: a fan that reached past a wall, onto the desk column, or onto a
      // neighbouring prop would satisfy every propPoint test above and still be wrong.
      it('keeps every slot inside the walls and strictly left of the desk column', () => {
        const DESK_OFFSET_X = 2;
        for (const kind of KINDS) {
          for (const s of slots) {
            const p = standPoint(room, kind, s);
            expect(p.x).toBeGreaterThan((room.x + 1) * TILE);
            expect(p.x).toBeLessThan((room.x + DESK_OFFSET_X) * TILE);
            expect(p.y).toBeGreaterThan((room.y + 1) * TILE);
            expect(p.y).toBeLessThan((room.y + room.h - 1) * TILE);
          }
        }
      });

      it('never lets one prop fan reach another prop fan', () => {
        const spans = KINDS.map((kind) => {
          const ys = slots.map((s) => standPoint(room, kind, s).y);
          return { min: Math.min(...ys), max: Math.max(...ys) };
        });
        for (let i = 1; i < spans.length; i++) expect(spans[i].min).toBeGreaterThan(spans[i - 1].max);
      });

      // The doorway is always mid-way along the bottom wall (server/src/world/layout.ts), and the props
      // are in the left-hand column, so no stand point may ever be standing in the door.
      it('keeps every slot clear of the doorway', () => {
        for (const kind of KINDS) {
          for (const s of slots) {
            const p = standPoint(room, kind, s);
            const inDoorTile = p.x >= room.doorX * TILE && p.x < (room.doorX + 1) * TILE
              && p.y >= room.doorY * TILE && p.y < (room.doorY + 1) * TILE;
            expect(inDoorTile).toBe(false);
          }
        }
      });
    });
  }

  it('wraps past the last slot rather than reading off the end of the fan', () => {
    expect(standPoint(cubicle, 'terminal', FAN_SLOTS)).toEqual(standPoint(cubicle, 'terminal', 0));
    expect(standPoint(cubicle, 'terminal', FAN_SLOTS + 3)).toEqual(standPoint(cubicle, 'terminal', 3));
    expect(standPoint(cubicle, 'terminal', -1)).toEqual(standPoint(cubicle, 'terminal', FAN_SLOTS - 1));
  });
});

describe('shelfStandPoint', () => {
  const shelf: Position = { x: 900, y: 120 };

  it('leaves the first reader standing exactly at the shelf', () => {
    expect(shelfStandPoint(shelf, 0)).toEqual(shelf);
  });

  // Two agents reading the same note stack for exactly the same reason two agents at one terminal
  // did, and a parent handing a note to a subagent to read is the ordinary way that happens.
  it('gives every slot its own point', () => {
    const points = [...Array(FAN_SLOTS).keys()].map((s) => `${shelfStandPoint(shelf, s).x},${shelfStandPoint(shelf, s).y}`);
    expect(new Set(points).size).toBe(FAN_SLOTS);
  });

  // Shelves sit one tile apart across a row and two tiles apart between rows (Layout.assignNotes),
  // so a reader must never be drawn closer to the neighbouring shelf than to its own.
  it('keeps every reader inside its own shelf tile', () => {
    for (const s of [...Array(FAN_SLOTS).keys()]) {
      const p = shelfStandPoint(shelf, s);
      expect(Math.abs(p.x - shelf.x)).toBeLessThan(TILE / 2);
      expect(Math.abs(p.y - shelf.y)).toBeLessThan(TILE / 2);
    }
  });
});

describe('claimStandSlot', () => {
  it('gives two agents in one room two different slots', () => {
    const slots: (string | null)[] = [];
    expect(claimStandSlot(slots, 'a')).toBe(0);
    expect(claimStandSlot(slots, 'b')).toBe(1);
  });

  it('hands the same agent back the slot it already holds', () => {
    const slots: (string | null)[] = [];
    claimStandSlot(slots, 'a');
    claimStandSlot(slots, 'b');
    expect(claimStandSlot(slots, 'a')).toBe(0);
    expect(claimStandSlot(slots, 'b')).toBe(1);
  });

  // The reason this is a sticky table and not a hash or an index into a sorted list: an agent that
  // is standing somewhere must not be moved because somebody else came or went. A hash would also
  // be stable, but it collides, and a collision is the very defect being fixed.
  it('does not move anyone when a neighbour leaves and another arrives', () => {
    const slots: (string | null)[] = [];
    claimStandSlot(slots, 'a');
    claimStandSlot(slots, 'b');
    claimStandSlot(slots, 'c');
    slots[slots.indexOf('b')] = null;
    expect(claimStandSlot(slots, 'd')).toBe(1); // reuses the freed slot
    expect(claimStandSlot(slots, 'a')).toBe(0);
    expect(claimStandSlot(slots, 'c')).toBe(2);
  });
});

describe('destinationFor', () => {
  it('keeps a seated agent seated', () => {
    expect(destinationFor(seat, undefined, cubicle, 0, noNotes, 10_000, true)).toEqual(seat);
  });

  it('waits out the settle window before walking', () => {
    const a: Activity = { kind: 'terminal', since: 1_000 };
    expect(destinationFor(seat, a, cubicle, 0, noNotes, 1_000 + SETTLE_MS - 1, true)).toEqual(seat);
    expect(destinationFor(seat, a, cubicle, 0, noNotes, 1_000 + SETTLE_MS, true)).toEqual(propPoint(cubicle, 'terminal'));
  });

  it('walks to each cubicle prop for its own kind', () => {
    for (const kind of KINDS) {
      expect(destinationFor(seat, { kind, since: 0 }, cubicle, 0, noNotes, SETTLE_MS, true))
        .toEqual(propPoint(cubicle, kind));
    }
  });

  it('sends two agents at the same prop to two different points', () => {
    const a: Activity = { kind: 'terminal', since: 0 };
    const first = destinationFor(seat, a, cubicle, 0, noNotes, SETTLE_MS, true);
    const second = destinationFor(seat, a, cubicle, 1, noNotes, SETTLE_MS, true);
    expect(second).not.toEqual(first);
  });

  it('walks to the note shelf for a library activity', () => {
    const shelf = { x: 900, y: 120 };
    const a: Activity = { kind: 'library', noteId: 'v/one', since: 0 };
    expect(destinationFor(seat, a, cubicle, 0, (id) => (id === 'v/one' ? shelf : undefined), SETTLE_MS, true)).toEqual(shelf);
  });

  it('sends two agents reading the same note to two different points', () => {
    const shelf = { x: 900, y: 120 };
    const a: Activity = { kind: 'library', noteId: 'v/one', since: 0 };
    const first = destinationFor(seat, a, cubicle, 0, () => shelf, SETTLE_MS, true);
    const second = destinationFor(seat, a, cubicle, 1, () => shelf, SETTLE_MS, true);
    expect(second).not.toEqual(first);
  });

  // A library walk is the one trip that leaves the room, so it must not depend on the room. An
  // agent whose project is not a configured root has no cubicle at all, and its notes still exist.
  it('walks to the shelf even with no cubicle', () => {
    const shelf = { x: 900, y: 120 };
    const a: Activity = { kind: 'library', noteId: 'v/one', since: 0 };
    expect(destinationFor(seat, a, undefined, 0, () => shelf, SETTLE_MS, true)).toEqual(shelf);
  });

  it('sits back down when the note is gone', () => {
    const a: Activity = { kind: 'library', noteId: 'v/gone', since: 0 };
    expect(destinationFor(seat, a, cubicle, 0, noNotes, SETTLE_MS, true)).toEqual(seat);
  });

  it('sits back down when there is no cubicle to hold the prop', () => {
    expect(destinationFor(seat, { kind: 'terminal', since: 0 }, undefined, 0, noNotes, SETTLE_MS, true)).toEqual(seat);
  });

  it('sits back down when the toggle is off', () => {
    expect(destinationFor(seat, { kind: 'terminal', since: 0 }, cubicle, 0, noNotes, SETTLE_MS, false)).toEqual(seat);
  });

  // Pins the pacing relationship: a settle shorter than the return means a busy agent that keeps
  // switching tools is never caught mid walk between the two windows.
  it('paces on a settle shorter than the return, so a busy agent is not caught between them', () => {
    expect(SETTLE_MS).toBeLessThan(RETURN_MS);
  });
});
