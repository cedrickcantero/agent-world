import { describe, it, expect } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorldEvent } from '@agent-world/shared';
import { AgentTracker } from '../../src/claude/agentTracker.js';
import { pickNotifier } from '../../src/ws.js';
import * as L from '../fixtures/lines.js';
import { makeClaudeHome, writeSession, appendSession, writeRegistry, FIXTURE_PROC_START } from '../fixtures/claudeHome.js';

const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const CWD = '/Users/me/Workspace/warehouse-tools';

function tracker(home: string, clock: { now: number }, alive: Set<number>, onEvents: (e: WorldEvent[]) => void) {
  return new AgentTracker({
    claudeHome: home, now: () => clock.now, isAlive: (pid) => alive.has(pid),
    liveWindowMs: 300000, idleAfterMs: 120000, subagentGraceMs: 60000,
    procStartsFor: async (pids) => new Map(pids.map((pid) => [pid, FIXTURE_PROC_START])),
    isOwned: () => true,
    onEvents,
  });
}

describe('AgentTracker event emission', () => {
  it('emits turn:ended once when a session ends its turn, and never again while nothing changes', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    const events: WorldEvent[] = [];
    await writeRegistry(home, 100, 's1', CWD, 'demo-30');
    const path = await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set([100]), (e) => events.push(...e));

    // The first sight of an agent is never news, whatever state it is already in. Without this a
    // server restart would fire a burst of events for every session already running.
    await t.poll();
    expect(events).toEqual([]);

    // assistantText carries stop_reason end_turn, which deriveStatus reads as 'waiting'.
    clock.now = T0 + 1000;
    await appendSession(path, [L.userToolResult, L.assistantText], T0 + 1000);
    await t.poll();
    expect(events.map((e) => e.kind)).toEqual(['turn:ended']);
    expect(events[0]).toMatchObject({
      agentId: 's1', agentName: 'demo-30', project: 'warehouse-tools', owned: true,
    });

    // The edge rule end to end: polling again with nothing changed adds nothing. This is the whole
    // reason the tracker holds lastStatus, and the assertion that a 1 Hz poll cannot spam you.
    clock.now = T0 + 2000;
    await t.poll();
    expect(events).toHaveLength(1);
  });
});

// The three tests below cover the paths that the first test cannot reach, because it drives a bare
// tracker whose agents() is only ever called by its own poll. In production a WorldStore sits on
// the tracker and calls agents() on every agent upsert AND on every vault note change, so toAgent
// runs many times per poll, at arbitrary clocks, against whatever t.tasks the last poll left
// behind. That is the condition under which event derivation inside toAgent goes wrong.

