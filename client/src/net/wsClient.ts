import type { ClientMessage, ServerMessage } from '@agent-world/shared';
import type { Store } from '../state/store.js';
import { fetchControlToken, needsControlToken } from './controlToken.js';

export function connect(store: Store, url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`) {
  let ws: WebSocket | null = null;
  let delay = 500;
  let closed = false;
  // This run's control token, refetched on every (re)connect because a server that restarted has
  // a new one. Attached to the four control messages below; everything else is sent as it was.
  let token: string | null = null;
  const open = () => {
    if (closed) return;
    // Captured, so every handler below acts on the socket it was installed on rather than on
    // whatever the mutable `ws` binding happens to point at by the time the event fires. A retry
    // replaces `ws`, and a superseded socket's late error used to close the live connection.
    const socket = new WebSocket(url);
    ws = socket;
    socket.onopen = () => {
      delay = 500;
      // Both cleared before anything else can observe the new connection. A token belongs to one
      // server run: keeping the previous one across a reconnect would sign this run's control
      // messages with a dead run's secret, which is the failure the flush below exists to prevent,
      // reached from the other direction.
      token = null;
      store.setSigned(false);
      store.setConnected(true);
      // Signing, and only then flushing. The socket is open for one round trip before the token
      // lands, and `connected` says nothing about whether we can sign: a read reaching the store in
      // that window (agent:permission:resolved and agent:remove both mark events read, so a live
      // event landing just after a reconnect does exactly this) would otherwise be sent unsigned
      // and refused, and the store would have forgotten it.
      void fetchControlToken().then((t) => {
        // A null token is a FAILED fetch, not an unsigned-but-usable connection: fetchControlToken
        // never throws, so this is the only place the failure is visible. Returning here leaves
        // signed false and every held read still held, to go out on the next connection that does
        // get a token. Flushing them here would send the lot unsigned, have the server refuse each
        // one, and lose them for good; the page would look right until the next refresh brought the
        // whole backlog back.
        if (t === null) return;
        // The fetch outlived its socket (a drop while it was in flight): this token is for a
        // connection nobody is using, and signing the live socket with it would be the stale-token
        // bug again. The live socket's own onopen has already started its own fetch.
        if (closed || socket !== ws) return;
        token = t;
        store.setSigned(true);
        store.flushPendingReads();
      });
    };
    socket.onmessage = (ev) => { try { store.apply(JSON.parse(ev.data) as ServerMessage); } catch (e) { console.error('bad message', e); } };
    socket.onclose = () => {
      // The token dies with the connection it was fetched for. store.setConnected(false) clears the
      // store's own signed flag for the same reason.
      token = null;
      store.setConnected(false);
      if (closed) return;
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 8000);
    };
    socket.onerror = () => socket.close();
  };
  open();
  return {
    send(msg: ClientMessage) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // One place, so no call site can forget it. A null token still goes out and is refused by
      // the server with an error the user sees as a toast, rather than being dropped silently.
      const out = needsControlToken(msg.type) ? { ...msg, token: token ?? undefined } : msg;
      ws.send(JSON.stringify(out));
    },
    /**
     * Whether this connection has already fetched the current run's control token. Nothing in the
     * app reads this: it exists for the Playwright suite, which drives control messages straight
     * through send() and must not fire one before the token has landed, because both the real
     * server and the fixture refuse an unsigned control message.
     */
    hasToken() { return token !== null; },
    close() { closed = true; ws?.close(); },
  };
}
