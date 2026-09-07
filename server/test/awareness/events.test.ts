import { describe, it, expect } from 'vitest';
import { deriveEvents, type AgentSnapshot } from '../../src/awareness/events.js';

const snap = (over: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
  id: 'sess1', name: 'demo-ab12', project: 'demo', owned: true, kind: 'session',
  status: 'working', tasks: [], ...over,
});

describe('deriveEvents', () => {
  it('emits turn:ended when an agent stops working and waits', () => {
    const events = deriveEvents(snap({ status: 'working' }), snap({ status: 'waiting' }), 1000);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'turn:ended', agentId: 'sess1', at: 1000, owned: true });
  });

  // The edge rule. A poll that sees the same status again is not news, and this is the property
  // that stops a 1 Hz poll from notifying once per second forever.
  it('emits nothing when the status has not changed', () => {
    expect(deriveEvents(snap({ status: 'waiting' }), snap({ status: 'waiting' }), 1000)).toEqual([]);
  });

  it('emits session:ended when a session goes offline', () => {
    const events = deriveEvents(snap({ status: 'idle' }), snap({ status: 'offline' }), 5);
    expect(events.map((e) => e.kind)).toEqual(['session:ended']);
  });

  it('emits session:ended when a subagent finishes', () => {
    const prev = snap({ kind: 'subagent', status: 'working' });
    const next = snap({ kind: 'subagent', status: 'finished' });
    expect(deriveEvents(prev, next, 7).map((e) => e.kind)).toEqual(['session:ended']);
  });

  it('emits agent:stalled when it goes idle with unfinished work', () => {
    const next = snap({ status: 'idle', tasks: [{ status: 'in_progress' }] });
    expect(deriveEvents(snap({ status: 'working' }), next, 9).map((e) => e.kind)).toEqual(['agent:stalled']);
  });

  // The false positive control. Quiet with nothing left to do is an agent that finished, not one
  // that got stuck, and it must stay silent.
  it('emits nothing when it goes idle with no unfinished work', () => {
    const next = snap({ status: 'idle', tasks: [{ status: 'completed' }] });
    expect(deriveEvents(snap({ status: 'working' }), next, 9)).toEqual([]);
  });

  it('emits nothing the first time an agent is seen', () => {
    expect(deriveEvents(undefined, snap({ status: 'waiting' }), 3)).toEqual([]);
  });

  it('builds an id from the agent, kind and time', () => {
    const [event] = deriveEvents(snap({ status: 'working' }), snap({ status: 'waiting' }), 42);
    expect(event.id).toBe('sess1:turn:ended:42');
  });
});
