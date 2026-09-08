import Phaser from 'phaser';
import { TILE, samePath, type Activity, type Agent, type Cubicle, type Position } from '@agent-world/shared';
import type { Store, StoreEvent } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';
import { AgentSprite, bubbleFor } from './AgentSprite.js';
import { destinationFor, RETURN_MS } from './props.js';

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

  /** Where each sprite was last sent. walkTo() stops the tween in flight and starts a new one, so
   *  aiming a sprite at the point it is already walking to would restart the walk on every frame
   *  and it would never arrive anywhere. update() therefore only walks on an actual change. */
  private aimed = new Map<string, Position>();

  /** The last activity seen for a sprite and the last frame it was still there, which is the whole
   *  of the linger rule. It lives here rather than in destinationFor because an ended activity is
   *  simply absent from the wire: there is no timestamp on the agent to measure from, and this
   *  layer already keeps per-sprite state. See RETURN_MS in props.ts for why the linger exists. */
  private lastActivity = new Map<string, { activity: Activity; seenAt: number }>();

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
    // AgentSprite.apply() walks the sprite back to the seat whenever the agent's server position
    // differs from where the sprite currently stands, which is true of every upsert that lands
    // while the sprite is away at a prop -- and upserts land constantly (a new tail line, a status
    // change). That walk makes this layer's record of where it aimed the sprite a lie, so drop it
    // and let the next frame decide again; the seat walk is cancelled a frame later rather than
    // dragging the agent home on every message.
    this.aimed.delete(a.id);
    this.refreshOverlay(s);
  }

  private remove(id: string) {
    const s = this.sprites.get(id);
    if (!s) return;
    this.sprites.delete(id);
    // Both maps are keyed by agent id and nothing else prunes them, so a session that comes and
    // goes would leak one entry in each per appearance over a long-running world.
    this.aimed.delete(id);
    this.lastActivity.delete(id);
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

  // samePath, not ===: a cubicle's projectId is the project's absolute path (it equals the Desk.id
  // it encloses), and the server matches a session's cwd to that path on the same terms: a
  // trailing separator ignored, and case folded where the filesystem folds it. isDeskOccupied
  // pairs the two this way for exactly the same reason.
  private cubicleFor(a: Agent): Cubicle | undefined {
    return this.store.state.cubicles.find((c) => samePath(a.cwd, c.projectId));
  }

  // A note can be deleted while an agent is still reading it, so this is allowed to find nothing:
  // destinationFor falls back to the seat rather than throwing.
  private noteAt(id: string): Position | undefined { return this.store.note(id)?.position; }

  /**
   * The activity to place this agent by, which is its own while it has one and its last one for a
   * short while after that.
   *
   * `seenAt` is the last frame the activity was still on the wire, not the frame its absence was
   * first noticed. Those differ: an upsert drops an activity between two frames, so measuring from
   * the notice would stretch every linger by however long that gap happened to be, and the wait
   * would depend on the frame rate rather than on RETURN_MS.
   */
  private effectiveActivity(a: Agent, now: number): Activity | undefined {
    if (a.activity) { this.lastActivity.set(a.id, { activity: a.activity, seenAt: now }); return a.activity; }
    const held = this.lastActivity.get(a.id);
    if (!held) return undefined;
    if (now - held.seenAt >= RETURN_MS) { this.lastActivity.delete(a.id); return undefined; }
    return held.activity;
  }

  /**
   * Walk every sprite towards where it belongs this frame, and drag its label along with it.
   *
   * Called once per frame from WorldScene.update with a wall clock `now`, because Activity.since
   * is a wall clock stamp from the server and the two have to be comparable. Nothing here is a
   * queued animation: the destination is recomputed from current state every frame, so a relayout
   * that moves a seat mid-walk, a deleted note, or the preference being switched off all just
   * change the answer on the next frame.
   */
  update(now: number, enabled: boolean): void {
    for (const s of this.sprites.values()) {
      const a = s.agent;
      const target = destinationFor(a.position, this.effectiveActivity(a, now), this.cubicleFor(a), (id) => this.noteAt(id), now, enabled);
      const last = this.aimed.get(a.id);
      if (!last || last.x !== target.x || last.y !== target.y) {
        this.aimed.set(a.id, target);
        s.walkTo(target.x, target.y);
      }
      // The overlay item carries a world point that Overlay re-projects every frame, and
      // refreshOverlay writes it from a.position, the SEAT. That was right while sprites never
      // moved; now a walking agent would leave its name and speech bubble behind on its chair.
      this.overlay.move(a.id, s.sprite.x, s.sprite.y);
    }
  }

  nearest(x: number, y: number, radius: number): AgentSprite | null {
    const candidates = [...this.sprites.values()].map((s) => ({ x: s.sprite.x, y: s.sprite.y, sprite: s }));
    return pickNearest(candidates, x, y, radius)?.sprite ?? null;
  }

  destroy() { this.off(); this.offEvents(); }
}
