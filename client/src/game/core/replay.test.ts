import { describe, it, expect } from 'vitest';
import type { Agent, ReplayChange, ReplayTimeline } from '@agent-world/shared';
import { worldAt } from './replay.js';
import { RETURN_MS, SETTLE_MS } from './props.js';

const T0 = Date.parse('2026-09-01T09:00:00.000Z');

const ghost = (id: string, startedAt: number, endedAt: number): Agent => ({
  id, kind: 'session', name: id, project: 'demo', cwd: '/w/demo',
  startedAt, lastActivityAt: endedAt, status: 'idle', tail: [], tasks: [],
  messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 },
});

/** `lastAt` defaults to `at`, which is what the server sends for an activity seen exactly once.
 *  Tests that care about the linger pass it explicitly, because the linger measures from it. */
const change = (over: Partial<ReplayChange> & { at: number }): ReplayChange =>
  ({ agentId: 'a', kind: 'terminal', lastAt: over.at, ...over });

const line = (agents: Agent[], changes: ReplayChange[]): ReplayTimeline =>
  ({ from: T0, to: T0 + 3_600_000, agents, changes, unreadable: 0 });

const one = (changes: ReplayChange[]) => line([ghost('a', T0, T0 + 600_000)], changes);
const actAt = (changes: ReplayChange[], t: number) => worldAt(one(changes), t)[0].activity;

describe('worldAt: who is present', () => {
  it('shows nobody before the first agent started', () => {
    expect(worldAt(line([ghost('a', T0 + 600_000, T0 + 1_200_000)], []), T0)).toEqual([]);
  });

  it('shows an agent whose span contains the instant', () => {
    expect(worldAt(one([]), T0 + 300_000).map((a) => a.id)).toEqual(['a']);
  });

  it('drops an agent whose span has ended', () => {
    expect(worldAt(one([]), T0 + 600_001)).toEqual([]);
  });

  // Both span comparisons are inclusive, and the three above cannot tell that from the strict form:
  // they all probe instants well inside the span or a millisecond past its end. These two sit
  // exactly on each edge, which is the only place the difference is visible.
  it('includes an agent at the exact instant it started', () => {
    expect(worldAt(line([ghost('a', T0 + 600_000, T0 + 1_200_000)], []), T0 + 600_000).map((a) => a.id)).toEqual(['a']);
  });

  it('includes an agent at the exact instant it ended', () => {
    expect(worldAt(one([]), T0 + 600_000).map((a) => a.id)).toEqual(['a']);
  });

  it('never lets one agent\'s change reach another', () => {
    const tl = line([ghost('a', T0, T0 + 600_000), ghost('b', T0, T0 + 600_000)], [change({ at: T0 + 10_000, lastAt: T0 + 30_000 })]);
    const out = worldAt(tl, T0 + 20_000);
    expect(out.find((x) => x.id === 'a')?.activity?.kind).toBe('terminal');
    expect(out.find((x) => x.id === 'b')?.activity).toBeUndefined();
  });

  it('does not mutate the timeline it was given', () => {
    // It runs on every frame, so a version that wrote onto the timeline's own agents would leak the
    // last frame's state into every later answer.
    const agents = [ghost('a', T0, T0 + 600_000)];
    worldAt(line(agents, [change({ at: T0 + 10_000 })]), T0 + 20_000);
    expect(agents[0].activity).toBeUndefined();
  });
});

