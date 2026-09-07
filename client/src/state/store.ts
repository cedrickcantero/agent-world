import type { Agent, ClientMessage, Note, PermissionContext, ServerMessage, TailLine, WorldState } from '@agent-world/shared';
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
  | { type: 'event' }
  | { type: 'agent:send:result'; agentId: string; ok: boolean; reason?: string };

const TAIL_MAX = 30;

export const emptyState = (): WorldState => ({ agents: [], notes: [], vaults: [], links: [], desks: [], cubicles: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

export class Store {
  state: WorldState = emptyState();
  connected = false;
  events = new EventStore();
  private listeners = new Set<(e: StoreEvent) => void>();

  on(fn: (e: StoreEvent) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(e: StoreEvent) { for (const l of this.listeners) l(e); }

  agent(id: string) { return this.state.agents.find((a) => a.id === id); }
  note(id: string) { return this.state.notes.find((n) => n.id === id); }

  setConnected(v: boolean) { this.connected = v; this.emit({ type: 'connection', connected: v }); }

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
        this.emit({ type: 'agent:permission:resolved', agentId: msg.agentId, requestId: msg.requestId });
        break;
      case 'agent:launched': this.emit({ type: 'agent:launched', agentId: msg.agentId }); break;
      case 'event': this.events.add(msg.event); this.emit({ type: 'event' }); break;
      // Forwarded, not stored: whether a send got through belongs to the box the user typed into,
      // which is the panel's business and never part of WorldState.
      case 'agent:send:result':
        this.emit({ type: 'agent:send:result', agentId: msg.agentId, ok: msg.ok, reason: msg.reason });
        break;
    }
  }
}

export type Sender = { send(msg: ClientMessage): void };
