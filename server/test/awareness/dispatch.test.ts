import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { CONTROL_MESSAGE_TYPES, type Agent, type Note, type Vault, type WorldEvent } from '@agent-world/shared';
import type { Config } from '../../src/config.js';
import type { AgentController } from '../../src/control/types.js';
import { WorldStore } from '../../src/world/world.js';
import { startServer } from '../../src/ws.js';
import { SessionIndex } from '../../src/history/indexer.js';
import { EventLog } from '../../src/history/eventLog.js';
import { InterruptPolicy } from '../../src/awareness/policy.js';
import { makeDispatch } from '../../src/awareness/dispatch.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Never refreshed: this suite exercises the dispatch seam, not the history index, so an
// instance that always reports zero sessions is enough to satisfy startServer's signature.
const stubSessionIndex = () => new SessionIndex({ claudeHome: '/dev/null', cachePath: '/dev/null/index.json' });

// A freshly loaded, empty EventLog in its own temp directory: this suite exercises the dispatch
// seam, not the event log itself.
async function freshEventLog(): Promise<EventLog> {
  const dir = await mkdtemp(join(tmpdir(), 'aw-dispatchlog-'));
  const log = new EventLog(join(dir, 'events.jsonl'));
  await log.load();
  return log;
}

/**
 * The seam nothing crossed before: a real websocket server, the real InterruptPolicy, and the real
 * makeDispatch, driven the way index.ts drives them.
 *
 * Every unit around this seam passed while the feature was broken in the running app. The client's
 * mirror of the control-message list had drifted, so agent:watch was refused and watching did
 * nothing; presence was reported before the socket opened, so the server never heard it and
 * notified the desktop while the user was looking at the map. Neither is visible from a policy
 * test, a ws.ts test, or a client test. They are only visible from here.
 */

class FakeAgents extends EventEmitter { parseFailures = 0; list: Agent[] = []; agents() { return this.list; } }
class FakeVault extends EventEmitter {
  n: Note[] = []; v: Vault[] = [];
  notes() { return this.n; }
  links() { return []; }
  vaults() { return this.v; }
  async body(_id: string) { return null; }
}

const stubController = (): AgentController => ({
  launch: vi.fn(async () => ({ sessionId: 'stub-1' })),
  send: vi.fn(async () => {}),
  respondToPermission: vi.fn(),
  canMessage: () => false,
  ownedIds: () => [],
  stop: vi.fn(async () => {}),
  stopAll: vi.fn(async () => {}),
});

const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'sess1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: 0, ...over,
});

let stop: (() => Promise<void>) | null = null;
afterEach(async () => { await stop?.(); stop = null; });

/** A server plus the dispatch index.ts would have built for it, and a fake osascript sink. */
async function harness() {
  const agents = new FakeAgents();
  const vault = new FakeVault();
  const store = new WorldStore(agents as any, vault as any);
  const server = await startServer({ port: 0 } as Config, store, vault as any, stubController(), stubSessionIndex(), await freshEventLog());
  const notified: string[] = [];
  const policy = new InterruptPolicy();
  const dispatch = makeDispatch({
    policy,
    presence: server.presence,
    isWatched: server.isWatched,
    deliver: server.deliver,
    notifyDesktop: (text) => notified.push(text),
  });
  stop = () => server.close();
  return { server, dispatch, notified };
}

/** Connects a client and collects everything it is sent. Resolves once the snapshot has landed, so
 *  a test never races the connection setup. */
async function client(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const received: any[] = [];
  ws.on('message', (d) => received.push(JSON.parse(String(d))));
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  await settle(() => received.some((m) => m.type === 'snapshot'));
  return { ws, received, events: () => received.filter((m) => m.type === 'event').map((m) => m.event) };
}

/** Waits for a condition the server will satisfy over the socket. Everything here is local and
 *  in-process, so this is a handful of ticks, never a real wait. */
