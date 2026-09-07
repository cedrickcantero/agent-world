import Phaser from 'phaser';
import { TILE, type Agent } from '@agent-world/shared';
import type { Store, StoreEvent } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';
import { AgentSprite, bubbleFor } from './AgentSprite.js';

const NAME_HEAD = 8;
const NAME_TAIL = 4;

// Truncate in the middle, not at the end: derived session names share a long common prefix
// (the project name), so the distinguishing part is usually the suffix. Keeping both ends
// tells siblings apart; a trailing ellipsis alone would not.
export const truncateName = (s: string): string =>
  s.length > NAME_HEAD + NAME_TAIL ? `${s.slice(0, NAME_HEAD)}…${s.slice(-NAME_TAIL)}` : s;

// Pure distance-and-radius selection, extracted so it is testable without a Phaser scene.
// Returns the closest item within radius, or null if none qualifies.
export function pickNearest<T extends { x: number; y: number }>(items: readonly T[], x: number, y: number, radius: number): T | null {
  let best: T | null = null;
  let bestDist = radius;
  for (const item of items) {
    const d = Math.hypot(item.x - x, item.y - y);
    if (d < bestDist) { bestDist = d; best = item; }
  }
  return best;
}

// A deferred overlay removal (fired when a departing sprite's walk-out tween completes) must not
// delete a newer overlay item if the same id reappeared in the meantime (a flapping session, or
// a sync re-adding it). Key the decision off the sprite instance, not the bare id: only remove
// when nothing currently owns the id, or when the current owner is still the departing sprite.
export function shouldRemoveOverlay<T>(departing: T, current: T | undefined): boolean {
  return current === undefined || current === departing;
}

export class AgentLayer {
  readonly group: Phaser.Physics.Arcade.StaticGroup;
  readonly sprites = new Map<string, AgentSprite>();
  private off: () => void;
  private offEvents: () => void;
  private dimProject: string | null = null;

  constructor(private scene: Phaser.Scene, private store: Store, private overlay: Overlay) {
    this.group = scene.physics.add.staticGroup();
    this.off = store.on((e) => this.onEvent(e));
    // EventStore has its own listener list, separate from Store's: a new event reaches both (Store
    // forwards it as an 'event' StoreEvent when it arrives over the socket), but markRead/
    // markAllRead only ever fire EventStore's own listeners. The needs-you marker has to clear the
    // moment an event is read, not just appear when one arrives, so it is wired to EventStore
    // directly rather than piggybacking on onEvent()'s Store-only cases.
    this.offEvents = store.events.on(() => this.refreshAllOverlays());
    this.sync();
  }

  private edgeFor(a: Agent) { return { x: TILE * 1.5, y: a.position.y }; }

  private onEvent(e: StoreEvent) {
    if (e.type === 'snapshot' || e.type === 'map') this.sync();
    else if (e.type === 'agent:upsert') this.upsert(e.agent);
    else if (e.type === 'agent:remove') this.remove(e.id);
  }

  private sync() {
    const live = new Set(this.store.state.agents.map((a) => a.id));
    for (const id of [...this.sprites.keys()]) if (!live.has(id)) this.remove(id);
    for (const a of this.store.state.agents) this.upsert(a);
  }

  private upsert(a: Agent) {
    let s = this.sprites.get(a.id);
    if (!s) { s = new AgentSprite(this.scene, this.group, a, this.edgeFor(a)); this.sprites.set(a.id, s); }
    else s.apply(a);
    this.refreshOverlay(s);
  }

  private remove(id: string) {
    const s = this.sprites.get(id);
    if (!s) return;
    this.sprites.delete(id);
    // Keep the overlay item (name/bubble) visible until the walk-out tween actually finishes
    // and the sprite is destroyed, so a departing agent doesn't lose its label mid-walk. Guard
    // the eventual removal with shouldRemoveOverlay so a stale callback (the id reappeared while
    // this sprite was still walking out) does not delete the newer sprite's overlay item.
    s.leave(this.edgeFor(s.agent), () => {
      if (shouldRemoveOverlay(s, this.sprites.get(id))) this.overlay.remove(id);
    });
  }

  private refreshOverlay(s: AgentSprite) {
    const a = s.agent;
    const dim = this.dimProject !== null && a.project !== this.dimProject;
    const needsYou = this.store.events.unreadFor(a.id);
    s.setDimmed(dim);
    this.overlay.set(a.id, { x: a.position.x, y: a.position.y, name: truncateName(a.name), bubble: bubbleFor(a), bubbleClass: a.status, cls: `${a.kind === 'subagent' ? 'sub' : ''} ${dim ? 'dim' : ''} ${needsYou ? 'needs-you' : ''}` });
  }

  private refreshAllOverlays() { for (const s of this.sprites.values()) this.refreshOverlay(s); }

  setProjectFilter(project: string | null) { this.dimProject = project; this.refreshAllOverlays(); }

  nearest(x: number, y: number, radius: number): AgentSprite | null {
    const candidates = [...this.sprites.values()].map((s) => ({ x: s.sprite.x, y: s.sprite.y, sprite: s }));
    return pickNearest(candidates, x, y, radius)?.sprite ?? null;
  }

  destroy() { this.off(); this.offEvents(); }
}
