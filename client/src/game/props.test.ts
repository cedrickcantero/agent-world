import { describe, it, expect } from 'vitest';
import { TILE } from '@agent-world/shared';
import type { Activity, Cubicle, Position } from '@agent-world/shared';
import { propPoint, destinationFor, SETTLE_MS, RETURN_MS } from './props.js';

const cubicle: Cubicle = { projectId: '/w/demo', x: 10, y: 4, w: 13, h: 16, doorX: 16, doorY: 19 };
const seat: Position = { x: 14 * TILE, y: 8 * TILE };
const noNotes = () => undefined;

describe('propPoint', () => {
  it('puts every prop inside the cubicle walls', () => {
    for (const kind of ['terminal', 'files', 'search'] as const) {
      const p = propPoint(cubicle, kind);
      expect(p.x).toBeGreaterThan((cubicle.x + 0.5) * TILE);
      expect(p.x).toBeLessThan((cubicle.x + cubicle.w - 0.5) * TILE);
      expect(p.y).toBeGreaterThan((cubicle.y + 0.5) * TILE);
      expect(p.y).toBeLessThan((cubicle.y + cubicle.h - 0.5) * TILE);
    }
  });

  it('gives the three props three different places to stand', () => {
    const points = (['terminal', 'files', 'search'] as const).map((k) => `${propPoint(cubicle, k).x},${propPoint(cubicle, k).y}`);
    expect(new Set(points).size).toBe(3);
  });

  // The bounding-box tests above only prove a prop is inside the wall ring, which a prop sitting
  // on the desk or directly on a seat would also satisfy. This test targets the constraint that
  // actually binds: the server (server/src/layout.ts) seats every session starting at the desk's
  // own column and fans further seats to the right and down from there, so the desk's column and
  // everything right of it is seatable ground. The one column the server can never seat anyone in
  // is the strip between the left wall and the desk, so every prop must sit strictly left of the
  // desk's column.
  //
  // DESK_OFFSET_X below is copied from server/src/layout.ts (DESK_OFFSET_X = 2, the desk's column
  // measured in tiles from the cubicle's left wall) rather than imported, because the client
  // cannot import the server's layout constants; the duplication is deliberate, not an oversight.
  // Deliberately does not assert on the three offsets' actual values: a test that just restates
  // OFFSETS would pass no matter where a prop moved to, including onto a seat, and would never
  // have caught the bug this test exists to catch.
  it('keeps every prop strictly left of the desk column, the one column the server never seats', () => {
    const DESK_OFFSET_X = 2;
    for (const kind of ['terminal', 'files', 'search'] as const) {
      const p = propPoint(cubicle, kind);
      expect(p.x).toBeLessThan((cubicle.x + DESK_OFFSET_X) * TILE);
    }
  });
});

describe('destinationFor', () => {
  it('keeps a seated agent seated', () => {
    expect(destinationFor(seat, undefined, cubicle, noNotes, 10_000, true)).toEqual(seat);
  });

  it('waits out the settle window before walking', () => {
    const a: Activity = { kind: 'terminal', since: 1_000 };
    expect(destinationFor(seat, a, cubicle, noNotes, 1_000 + SETTLE_MS - 1, true)).toEqual(seat);
    expect(destinationFor(seat, a, cubicle, noNotes, 1_000 + SETTLE_MS, true)).toEqual(propPoint(cubicle, 'terminal'));
  });

  it('walks to each cubicle prop for its own kind', () => {
    for (const kind of ['terminal', 'files', 'search'] as const) {
      expect(destinationFor(seat, { kind, since: 0 }, cubicle, noNotes, SETTLE_MS, true))
        .toEqual(propPoint(cubicle, kind));
    }
  });

  it('walks to the note shelf for a library activity', () => {
    const shelf = { x: 900, y: 120 };
    const a: Activity = { kind: 'library', noteId: 'v/one', since: 0 };
    expect(destinationFor(seat, a, cubicle, (id) => (id === 'v/one' ? shelf : undefined), SETTLE_MS, true)).toEqual(shelf);
  });

  // A library walk is the one trip that leaves the room, so it must not depend on the room. An
  // agent whose project is not a configured root has no cubicle at all, and its notes still exist.
  it('walks to the shelf even with no cubicle', () => {
    const shelf = { x: 900, y: 120 };
    const a: Activity = { kind: 'library', noteId: 'v/one', since: 0 };
    expect(destinationFor(seat, a, undefined, () => shelf, SETTLE_MS, true)).toEqual(shelf);
  });

  it('sits back down when the note is gone', () => {
    const a: Activity = { kind: 'library', noteId: 'v/gone', since: 0 };
    expect(destinationFor(seat, a, cubicle, noNotes, SETTLE_MS, true)).toEqual(seat);
  });

  it('sits back down when there is no cubicle to hold the prop', () => {
    expect(destinationFor(seat, { kind: 'terminal', since: 0 }, undefined, noNotes, SETTLE_MS, true)).toEqual(seat);
  });

  it('sits back down when the toggle is off', () => {
    expect(destinationFor(seat, { kind: 'terminal', since: 0 }, cubicle, noNotes, SETTLE_MS, false)).toEqual(seat);
  });

  // Pins the pacing relationship: a settle shorter than the return means a busy agent that keeps
  // switching tools is never caught mid walk between the two windows.
  it('paces on a settle shorter than the return, so a busy agent is not caught between them', () => {
    expect(SETTLE_MS).toBeLessThan(RETURN_MS);
  });
});
