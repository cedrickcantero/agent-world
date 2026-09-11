import { describe, it, expect } from 'vitest';
import type { Agent, ClientMessage, ReplayChange, ReplayTimeline } from '@agent-world/shared';
import { Store } from './store.js';

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id, kind: 'session', name: id, project: 'p', cwd: '/p', startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0,
  position: { x: 1, y: 1 }, ...over,
});

const T0 = Date.parse('2026-09-01T09:00:00.000Z');
const T1 = T0 + 3_600_000;

const change = (over: Partial<ReplayChange> = {}): ReplayChange =>
  ({ agentId: 'g', at: T0, kind: 'terminal', lastAt: over.at ?? T0, ...over });

const timeline = (over: Partial<ReplayTimeline> = {}): ReplayTimeline =>
  ({ from: T0, to: T1, agents: [agent('g', { startedAt: T0, lastActivityAt: T1 })], changes: [change()], unreadable: 0, ...over });

describe('Store replay', () => {
  it('emits replay as soon as the request is made, before any timeline arrives', () => {
    // The layers re-read agentsForRender only when an event tells them to, so an entry that emits
    // nothing leaves the live world on screen for the whole server round trip. Plan 1 measured a
    // busy day at about 600ms, which is long enough to see.
    const s = new Store();
    const events: string[] = [];
    s.on((e) => events.push(e.type));
    s.requestReplay(T0, T1);
    expect(events).toEqual(['replay']);
    expect(s.agentsForRender()).toEqual([]);
  });

  it('reuses the same computed world while the cursor has not moved, and recomputes when it has', () => {
    const s = new Store();
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    const first = s.agentsForRender();
    expect(s.agentsForRender()).toBe(first);
    s.setCursor(T0 + 1_000);
    const moved = s.agentsForRender();
    expect(moved).not.toBe(first);
    expect(moved.map((a) => a.id)).toEqual(first.map((a) => a.id));
  });

  it('drops the cached world when replay is left, rather than pinning the day for the tab\'s life', () => {
    // The cache holds a whole day: every ghost and every change, which plan 1 measured at around
    // 2,100 changes for a busy one. Leaving replay has to release it, or watching three days in a
    // session keeps all three reachable until the tab closes. Asserted through the private field
    // because the leak has no observable behaviour: agentsForRender never reads the cache while
    // replay is null, which is exactly why nothing else can catch this.
    const s = new Store();
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    s.agentsForRender();
    expect((s as unknown as { renderCache: unknown }).renderCache).not.toBeNull();
    s.exitReplay();
    expect((s as unknown as { renderCache: unknown }).renderCache).toBeNull();
  });

  it('does not serve a cached world from a previous replay', () => {
    // The cache is keyed on the timeline reference for exactly this: leaving replay and entering
    // a different day lands on the same cursor value whenever both windows start at the same
    // instant, so a cursor-only key would hand back the previous day's agents.
    const s = new Store();
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    expect(s.agentsForRender().map((a) => a.id)).toEqual(['g']);
    s.exitReplay();
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline({ agents: [agent('other', { startedAt: T0, lastActivityAt: T1 })], changes: [] }) });
    expect(s.agentsForRender().map((a) => a.id)).toEqual(['other']);
  });

  it('sends replay:timeline and sets a loading replay state', () => {
    const sent: ClientMessage[] = [];
    const s = new Store({ send: (m) => sent.push(m) });
    s.requestReplay(T0, T1);
    expect(sent).toEqual([{ type: 'replay:timeline', from: T0, to: T1 }]);
    expect(s.replay).toEqual({ timeline: null, from: T0, to: T1, cursor: T0, playing: false });
  });

  it('requesting replay with no sender does not throw', () => {
    expect(() => new Store().requestReplay(T0, T1)).not.toThrow();
  });

  it('applying the matching timeline stores it, sets cursor to from, and emits replay', () => {
    const s = new Store();
    const events: string[] = [];
    s.requestReplay(T0, T1);
    // Subscribed AFTER the request, so this isolates what the response emits. requestReplay emits
    // a 'replay' of its own (entering replay changes what the world should draw before any answer
    // arrives), and counting both here would say nothing about either.
    s.on((e) => events.push(e.type));
    const tl = timeline();
    s.apply({ type: 'replay:timeline', timeline: tl });
    expect(s.replay?.timeline).toEqual(tl);
    expect(s.replay?.cursor).toBe(T0);
    expect(events).toEqual(['replay']);
  });

  // The spec names this case explicitly: leaving replay while a request is in flight must not let
  // that request's answer resurrect replay mode once it finally lands.
  it('ignores a timeline that arrives after exitReplay() already ran', () => {
    const s = new Store();
    const events: string[] = [];
    s.requestReplay(T0, T1);
    s.exitReplay();
    s.on((e) => events.push(e.type));
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    expect(s.replay).toBeNull();
    expect(events).toEqual([]);
  });

  // Same shape as the stale-scan bug plan 1 had on the server: two requests in flight, and the
  // older one's answer must not clobber the newer window once it arrives second.
  // The test above moves BOTH endpoints, so it cannot tell a guard that compares both from one
  // that compares only one of them. These two do, one endpoint at a time. This is not hypothetical:
  // re-picking a window that keeps its start (or its end) is an ordinary thing to do, and a
  // one-sided guard would silently apply the superseded day's answer over the one you asked for.
  it('ignores a stale timeline that shares its from with the pending request', () => {
    const s = new Store();
    const T2 = T1 + 3_600_000;
    s.requestReplay(T0, T1);
    s.requestReplay(T0, T2);
    s.apply({ type: 'replay:timeline', timeline: timeline({ from: T0, to: T1 }) });
    expect(s.replay?.timeline).toBeNull();
    expect(s.replay?.to).toBe(T2);
  });

  it('ignores a stale timeline that shares its to with the pending request', () => {
    const s = new Store();
    const TEarlier = T0 - 3_600_000;
    s.requestReplay(TEarlier, T1);
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline({ from: TEarlier, to: T1 }) });
    expect(s.replay?.timeline).toBeNull();
    expect(s.replay?.from).toBe(T0);
  });

  it('ignores a timeline whose window does not match the pending request', () => {
    const s = new Store();
    const events: string[] = [];
    const T2 = T1 + 3_600_000;
    const T3 = T2 + 3_600_000;
    s.requestReplay(T0, T1); // first request
    s.requestReplay(T2, T3); // second request supersedes it; replay.from/to is now T2..T3
    s.on((e) => events.push(e.type));
    // The stale answer to the FIRST request arrives after the second request was already made.
    s.apply({ type: 'replay:timeline', timeline: timeline({ from: T0, to: T1 }) });
    expect(s.replay?.timeline).toBeNull();
    expect(s.replay?.from).toBe(T2);
    expect(s.replay?.to).toBe(T3);
    expect(events).toEqual([]);
  });

  it('agentsForRender returns live agents when replay is null', () => {
    const s = new Store();
    s.apply({ type: 'agent:upsert', agent: agent('live') });
    expect(s.agentsForRender()).toEqual(s.state.agents);
  });

  // Loading, not live: the world must not show today's agents wearing a replay bar while the
  // timeline is still in flight.
  it('agentsForRender returns [] while the timeline is still loading', () => {
    const s = new Store();
    s.apply({ type: 'agent:upsert', agent: agent('live') });
    s.requestReplay(T0, T1);
    expect(s.agentsForRender()).toEqual([]);
  });

  it('agentsForRender returns worldAt(timeline, cursor) once the timeline has arrived', () => {
    const s = new Store();
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    const rendered = s.agentsForRender();
    expect(rendered).toHaveLength(1);
    expect(rendered[0].id).toBe('g');
    expect(rendered[0].activity).toEqual({ kind: 'terminal', since: T0 });
  });

  it('setCursor clamps to the window and emits', () => {
    const s = new Store();
    const events: string[] = [];
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    s.on((e) => events.push(e.type));

    s.setCursor(T0 - 1000);
    expect(s.replay?.cursor).toBe(T0);
    s.setCursor(T1 + 1000);
    expect(s.replay?.cursor).toBe(T1);
    const mid = T0 + 1_000_000;
    s.setCursor(mid);
    expect(s.replay?.cursor).toBe(mid);
    expect(events).toEqual(['replay', 'replay', 'replay']);
  });

  // The switch the replay bar's frame loop is started and stopped by, and the one Store method the
  // rest of this file never touched. It is not decoration: the bar drives its own clock off the
  // 'replay' event this emits rather than off the button that was clicked, so a setPlaying that did
  // not emit would leave the playhead frozen with the button reading "pause".
  it('setPlaying records the new state and emits, without disturbing the cursor or the timeline', () => {
    const s = new Store();
    s.requestReplay(T0, T1);
    const tl = timeline();
    s.apply({ type: 'replay:timeline', timeline: tl });
    const mid = T0 + 1_000_000;
    s.setCursor(mid);
    const events: string[] = [];
    s.on((e) => events.push(e.type));

    s.setPlaying(true);
    expect(s.replay?.playing).toBe(true);
    s.setPlaying(false);
    expect(s.replay?.playing).toBe(false);
    expect(events).toEqual(['replay', 'replay']);
    // The rest of the replay state rides through untouched: the bar toggles this on every play and
    // pause, and a cursor that jumped back to the start of the day on pause would be the loudest
    // possible bug.
    expect(s.replay?.cursor).toBe(mid);
    expect(s.replay?.timeline).toBe(tl);
    expect(s.replay?.from).toBe(T0);
    expect(s.replay?.to).toBe(T1);
  });

  // A frame already in flight when replay was left calls this on the way out, and so does a stale
  // listener. Same guard setCursor has, for the same reason: neither may resurrect replay mode.
  it('setPlaying does nothing, and emits nothing, when no replay is open', () => {
    const s = new Store();
    const events: string[] = [];
    s.on((e) => events.push(e.type));
    s.setPlaying(true);
    expect(s.replay).toBeNull();
    expect(events).toEqual([]);
  });

  it('exitReplay clears replay, emits, and agentsForRender returns live agents again', () => {
    const s = new Store();
    s.apply({ type: 'agent:upsert', agent: agent('live') });
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    const events: string[] = [];
    s.on((e) => events.push(e.type));

    s.exitReplay();
    expect(s.replay).toBeNull();
    expect(events).toEqual(['replay']);
    expect(s.agentsForRender()).toEqual(s.state.agents);
    expect(s.agentsForRender().map((a) => a.id)).toEqual(['live']);
  });

  // Live traffic keeps flowing into state.agents even while replay is open: state.agents is never
  // overwritten by ghosts, only shadowed by agentsForRender. Leaving replay must show the current
  // world, not one frozen at whatever it looked like when replay started.
  it('a live agent:upsert during replay still updates state.agents', () => {
    const s = new Store();
    s.requestReplay(T0, T1);
    s.apply({ type: 'replay:timeline', timeline: timeline() });
    s.apply({ type: 'agent:upsert', agent: agent('live') });
    expect(s.state.agents.map((a) => a.id)).toEqual(['live']);
    // Still showing ghosts while replay is open, not the live agent that just arrived.
    expect(s.agentsForRender().map((a) => a.id)).toEqual(['g']);
    s.exitReplay();
    expect(s.agentsForRender().map((a) => a.id)).toEqual(['live']);
  });
});
