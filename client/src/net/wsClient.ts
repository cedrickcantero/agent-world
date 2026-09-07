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
    ws = new WebSocket(url);
    ws.onopen = () => {
      delay = 500;
      store.setConnected(true);
      // The flush of reads made while the socket was down waits for the token, and does not ride
      // on setConnected above: event:read is a control message, and a server that restarted (the
      // ordinary reason for a reconnect gap long enough to read something in) has a new token, so
      // anything flushed before this resolves would be signed with the dead run's secret and
      // refused one by one. Held reads are worth nothing if they arrive unsigned.
      void fetchControlToken().then((t) => { token = t; store.flushPendingReads(); });
    };
    ws.onmessage = (ev) => { try { store.apply(JSON.parse(ev.data) as ServerMessage); } catch (e) { console.error('bad message', e); } };
    ws.onclose = () => {
      store.setConnected(false);
      if (closed) return;
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 8000);
    };
    ws.onerror = () => ws?.close();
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
