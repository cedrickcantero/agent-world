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

  // The boolean is what tells a caller a replayed event is not news. The server replays its recent
  // events on every reconnect so a refreshed page can rebuild its queue, and a caller that treats
  // every add() as new chimes and re-notifies for things that happened before the reload.
  it('ignores an id it already holds, and says whether the add was new', () => {
    const s = new EventStore();
    expect(s.add(event({ id: 'a' }))).toBe(true);
    expect(s.add(event({ id: 'a' }))).toBe(false);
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

  // Clicking a row in the queue used to be the only thing that could ever clear an event, so
  // approving the permission it was about left the pill, the character marker and the minimap dot
  // lit with nothing left to act on.
  it('marks every matching event read, and only those', () => {
    const s = new EventStore();
    s.add(event({ id: 'req-1', kind: 'permission:requested', agentId: 'sess1' }));
    s.add(event({ id: 'req-2', kind: 'permission:requested', agentId: 'sess2' }));
    s.add(event({ id: 'turn-1', kind: 'turn:ended', agentId: 'sess1' }));
    s.markReadWhere((e) => e.kind === 'permission:requested' && e.id === 'req-1');
    expect(s.isRead('req-1')).toBe(true);
    expect(s.isRead('req-2')).toBe(false);
    expect(s.unreadFor('sess1')).toBe(true);
    expect(s.unread()).toBe(2);
  });

  // The top bar and the open queue both re-render on every emit, and this runs on every permission
  // resolution and every agent removal, most of which match nothing.
  it('does not notify listeners when nothing matched', () => {
    const s = new EventStore();
    s.add(event({ id: 'a' }));
    const seen = vi.fn();
    s.on(seen);
    s.markReadWhere((e) => e.id === 'nothing-like-this');
    expect(seen).not.toHaveBeenCalled();
    s.markReadWhere((e) => e.id === 'a');
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('notifies listeners on add and on read', () => {
    const s = new EventStore();
    const seen = vi.fn();
    s.on(seen);
    s.add(event({ id: 'a' }));
    s.markRead('a');
    expect(seen).toHaveBeenCalledTimes(2);
  });

  // The server's connect-time event:read carries the whole read-id set and Store replays it through
  // markRead one id at a time, so an unguarded markRead re-rendered the top bar, the roster and the
  // history panel once per id for a message that changed nothing. markReadWhere already guards.
  it('does not notify listeners when the id was already read', () => {
    const s = new EventStore();
    s.add(event({ id: 'a' }));
    const seen = vi.fn();
    s.on(seen);
    s.markRead('a');
    expect(seen).toHaveBeenCalledTimes(1);
    s.markRead('a');
    s.markRead('a');
    expect(seen).toHaveBeenCalledTimes(1);
  });
});
