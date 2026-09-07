import { describe, it, expect } from 'vitest';
import type { WorldEvent } from '@agent-world/shared';
import { LOG_MAX_AGE_MS, LOG_MAX_LINES, compact, foldLog, shouldCompact } from '../../src/history/log.js';

const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: T0, ...over,
});
const lines = (...items: unknown[]) => items.map((i) => JSON.stringify(i));

describe('foldLog', () => {
  it('collects events in the order they were written', () => {
    const state = foldLog(lines(event({ id: 'a' }), event({ id: 'b' })));
    expect(state.events.map((e) => e.id)).toEqual(['a', 'b']);
    expect(state.read.size).toBe(0);
  });

  it('collects read markers into the read set', () => {
    const state = foldLog(lines(event({ id: 'a' }), { read: 'a', at: T0 }));
    expect([...state.read]).toEqual(['a']);
  });

  // The log is append only and a marker can outlive its event once compaction drops the event but
  // the marker was written afterwards. Holding it costs one string and avoids a second pass.
  it('keeps a read marker for an event it has never seen', () => {
    const state = foldLog(lines({ read: 'ghost', at: T0 }));
    expect([...state.read]).toEqual(['ghost']);
    expect(state.events).toEqual([]);
  });

  // A process killed mid append leaves a half written final line. Losing that one line is correct;
  // refusing to read the log because of it would lose everything before it too.
  it('skips a corrupt line and keeps the rest', () => {
    const state = foldLog([JSON.stringify(event({ id: 'a' })), '{not json', JSON.stringify(event({ id: 'b' }))]);
    expect(state.events.map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('skips a blank line', () => {
    expect(foldLog(['', JSON.stringify(event({ id: 'a' })), '  ']).events).toHaveLength(1);
  });

  it('skips a line that is valid JSON but neither an event nor a marker', () => {
    const state = foldLog(lines({ hello: 'world' }, 42, ['a'], null, event({ id: 'a' })));
    expect(state.events.map((e) => e.id)).toEqual(['a']);
    expect(state.read.size).toBe(0);
  });

  // A duplicate event id reaching the log at all would be a bug upstream, but the fold must not
  // double it: the client dedupes by id too and a doubled list would disagree with its own count.
  it('keeps only the first event for an id', () => {
    const state = foldLog(lines(event({ id: 'a', agentName: 'first' }), event({ id: 'a', agentName: 'second' })));
    expect(state.events).toHaveLength(1);
    expect(state.events[0].agentName).toBe('first');
  });
});

describe('shouldCompact', () => {
  it('is false below the threshold and true above it', () => {
    expect(shouldCompact(LOG_MAX_LINES - 1)).toBe(false);
    expect(shouldCompact(LOG_MAX_LINES)).toBe(false);
    expect(shouldCompact(LOG_MAX_LINES + 1)).toBe(true);
  });
});

describe('compact', () => {
  const old = T0 - LOG_MAX_AGE_MS - 1;

  it('drops events older than the retention window', () => {
    const state = foldLog(lines(event({ id: 'old', at: old }), event({ id: 'new', at: T0 })));
    expect(compact(state, T0).events.map((e) => e.id)).toEqual(['new']);
  });

  it('keeps an event exactly at the edge of the window', () => {
    const edge = T0 - LOG_MAX_AGE_MS;
    const state = foldLog(lines(event({ id: 'edge', at: edge })));
    expect(compact(state, T0).events.map((e) => e.id)).toEqual(['edge']);
  });

  // The read set is the thing that must not grow forever. A marker whose event is gone can never be
  // asked about again, so keeping it would be a slow leak in the one file that is never truncated.
  it('drops read markers for events it dropped', () => {
    const state = foldLog(lines(event({ id: 'old', at: old }), { read: 'old', at: old }));
    expect([...compact(state, T0).read]).toEqual([]);
  });

  it('keeps read markers for events it kept', () => {
    const state = foldLog(lines(event({ id: 'new', at: T0 }), { read: 'new', at: T0 }));
    expect([...compact(state, T0).read]).toEqual(['new']);
  });

  it('drops a read marker that never had an event', () => {
    expect([...compact(foldLog(lines({ read: 'ghost', at: T0 })), T0).read]).toEqual([]);
  });
});
