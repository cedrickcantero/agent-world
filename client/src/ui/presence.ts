import type { ClientMessage } from '@agent-world/shared';
import type { StoreEvent } from '../state/store.js';

export type PermissionState = NotificationPermission | 'unsupported';

/**
 * The presence message for a given focus and notification permission. Pure, because this is the
 * fact the server routes on: get it wrong and a notification either never arrives or arrives twice.
 *
 * Only 'granted' counts as able to notify. 'default' means the browser would prompt, which it will
 * not do without a gesture, and 'denied' is permanent for the origin. Claiming otherwise would make
 * the server pick the client channel and then nothing at all would happen, because the fallback to
 * osascript only fires when the client admits it cannot.
 */
// Typed to the exact shape rather than the whole ClientMessage union: the union widens 'type' to a
// discriminant that only narrows after a runtime check, so a caller reading .canNotify straight off
// the return value (as the test above does) would not typecheck. The concrete shape still satisfies
// ClientMessage structurally, so startPresence can still pass it straight to send().
export function presenceOf(
  focused: boolean,
  permission: PermissionState,
): { type: 'client:presence'; focused: boolean; canNotify: boolean } {
  return { type: 'client:presence', focused, canNotify: permission === 'granted' };
}

function permissionNow(): PermissionState {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** What startPresence hands back: a way to re-report on demand, and a way to stop listening. */
export interface Presence {
  /**
   * Reports the current presence again.
   *
   * Callers must invoke this whenever the socket (re)opens. The send at startup goes out while the
   * websocket is still CONNECTING, and wsClient drops anything sent before OPEN, so the very first
   * report is normally thrown away: without a re-report on connect the server kept its conservative
   * default of {focused: false, canNotify: false} forever and raised an osascript notification
   * while you sat looking at the map. The same applies after every reconnect, because a restarted
   * server has no memory of this page at all.
   */
  report(): void;
  /** Stops listening for focus and visibility changes. */
  stop(): void;
}

/**
 * Reports this page's presence to the server, now and whenever it changes.
 *
 * Sends immediately on start so the server never has to assume: a client that has connected but
 * said nothing is treated as unfocused and unable to notify, which is safe but sends every
 * notification the long way round. See Presence.report for why that first send is not enough.
 */
export function startPresence(
  send: (msg: ClientMessage) => void,
  doc: Document = document,
): Presence {
  const report = () => send(presenceOf(doc.visibilityState === 'visible' && doc.hasFocus(), permissionNow()));
  report();
  const win = doc.defaultView ?? window;
  doc.addEventListener('visibilitychange', report);
  win.addEventListener('focus', report);
  win.addEventListener('blur', report);
  return {
    report,
    stop: () => {
      doc.removeEventListener('visibilitychange', report);
      win.removeEventListener('focus', report);
      win.removeEventListener('blur', report);
    },
  };
}

/**
 * Re-reports presence every time the socket opens.
 *
 * This is not optional wiring. startPresence's own first report is issued during boot, while the
 * websocket is still CONNECTING, and wsClient drops anything sent before OPEN. Without this the
 * server never hears from the page at all: it keeps its conservative default of
 * {focused: false, canNotify: false}, decides nobody is here, and raises an osascript notification
 * on your desktop while you sit looking at the map. It matters again on every reconnect, because a
 * restarted server has no memory of this page.
 *
 * Takes the store's `on` rather than the Store so it can be driven by a two line fake.
 */
export function reportPresenceOnConnect(
  on: (fn: (e: StoreEvent) => void) => unknown,
  presence: Pick<Presence, 'report'>,
): void {
  on((e) => { if (e.type === 'connection' && e.connected) presence.report(); });
}