describe('AgentTracker event emission with agents() called between polls', () => {
  it('does not lose the agent:stalled when a note change calls agents() across the idle boundary', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    const events: WorldEvent[] = [];
    await writeRegistry(home, 100, 's1', CWD, 'demo-30');
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set([100]), (e) => events.push(...e));

    // First poll: working, and no tasks on disk yet, so the task list the tracker holds is empty.
    await t.poll();
    expect(events).toEqual([]);

    // Work is registered after that poll, exactly as a real agent's todo list appears mid turn.
    await mkdir(join(home, 'tasks', 's1'), { recursive: true });
    await writeFile(join(home, 'tasks', 's1', '1.json'), JSON.stringify({ id: '1', subject: 'Ship it', status: 'in_progress' }));

    // A note is saved: WorldStore.relayout calls agents(), which reaches toAgent with a clock that
    // has crossed idleAfterMs but with the stale, empty task list. Deriving there would decide
    // "idle with nothing outstanding", emit nothing, and record idle as observed, after which the
    // poll below could never see the transition again and the stall would be lost for good.
    clock.now = T0 + 200000;
    t.agents();
    expect(events).toEqual([]);

    // The poll is the only observer, and it reads the tasks first, so it sees the real thing.
    await t.poll();
    expect(events.map((e) => e.kind)).toEqual(['agent:stalled']);
    expect(events[0]).toMatchObject({ agentId: 's1', agentName: 'demo-30', at: T0 + 200000 });

    // And it stays reported exactly once however many more reads happen.
    clock.now = T0 + 200001;
    t.agents();
    await t.poll();
    expect(events).toHaveLength(1);
  });

  it('emits nothing at all from agents(), however far the clock has moved since the last poll', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    const events: WorldEvent[] = [];
    await writeRegistry(home, 100, 's1', CWD, 'demo-30');
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    await mkdir(join(home, 'tasks', 's1'), { recursive: true });
    await writeFile(join(home, 'tasks', 's1', '1.json'), JSON.stringify({ id: '1', subject: 'Ship it', status: 'in_progress' }));
    const t = tracker(home, clock, new Set([100]), (e) => events.push(...e));

    await t.poll();
    expect(events).toEqual([]);

    // Everything an emitting toAgent would need is in place here: unfinished tasks freshly read by
    // the poll above, and a clock past idleAfterMs. toAgent is a read accessor, so it must still
    // produce nothing; the poll after it owns the transition.
    clock.now = T0 + 200000;
    t.agents();
    t.agents();
    expect(events).toEqual([]);

    await t.poll();
    expect(events.map((e) => e.kind)).toEqual(['agent:stalled']);
  });
});

describe('AgentTracker session:ended', () => {
  it('emits exactly one session:ended when a session goes offline, and nothing after it is gone', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    const events: WorldEvent[] = [];
    const alive = new Set([100]);
    await writeRegistry(home, 100, 's1', CWD, 'demo-30');
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, alive, (e) => events.push(...e));

    await t.poll();
    expect(events).toEqual([]);

    // The process is gone and the transcript has been quiet for longer than liveWindowMs, which is
    // the only way a session is ever 'offline'. The poll drops it in the same pass, so the event
    // has to be raised at the drop or it can never be raised at all.
    alive.delete(100);
    clock.now = T0 + 400000;
    await t.poll();
    expect(events.map((e) => e.kind)).toEqual(['session:ended']);
    // The name falls back to project-shortId because the registry entry that carried 'demo-30' is
    // exactly what disappeared. The event still names the right agent and project.
    expect(events[0]).toMatchObject({ agentId: 's1', agentName: 'warehouse-tools-s1', project: 'warehouse-tools', owned: true, at: T0 + 400000 });

    // Untracked now, so a further poll has nothing to say about it. A session cannot end twice.
    clock.now = T0 + 401000;
    await t.poll();
    expect(events).toHaveLength(1);
  });
});

describe('pickNotifier', () => {
  const p = (canNotify: boolean) => ({ focused: false, canNotify });

  it('skips a client that cannot notify and picks one that can', () => {
    // The exact two tab case the policy cannot see: it aggregates canNotify with .some(), returns
    // interrupt client, and the osascript fallback is already skipped by then. Handing the line to
    // the first tab here would display nothing and lose the notification silently.
    const clients = ['a', 'b'];
    const presence = new Map([['a', p(false)], ['b', p(true)]]);
    expect(pickNotifier(clients, presence)).toBe('b');
  });

  it('picks exactly one client when several can notify, and it is the first in insertion order', () => {
    const clients = ['a', 'b', 'c'];
    const presence = new Map([['a', p(true)], ['b', p(true)], ['c', p(true)]]);
    expect(pickNotifier(clients, presence)).toBe('a');
  });

  it('returns undefined when no client can notify, so nobody is handed an interrupt they cannot show', () => {
    const clients = ['a', 'b'];
    const presence = new Map([['a', p(false)], ['b', p(false)]]);
    expect(pickNotifier(clients, presence)).toBeUndefined();
  });

  it('returns undefined for a client that has never reported its presence', () => {
    expect(pickNotifier(['a'], new Map())).toBeUndefined();
  });
});
