import { EventEmitter } from 'node:events';
import type { Agent, Note, NoteLink, ServerMessage, TailLine, Vault, WorldState } from '@agent-world/shared';
import type { AgentTracker } from '../claude/agentTracker.js';
import type { VaultTracker } from '../vault/vaultTracker.js';
import { Layout, type LayoutResult, type ProjectInput } from './layout.js';

export class WorldStore extends EventEmitter {
  private current: LayoutResult;
  // vault.links() is O(N^2) over the whole graph (about 41.6 ms at 246 notes and 2470 links) and
  // agent upserts fire roughly once per second per live agent, so recomputing the graph on an
  // agent-only change blocks the event loop for a large fraction of every second. The graph can
  // only change when notes change, so it is cached and invalidated by note events alone.
  private graphCache: { links: NoteLink[]; vaults: Vault[] } | null = null;

  /**
   * A Layout used only for replay, never for the live world.
   *
   * Layout is stateful: it carries groups, deskSeats and noteIndexCache across calls and assign()
   * mutates them. Laying a replay set out on the live instance would therefore reassign LIVE
   * agents' seats, and every sprite in the world would jump the moment somebody opened a replay.
   * A second instance costs one object and removes that entire class of bug.
   */
  private replayLayout = new Layout();

  constructor(
    private readonly agents: AgentTracker,
    private readonly vault: VaultTracker,
    private projects: ProjectInput[] = [],
    private readonly layout = new Layout(),
  ) {
    super();
    this.current = this.layout.assign(agents.agents(), vault.notes(), vault.vaults(), this.projects);
    agents.on('upsert', (a: Agent) => this.relayout({ kind: 'agent:upsert', id: a.id }));
    agents.on('remove', (id: string) => this.relayout({ kind: 'agent:remove', id }));
    agents.on('tail', (id: string, lines: TailLine[]) => this.emit('message', { type: 'agent:tail', id, lines } satisfies ServerMessage));
    vault.on('note:upsert', (n: Note) => this.relayout({ kind: 'note:upsert', id: n.id }));
    vault.on('note:remove', (id: string) => this.relayout({ kind: 'note:remove', id }));
  }

  snapshot(): WorldState {
    const { links, vaults } = this.graph();
    return { ...this.current, vaults, links, parseFailures: this.agents.parseFailures };
  }

  private graph(): { links: NoteLink[]; vaults: Vault[] } {
    if (!this.graphCache) this.graphCache = { links: this.vault.links(), vaults: this.vault.vaults() };
    return this.graphCache;
  }

  /**
   * Positions an arbitrary agent set on today's rooms, without touching the live world.
   *
   * The returned agents are ordered by id, not in the caller's order. This sorting
   * follows from the sort that makes seating stable across different input orderings
   * (important for replay). When pairing the returned agents with another list, pair by
   * agentId and never by position.
   *
   * Today's rooms on purpose: cubicles are positioned by index into the project list, sorted by
   * name (see Layout.assign in layout.ts), and that index is a pure function of the current
   * project set. A past day is replayed against today's project set, so a project created since
   * the replayed day gets an empty room, and a project whose name sorts before others shifts
   * every later project's desk, exactly as it does for the live world. Reconstructing the
   * historical project set (and its historical name ordering) is possible and does not earn its
   * cost.
   */
  layoutFor(agents: Agent[]): Agent[] {
    // Layout refills a desk's seats by scanning the caller's array in order and dropping each id
    // into the first free slot; once every occupant of a seat list has churned out, the array
    // keeps no memory of which id used to hold which seat, so which seat a *set* of ids lands on
    // next depends on the order the caller happened to supply them in, not just on the set
    // itself. That is invisible for the live world, where WorldStore always calls agents() and
    // gets one particular order, but a replay client reassembles its ghost list per call (an
    // index scan over recorded state) and is not guaranteed to hand back the same order between
    // one scrub and the next. Sorting by id (unique, stable, independent of scan order) before
    // handing the set to Layout makes seat assignment a function of the set alone, so scrubbing
    // between replay windows cannot make a ghost jump seats just because it was listed before or
    // after another ghost this time. Do not delete this as a no-op: it only matters once the
    // caller supplies the same set in two different orders, which is exactly what scrubbing does.
    const sorted = [...agents].sort((a, b) => a.id.localeCompare(b.id));
    return this.replayLayout.assign(sorted, this.vault.notes(), this.vault.vaults(), this.projects).agents;
  }

  /**
   * Replaces the discovered project list and redraws the floor.
   *
   * Called by the project watcher when a directory appears or disappears inside a configured root.
   * A no-op when the list is unchanged by id, because the watcher re-scans on any directory event
   * and most of them are not a project arriving.
   */
  setProjects(next: ProjectInput[]): void {
    const same = next.length === this.projects.length
      && next.every((p, i) => p.id === this.projects[i].id);
    if (same) return;
    this.projects = next;
    this.relayout({ kind: 'projects' });
  }

  private relayout(change:
    | { kind: 'agent:upsert' | 'agent:remove' | 'note:upsert' | 'note:remove'; id: string }
    | { kind: 'projects' }) {
    if (change.kind === 'note:upsert' || change.kind === 'note:remove') this.graphCache = null;
    const prev = this.current;
    const next = this.layout.assign(this.agents.agents(), this.vault.notes(), this.vault.vaults(), this.projects);
    this.current = next;
    // A 'projects' change has no id to exclude from moved() (nothing caused it to move, a desk just
    // appeared or vanished), so it gets an id that matches nothing rather than making the field
    // optional at every call site. No agent or note id is ever the empty string.
    const changedId = 'id' in change ? change.id : '';
    const moved = (before: { id: string; position: { x: number; y: number } }[], after: { id: string; position: { x: number; y: number } }[]) => {
      const m = new Map(before.map((b) => [b.id, b.position]));
      return after.some((a) => a.id !== changedId && m.has(a.id) && (m.get(a.id)!.x !== a.position.x || m.get(a.id)!.y !== a.position.y));
    };
    const mapChanged = prev.map.width !== next.map.width || prev.map.height !== next.map.height;
    const { links, vaults } = this.graph();
    // A project change ALWAYS takes this path, whatever the other two say. Desks and cubicles ride
    // on the map message and on nothing else, and neither mapChanged nor moved() can see one
    // appear: add a project to a grid that still has room, with every agent and note staying put,
    // and both are false. The switch below would then fall through having emitted nothing at all,
    // and the new desk would never reach a browser.
    if (change.kind === 'projects' || mapChanged || moved(prev.agents, next.agents) || moved(prev.notes, next.notes)) {
      this.emit('message', {
        type: 'map', map: next.map, agents: next.agents, notes: next.notes, desks: next.desks, cubicles: next.cubicles,
        links, vaults, parseFailures: this.agents.parseFailures,
      } satisfies ServerMessage);
      return;
    }
    switch (change.kind) {
      case 'agent:upsert': {
        const agent = next.agents.find((a) => a.id === change.id);
        if (agent) this.emit('message', { type: 'agent:upsert', agent } satisfies ServerMessage);
        break;
      }
      case 'agent:remove':
        this.emit('message', { type: 'agent:remove', id: change.id } satisfies ServerMessage);
        break;
      case 'note:upsert': {
        const note = next.notes.find((n) => n.id === change.id);
        if (note) this.emit('message', { type: 'note:upsert', note, links, vaults } satisfies ServerMessage);
        break;
      }
      case 'note:remove':
        this.emit('message', { type: 'note:remove', id: change.id, links, vaults } satisfies ServerMessage);
        break;
    }
  }
}
