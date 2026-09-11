import type { Agent, ClientMessage, Note, PermissionContext, ReplayTimeline, ServerMessage, SessionSummary, TailLine, WorldEvent, WorldState } from '@agent-world/shared';
import { EventStore } from './eventStore.js';
import { worldAt } from '../game/core/replay.js';

/**
 * Live view of one requested replay window. `timeline` is null while the request is in flight, so
 * `agentsForRender` can tell "replaying, still loading" apart from "replaying, nobody home yet"
 * without a second flag.
 */
export interface ReplayState {
  timeline: ReplayTimeline | null;
  from: number;
  to: number;
  cursor: number;
  playing: boolean;
}

export type StoreEvent =
  | { type: 'snapshot' } | { type: 'map' } | { type: 'replay' }
  | { type: 'agent:upsert'; agent: Agent } | { type: 'agent:remove'; id: string } | { type: 'agent:tail'; id: string; lines: TailLine[] }
  | { type: 'note:upsert'; note: Note } | { type: 'note:remove'; id: string }
  | { type: 'note:body'; id: string; html: string } | { type: 'error'; message: string }
  | { type: 'connection'; connected: boolean }
  | { type: 'agent:permission'; agentId: string; requestId: string; tool: string; input: unknown; context?: PermissionContext }
  | { type: 'agent:permission:resolved'; agentId: string; requestId: string }
  | { type: 'agent:launched'; agentId: string }
  // Carries the event it is about. It used to carry nothing, and the one listener that needs the
  // payload (main.ts, for the cue and the browser notification) read it back as events.all()[0].
  // That is the newest event in the store, which is not the same thing: a duplicate arriving from
  // the server's replay still emitted, and the listener would then chime and re-notify for whatever
  // unrelated event happened to be at the head of the list.
  | { type: 'event'; event: WorldEvent }
  | { type: 'agent:send:result'; agentId: string; ok: boolean; reason?: string }
  | { type: 'history' };

const TAIL_MAX = 30;

