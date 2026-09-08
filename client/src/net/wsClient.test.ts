import { describe, it, expect, vi, afterEach } from 'vitest';
import type { WorldEvent } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { connect } from './wsClient.js';

/**
 * A stand in for the browser's WebSocket, so the reconnect and flush wiring can be driven without a
 * server. Only what wsClient touches: the four handlers, readyState, send and close, plus the OPEN
 * constant, which wsClient reads off the global rather than off the instance.
 */
class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.last = this; }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; this.onclose?.(); }
  /** What the browser does on a successful handshake. */
  accept() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
}

const original = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.WebSocket = original;
  (globalThis as any).fetch = originalFetch;
  vi.useRealTimers();
  FakeSocket.last = null;
});

/**
 * A stand in for the /control-token endpoint, whose answer the tests move between attempts.
 *
 * Every test here has to install one. Without a stub, fetchControlToken swallows the failure and
 * returns null, which is the FAILED path: a suite that leaves it unstubbed is testing the unsigned
 * behaviour and cannot tell a signed flush from a refused one. That is exactly how the original
 * flush test passed against the bug it was written to catch.
 */
function stubTokenEndpoint(token: string | null = null) {
  const state = {
    token,
    calls: 0,
    // Held open so a test can drive the window between the socket opening and the token landing.
    gate: null as null | { open: () => void },
  };
  (globalThis as any).fetch = async () => {
    state.calls += 1;
    if (state.gate) await new Promise<void>((resolve) => { state.gate = { open: resolve }; });
    return state.token === null
      ? { ok: false, json: async () => ({}) }
      : { ok: true, json: async () => ({ token: state.token }) };
  };
  return state;
}

/**
 * Lets the token fetch and the flush chained onto it run to completion.
 *
 * A plain loop of microtask turns rather than a timer, so it works the same under fake timers: the
 * chain is fetch, then res.json(), then wsClient's own .then, which is a handful of turns and never
 * a macrotask.
 */
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function harness() {
  (globalThis as any).WebSocket = FakeSocket;
  let net: ReturnType<typeof connect> | undefined;
  // Wired exactly as main.ts wires it: the Store reports its reads through the live connection.
  const store = new Store({ send: (msg) => net?.send(msg) });
  net = connect(store, 'ws://127.0.0.1:0/ws');
  return { store, net: net!, socket: () => FakeSocket.last! };
}

const worldEvent = (id: string): WorldEvent =>
  ({ id, kind: 'turn:ended', agentId: 'a1', agentName: 'demo', project: 'demo', owned: true, at: 0 });

const readMessages = (s: FakeSocket) => s.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'event:read');

describe('wsClient', () => {
  it('drops nothing and sends nothing while the socket is not open', () => {
    const { store, socket } = harness();
    store.apply({ type: 'event', event: worldEvent('a') });
    store.events.markRead('a');
    expect(socket().sent).toEqual([]);
  });

  // The reconnect half of the lost-read defect, end to end through the real client: the server
  // restarts, a row is cleared while the page says reconnecting, and the read has to reach the new
  // connection instead of dying with the old one.
  it('flushes reads made while the socket was down once the connection is signed', async () => {
    stubTokenEndpoint('tok-1');
    const { store, socket } = harness();
    store.apply({ type: 'event', event: worldEvent('a') });
    store.events.markRead('a');
    expect(readMessages(socket())).toEqual([]);

    socket().accept();

    // Awaited rather than asserted immediately: the flush deliberately waits for the control token
    // fetch, because event:read is a control message and a restarted server has a new token.
    await vi.waitFor(() => expect(readMessages(socket())).toHaveLength(1));
    // toEqual, not toMatchObject: the token is the whole point. The old assertion passed against a
    // flush that sent {type, id} with no token at all, which the server refuses, and so it guarded
    // nothing.
    expect(readMessages(socket())[0]).toEqual({ type: 'event:read', id: 'a', token: 'tok-1' });
  });

  // fetchControlToken never throws: a refused or unreachable endpoint just resolves to null, which
  // used to run the flush anyway. Every held read then went out unsigned, the server refused each
  // one, and the client had already cleared them: the backlog reappeared on the next refresh.
  it('keeps held reads held when the control token fetch fails, and sends them on the next signed connection', async () => {
    vi.useFakeTimers();
    const endpoint = stubTokenEndpoint(null);
    const { store, net, socket } = harness();
    store.apply({ type: 'event', event: worldEvent('a') });
    store.events.markRead('a');

    socket().accept();
    await settle();
    expect(endpoint.calls).toBe(1);
    expect(net.hasToken()).toBe(false);
    expect(readMessages(socket())).toEqual([]);

    // The next attempt reaches a server that answers, and the read is still there to send.
    endpoint.token = 'tok-2';
    socket().close();
    await vi.advanceTimersByTimeAsync(500);
    socket().accept();
    await settle();
    expect(readMessages(socket())).toEqual([{ type: 'event:read', id: 'a', token: 'tok-2' }]);
  });

  // The window between onopen and the token landing is one round trip, but agent:permission:resolved
  // and agent:remove both mark events read, so a live event arriving just after a reconnect lands in
  // it. connected is not signed.
  it('holds a read made after the socket opens but before the token lands', async () => {
    const endpoint = stubTokenEndpoint('tok-3');
    endpoint.gate = { open: () => {} };
    const { store, net, socket } = harness();

    socket().accept();
    store.apply({ type: 'event', event: worldEvent('a') });
    store.events.markRead('a');
    await settle();
    expect(net.hasToken()).toBe(false);
    expect(readMessages(socket())).toEqual([]);

    endpoint.gate!.open();
    await vi.waitFor(() => expect(readMessages(socket())).toHaveLength(1));
    expect(readMessages(socket())[0]).toEqual({ type: 'event:read', id: 'a', token: 'tok-3' });
  });

  // The other half of "connected is not signed": a token belongs to one server run, so the one left
  // over from the previous connection must not sign anything on the new one, even though it is
  // sitting right there in the closure.
  it('never signs a new connection with the previous run\'s token', async () => {
    vi.useFakeTimers();
    const endpoint = stubTokenEndpoint('tok-old');
    const { store, net, socket } = harness();
    socket().accept();
    await settle();
    expect(net.hasToken()).toBe(true);

    endpoint.token = 'tok-new';
    endpoint.gate = { open: () => {} };
    socket().close();
    expect(net.hasToken()).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    socket().accept();

    store.apply({ type: 'event', event: worldEvent('a') });
    store.events.markRead('a');
    await settle();
    expect(readMessages(socket())).toEqual([]);

    endpoint.gate!.open();
    await settle();
    expect(readMessages(socket())).toEqual([{ type: 'event:read', id: 'a', token: 'tok-new' }]);
  });
});