async function settle(until: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (!until()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting on the socket');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('the control token gate, as the client actually meets it', () => {
  // Finding 1 in the flesh. The client decides what to sign from CONTROL_MESSAGE_TYPES; this asserts
  // the server refuses exactly that same set unsigned. While the client kept its own copy of the
  // list the two disagreed about agent:watch and nothing anywhere noticed.
  it('refuses every control message sent without the token, agent:watch included', async () => {
    const { server } = await harness();
    const c = await client(server.port);
    for (const type of CONTROL_MESSAGE_TYPES) {
      c.ws.send(JSON.stringify({ type, agentId: 'sess1', watch: true }));
    }
    await settle(() => c.received.filter((m) => m.type === 'error').length === CONTROL_MESSAGE_TYPES.size);
    for (const type of CONTROL_MESSAGE_TYPES) {
      expect(c.received.some((m) => m.type === 'error' && m.message.startsWith(type))).toBe(true);
    }
    c.ws.close();
  });

  // And that a signed agent:watch actually takes effect, which is the half the error above cannot
  // prove: an external session is silent by default, and watching it is the only way to change that.
  it('starts interrupting for an external session once agent:watch is accepted', async () => {
    const { server, dispatch, notified } = await harness();
    const c = await client(server.port);

    dispatch([event({ id: 'before', owned: false })]);
    await settle(() => c.events().length === 1);
    expect(notified).toEqual([]);
    expect(c.events()[0].sound).toBeUndefined();

    c.ws.send(JSON.stringify({ type: 'agent:watch', agentId: 'sess1', watch: true, token: server.controlToken }));
    await settle(() => server.isWatched('sess1'));

    dispatch([event({ id: 'after', owned: false })]);
    await settle(() => c.events().length === 2);
    expect(notified).toEqual(['demo-ab12 is waiting for you']);
    expect(c.events()[1].sound).toBe(true);
    c.ws.close();
  });

  it('stops interrupting again once the watch is dropped', async () => {
    const { server, dispatch, notified } = await harness();
    const c = await client(server.port);
    c.ws.send(JSON.stringify({ type: 'agent:watch', agentId: 'sess1', watch: true, token: server.controlToken }));
    await settle(() => server.isWatched('sess1'));
    c.ws.send(JSON.stringify({ type: 'agent:watch', agentId: 'sess1', watch: false, token: server.controlToken }));
    await settle(() => !server.isWatched('sess1'));

    dispatch([event({ id: 'unwatched', owned: false })]);
    await settle(() => c.events().length === 1);
    expect(notified).toEqual([]);
    c.ws.close();
  });
});

describe('presence routing, end to end', () => {
  // Finding 2's consequence. A page that never reports presence leaves the server on its
  // conservative default and the desktop gets notified while the user is looking at the map.
  it('notifies the desktop when a connected client has said nothing about itself', async () => {
    const { server, dispatch, notified } = await harness();
    const c = await client(server.port);
    dispatch([event()]);
    await settle(() => c.events().length === 1);
    expect(notified).toEqual(['demo-ab12 is waiting for you']);
    expect(c.events()[0].interrupt).toBeUndefined();
    c.ws.close();
  });

  it('raises no desktop notification at all once the client reports it is focused', async () => {
    const { server, dispatch, notified } = await harness();
    const c = await client(server.port);
    c.ws.send(JSON.stringify({ type: 'client:presence', focused: true, canNotify: true }));
    await settle(() => server.presence().focused);

    dispatch([event()]);
    await settle(() => c.events().length === 1);
    expect(notified).toEqual([]);
    expect(c.events()[0].interrupt).toBeUndefined();
    // The cue still plays: it is an in-app channel and fires in all three presence states.
    expect(c.events()[0].sound).toBe(true);
    c.ws.close();
  });

  it('hands the interrupt line to the client when a tab is open, unfocused and able to notify', async () => {
    const { server, dispatch, notified } = await harness();
    const c = await client(server.port);
    c.ws.send(JSON.stringify({ type: 'client:presence', focused: false, canNotify: true }));
    await settle(() => server.presence().canNotify);

    dispatch([event()]);
    await settle(() => c.events().length === 1);
    expect(notified).toEqual([]);
    expect(c.events()[0].interrupt).toBe('demo-ab12 is waiting for you');
    c.ws.close();
  });

  // deliver's use of pickNotifier, which only shows up with two connections: the policy aggregates
  // canNotify with .some(), so it says "client" on the strength of the second tab, and handing the
  // line to the first would display nothing with the osascript fallback already skipped.
  it('gives the interrupt line to exactly one tab, and to one that can display it', async () => {
    const { server, dispatch, notified } = await harness();
    const deaf = await client(server.port);
    const able = await client(server.port);
    deaf.ws.send(JSON.stringify({ type: 'client:presence', focused: false, canNotify: false }));
    able.ws.send(JSON.stringify({ type: 'client:presence', focused: false, canNotify: true }));
    await settle(() => server.presence().canNotify);

    dispatch([event()]);
    await settle(() => deaf.events().length === 1 && able.events().length === 1);
    expect(notified).toEqual([]);
    // Both tabs get the event, because the queue is a record and must never have holes.
    expect(deaf.events()[0].interrupt).toBeUndefined();
    expect(able.events()[0].interrupt).toBe('demo-ab12 is waiting for you');
    deaf.ws.close();
    able.ws.close();
  });
});

