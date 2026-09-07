import { describe, it, expect } from 'vitest';
import type { Agent, WorldEvent } from '@agent-world/shared';
import { rankAgents } from './rank.js';

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', kind: 'session', name: 'demo-ab12', project: 'demo', cwd: '/w/demo',
  startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [],
  messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 }, ...over,
});

const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: 0, ...over,
});

describe('rankAgents', () => {
  it('puts an agent with an event in needy and leaves it out of others', () => {
    const r = rankAgents([agent({ id: 'a1' })], [event({ agentId: 'a1' })], '');
    expect(r.needy.map((n) => n.event.id)).toEqual(['e1']);
    expect(r.others).toEqual([]);
  });

  it('puts an agent with no event in others', () => {
    const r = rankAgents([agent({ id: 'a2', name: 'other' })], [], '');
    expect(r.needy).toEqual([]);
    expect(r.others.map((a) => a.id)).toEqual(['a2']);
  });

  it('keeps the event order it was given, which is newest first', () => {
    const events = [event({ id: 'newer', agentId: 'a1' }), event({ id: 'older', agentId: 'a1' })];
    expect(rankAgents([agent()], events, '').needy.map((n) => n.event.id)).toEqual(['newer', 'older']);
  });

  // A dead row: the server replays recent events on reconnect, and one can name an agent that has
  // since left the world. Task 4 renders these dimmed, so the pairing has to survive the miss.
  it('marks a needy row whose agent is gone by leaving agent undefined', () => {
    const r = rankAgents([], [event({ agentId: 'ghost' })], '');
    expect(r.needy).toHaveLength(1);
    expect(r.needy[0].agent).toBeUndefined();
  });

  it('pairs a needy row with its live agent', () => {
    const r = rankAgents([agent({ id: 'a1' })], [event({ agentId: 'a1' })], '');
    expect(r.needy[0].agent?.id).toBe('a1');
  });

  describe('the filter', () => {
    const agents = [
      agent({ id: 'a1', name: 'pickle-99', project: 'pickleball', cwd: '/w/pickleball' }),
      agent({ id: 'a2', name: 'world-11', project: 'agent-world', cwd: '/w/agent-world' }),
    ];

    it('matches nothing away when the query is empty', () => {
      expect(rankAgents(agents, [], '').others).toHaveLength(2);
    });

    it('matches on name', () => {
      expect(rankAgents(agents, [], 'pickle-9').others.map((a) => a.id)).toEqual(['a1']);
    });

    it('matches on project', () => {
      expect(rankAgents(agents, [], 'agent-w').others.map((a) => a.id)).toEqual(['a2']);
    });

    // Two projects under different roots can share a directory name, which is why the full path is
    // searchable and not only the basename.
    it('matches on cwd', () => {
      expect(rankAgents(agents, [], '/w/pickle').others.map((a) => a.id)).toEqual(['a1']);
    });

    it('ignores case on both sides', () => {
      expect(rankAgents(agents, [], 'PICKLE').others.map((a) => a.id)).toEqual(['a1']);
    });

    it('returns both sections empty when nothing matches', () => {
      const r = rankAgents(agents, [event({ agentId: 'a1' })], 'zzz');
      expect(r.needy).toEqual([]);
      expect(r.others).toEqual([]);
    });

    it('filters needy rows through their live agent, so cwd works there too', () => {
      const r = rankAgents(agents, [event({ agentId: 'a1', agentName: 'pickle-99', project: 'pickleball' })], '/w/pickle');
      expect(r.needy).toHaveLength(1);
    });

    // A dead row has no agent to read a cwd from, so it can only be matched on what the event
    // itself carries. Better than dropping it from a filtered view and leaving the count stuck.
    it('filters a dead needy row on the event name and project alone', () => {
      const r = rankAgents([], [event({ agentId: 'ghost', agentName: 'ghost-77', project: 'old' })], 'ghost-7');
      expect(r.needy).toHaveLength(1);
      expect(rankAgents([], [event({ agentId: 'ghost', agentName: 'ghost-77', project: 'old' })], 'zzz').needy).toEqual([]);
    });
  });
});
