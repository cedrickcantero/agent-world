import { describe, it, expect, vi } from 'vitest';
import type { WorldEvent } from '@agent-world/shared';
import { EventStore, EVENT_MAX } from './eventStore.js';

const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'sess1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: 0, ...over,
});

describe('EventStore', () => {
  it('keeps the newest event first', () => {
    const s = new EventStore();
    s.add(event({ id: 'a', at: 1 }));
    s.add(event({ id: 'b', at: 2 }));
    expect(s.all().map((e) => e.id)).toEqual(['b', 'a']);
  });

  it('counts unread and clears one at a time', () => {
    const s = new EventStore();
    s.add(event({ id: 'a' }));
    s.add(event({ id: 'b' }));
    expect(s.unread()).toBe(2);
    s.markRead('a');
    expect(s.unread()).toBe(1);
    s.markAllRead();
    expect(s.unread()).toBe(0);
  });

  it('ignores an id it already holds', () => {
    const s = new EventStore();
    s.add(event({ id: 'a' }));
    s.add(event({ id: 'a' }));
    expect(s.all()).toHaveLength(1);
  });

  // Same discipline as the transcript tail's TAIL_MAX: a long-running server must not grow a list
  // in the page forever.
  it('drops the oldest past the cap', () => {
    const s = new EventStore();
    for (let i = 0; i < EVENT_MAX + 5; i++) s.add(event({ id: `e${i}`, at: i }));
    expect(s.all()).toHaveLength(EVENT_MAX);
    expect(s.all().at(-1)!.id).toBe('e5');
  });

  // What the character marker and the minimap dot ask, once per agent per frame.
  it('reports whether one agent has anything unread', () => {
    const s = new EventStore();
    s.add(event({ id: 'a', agentId: 'sess1' }));
    expect(s.unreadFor('sess1')).toBe(true);
    expect(s.unreadFor('sess2')).toBe(false);
    s.markRead('a');
    expect(s.unreadFor('sess1')).toBe(false);
  });

  it('notifies listeners on add and on read', () => {
    const s = new EventStore();
    const seen = vi.fn();
    s.on(seen);
    s.add(event({ id: 'a' }));
    s.markRead('a');
    expect(seen).toHaveBeenCalledTimes(2);
  });
});
