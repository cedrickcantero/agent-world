import type { Agent, ClientMessage, Note, PermissionContext, ServerMessage, SessionSummary, TailLine, WorldEvent, WorldState } from '@agent-world/shared';
import { EventStore } from './eventStore.js';

export type StoreEvent =
  | { type: 'snapshot' } | { type: 'map' }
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

  /** Sends one read, or holds it until there is a connection to send it over. */
  private reportRead(id: string): void {
    if (!this.send || !this.connected) { this.pendingReads.add(id); return; }
    this.send.send({ type: 'event:read', id });
  }

  /**
   * Sends every read that was made while the socket was down.
   *
   * Called by wsClient once the control token for the NEW connection has been fetched, rather than
   * on the connection event itself. event:read is a control message, and a server that restarted
   * has a new token: flushing at connect time would sign these with the previous run's secret and
   * the server would refuse every one of them, which is the same lost read in a louder costume.
   * Anything that still cannot be sent stays held.
   */
  flushPendingReads(): void {
    if (!this.pendingReads.size) return;
    const held = [...this.pendingReads];
    this.pendingReads.clear();
    for (const id of held) this.reportRead(id);
  }

  agent(id: string) { return this.state.agents.find((a) => a.id === id); }
  note(id: string) { return this.state.notes.find((n) => n.id === id); }

  setConnected(v: boolean) { this.connected = v; this.emit({ type: 'connection', connected: v }); }

  /** Asks the server for the session index (list of summaries of all transcripts on disk). The
   * message is read-only, so it carries no token: the read-only socket half never required one.
   * Does nothing if there is no sender. */
  requestSessions(): void {
    if (!this.send) return;
    this.send.send({ type: 'history:sessions' });
  }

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
    }
  }
}

export type Sender = { send(msg: ClientMessage): void };
