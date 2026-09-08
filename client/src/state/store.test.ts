import { describe, it, expect } from 'vitest';
import type { Agent, ClientMessage, Desk, Note, SessionSummary, WorldEvent, WorldState } from '@agent-world/shared';
import { Store } from './store.js';

const agent = (id: string): Agent => ({ id, kind: 'session', name: id, project: 'p', cwd: '/p', startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0, position: { x: 1, y: 1 } });
const note = (id: string): Note => ({ id, vaultId: 'V', title: id, folder: '', relPath: `${id}.md`, frontmatter: {}, position: { x: 1, y: 1 } });
const desk = (path: string): Desk => ({ id: path, name: path.split('/').pop()!, path, position: { x: 1, y: 1 } });
const worldEvent = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a', agentName: 'a', project: 'p', owned: true, at: 0, ...over,
});
const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: 's1', cwd: '/w/demo', project: 'demo', startedAt: 0, endedAt: 1,
  durationMs: 1, bytes: 10, ...over,
});
// A connection that is both open and signed with this run's control token, which is what an
// event:read now requires. setConnected on its own is deliberately not enough: the socket is open a
// round trip before the token lands, and a read sent in that window goes out unsigned and is
// refused. See Store.signed.
const signedConnection = (s: Store) => { s.setConnected(true); s.setSigned(true); };
const snapshot = (): WorldState => ({ agents: [agent('a')], notes: [note('V/n')], vaults: [{ id: 'V', name: 'V', path: '/v', noteCount: 1 }], links: [], desks: [], cubicles: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

describe('Store', () => {
  it('replaces state on snapshot and emits', () => {
    const s = new Store();
    const events: string[] = [];
    s.on((e) => events.push(e.type));
    s.apply({ type: 'snapshot', state: snapshot() });
    expect(s.agent('a')).toBeDefined();
    expect(events).toEqual(['snapshot']);
  });
  it('upserts, tails (capped at 30), and removes agents', () => {
    const s = new Store();
    s.apply({ type: 'snapshot', state: snapshot() });
    s.apply({ type: 'agent:upsert', agent: { ...agent('a'), status: 'waiting' } });
    expect(s.agent('a')!.status).toBe('waiting');
    s.apply({ type: 'agent:upsert', agent: agent('b') });
    expect(s.state.agents).toHaveLength(2);
    for (let i = 0; i < 35; i++) s.apply({ type: 'agent:tail', id: 'a', lines: [{ kind: 'text', text: String(i), at: i }] });
    expect(s.agent('a')!.tail).toHaveLength(30);
    expect(s.agent('a')!.tail[29].text).toBe('34');
    s.apply({ type: 'agent:remove', id: 'a' });
    expect(s.agent('a')).toBeUndefined();
  });
  it('applies note upserts with links and vaults, and map messages', () => {
    const s = new Store();
    s.apply({ type: 'snapshot', state: snapshot() });
    s.apply({ type: 'note:upsert', note: note('V/m'), links: [{ from: 'V/m', to: 'V/n', resolved: true }], vaults: [{ id: 'V', name: 'V', path: '/v', noteCount: 2 }] });
    expect(s.state.notes).toHaveLength(2);
    expect(s.state.links).toHaveLength(1);
    expect(s.state.vaults[0].noteCount).toBe(2);
    s.apply({ type: 'map', map: { width: 60, height: 30, dividerX: 23 }, agents: [agent('z')], notes: [], desks: [], cubicles: [], links: [], vaults: [], parseFailures: 0 });
    expect(s.state.map.width).toBe(60);
    expect(s.state.agents.map((a) => a.id)).toEqual(['z']);
    expect(s.state.notes).toEqual([]);
  });

  // Desks are project scenery, carried the same way agents/notes are: present on the initial
  // snapshot, and replaced wholesale by a map message (see the parseFailures test above for why
  // map has to carry everything rather than only what changed).
  it('populates desks from a snapshot, and replaces them on a map message', () => {
    const s = new Store();
    s.apply({ type: 'snapshot', state: { ...snapshot(), desks: [desk('/w/p1')] } });
    expect(s.state.desks).toEqual([desk('/w/p1')]);
    s.apply({ type: 'map', map: { width: 60, height: 30, dividerX: 23 }, agents: [], notes: [], desks: [desk('/w/p2')], cubicles: [], links: [], vaults: [], parseFailures: 0 });
    expect(s.state.desks).toEqual([desk('/w/p2')]);
  });

  // A note is laid out in title order, so adding or removing one usually moves a sibling and the
  // server sends `map` rather than a note delta. If map does not carry the graph, a new note shows
  // "no links", links to a deleted note stay as dead buttons, the per-vault counts never move, and
  // parse failures stay at whatever the first snapshot said until a reload.
  it('applies links, vaults and parseFailures from a map message', () => {
    const s = new Store();
    s.apply({ type: 'snapshot', state: snapshot() });
    s.apply({
      type: 'map',
      map: { width: 60, height: 30, dividerX: 23 },
      agents: [agent('a')],
      notes: [note('V/n'), note('V/o')],
      desks: [],
      cubicles: [],
      links: [{ from: 'V/o', to: 'V/n', resolved: true }],
      vaults: [{ id: 'V', name: 'V', path: '/v', noteCount: 2 }],
      parseFailures: 4,
    });
    expect(s.state.links).toEqual([{ from: 'V/o', to: 'V/n', resolved: true }]);
    expect(s.state.vaults[0].noteCount).toBe(2);
    expect(s.state.parseFailures).toBe(4);
  });
  it('forwards agent:permission, agent:permission:resolved and agent:launched as store events', () => {
    const s = new Store();
    const events: any[] = [];
    s.on((e) => events.push(e));
    s.apply({ type: 'agent:permission', agentId: 'a', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } });
    s.apply({ type: 'agent:permission:resolved', agentId: 'a', requestId: 'r1' });
    s.apply({ type: 'agent:launched', agentId: 'b' });
    expect(events).toEqual([
      { type: 'agent:permission', agentId: 'a', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } },
      { type: 'agent:permission:resolved', agentId: 'a', requestId: 'r1' },
      { type: 'agent:launched', agentId: 'b' },
    ]);
  });

  // The 'event' case had no direct test at all, which is how it came to emit for a duplicate and to
  // emit without the payload the one listener that matters needs.
  it('stores an event and emits it with its payload', () => {
    const s = new Store();
    const events: any[] = [];
    s.on((e) => events.push(e));
    const e = worldEvent({ id: 'e1', sound: true, interrupt: 'a is waiting for you' });
    s.apply({ type: 'event', event: e });
    expect(s.events.all()).toEqual([e]);
    expect(events).toEqual([{ type: 'event', event: e }]);
  });

  // The server replays its recent events on every reconnect so a refreshed page can rebuild its
  // queue. Emitting for a replayed one would chime and re-raise a browser notification for
  // something that happened before the reload.
  it('does not emit for an event it already holds', () => {
    const s = new Store();
    s.apply({ type: 'event', event: worldEvent({ id: 'e1' }) });
    const events: any[] = [];
    s.on((e) => events.push(e));
    s.apply({ type: 'event', event: worldEvent({ id: 'e1' }) });
    expect(events).toEqual([]);
    expect(s.events.all()).toHaveLength(1);
  });

  // Approving the permission is what dealing with a permission:requested event means. Without this
  // the pill, the character marker and the minimap dot stayed lit for a decision already made, and
  // the only way to clear them was clicking a queue row about it.
  it('marks a permission event read when the permission resolves', () => {
    const s = new Store();
    s.apply({ type: 'event', event: worldEvent({ id: 'r1', kind: 'permission:requested', requestId: 'r1' }) });
    s.apply({ type: 'event', event: worldEvent({ id: 'r2', kind: 'permission:requested', requestId: 'r2' }) });
    expect(s.events.unread()).toBe(2);
    s.apply({ type: 'agent:permission:resolved', agentId: 'a', requestId: 'r1' });
    expect(s.events.isRead('r1')).toBe(true);
    expect(s.events.unread()).toBe(1);
  });

  // A session that has left the world cannot be visited, so a "finished" event about it is a
  // counter with nothing behind it.
  it('marks a session:ended event read when the agent is removed, leaving other kinds alone', () => {
    const s = new Store();
    s.apply({ type: 'event', event: worldEvent({ id: 'done', kind: 'session:ended', agentId: 'a' }) });
    s.apply({ type: 'event', event: worldEvent({ id: 'stall', kind: 'agent:stalled', agentId: 'a' }) });
    s.apply({ type: 'event', event: worldEvent({ id: 'other', kind: 'session:ended', agentId: 'b' }) });
    s.apply({ type: 'agent:remove', id: 'a' });
    expect(s.events.isRead('done')).toBe(true);
    expect(s.events.isRead('stall')).toBe(false);
    expect(s.events.isRead('other')).toBe(false);
  });

  it('marks the ids an incoming event:read names', () => {
    const s = new Store();
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    expect(s.events.isRead('a')).toBe(false);
    s.apply({ type: 'event:read', ids: ['a'] });
    expect(s.events.isRead('a')).toBe(true);
  });

  it('tells the server when something is marked read', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    signedConnection(s);
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.events.markRead('a');
    expect(sent).toEqual([{ type: 'event:read', id: 'a' }]);
  });

  // The defect: wsClient drops a message when the socket is not open, and reportNewlyRead advances
  // its snapshot of what is read whether or not anything went out, so a read made during a
  // reconnect gap was lost and nothing ever retried it. The page still looked right, because the
  // local store had it and the echo guard guaranteed it would never be sent, and a refresh brought
  // the row back.
  it('holds a read made while the socket is down and sends it on the next flush', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.apply({ type: 'event', event: worldEvent({ id: 'b' }) });

    s.events.markRead('a');
    s.events.markRead('b');
    expect(sent).toEqual([]);

    signedConnection(s);
    s.flushPendingReads();
    expect(sent).toEqual([{ type: 'event:read', id: 'a' }, { type: 'event:read', id: 'b' }]);
  });

  it('keeps holding a read that still cannot be sent, and never sends it twice', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.events.markRead('a');

    // A flush while still down changes nothing and loses nothing.
    s.flushPendingReads();
    expect(sent).toEqual([]);

    signedConnection(s);
    s.flushPendingReads();
    s.flushPendingReads();
    expect(sent).toEqual([{ type: 'event:read', id: 'a' }]);
  });

  // The gap between the socket opening and the control token landing is only one round trip, but
  // agent:permission:resolved and agent:remove both mark events read, so a live event arriving just
  // after a reconnect lands squarely in it. A read sent there carries no token (JSON.stringify drops
  // the undefined key), the server refuses it, and reportNewlyRead has already advanced its snapshot,
  // so nothing ever retries it: the row comes back on the next refresh.
  it('holds a read made on a connection that is open but not yet signed', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.setConnected(true);
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.events.markRead('a');
    expect(sent).toEqual([]);

    s.setSigned(true);
    s.flushPendingReads();
    expect(sent).toEqual([{ type: 'event:read', id: 'a' }]);
  });

  // The shape of a failed control-token fetch: the socket is back, but there is no token to sign
  // with. fetchControlToken returns null rather than throwing, so this path used to be
  // indistinguishable from success. The flush cleared the held set up front and re-dispatched into a
  // gate that only checked `connected`, so every held read went out unsigned, was refused, and was
  // gone from the client for good.
  it('keeps every held read when a flush finds the connection unsigned', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.apply({ type: 'event', event: worldEvent({ id: 'b' }) });
    s.events.markRead('a');
    s.events.markRead('b');

    s.setConnected(true);
    s.flushPendingReads();
    expect(sent).toEqual([]);

    // A later connection that does get a token still finds both of them held.
    s.setSigned(true);
    s.flushPendingReads();
    expect(sent).toEqual([{ type: 'event:read', id: 'a' }, { type: 'event:read', id: 'b' }]);
  });

  // A token belongs to one server run. Carrying a signature across a drop would let the next
  // connection sign with a dead run's secret, which is the same refused read by another route.
  it('forgets the signature when the connection drops', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    signedConnection(s);
    s.setConnected(false);
    expect(s.signed).toBe(false);

    s.setConnected(true);
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.events.markRead('a');
    expect(sent).toEqual([]);
  });

  // Without this guard, applying the server's replay would send one write straight back per id on
  // every reconnect, which is a loop that grows with the backlog.
  it('does not tell the server about an id it was just told about', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.apply({ type: 'event:read', ids: ['a'] });
    expect(sent).toEqual([]);
  });

  // suppressReadEcho used to be set and cleared around the loop with no try/finally, so a listener
  // that threw left it stuck on and no local read was ever reported again for the life of the page.
  it('does not wedge the echo guard when a listener throws', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    signedConnection(s);
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    s.apply({ type: 'event', event: worldEvent({ id: 'b' }) });

    let boom = true;
    s.events.on(() => { if (boom) { boom = false; throw new Error('a listener blew up'); } });
    expect(() => s.apply({ type: 'event:read', ids: ['a'] })).toThrow('a listener blew up');

    s.events.markRead('b');
    expect(sent).toEqual([{ type: 'event:read', id: 'b' }]);
  });

  it('works with no sender at all', () => {
    const s = new Store();
    s.apply({ type: 'event', event: worldEvent({ id: 'a' }) });
    expect(() => s.events.markRead('a')).not.toThrow();
  });

  it('tracks connection state', () => {
    const s = new Store();
    const events: any[] = [];
    s.on((e) => events.push(e));
    s.setConnected(true);
    expect(s.connected).toBe(true);
    expect(events[0]).toEqual({ type: 'connection', connected: true });
  });

  it('holds the sessions the server sends and emits', () => {
    const s = new Store();
    const seen: string[] = [];
    s.on((e) => seen.push(e.type));
    s.apply({ type: 'history:sessions', sessions: [summary()], unreadable: 2 });
    expect(s.sessions.map((x) => x.sessionId)).toEqual(['s1']);
    expect(s.sessionsUnreadable).toBe(2);
    expect(seen).toEqual(['history']);
  });

  it('replaces the previous list rather than appending to it', () => {
    const s = new Store();
    s.apply({ type: 'history:sessions', sessions: [summary({ sessionId: 'a' })], unreadable: 0 });
    s.apply({ type: 'history:sessions', sessions: [summary({ sessionId: 'b' })], unreadable: 0 });
    expect(s.sessions.map((x) => x.sessionId)).toEqual(['b']);
  });

  it('asks the server for the index', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.requestSessions();
    expect(sent).toEqual([{ type: 'history:sessions' }]);
  });

  it('asking with no sender does not throw', () => {
    expect(() => new Store().requestSessions()).not.toThrow();
  });

  // The index is pulled, never pushed, and the panel asks exactly once when it opens. The answer to
  // that ask died with the old connection, so without a repeat the panel showed the pre-gap list (or
  // "No sessions yet", if it was opened during the gap) until somebody closed and reopened it.
  // Presence is re-reported on connect for the same reason; sessions were the one thing that was not.
  it('re-asks for the session index every time the connection comes back', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.setConnected(true);
    s.requestSessions();
    s.setConnected(false);
    s.setConnected(true);
    expect(sent.filter((m) => m.type === 'history:sessions')).toHaveLength(2);
  });

  // The sender here drops what is sent while the socket is down, exactly as wsClient does, so the
  // panel's ask reaches nobody. It has to be repeated once the connection is back.
  it('answers a request made while the socket was down on the next connect', () => {
    const arrived: ClientMessage[] = [];
    let up = false;
    const s = new Store({ send: (m) => { if (up) arrived.push(m); } });

    s.requestSessions();
    expect(arrived).toEqual([]);

    up = true;
    s.setConnected(true);
    expect(arrived).toEqual([{ type: 'history:sessions' }]);
  });

  // Nothing has asked, so a reconnect must not make the server read the transcript directory.
  it('does not ask for the index on connect when nothing ever asked for it', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.setConnected(true);
    expect(sent).toEqual([]);
  });
});
