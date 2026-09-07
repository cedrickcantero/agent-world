import { describe, it, expect } from 'vitest';
import type { WorldEvent } from '@agent-world/shared';
import { AgentTracker } from '../../src/claude/agentTracker.js';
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
