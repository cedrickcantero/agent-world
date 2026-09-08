import type { Page, WebSocket } from '@playwright/test';

/**
 * Websocket frame collectors, shared by the specs rather than copied into each of them.
 *
 * Both attach via page.on('websocket', ...) rather than reading wsClient's own state, so what they
 * report is the actual bytes that crossed the socket: the same thing the real server would receive,
 * or would have sent. A message shape asserted anywhere else in this suite is asserted against a
 * callback or a store, and that stays green when the field names on the wire change underneath it.
 *
 * Both return an array that fills in as frames arrive, so a caller polls it rather than awaiting.
 * Attach before the page navigates, or the socket is already open and its frames are missed.
 */
type Frame = { payload: string | Buffer };

const keep = (frames: Record<string, unknown>[], type: string) => (frame: Frame) => {
  try {
    const msg = JSON.parse(String(frame.payload));
    if (msg && msg.type === type) frames.push(msg);
  } catch {
    // not JSON (a ping frame, for example) - not a message of ours, ignore
  }
};

/** Every outbound ClientMessage of the given type. */
export function collectSent(page: Page, type: string): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  page.on('websocket', (ws: WebSocket) => ws.on('framesent', keep(frames, type)));
  return frames;
}

/** Every inbound ServerMessage of the given type, for a test that needs something the fixture
 *  generated: the session id it mints for a launch, say. */
export function collectReceived(page: Page, type: string): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  page.on('websocket', (ws: WebSocket) => ws.on('framereceived', keep(frames, type)));
  return frames;
}
