// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { MotionPref } from './motion.js';

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('MotionPref', () => {
  it('is enabled when nothing has been stored', () => {
    // Absent means enabled, not disabled: the motion is the feature, and a first visit should see
    // it. That is also why the stored value is '0' for off rather than '1' for on.
    expect(new MotionPref().enabled).toBe(true);
  });

  it('persists a change and reads it back in a fresh instance', () => {
    const p = new MotionPref();
    p.setEnabled(false);
    expect(p.enabled).toBe(false);
    expect(new MotionPref().enabled).toBe(false);
  });

  it('survives a localStorage that throws on read and on write', () => {
    // Private browsing throws outright on access in some engines. A display preference must never
    // be able to stop the page from loading.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    const p = new MotionPref();
    expect(p.enabled).toBe(true);
    expect(() => p.setEnabled(false)).not.toThrow();
    expect(p.enabled).toBe(false);
  });
});
