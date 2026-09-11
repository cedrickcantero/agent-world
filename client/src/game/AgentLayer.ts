import Phaser from 'phaser';
import { TILE, isCaseInsensitiveFs, samePath, type Activity, type Agent, type Cubicle, type Position } from '@agent-world/shared';
import type { Store, StoreEvent } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';
import { AgentSprite, bubbleFor } from './AgentSprite.js';
import { claimStandSlot, destinationFor, RETURN_MS, SETTLE_MS } from './core/props.js';

const NAME_HEAD = 8;
const NAME_TAIL = 4;

// Probed once, at module load, and then passed to samePath explicitly. samePath's default argument
// re-runs isCaseInsensitiveFs() on every call, and that probe is not free in the browser: with no
// `process` to read it concatenates navigator.platform and navigator.userAgent into a fresh string
// and runs a regex over it. cubicleFor calls samePath once per cubicle per sprite per frame, so at
// 60fps a world of a few dozen cubicles and sprites was rebuilding that string thousands of times
// a second for an answer that is fixed for the life of the tab: it describes the filesystem the
// world is being viewed from, which cannot change while the page is open.
const CASE_INSENSITIVE_FS = isCaseInsensitiveFs();

/**
 * Whether two sightings of an activity are the same visit, meaning they send the sprite to the
 * same place. `kind` picks the prop, and for a `library` activity `noteId` picks which shelf
 * across the map, so two different notes are two different visits even though both are `library`
 * and each has to earn its own walk.
 */
