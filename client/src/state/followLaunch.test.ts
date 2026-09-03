import { describe, it, expect, vi } from 'vitest';
import type { Agent, WorldState } from '@agent-world/shared';
import { Store } from './store.js';
import { followLaunch } from './followLaunch.js';

const agent = (id: string): Agent => ({
  id, kind: 'session', name: id, project: 'p', cwd: '/p', startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: true, owned: true, spriteIndex: 0, position: { x: 0, y: 0 },
});

const state = (agents: Agent[]): WorldState =>
  ({ agents, notes: [], vaults: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

describe('followLaunch', () => {
  // agent:launched arrives the moment the SDK reports a session id, which is before the transcript
  // watcher has polled and put the agent in the world. Opening a panel for an id the store does
  // not have yet renders nothing, so the open waits for the agent to actually show up.
  it('waits for the launched agent to appear, then opens its panel', () => {
    const store = new Store();
    const open = vi.fn();
    followLaunch(store, open);
    store.apply({ type: 'agent:launched', agentId: 'new-1' });
    expect(open).not.toHaveBeenCalled();
    store.apply({ type: 'agent:upsert', agent: agent('new-1') });
    expect(open).toHaveBeenCalledWith('new-1');
  });

  it('opens immediately when the agent is already in the store', () => {
    const store = new Store();
    store.apply({ type: 'snapshot', state: state([agent('new-1')]) });
    const open = vi.fn();
    followLaunch(store, open);
    store.apply({ type: 'agent:launched', agentId: 'new-1' });
    expect(open).toHaveBeenCalledWith('new-1');
  });

  it('opens only once, and never for an agent that was not launched from here', () => {
    const store = new Store();
    const open = vi.fn();
    followLaunch(store, open);
    store.apply({ type: 'agent:launched', agentId: 'new-1' });
    store.apply({ type: 'agent:upsert', agent: agent('someone-else') });
    expect(open).not.toHaveBeenCalled();
    store.apply({ type: 'agent:upsert', agent: agent('new-1') });
    store.apply({ type: 'agent:upsert', agent: agent('new-1') });
    expect(open).toHaveBeenCalledTimes(1);
  });

  // A second launch while the first has still not appeared: the newest one is the one the user is
  // waiting on, and the stale id must not open a panel later.
  it('follows the most recent launch', () => {
    const store = new Store();
    const open = vi.fn();
    followLaunch(store, open);
    store.apply({ type: 'agent:launched', agentId: 'new-1' });
    store.apply({ type: 'agent:launched', agentId: 'new-2' });
    store.apply({ type: 'agent:upsert', agent: agent('new-1') });
    expect(open).not.toHaveBeenCalled();
    store.apply({ type: 'agent:upsert', agent: agent('new-2') });
    expect(open).toHaveBeenCalledWith('new-2');
  });

  it('stops following once unsubscribed', () => {
    const store = new Store();
    const open = vi.fn();
    const off = followLaunch(store, open);
    store.apply({ type: 'agent:launched', agentId: 'new-1' });
    off();
    store.apply({ type: 'agent:upsert', agent: agent('new-1') });
    expect(open).not.toHaveBeenCalled();
  });
});
