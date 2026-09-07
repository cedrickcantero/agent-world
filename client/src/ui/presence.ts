import type { ClientMessage } from '@agent-world/shared';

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

/**
 * Reports this page's presence to the server, now and whenever it changes. Returns an unsubscribe.
 * Sends immediately on start so the server never has to assume: a client that has connected but
 * said nothing is treated as unfocused and unable to notify, which is safe but sends every
 * notification the long way round.
 */
export function startPresence(
  send: (msg: ClientMessage) => void,
  doc: Document = document,
): () => void {
  const report = () => send(presenceOf(doc.visibilityState === 'visible' && doc.hasFocus(), permissionNow()));
  report();
  const win = doc.defaultView ?? window;
  doc.addEventListener('visibilitychange', report);
  win.addEventListener('focus', report);
  win.addEventListener('blur', report);
  return () => {
    doc.removeEventListener('visibilitychange', report);
    win.removeEventListener('focus', report);
    win.removeEventListener('blur', report);
  };
}
