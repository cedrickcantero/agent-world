import { describe, it, expect } from 'vitest';
import type { Agent, ReplayChange, ReplayTimeline } from '@agent-world/shared';
import { worldAt } from './replay.js';

const T0 = Date.parse('2026-09-01T09:00:00.000Z');

const ghost = (id: string, startedAt: number, endedAt: number): Agent => ({
  id, kind: 'session', name: id, project: 'demo', cwd: '/w/demo',
  startedAt, lastActivityAt: endedAt, status: 'idle', tail: [], tasks: [],
  messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 },
});

const line = (agents: Agent[], changes: ReplayChange[]): ReplayTimeline =>
  ({ from: T0, to: T0 + 3_600_000, agents, changes, unreadable: 0 });

describe('worldAt', () => {
  it('shows nobody before the first agent started', () => {
    const tl = line([ghost('a', T0 + 600_000, T0 + 1_200_000)], []);
    expect(worldAt(tl, T0)).toEqual([]);
  });

  it('shows an agent whose span contains the instant', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], []);
    expect(worldAt(tl, T0 + 300_000).map((a) => a.id)).toEqual(['a']);
  });

  it('drops an agent whose span has ended', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], []);
    expect(worldAt(tl, T0 + 600_001)).toEqual([]);
  });

  // Both span comparisons are inclusive, and the three tests above cannot tell that from the
  // strict form: they all probe instants well inside the span or a millisecond past its end. These
  // two sit exactly on each edge, which is the only place the difference is visible. Without them a
  // later edit to a strict comparison makes a session vanish for the frame it ended on, and the
  // suite still reports green.
  it('includes an agent at the exact instant it started', () => {
    const tl = line([ghost('a', T0 + 600_000, T0 + 1_200_000)], []);
    expect(worldAt(tl, T0 + 600_000).map((a) => a.id)).toEqual(['a']);
  });

  it('includes an agent at the exact instant it ended', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], []);
    expect(worldAt(tl, T0 + 600_000).map((a) => a.id)).toEqual(['a']);
  });

  it('carries the change in force at the instant, with since set to its own time', () => {
    // since must be the change's own time, in replay time, because AgentLayer decides whether to
    // walk by comparing it against the now it is given, which Task 3 makes the replay cursor.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
    ]);
    const [a] = worldAt(tl, T0 + 20_000);
    expect(a.activity).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  it('takes the LAST change at or before the instant', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: 'search' },
    ]);
    expect(worldAt(tl, T0 + 25_000)[0].activity?.kind).toBe('search');
    expect(worldAt(tl, T0 + 15_000)[0].activity?.kind).toBe('terminal');
  });

  it('includes a change landing exactly on the instant', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
    ]);
    expect(worldAt(tl, T0 + 10_000)[0].activity?.kind).toBe('terminal');
  });

  it('leaves an agent with no activity when its change said the activity stopped', () => {
    // A null kind is how plan 1 records an agent stopping, and absent activity is how the live
    // world says "sitting at your seat", so a null change must produce no activity at all.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
    ]);
    expect(worldAt(tl, T0 + 25_000)[0].activity).toBeUndefined();
  });

  // The linger, which is what makes dragging the scrubber to an instant show the same thing as
  // playing through it. AgentLayer holds a sprite at its prop for RETURN_MS (4000) after an
  // activity stops; live it does that from what it saw on earlier frames, and a cold jump has no
  // earlier frames. Deriving it here keeps the answer a pure function of the timeline and cursor.
  it('keeps the stopped activity while the linger is unexpired', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
    ]);
    // 3999ms after the stop: still standing at the terminal.
    const [a] = worldAt(tl, T0 + 23_999);
    expect(a.activity).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  it('drops the activity the moment the linger expires', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
    ]);
    // Exactly RETURN_MS after the stop, so the window is over and the agent is back at its seat.
    expect(worldAt(tl, T0 + 24_000)[0].activity).toBeUndefined();
  });

  it('measures the linger from the first stop in a run, not the last', () => {
    // A second null saying it is still stopped must not buy another four seconds at the prop.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
      { agentId: 'a', at: T0 + 22_000, kind: null },
    ]);
    expect(worldAt(tl, T0 + 24_500)[0].activity).toBeUndefined();
  });

  it('a new activity waits its settle window out at the prop the agent is standing at, then takes over', () => {
    // The third placement rule, mirroring AgentLayer's own. The newcomer has to wait SETTLE_MS
    // somewhere before it is worth a walk, and the seat is the one wrong place: the agent is not in
    // it, so serving the window there is a walk home followed straight by a walk back out.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
      { agentId: 'a', at: T0 + 21_000, kind: 'search' },
    ]);
    // 1000ms into search's settle window: still standing at the terminal, not walking home.
    expect(worldAt(tl, T0 + 22_000)[0].activity).toEqual({ kind: 'terminal', since: T0 + 10_000 });
    // Settled: search has held long enough to be worth the walk.
    expect(worldAt(tl, T0 + 23_000)[0].activity).toEqual({ kind: 'search', since: T0 + 21_000 });
  });

  it('a newcomer that never settles does not pin the agent to the old prop forever', () => {
    // The displaced entry keeps its OWN expiry, measured from when it stopped rather than from now.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
      { agentId: 'a', at: T0 + 23_900, kind: 'search' },
    ]);
    // The terminal's linger runs out at T0 + 24_000 whatever search does, so from there the answer
    // is search on its own stamp rather than the terminal held over indefinitely.
    expect(worldAt(tl, T0 + 24_100)[0].activity).toEqual({ kind: 'search', since: T0 + 23_900 });
  });

  it('a stop is forgotten once a new activity starts, however long that activity then runs', () => {
    // Checked well past RETURN_MS after the OLD stop, but the agent started something new in the
    // meantime and never stopped again, so it is still at that new prop. Without clearing the stop
    // on resumption, the expired old stop would send an actively working agent home.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
      { agentId: 'a', at: T0 + 21_000, kind: 'search' },
    ]);
    expect(worldAt(tl, T0 + 25_000)[0].activity).toEqual({ kind: 'search', since: T0 + 21_000 });
  });

  it('a resumption of the same target inside the linger keeps the original since', () => {
    // The agent never left the terminal: it ran a command, thought for a moment, ran another. Its
    // settle window was already served on arrival, so the resumption must not restart it and send
    // the agent home for two seconds. This is the shape plan 1 measured as roughly half of all
    // recorded changes, so getting it wrong would make most of a replay flicker.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
      { agentId: 'a', at: T0 + 21_000, kind: 'terminal' },
    ]);
    expect(worldAt(tl, T0 + 21_500)[0].activity).toEqual({ kind: 'terminal', since: T0 + 10_000 });
  });

  it('a resumption AFTER the linger expired earns a fresh since', () => {
    // It went home in between, so this is a new visit and it pays for its own walk.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
      { agentId: 'a', at: T0 + 30_000, kind: 'terminal' },
    ]);
    expect(worldAt(tl, T0 + 30_500)[0].activity).toEqual({ kind: 'terminal', since: T0 + 30_000 });
  });

  it('a different note in the library is a different target, not a resumption', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'library', noteId: 'v/one' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
      { agentId: 'a', at: T0 + 21_000, kind: 'library', noteId: 'v/two' },
    ]);
    // Read once the second note has settled, so this asserts what it is actually about: the second
    // note carries its OWN stamp. A resumption would have handed it the first note's, and it would
    // have been treated as one unbroken visit to a shelf the agent had in fact left.
    expect(worldAt(tl, T0 + 23_000)[0].activity).toEqual({ kind: 'library', noteId: 'v/two', since: T0 + 21_000 });
  });

  it('answers the same at an instant whether or not earlier instants were asked for first', () => {
    // The property the whole linger derivation exists to hold: scrubbing straight to an instant
    // and playing up to it must agree. Nothing here is stateful, so this is a regression guard
    // against a future version that reintroduces a cache.
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
      { agentId: 'a', at: T0 + 20_000, kind: null },
    ]);
    const cold = worldAt(tl, T0 + 22_000);
    for (const t of [T0 + 11_000, T0 + 15_000, T0 + 20_500]) worldAt(tl, t);
    expect(worldAt(tl, T0 + 22_000)).toEqual(cold);
  });

  it('carries a note id for a library visit', () => {
    const tl = line([ghost('a', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'library', noteId: 'v/one' },
    ]);
    expect(worldAt(tl, T0 + 20_000)[0].activity).toEqual({ kind: 'library', noteId: 'v/one', since: T0 + 10_000 });
  });

  it("never lets one agent's change reach another", () => {
    const tl = line([ghost('a', T0, T0 + 600_000), ghost('b', T0, T0 + 600_000)], [
      { agentId: 'a', at: T0 + 10_000, kind: 'terminal' },
    ]);
    const out = worldAt(tl, T0 + 20_000);
    expect(out.find((x) => x.id === 'a')?.activity?.kind).toBe('terminal');
    expect(out.find((x) => x.id === 'b')?.activity).toBeUndefined();
  });

  it('does not mutate the timeline it was given', () => {
    // It is called on every frame, so a version that wrote activity onto the timeline's own agents
    // would leak the last frame's state into every later answer.
    const agents = [ghost('a', T0, T0 + 600_000)];
    const tl = line(agents, [{ agentId: 'a', at: T0 + 10_000, kind: 'terminal' }]);
    worldAt(tl, T0 + 20_000);
    expect(agents[0].activity).toBeUndefined();
  });
});