describe('what dispatch broadcasts', () => {
  it('sends an unowned, unwatched event to the queue with no sound and no interrupt', async () => {
    const { server, dispatch, notified } = await harness();
    const c = await client(server.port);
    dispatch([event({ owned: false })]);
    await settle(() => c.events().length === 1);
    expect(notified).toEqual([]);
    expect(c.events()[0]).toMatchObject({ id: 'e1', agentId: 'sess1' });
    expect(c.events()[0].sound).toBeUndefined();
    expect(c.events()[0].interrupt).toBeUndefined();
    c.ws.close();
  });

  it('broadcasts a duplicate to nobody', async () => {
    const { server, dispatch } = await harness();
    const c = await client(server.port);
    dispatch([event({ id: 'same' })]);
    dispatch([event({ id: 'same' })]);
    await settle(() => c.events().length === 1);
    // Give a second broadcast every chance to show up before concluding it did not.
    await new Promise((r) => setTimeout(r, 50));
    expect(c.events()).toHaveLength(1);
    c.ws.close();
  });
});

describe('rebuilding the queue after a refresh', () => {
  // The queue lives only in the page. Before this, a refresh lost it outright: nothing replays it,
  // and re-deriving the same events would be suppressed by the policy as duplicates.
  it('replays recent events to a client that connects later, oldest first', async () => {
    const { server, dispatch } = await harness();
    const first = await client(server.port);
    dispatch([event({ id: 'one', at: 1 }), event({ id: 'two', agentId: 'sess2', at: 2 })]);
    await settle(() => first.events().length === 2);
    first.ws.close();

    const reloaded = await client(server.port);
    await settle(() => reloaded.events().length === 2);
    expect(reloaded.events().map((e) => e.id)).toEqual(['one', 'two']);
    reloaded.ws.close();
  });

  // A replay must be inert. It carries no interrupt line and no sound flag, so reloading a page
  // cannot re-raise a notification or re-play the cue for something that already happened.
  it('replays without the interrupt line or the sound flag', async () => {
    const { server, dispatch } = await harness();
    const live = await client(server.port);
    live.ws.send(JSON.stringify({ type: 'client:presence', focused: false, canNotify: true }));
    await settle(() => server.presence().canNotify);
    dispatch([event()]);
    await settle(() => live.events().length === 1);
    expect(live.events()[0].interrupt).toBe('demo-ab12 is waiting for you');
    expect(live.events()[0].sound).toBe(true);

    const reloaded = await client(server.port);
    await settle(() => reloaded.events().length === 1);
    expect(reloaded.events()[0].interrupt).toBeUndefined();
    expect(reloaded.events()[0].sound).toBeUndefined();
    live.ws.close();
    reloaded.ws.close();
  });
});
