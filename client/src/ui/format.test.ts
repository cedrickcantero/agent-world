import { describe, it, expect } from 'vitest';
import { uptime, shortModel, esc, capLinks } from './format.js';

describe('uptime', () => {
  it('formats minutes, hours, and days', () => {
    const now = 1_000_000_000_000;
    expect(uptime(now - 42 * 60_000, now)).toBe('42m');
    expect(uptime(now - (3 * 3600 + 5 * 60) * 1000, now)).toBe('3h 05m');
    expect(uptime(now - (2 * 86400 + 4 * 3600) * 1000, now)).toBe('2d 4h');
    expect(uptime(0, now)).toBe('');
  });
});
describe('shortModel', () => {
  it('drops the claude- prefix', () => {
    expect(shortModel('claude-opus-5')).toBe('opus-5');
    expect(shortModel(undefined)).toBe('');
  });
});

describe('esc', () => {
  it('escapes ampersand, angle brackets, and both quote characters', () => {
    // A note or agent id derived from a filename can legitimately contain a quote; esc() is used
    // inside HTML attribute values (data-note-id="...", data-parent-id="...", the topbar's
    // option value="...") so a crafted filename must not be able to break out of the attribute.
    expect(esc(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('leaves ordinary text unchanged', () => {
    expect(esc('warehouse-tools-26')).toBe('warehouse-tools-26');
  });
});

// capBody moved to noteBody.ts / noteBody.test.ts: truncating rendered note-body HTML needs a
// real DOM (parse first, then cut between whole nodes) to avoid slicing mid-attribute, which
// format.ts must stay free of so the rest of this file's tests keep running under plain node.

describe('capLinks', () => {
  it('returns items unchanged when at or under the cap', () => {
    expect(capLinks([1, 2, 3], 3)).toEqual({ shown: [1, 2, 3], more: 0 });
  });

  it('caps the list and reports how many were left out', () => {
    expect(capLinks([1, 2, 3, 4, 5], 3)).toEqual({ shown: [1, 2, 3], more: 2 });
  });

  it('defaults to the MAX_LINKS_SHOWN cap when no max is given', () => {
    const many = Array.from({ length: 168 }, (_, i) => i);
    const { shown, more } = capLinks(many);
    expect(shown.length).toBe(40);
    expect(more).toBe(128);
  });
});
