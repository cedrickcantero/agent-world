// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { startPresence, presenceOf } from './presence.js';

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
  it('sends the current presence immediately', () => {
    const send = vi.fn();
    const stop = startPresence(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].type).toBe('client:presence');
    stop();
  });

  it('sends again when the document visibility changes', () => {
    const send = vi.fn();
    const stop = startPresence(send);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(send).toHaveBeenCalledTimes(2);
    stop();
  });

  it('stops listening once stopped', () => {
    const send = vi.fn();
    const stop = startPresence(send);
    stop();
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    expect(send).toHaveBeenCalledTimes(1);
  });
});
