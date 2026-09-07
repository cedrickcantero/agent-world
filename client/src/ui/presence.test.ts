// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import type { StoreEvent } from '../state/store.js';
import { startPresence, presenceOf, reportPresenceOnConnect } from './presence.js';

/** A stand-in Document with the focus and visibility a test wants to describe. Only the four
 *  members startPresence touches are needed, and a real jsdom Document cannot have its
 *  visibilityState overridden per test. */
const fakeDoc = (visibilityState: string, focused: boolean) => ({
  visibilityState,
  hasFocus: () => focused,
  addEventListener: () => {},
  removeEventListener: () => {},
  defaultView: { addEventListener: () => {}, removeEventListener: () => {} },
}) as unknown as Document;

describe('presenceOf', () => {
  it('reports focused and able to notify when both are true', () => {
    expect(presenceOf(true, 'granted')).toEqual({ type: 'client:presence', focused: true, canNotify: true });
  });

  // Denied is permanent for that origin, and a client that says it can notify but cannot would
  // swallow the notification entirely: the server would never fall back to osascript.
  it('reports it cannot notify when permission was denied', () => {
    expect(presenceOf(false, 'denied').canNotify).toBe(false);
  });

  it('reports it cannot notify when permission has not been asked for yet', () => {
    expect(presenceOf(false, 'default').canNotify).toBe(false);
  });
});

describe('startPresence', () => {
  // The values, not just the count. A test that only counted sends passed against a report() that
  // always claimed focused:true, which is the one thing the server routes its whole desktop
  // interrupt decision on.
  it('sends the real focus and notification state, not a fixed one', () => {
    const send = vi.fn();
    const p = startPresence(send, fakeDoc('hidden', false));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual({ type: 'client:presence', focused: false, canNotify: false });
    p.stop();
  });

  it('reports focused when the document is visible and has focus', () => {
    const send = vi.fn();
    const p = startPresence(send, fakeDoc('visible', true));
    expect(send.mock.calls[0][0]).toEqual({ type: 'client:presence', focused: true, canNotify: false });
    p.stop();
  });

  it('sends again when the document visibility changes', () => {
    const send = vi.fn();
    const p = startPresence(send);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(send).toHaveBeenCalledTimes(2);
    p.stop();
  });

  // The whole point of the handle: the first report goes out while the socket is still CONNECTING
  // and is dropped, so the caller has to be able to say it again once the socket opens.
  it('reports again on demand', () => {
    const send = vi.fn();
    const p = startPresence(send);
    p.report();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].type).toBe('client:presence');
    p.stop();
  });

  it('stops listening once stopped', () => {
    const send = vi.fn();
    const p = startPresence(send);
    p.stop();
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('reportPresenceOnConnect', () => {
  const wire = () => {
    const listeners: Array<(e: StoreEvent) => void> = [];
    const report = vi.fn();
    reportPresenceOnConnect((fn) => listeners.push(fn), { report });
    return { emit: (e: StoreEvent) => listeners.forEach((l) => l(e)), report };
  };

  // The bug this exists for: startPresence's first report is sent while the socket is still
  // CONNECTING and wsClient throws it away, so a page that never re-reports leaves the server on
  // its {focused:false, canNotify:false} default and gets an osascript notification while the user
  // is looking at the map.
  it('reports when the connection opens', () => {
    const { emit, report } = wire();
    expect(report).not.toHaveBeenCalled();
    emit({ type: 'connection', connected: true });
    expect(report).toHaveBeenCalledTimes(1);
  });

  // And again after a reconnect, because a restarted server has never heard of this page.
  it('reports again on every reopen', () => {
    const { emit, report } = wire();
    emit({ type: 'connection', connected: true });
    emit({ type: 'connection', connected: false });
    emit({ type: 'connection', connected: true });
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('says nothing on a lost connection or on unrelated store events', () => {
    const { emit, report } = wire();
    emit({ type: 'connection', connected: false });
    emit({ type: 'snapshot' });
    expect(report).not.toHaveBeenCalled();
  });
});
