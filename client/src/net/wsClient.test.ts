import { describe, it, expect, vi, afterEach } from 'vitest';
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
afterEach(() => { globalThis.WebSocket = original; vi.useRealTimers(); FakeSocket.last = null; });

function harness() {
  (globalThis as any).WebSocket = FakeSocket;
  let net: ReturnType<typeof connect> | undefined;
  // Wired exactly as main.ts wires it: the Store reports its reads through the live connection.
  const store = new Store({ send: (msg) => net?.send(msg) });
  net = connect(store, 'ws://127.0.0.1:0/ws');
  return { store, net: net!, socket: () => FakeSocket.last! };
}

const readMessages = (s: FakeSocket) => s.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'event:read');

describe('wsClient', () => {
  it('drops nothing and sends nothing while the socket is not open', () => {
    const { store, socket } = harness();
    store.apply({ type: 'event', event: { id: 'a', kind: 'turn:ended', agentId: 'a1', agentName: 'demo', project: 'demo', owned: true, at: 0 } });
    store.events.markRead('a');
    expect(socket().sent).toEqual([]);
  });

  // The reconnect half of the lost-read defect, end to end through the real client: the server
  // restarts, a row is cleared while the page says reconnecting, and the read has to reach the new
  // connection instead of dying with the old one.
  it('flushes reads made while the socket was down once the connection is back', async () => {
    const { store, socket } = harness();
    store.apply({ type: 'event', event: { id: 'a', kind: 'turn:ended', agentId: 'a1', agentName: 'demo', project: 'demo', owned: true, at: 0 } });
    store.events.markRead('a');
    expect(readMessages(socket())).toEqual([]);

    socket().accept();

    // Awaited rather than asserted immediately: the flush deliberately waits for the control token
    // fetch, because event:read is a control message and a restarted server has a new token.
    await vi.waitFor(() => expect(readMessages(socket())).toHaveLength(1));
    expect(readMessages(socket())[0]).toMatchObject({ type: 'event:read', id: 'a' });
  });
});