export const emptyState = (): WorldState => ({ agents: [], notes: [], vaults: [], links: [], desks: [], cubicles: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

export class Store {
  state: WorldState = emptyState();
  connected = false;
  // Whether THIS connection has the current run's control token, which is not the same thing as
  // `connected` and is what every control message has to wait for. The socket is open a full HTTP
  // round trip before the token lands, and the token from the previous run is worthless on a new
  // one, so "the socket is up" is exactly the wrong gate for event:read: a read sent in that window
  // goes out unsigned (or signed by a dead run), the server refuses it, and reportNewlyRead has
  // already advanced its snapshot so nothing ever retries it. Only wsClient sets this, and only
  // after a real token for this socket has arrived.
  signed = false;
  events = new EventStore();
  // The session index from the server: a list of summaries for all transcripts on disk. The list is
  // replaced rather than merged because the server sends the whole index every time: it is a few
  // hundred summaries, the server already holds them in memory, and merging would need a removal
  // rule for a transcript that has gone.
  sessions: SessionSummary[] = [];
  // How many transcripts the server found but could not read, a count for the UI to report without
  // logging details.
  sessionsUnreadable = 0;
  private listeners = new Set<(e: StoreEvent) => void>();
  // What was read as of the last time events.on() fired. EventStore's notification carries no
  // payload (it just means "something changed"), so the newly-read ids are found by diffing
  // against this snapshot rather than by EventStore telling us which id changed.
  private lastReadIds = new Set<string>();
  // Set for the length of applying the server's own event:read replay. THE ECHO GUARD: the server
  // sends event:read once per connect to report its durable read state, and EventStore.markRead is
  // exactly how Store itself marks an id read locally (see below). Without this flag, replaying the
  // server's own report back through markRead would look identical to a fresh local read and get
  // sent straight back as a write, one per id, on every single reconnect: a loop that only grows as
  // the backlog does, telling the server nothing it did not just say. Do not remove this thinking it
  // is redundant with the diff below; the diff alone cannot tell "the server told me" apart from
  // "the user clicked something", and only the flag can.
  private suppressReadEcho = false;
  // Reads that could not be handed to the server because the socket was down, held for the next
  // connection. Without this they were lost outright and nothing ever retried: send() drops a
  // message when the socket is not open, and reportNewlyRead below advances lastReadIds whether or
  // not anything went out, so the diff never saw them again. Clearing three rows while the page
  // said "reconnecting" therefore looked right until the next refresh brought all three back.
  private pendingReads = new Set<string>();
  // Whether anything on this page has ever asked for the session index. It is the whole memory
  // behind the re-request in setConnected: the index is a pull, so an ask made while the socket was
  // down (or answered by a server that has since restarted) has to be repeated by somebody, and the
  // panel that asked is not watching the connection.
  private sessionsRequested = false;
  // Null means no replay is open. Live state (state.agents) is never touched by replay; see
  // agentsForRender below for why the two are kept apart rather than replay overwriting the live
  // list.
  replay: ReplayState | null = null;

  constructor(private send?: Sender) {
    // One subscription, covering all three ways an id can become read (markRead, markAllRead,
    // markReadWhere) and every call site that reaches them, including ones outside Store (the
    // roster and the queue call store.events.markRead directly). Listening here, rather than
    // wrapping each EventStore method, is what makes that true without EventStore or its callers
    // having to know Store exists.
    this.events.on(() => this.reportNewlyRead());
  }

  on(fn: (e: StoreEvent) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(e: StoreEvent) { for (const l of this.listeners) l(e); }

  // Diffs the currently-read ids against the last snapshot and reports whatever is newly read,
  // unless suppressReadEcho says this notification came from applying the server's own replay. The
  // snapshot is still refreshed either way, or ids the server just replayed would look "newly read"
  // again on the very next real local read and get sent even though the server already knows.
  private reportNewlyRead(): void {
    const current = new Set(this.events.all().filter((e) => this.events.isRead(e.id)).map((e) => e.id));
    if (!this.suppressReadEcho) {
      for (const id of current) if (!this.lastReadIds.has(id)) this.reportRead(id);
    }
    this.lastReadIds = current;
  }

  /**
   * Sends one read, or holds it until there is a SIGNED connection to send it over, and reports
   * which of the two happened.
   *
   * The gate is `signed`, not `connected`: event:read is a control message, and a read handed to an
   * open but unsigned socket is sent without a token (JSON.stringify drops an undefined key), the
   * server refuses it, and the caller has no way to know. Held is always better than refused, so
   * anything that cannot be signed right now goes back into pendingReads and waits for the flush.
   * The boolean is what lets flushPendingReads drop only the ids that actually went out.
   */
  private reportRead(id: string): boolean {
    if (!this.send || !this.signed) { this.pendingReads.add(id); return false; }
    this.send.send({ type: 'event:read', id });
    return true;
  }

  /**
   * Sends every read that was made while the socket was down.
   *
   * Called by wsClient once the control token for the NEW connection has been fetched, rather than
   * on the connection event itself. event:read is a control message, and a server that restarted
   * has a new token: flushing at connect time would sign these with the previous run's secret and
   * the server would refuse every one of them, which is the same lost read in a louder costume.
   * Anything that still cannot be sent stays held.
   *
   * Held ids are removed one at a time, only once reportRead says that one actually went out. The
   * old version cleared the whole set up front and re-dispatched into a reportRead gated on
   * `connected`, which was already true: a flush that ran with no token (fetchControlToken returns
   * null rather than throwing, so the failure path looks exactly like the success path) sent every
   * held read unsigned, the server refused each one, and the client had already forgotten them.
   * The backlog came back on the next refresh. Never clear ahead of the send.
   */
  flushPendingReads(): void {
    if (!this.pendingReads.size) return;
    // Iterate a copy: reportRead writes back into pendingReads for anything it cannot send.
    for (const id of [...this.pendingReads]) {
      if (this.reportRead(id)) this.pendingReads.delete(id);
    }
  }

  agent(id: string) { return this.state.agents.find((a) => a.id === id); }
  note(id: string) { return this.state.notes.find((n) => n.id === id); }

  setConnected(v: boolean) {
    this.connected = v;
    // A closed socket is never a signed one, and the token that signed it belongs to a server run
    // that may not exist any more. Clearing here, rather than trusting wsClient to remember, is
    // what guarantees no read can be signed with a dead run's secret after a drop.
    if (!v) this.signed = false;
    this.emit({ type: 'connection', connected: v });
    // Re-ask for the session index on every (re)connect, for the same reason presence is
    // re-reported (see ui/presence.ts): the index is pulled, never pushed, so the answer to the
    // panel's one ask died with the old connection. Without this, opening the panel during a
    // reconnect gap left it reading "No sessions yet" until it was closed and reopened, and a panel
    // left open across the gap kept showing the pre-gap list forever. Done here so no UI panel has
    // to know about reconnects: it asks once, and the store keeps the ask alive. The flag is never
    // cleared, so a closed panel costs one extra index read per reconnect, which is far cheaper
    // than the alternative of teaching every caller the connection lifecycle.
    if (v && this.sessionsRequested) this.send?.send({ type: 'history:sessions' });
  }

  /**
   * Records that this connection is signed with the current run's control token, which is when
   * control messages (event:read among them) may finally go out. Called only by wsClient, once its
   * fetch for THIS socket has resolved with a real token; a failed fetch leaves it false so held
   * reads stay held rather than being spent on a send the server will refuse.
   */
  setSigned(v: boolean) { this.signed = v; }

  /** Asks the server for the session index (list of summaries of all transcripts on disk). The
   * message is read-only, so it carries no token: the read-only socket half never required one.
   * Does nothing if there is no sender.
   *
   * The send is a no-op while the socket is down, because wsClient drops anything sent before OPEN.
   * That is exactly why the ask is remembered: setConnected repeats it on every (re)connect, so a
   * request made during a gap is answered when the connection comes back instead of being lost. */
  requestSessions(): void {
    this.sessionsRequested = true;
    if (!this.send) return;
    this.send.send({ type: 'history:sessions' });
  }

  /**
   * Asks the server to build a timeline for one window and opens replay with a null timeline, so
   * the UI can show a loading state instead of an empty or stale one.
   *
   * Unlike requestSessions, this is not remembered and re-sent on reconnect: a replay window is
   * something the user is actively looking at right now, not a standing subscription, and Task 4
   * owns what happens to an open replay across a connection drop.
   */
  requestReplay(from: number, to: number): void {
    this.replay = { timeline: null, from, to, cursor: from, playing: false };
    // Emitted BEFORE the request goes out, and emitted even when there is no sender. Entering
    // replay is a change to what the world should be drawing the instant it happens: from here
    // agentsForRender answers [] rather than the live agents, and the layers only find that out
    // when an event tells them to re-read. Without this, clicking a day leaves today's agents
    // walking around under a bar that says it is showing a past day, for the whole round trip it
    // takes the server to read the transcripts.
    this.emit({ type: 'replay' });
    if (!this.send) return;
    this.send.send({ type: 'replay:timeline', from, to });
  }

  /**
   * Moves the playhead, clamped to the requested window. Clamping here (rather than trusting every
   * caller, including a scrubber drag that can overshoot) is what keeps worldAt from ever being
   * asked for a moment outside the timeline it was built for.
   */
  setCursor(t: number): void {
    if (!this.replay) return;
    const cursor = Math.min(Math.max(t, this.replay.from), this.replay.to);
    this.replay = { ...this.replay, cursor };
    this.emit({ type: 'replay' });
  }

  /** Starts or stops the playhead advancing on its own. Task 4 owns the clock that calls setCursor
   *  on a tick; this just records what state that clock should be in. */
  setPlaying(v: boolean): void {
    if (!this.replay) return;
    this.replay = { ...this.replay, playing: v };
    this.emit({ type: 'replay' });
  }

  /** Leaves replay. state.agents was never touched by replay (see agentsForRender), so there is
   *  nothing to restore here beyond clearing this field. */
  exitReplay(): void {
    this.replay = null;
    // Dropped with it, or the whole timeline it holds (every ghost and every change of a day, which
    // plan 1 measured at around 2,100 changes) stays reachable for the life of the tab, for a
    // replay nobody is watching any more.
    this.renderCache = null;
    this.emit({ type: 'replay' });
  }

  /**
   * What the world should actually draw: live agents normally, or a snapshot of the requested
   * replay window otherwise. See the class-level note above for why this is an accessor rather than
   * replay overwriting state.agents outright: live traffic keeps arriving and updating state.agents
   * for as long as replay is open, so leaving replay shows the current world rather than one frozen
   * at whatever it looked like when replay started.
   *
   * Returns [] while the timeline is still loading (replay.timeline is null), rather than falling
   * through to live agents, so the world does not show today's agents wandering around under a
   * replay bar that claims to be showing a past day.
   */
  agentsForRender(): Agent[] {
    if (!this.replay) return this.state.agents;
    if (!this.replay.timeline) return [];
    const { timeline, cursor } = this.replay;
    // Memoized on the timeline and the cursor together, which is sound because worldAt is pure:
    // the same timeline at the same instant is the same world. Two things make this worth having
    // rather than premature. AgentLayer and Minimap both call this, both on the Phaser frame, so
    // the naive form does every agent's scan of the day's changes twice for one drawn frame. And
    // a paused replay redraws the same instant forever, recomputing an answer that cannot have
    // changed. Neither caller can share the work between them, since neither knows about the
    // other, so it has to live here.
    if (this.renderCache && this.renderCache.timeline === timeline && this.renderCache.cursor === cursor) {
      return this.renderCache.agents;
    }
    const agents = worldAt(timeline, cursor);
    this.renderCache = { timeline, cursor, agents };
    return agents;
  }

  // Keyed on the timeline REFERENCE, not its contents. A new timeline object is a different reply
  // from the server even when its window matches, and reference equality is the only check that
  // stays correct without walking it.
  private renderCache: { timeline: ReplayTimeline; cursor: number; agents: Agent[] } | null = null;

  // Invariant: upserts mutate the agents/notes arrays in place (splice-by-index or push), but
  // removals replace them with a new filtered array. Consumers must re-read store.state on every
  // event and must never rely on array reference identity to detect changes.
  apply(msg: ServerMessage): void {
    switch (msg.type) {
      case 'snapshot': this.state = msg.state; this.emit({ type: 'snapshot' }); break;
      case 'map':
        // A note change usually moves a sibling and so arrives as `map`, not as a note delta: the
        // graph, the per-vault counts and the parse-failure counter all have to be taken from it,
        // or they stay frozen at whatever the last snapshot said.
        this.state = { ...this.state, map: msg.map, agents: msg.agents, notes: msg.notes, desks: msg.desks, cubicles: msg.cubicles, links: msg.links, vaults: msg.vaults, parseFailures: msg.parseFailures };
        this.emit({ type: 'map' }); break;
      case 'agent:upsert': {
        const i = this.state.agents.findIndex((a) => a.id === msg.agent.id);
        if (i >= 0) this.state.agents[i] = msg.agent; else this.state.agents.push(msg.agent);
        this.emit({ type: 'agent:upsert', agent: msg.agent }); break;
      }
      case 'agent:remove':
        this.state.agents = this.state.agents.filter((a) => a.id !== msg.id);
        // The agent is gone, so a "finished" event about it has nothing left to act on: clear it,
        // or the pill keeps counting an agent that is no longer in the world and the only way to
        // clear it is to click a row for something already over. Only session:ended, because a
        // permission prompt or a stall for an agent that then vanished is still worth reading.
        this.events.markReadWhere((e) => e.agentId === msg.id && e.kind === 'session:ended');
        this.emit({ type: 'agent:remove', id: msg.id }); break;
      case 'agent:tail': {
        const a = this.agent(msg.id);
        if (a) a.tail = [...a.tail, ...msg.lines].slice(-TAIL_MAX);
        this.emit({ type: 'agent:tail', id: msg.id, lines: msg.lines }); break;
      }
      case 'note:upsert': {
        const i = this.state.notes.findIndex((n) => n.id === msg.note.id);
        if (i >= 0) this.state.notes[i] = msg.note; else this.state.notes.push(msg.note);
        this.state.links = msg.links; this.state.vaults = msg.vaults;
        this.emit({ type: 'note:upsert', note: msg.note }); break;
      }
      case 'note:remove':
        this.state.notes = this.state.notes.filter((n) => n.id !== msg.id);
        this.state.links = msg.links; this.state.vaults = msg.vaults;
        this.emit({ type: 'note:remove', id: msg.id }); break;
      case 'note:body': this.emit({ type: 'note:body', id: msg.id, html: msg.html }); break;
      case 'error': this.emit({ type: 'error', message: msg.message }); break;
      // The pending-permission state these three describe is client-only (never part of
      // WorldState), so Store just forwards them as store events; the panel that owns a
      // PermissionStore reacts to the forwarded event.
      case 'agent:permission':
        this.emit({ type: 'agent:permission', agentId: msg.agentId, requestId: msg.requestId, tool: msg.tool, input: msg.input, context: msg.context });
        break;
      case 'agent:permission:resolved':
        // Answering the prompt is what "dealing with" a permission:requested event means, so the
        // queue entry, the character marker and the minimap dot clear here rather than waiting for
        // a click on a row about a decision the user has already made. The event's id IS the
        // requestId for this kind (see server/src/index.ts, where it is built), which is what makes
        // the match exact rather than a guess by agent.
        this.events.markReadWhere((e) => e.kind === 'permission:requested' && e.id === msg.requestId);
        this.emit({ type: 'agent:permission:resolved', agentId: msg.agentId, requestId: msg.requestId });
        break;
      case 'agent:launched': this.emit({ type: 'agent:launched', agentId: msg.agentId }); break;
      // Emitted only when the event was actually new. The server replays recent events on every
      // reconnect so a page refresh can rebuild its queue, which makes a duplicate routine: emitting
      // for one would chime and re-notify for something that happened before the reload.
      case 'event': if (this.events.add(msg.event)) this.emit({ type: 'event', event: msg.event }); break;
      // Sent once per connect, right after the event replay: the server's own account of which of
      // those ids are already read. suppressReadEcho is what stops this from turning straight back
      // into a write per id (see the field's comment above, and the echo guard test in
      // store.test.ts).
      case 'event:read':
        this.suppressReadEcho = true;
        // try/finally, not a plain pair of assignments: markRead notifies every EventStore
        // listener, any one of which may throw, and a guard left stuck on would mean no local read
        // is ever reported to the server again for the life of the page.
        try {
          for (const id of msg.ids) this.events.markRead(id);
        } finally {
          this.suppressReadEcho = false;
        }
        break;
      // Forwarded, not stored: whether a send got through belongs to the box the user typed into,
      // which is the panel's business and never part of WorldState.
      case 'agent:send:result':
        this.emit({ type: 'agent:send:result', agentId: msg.agentId, ok: msg.ok, reason: msg.reason });
        break;
      // The server sends the whole index every time: it is a few hundred summaries, the server
      // already holds them in memory, so we replace rather than merge. Merging would need a
      // removal rule for a transcript that has gone (deleted from disk, e.g.).
      case 'history:sessions':
        this.sessions = msg.sessions;
        this.sessionsUnreadable = msg.unreadable;
        this.emit({ type: 'history' });
        break;
      // Guarded against two ways this response can be stale by the time it lands:
      //   1. The user already called exitReplay() while the request was in flight. replay is null
      //      at that point, and applying the timeline anyway would resurrect replay mode the user
      //      explicitly left, for a window nobody is looking at any more.
      //   2. A second requestReplay() ran before the first one answered. replay.from/to now names
      //      the NEWER window, and an older response arriving after it must not win: applying it
      //      would silently swap the newer window's ghosts for the wrong day's data. This is the
      //      same shape as the stale-scan bug plan 1 fixed on the server, just on the client side of
      //      the same message.
      case 'replay:timeline':
        if (!this.replay || this.replay.from !== msg.timeline.from || this.replay.to !== msg.timeline.to) break;
        this.replay = { ...this.replay, timeline: msg.timeline, cursor: msg.timeline.from };
        this.emit({ type: 'replay' });
        break;
    }
  }
}

export type Sender = { send(msg: ClientMessage): void };