describe('worldAt: what the agent is standing at', () => {
  it('carries the activity in force, stamped with its own start', () => {
    // `since` is the change's own time in REPLAY time, because AgentLayer decides whether to walk by
    // comparing it against the `now` it is handed, which is the replay cursor.
    expect(actAt([change({ at: T0 + 10_000, lastAt: T0 + 30_000 })], T0 + 20_000))
      .toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  it('takes the LAST change at or before the instant', () => {
    const cs = [change({ at: T0 + 10_000, lastAt: T0 + 19_000 }), change({ at: T0 + 20_000, kind: 'search', lastAt: T0 + 40_000 })];
    expect(actAt(cs, T0 + 25_000)?.kind).toBe('search');
    expect(actAt(cs, T0 + 15_000)?.kind).toBe('terminal');
  });

  it('includes a change landing exactly on the instant', () => {
    expect(actAt([change({ at: T0 + 10_000 })], T0 + 10_000)?.kind).toBe('terminal');
  });

  it('carries a note id for a library visit', () => {
    expect(actAt([change({ at: T0 + 10_000, kind: 'library', noteId: 'v/one', lastAt: T0 + 20_000 })], T0 + 15_000))
      .toEqual({ kind: 'library', noteId: 'v/one', since: T0 + 10_000 });
  });
});

// Rule 1. An activity holds the agent for RETURN_MS after the LAST SIGHTING of it, which is lastAt.
// The null change that follows says the agent went on to do something else; it is a different
// moment and deliberately not what the linger is measured from.
describe('worldAt: rule 1, the linger runs from the last sighting', () => {
  const ran = [change({ at: T0 + 10_000, lastAt: T0 + 20_000 }), change({ at: T0 + 25_000, kind: null })];

  it('keeps the activity while the linger is unexpired', () => {
    expect(actAt(ran, T0 + 20_000 + RETURN_MS - 1)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  it('drops it the moment the linger expires', () => {
    expect(actAt(ran, T0 + 20_000 + RETURN_MS)).toBeUndefined();
  });

  it('measures from the sighting and not from the null that followed it', () => {
    // The null lands 5s after the last sighting. Measured from the null the agent would still be at
    // the prop here; measured from the sighting, which is what the live world does, it is not.
    expect(actAt(ran, T0 + 25_000 + RETURN_MS - 1)).toBeUndefined();
  });

  it('holds the agent while the activity is still being reported, however long that is', () => {
    // A long build: one change, evidence for ten minutes. Nothing about a linger applies yet.
    expect(actAt([change({ at: T0 + 1_000, lastAt: T0 + 601_000 })], T0 + 300_000))
      .toEqual({ kind: 'terminal', since: T0 + 1_000 });
  });
});

// Rule 2. The same target seen again inside the linger is one visit reported in pieces.
describe('worldAt: rule 2, a resumption keeps its original stamp', () => {
  it('keeps the first stamp when the same target comes back inside the linger', () => {
    const cs = [change({ at: T0 + 10_000, lastAt: T0 + 20_000 }), change({ at: T0 + 21_000, lastAt: T0 + 30_000 })];
    // Probed AFTER the resumption would have settled had it been treated as a newcomer. Inside that
    // window rule 2 and rule 3 give the same answer (both hold the old stamp), so an assertion there
    // cannot tell them apart, and deleting rule 2 altogether still passed. Out here they differ: a
    // resumption keeps the first stamp, a newcomer would have taken over with its own.
    expect(actAt(cs, T0 + 25_000)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
    // And inside it too, which is the case the settle window is actually about.
    expect(actAt(cs, T0 + 22_000)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  it('keeps serving one visit from the first stamp however many pieces it arrives in', () => {
    // The shape plan 1 measured as roughly half of all real changes: an assistant thinking between
    // tool calls. Each piece resumes the last inside its linger, so the settle window is served once
    // for the whole visit rather than once per report.
    const cs = [
      change({ at: T0 + 10_000, lastAt: T0 + 12_000 }),
      change({ at: T0 + 13_000, lastAt: T0 + 15_000 }),
      change({ at: T0 + 16_000, lastAt: T0 + 40_000 }),
    ];
    expect(actAt(cs, T0 + 30_000)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  it('earns a fresh stamp when it comes back after the linger expired', () => {
    const cs = [change({ at: T0 + 10_000, lastAt: T0 + 20_000 }), change({ at: T0 + 20_000 + RETURN_MS, lastAt: T0 + 40_000 })];
    expect(actAt(cs, T0 + 20_000 + RETURN_MS + 100)?.since).toBe(T0 + 20_000 + RETURN_MS);
  });

  it('treats a different note in the library as a different target', () => {
    const cs = [
      change({ at: T0 + 10_000, kind: 'library', noteId: 'v/one', lastAt: T0 + 20_000 }),
      change({ at: T0 + 21_000, kind: 'library', noteId: 'v/two', lastAt: T0 + 40_000 }),
    ];
    expect(actAt(cs, T0 + 21_000 + SETTLE_MS)).toEqual({ kind: 'library', noteId: 'v/two', since: T0 + 21_000 });
  });
});

// Rule 3, and the two shapes that used to make replay disagree with the live world. Both are about
// a DIFFERENT target arriving while the previous one's linger still holds.
describe('worldAt: rule 3, a newcomer waits its settle window out at the prop', () => {
  it('stays at the old prop until the newcomer settles, then moves', () => {
    const cs = [change({ at: T0 + 10_000, lastAt: T0 + 20_000 }), change({ at: T0 + 21_000, kind: 'search', lastAt: T0 + 60_000 })];
    expect(actAt(cs, T0 + 21_000 + SETTLE_MS - 1)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
    expect(actAt(cs, T0 + 21_000 + SETTLE_MS)).toEqual({ kind: 'search', since: T0 + 21_000 });
  });

  // SHAPE ONE. A direct kind to kind change with no null between them, which the fold emits
  // whenever a tool_use follows a tool_result with nothing in between. There is no stop to measure
  // from, so before lastAt was on the wire this file returned the newcomer unsettled and the agent
  // walked home and straight back.
  it('applies with no null change between the two activities at all', () => {
    const cs = [change({ at: T0 + 10_000, lastAt: T0 + 20_000 }), change({ at: T0 + 20_500, kind: 'search', lastAt: T0 + 60_000 })];
    expect(actAt(cs, T0 + 21_000)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  // SHAPE TWO. A newcomer that stops before it ever settles. The live world never leaves the old
  // prop, because its third branch deliberately does not touch the cache, so the agent never
  // occupied the newcomer at all.
  it('does not move to a newcomer while the old prop still holds it, even one that stops early', () => {
    const cs = [
      change({ at: T0 + 10_000, lastAt: T0 + 20_000 }),
      change({ at: T0 + 21_000, kind: 'search', lastAt: T0 + 21_000 + SETTLE_MS - 1 }),
    ];
    expect(actAt(cs, T0 + 22_000)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  // SHAPE TWO. A newcomer that stops before it settles AND is followed by the agent going quiet.
  // The live world never leaves the old prop here: its third branch deliberately does not touch the
  // cache, so the agent never occupied the newcomer, and once the wire is empty the first branch
  // simply holds the old activity until its own linger runs out.
  it('goes back to the seat on the OLD activity when a newcomer stopped before settling', () => {
    const cs = [
      change({ at: T0 + 10_000, lastAt: T0 + 20_000 }),
      change({ at: T0 + 21_000, kind: 'search', lastAt: T0 + 21_000 + SETTLE_MS - 1 }),
      change({ at: T0 + 22_500, kind: null }),
    ];
    expect(actAt(cs, T0 + 22_800)).toEqual({ kind: 'terminal', since: T0 + 10_000 });
    // Expired on the TERMINAL's linger, not on the search's, because the agent never walked over.
    expect(actAt(cs, T0 + 20_000 + RETURN_MS)).toBeUndefined();
  });

  // The other half of the same rule, and the one a single pass gets wrong. The live world re-decides
  // every frame, so the instant the old linger runs out there is nothing holding the newcomer back
  // and the agent walks to it, settled or not.
  it('moves to a waiting newcomer the moment the old linger runs out', () => {
    const cs = [
      change({ at: T0 + 10_000, lastAt: T0 + 20_000 }),
      change({ at: T0 + 21_000, kind: 'search', lastAt: T0 + 60_000 }),
    ];
    // Old linger expires at 24_000; the newcomer would not have settled until 23_000, so here the
    // settle is what releases it.
    expect(actAt(cs, T0 + 23_000)?.kind).toBe('search');
  });

  it('does not hold the old prop once its own linger has run out', () => {
    // The displaced entry keeps its own expiry, so a newcomer that never settles cannot pin the
    // agent there forever.
    const cs = [
      change({ at: T0 + 10_000, lastAt: T0 + 20_000 }),
      change({ at: T0 + 20_000 + RETURN_MS - 1, kind: 'search', lastAt: T0 + 60_000 }),
    ];
    expect(actAt(cs, T0 + 20_000 + RETURN_MS + 500)?.kind).toBe('search');
  });

  it('moves straight to a newcomer that arrives after the old linger expired', () => {
    // No linger to wait inside, so it is a genuinely new visit and earns its walk immediately.
    const cs = [
      change({ at: T0 + 10_000, lastAt: T0 + 20_000 }),
      change({ at: T0 + 20_000 + RETURN_MS, kind: 'search', lastAt: T0 + 60_000 }),
    ];
    expect(actAt(cs, T0 + 20_000 + RETURN_MS + 1)).toEqual({ kind: 'search', since: T0 + 20_000 + RETURN_MS });
  });
});

describe('worldAt: stateless', () => {
  it('answers the same at an instant whether or not earlier instants were asked for first', () => {
    // Scrubbing straight to an instant and playing up to it must agree. This is a regression guard
    // against a future version that reintroduces a frame cache.
    const cs = [change({ at: T0 + 10_000, lastAt: T0 + 20_000 }), change({ at: T0 + 21_000, kind: 'search', lastAt: T0 + 60_000 })];
    const cold = worldAt(one(cs), T0 + 22_000);
    for (const t of [T0 + 11_000, T0 + 15_000, T0 + 20_500]) worldAt(one(cs), t);
    expect(worldAt(one(cs), T0 + 22_000)).toEqual(cold);
  });
});