function sameTarget(a: Activity, b: Activity): boolean {
  return a.kind === b.kind && a.noteId === b.noteId;
}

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

  /** Which agent holds which stand slot, one table per room, keyed by the cubicle's projectId (and
   *  by '' for every agent with no cubicle at all, whose only shared destination is a shelf).
   *
   *  Two agents in one room resolve to the same three prop points -- cubicleFor matches on cwd, so
   *  a second session in the same repository and every subagent of either of them all land in the
   *  same cubicle -- and standing them on the same pixel made all but the first unreachable. See
   *  the fan comment in props.ts for the whole of that. This table is what makes their points
   *  distinct: the same sticky shape Layout's own DeskSeats uses, an id keeping its slot until it
   *  leaves, so nobody is shuffled onto a different point when a neighbour comes or goes. */
  private standSlots = new Map<string, (string | null)[]>();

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
    // 'replay' fires on every requestReplay/setCursor/setPlaying/exitReplay and on the timeline
    // response landing (Store.apply's 'replay:timeline' case) -- every moment the answer
    // agentsForRender() gives can change -- so sync() is the one handler that has to run for it,
    // exactly as it already does for a live snapshot or map change.
    if (e.type === 'snapshot' || e.type === 'map' || e.type === 'replay') this.sync();
    // Live traffic keeps arriving on the socket the whole time replay is open -- Store.state.agents
    // is never touched by replay, only shadowed by agentsForRender() (see store.replay.test.ts's "a
    // live agent:upsert during replay still updates state.agents") -- so without this guard a real
    // agent:upsert landing mid-replay would splice a live sprite in next to the ghosts sync() just
    // built from the timeline, and the "none for the live agents" invariant would silently break the
    // moment another session did anything. sync() is what replay relies on to rebuild the roster
    // instead, driven by the 'replay' branch above.
    else if (e.type === 'agent:upsert' && !this.store.replay) this.upsert(e.agent);
    else if (e.type === 'agent:remove' && !this.store.replay) this.remove(e.id);
  }

  private sync() {
    // Ghosts while replay is open, live agents otherwise -- see Store.agentsForRender. This is the
    // single accessor every roster rebuild goes through, so the sprite set can never disagree with
    // what the rest of the world (the minimap, WorldScene's own clock) is showing.
    const agents = this.store.agentsForRender();
    const live = new Set(agents.map((a) => a.id));
    // Entering or leaving replay is not the same event as a session ending, and it must not be
    // animated like one. remove() walks a departing sprite off the edge and holds its label until
    // that tween lands, which is right for an agent that finished: you see it go. Here the whole
    // cast is being swapped for a different day's, so ten agents set off walking at once and ten
    // labels sat frozen at their old seats on top of the ghosts, seventeen labels for seven
    // figures. Nothing is leaving. The world you are looking at changed.
    const mode = this.store.replay !== null;
    const swapped = mode !== this.replayMode;
    this.replayMode = mode;
    for (const id of [...this.sprites.keys()]) if (!live.has(id)) this.remove(id, swapped);
    for (const a of agents) this.upsert(a);
  }

  /** Whether the last sync drew ghosts, so the next one can tell a world swap from an ordinary
   *  arrival or departure. */
  private replayMode = false;

  private upsert(a: Agent) {
    let s = this.sprites.get(a.id);
    if (!s) { s = new AgentSprite(this.scene, this.group, a, this.edgeFor(a)); this.sprites.set(a.id, s); }
    else {
      // AgentSprite.apply() walks the sprite back to the seat whenever the agent's server position
      // differs from where the sprite currently stands, which is true of every upsert that lands
      // while the sprite is away at a prop. Upserts are not frequent -- agentTracker polls at 1 Hz
      // and computes its dedupe key with the tail explicitly excluded, so at most about one a
      // second and only on a real state change, never merely on a new tail line -- but one is
      // enough, and dropping the aim so that the NEXT frame notices was not enough of an answer:
      // apply() does not merely start a doomed tween, it recomputes the facing from the reversed
      // delta and calls anims.play with it, so a frame really was drawn with the sprite turned
      // around. At about one upsert a second during a 2.5 second library walk that is two or three
      // visible direction flips per trip.
      //
      // So steer it straight back in this same tick, before anything is drawn: read where this
      // layer had aimed it BEFORE apply() (s.agent is the previous agent until apply replaces it),
      // and if that was somewhere other than the seat it has just been dragged towards, walk it
      // back there immediately. anims.play is called with ignoreIfPlaying, and the direction is
      // the one it was already walking in, so the animation is simply never seen to change.
      const aim = this.aimed.get(a.id);
      // Deliberately compared against the OLD seat: when the aim WAS the seat and a relayout has
      // just moved it, apply() has already walked the sprite to the new one and re-aiming at the
      // old point would be the flicker rather than the fix. update() picks that case up next frame
      // from the fresh position, which is exactly what it is there for.
      const away = !!aim && (aim.x !== s.agent.position.x || aim.y !== s.agent.position.y);
      s.apply(a);
      if (away && aim) s.walkTo(aim.x, aim.y);
    }
    // Whatever just happened to the sprite, this layer's record of where it sent it is no longer
    // something it can rely on, so drop it and let the next frame decide again from current state.
    this.aimed.delete(a.id);
    this.refreshOverlay(s);
  }

  private remove(id: string, immediate = false) {
    const s = this.sprites.get(id);
    if (!s) return;
    this.sprites.delete(id);
    // Both maps are keyed by agent id and nothing else prunes them, so a session that comes and
    // goes would leak one entry in each per appearance over a long-running world.
    this.aimed.delete(id);
    this.lastActivity.delete(id);
    this.releaseStandSlot(id);
    // Keep the overlay item (name/bubble) visible until the walk-out tween actually finishes
    // and the sprite is destroyed, so a departing agent doesn't lose its label mid-walk. Guard
    // the eventual removal with shouldRemoveOverlay so a stale callback (the id reappeared while
    // this sprite was still walking out) does not delete the newer sprite's overlay item.
    // A world swap takes both away now, with no walk and no tween to wait on. See sync().
    if (immediate) {
      s.destroy();
      this.overlay.remove(id);
      return;
    }
    s.leave(this.edgeFor(s.agent), () => {
      if (shouldRemoveOverlay(s, this.sprites.get(id))) this.overlay.remove(id);
    });
  }

  private refreshOverlay(s: AgentSprite) {
    const a = s.agent;
    const dim = this.dimProject !== null && a.project !== this.dimProject;
    // Never on a ghost. An unread event belongs to a LIVE session and a ghost's id IS a live
    // session id, because a replay window is a past day and a session from that day can still be
    // running now. So the badge would be answering a question about today while pointing at
    // yesterday, and it would be inviting a click on the one thing nearest() deliberately refuses.
    const needsYou = !this.store.replay && this.store.events.unreadFor(a.id);
    s.setDimmed(dim);
    this.overlay.set(a.id, { x: a.position.x, y: a.position.y, name: truncateName(a.name), bubble: bubbleFor(a), bubbleClass: a.status, cls: `${a.kind === 'subagent' ? 'sub' : ''} ${dim ? 'dim' : ''} ${needsYou ? 'needs-you' : ''}` });
  }

  private refreshAllOverlays() { for (const s of this.sprites.values()) this.refreshOverlay(s); }

  setProjectFilter(project: string | null) { this.dimProject = project; this.refreshAllOverlays(); }

  // samePath, not ===: a cubicle's projectId is the project's absolute path (it equals the Desk.id
  // it encloses), and the server matches a session's cwd to that path on the same terms: a
  // trailing separator ignored, and case folded where the filesystem folds it. isDeskOccupied
  // pairs the two this way for exactly the same reason. The case-folding flag is passed rather
  // than defaulted so the probe behind it does not run once per cubicle per sprite per frame; see
  // CASE_INSENSITIVE_FS. The folding itself is unchanged.
  private cubicleFor(a: Agent): Cubicle | undefined {
    return this.store.state.cubicles.find((c) => samePath(a.cwd, c.projectId, CASE_INSENSITIVE_FS));
  }

  // A note can be deleted while an agent is still reading it, so this is allowed to find nothing:
  // destinationFor falls back to the seat rather than throwing.
  private noteAt(id: string): Position | undefined { return this.store.note(id)?.position; }

  /**
   * The stand slot this agent holds among everyone sharing its room, claimed on first sight and
   * kept until it leaves. See standSlots above, and the fan comment in props.ts.
   *
   * Called every frame for every sprite, which is why the found case is a bare indexOf over an
   * array of at most a handful of entries and nothing else: the claim itself only ever runs once
   * per agent.
   */
  private standSlotFor(a: Agent, cubicle: Cubicle | undefined): number {
    const key = cubicle?.projectId ?? '';
    const held = this.standSlots.get(key)?.indexOf(a.id) ?? -1;
    if (held >= 0) return held;
    // A fresh claim, so let go of anything this id still holds elsewhere: a session whose cwd
    // moves into (or out of) a configured project changes rooms, and a slot nobody can reuse would
    // otherwise sit reserved in the room it left for as long as the page is open. Done BEFORE the
    // table for this room is created, because releasing also prunes rooms that have gone empty and
    // a brand new empty table is trivially one of those.
    this.releaseStandSlot(a.id);
    let slots = this.standSlots.get(key);
    if (!slots) { slots = []; this.standSlots.set(key, slots); }
    return claimStandSlot(slots, a.id);
  }

  /** Gives up whatever slot this id holds, in whichever room holds it, and forgets a room once it
   *  is empty -- both of these maps are keyed by things that come and go, and nothing else prunes
   *  them. */
  private releaseStandSlot(id: string) {
    for (const [key, slots] of this.standSlots) {
      const i = slots.indexOf(id);
      if (i >= 0) slots[i] = null;
      if (slots.every((s) => s === null)) this.standSlots.delete(key);
    }
  }

  /**
   * The activity to place this agent by, which is its own while it has one and its last one for a
   * short while after that.
   *
   * `seenAt` is the last frame the activity was still on the wire, not the frame its absence was
   * first noticed. Those differ: an upsert drops an activity between two frames, so measuring from
   * the notice would stretch every linger by however long that gap happened to be, and the wait
   * would depend on the frame rate rather than on RETURN_MS.
   *
   * WHY AN INCOMING ACTIVITY DOES NOT SIMPLY REPLACE THE HELD ONE. This function is the only place
   * where both halves of the placement rule are visible, so it is where they have to be composed.
   * The server clears an agent's activity the instant the newest transcript record is not a tool
   * use and stamps a fresh `since` when the next one starts, which is all it can honestly report
   * from a transcript: it cannot see that the tool starting now is the one that stopped a moment
   * ago. So one uninterrupted stretch of a tool reaches this client as several activities carrying
   * several `since` stamps. Replacing the held entry with each of them would hand destinationFor a
   * `since` of "just now" every time, its settle window would be unexpired, and it would answer
   * SEAT -- for an agent that is standing at the prop, has not stopped using it, and would walk
   * home for two seconds and then walk straight back. That is exactly the behaviour RETURN_MS
   * exists to prevent, and the linger below already holds the sprite in place across the gap; it
   * is only the arrival of the resumed activity that undoes it.
   */
  private effectiveActivity(a: Agent, now: number): Activity | undefined {
    // Replay does not use this cache at all, and must not. Everything below reconstructs the
    // linger and the resumption rule from what earlier FRAMES happened to show, which is the right
    // answer for a live socket delivering one report at a time. In replay the whole day is already
    // in hand, so worldAt derives both rules from the timeline itself and hands back the finished
    // activity. Running them again here would stack a second linger on top of the derived one, and
    // then dragging the scrubber to an instant would disagree with playing up to it, which is the
    // one property replay rendering has to hold.
    if (this.store.replay) return a.activity;

    const held = this.lastActivity.get(a.id);
    // The held entry counts only while its linger is unexpired. Computed once here because both
    // branches below need it: an absent activity is held over by it, and an incoming one is judged
    // against it. An expired entry is dropped whichever branch runs, so nothing keeps a stale
    // activity alive on a sprite that has since gone quiet.
    const linger = held && now - held.seenAt < RETURN_MS ? held : undefined;
    if (held && !linger) this.lastActivity.delete(a.id);

    if (!a.activity) return linger?.activity;

    if (linger && sameTarget(linger.activity, a.activity)) {
      // The same activity, resumed inside the linger: one visit that the wire happened to report
      // in pieces. It carries the HELD `since`, the stamp of the first sighting of this stretch,
      // not the server's new one. That is the right stamp because `since` is only ever read as
      // "how long has this held", and this target has held, without the agent leaving it, since
      // that first stamp -- the gap in the middle is an artefact of what the transcript shows, not
      // a moment the agent spent doing something else. Using it means the settle window is served
      // once per visit rather than once per report, so a resumption is free and the agent simply
      // stays where it already is. `seenAt` is still `now`: the linger measures the wire, and the
      // activity is on the wire again this frame.
      const resumed = { ...a.activity, since: linger.activity.since };
      this.lastActivity.set(a.id, { activity: resumed, seenAt: now });
      return resumed;
    }

    if (linger && now - a.activity.since < SETTLE_MS) {
      // A different target arrived while the linger still holds, and it has not settled yet. Its
      // settle window has to be waited out somewhere, and the seat is the one wrong place: the
      // agent is not in it, so serving the window from there is a walk home followed by a walk
      // back out, the same flicker the settle rule was written to stop. Wait it out at the prop
      // the agent is already standing at, and let the newcomer take over below the moment it has
      // held long enough to be worth the walk. The held entry is deliberately left untouched --
      // its `seenAt` is when its own activity was last on the wire, so its linger keeps expiring
      // on schedule and a newcomer that never settles does not pin the agent to the old prop.
      return linger.activity;
    }

    // A genuinely new visit: nothing to carry over, so it earns its walk from its own stamp.
    this.lastActivity.set(a.id, { activity: a.activity, seenAt: now });
    return a.activity;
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
      const cubicle = this.cubicleFor(a);
      const target = destinationFor(a.position, this.effectiveActivity(a, now), cubicle, this.standSlotFor(a, cubicle), (id) => this.noteAt(id), now, enabled);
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

  /**
   * Where this agent's sprite is currently headed, or undefined when nothing has aimed it yet.
   *
   * Exists for travel (WorldScene.travelTo). `Agent.position` is the seat and only the seat, and a
   * working agent is up to about 130px away from it at one of its props while INTERACT_RADIUS is
   * 48, so routing a traveller to the seat walked them to an empty chair with no sprite in range
   * to press E on. The live `sprite.x/y` is the wrong answer too -- it is a point mid-tween, so a
   * sprite crossing the floor to the library would send the traveller to wherever it happened to
   * be on the frame they set off. This is neither: it is where the sprite will be standing.
   *
   * Undefined for the one frame after an upsert, which clears the aim so update() can decide
   * again; travel falls back to the seat there, which is what it did for every agent before.
   */
  destinationOf(id: string): Position | undefined { return this.aimed.get(id); }

  /**
   * The nearest sprite in range, or null while replay is open no matter how close the coordinates
   * are. This is deliberate, not a shortcut: a ghost's `status`, `currentTool`, `tail` and `tasks`
   * are not in the timeline (worldAt only ever reconstructs `activity`), so a panel opened on one
   * would render mostly blank fields and look broken rather than plainly, honestly empty. Refusing
   * to find anything here is what keeps replay strictly a thing you watch -- no highlight, E does
   * nothing, and WorldScene.travelTo has nowhere to send the avatar.
   */
  nearest(x: number, y: number, radius: number): AgentSprite | null {
    if (this.store.replay) return null;
    const candidates = [...this.sprites.values()].map((s) => ({ x: s.sprite.x, y: s.sprite.y, sprite: s }));
    return pickNearest(candidates, x, y, radius)?.sprite ?? null;
  }

  destroy() { this.off(); this.offEvents(); }
}
