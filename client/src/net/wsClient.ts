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
      void fetchControlToken().then((t) => { token = t; });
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
    close() { closed = true; ws?.close(); },
  };
}
