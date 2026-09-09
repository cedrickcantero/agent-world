// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { TILE, type Agent, type WorldEvent } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { AgentLayer, pickNearest, truncateName, shouldRemoveOverlay } from './AgentLayer.js';
import { propPoint, RETURN_MS, SETTLE_MS } from './core/props.js';
import { INTERACT_RADIUS } from './config.js';

describe('pickNearest', () => {
  it('returns the closest item inside the radius', () => {
    const items = [{ x: 10, y: 0 }, { x: 3, y: 0 }];
    expect(pickNearest(items, 0, 0, 20)).toBe(items[1]);
  });

  it('returns null when everything is outside the radius', () => {
    const items = [{ x: 100, y: 0 }, { x: -100, y: 0 }];
    expect(pickNearest(items, 0, 0, 10)).toBeNull();
  });

  it('picks the closer of two candidates', () => {
    const near = { x: 5, y: 0 };
    const far = { x: 9, y: 0 };
    expect(pickNearest([far, near], 0, 0, 20)).toBe(near);
  });
});

describe('truncateName', () => {
  it('returns a short name unchanged', () => {
    expect(truncateName('short')).toBe('short');
  });

  it('keeps names sharing a long prefix distinguishable by truncating in the middle', () => {
    const a = truncateName('warehouse-tools-26');
    const b = truncateName('warehouse-tools-27');
    expect(a).toBe('warehous…s-26');
    expect(b).toBe('warehous…s-27');
    expect(a).not.toBe(b);
  });
});

describe('shouldRemoveOverlay', () => {
  it('removes when nothing currently owns the id', () => {
    const departing = { id: 'a' };
    expect(shouldRemoveOverlay(departing, undefined)).toBe(true);
  });

  it('removes when the current owner is still the departing sprite', () => {
    const departing = { id: 'a' };
    expect(shouldRemoveOverlay(departing, departing)).toBe(true);
  });

  it('does not remove when a different sprite now owns the id', () => {
    const departing = { id: 'a' };
    const replacement = { id: 'a' };
    expect(shouldRemoveOverlay(departing, replacement)).toBe(false);
  });
});

// A scene stub with just the surface AgentSprite's constructor touches: a static physics group
// whose create() hands back a fake sprite, and an anims registry, so AgentSprite can be built
// without a real Phaser scene. Same pattern as DeskLayer.test.ts's fakeScene(), widened to cover
// what AgentSprite additionally needs (physics group, anims, tweens). The agent's position is set
// to exactly match edgeFor()'s spawn point below, so walkTo()'s initial call finds a distance under
// 1 and takes its synchronous branch rather than starting a tween scene.tweens.add would have to
// fake the completion of.
function fakeScene() {
  const sprites: any[] = [];
  const tweenTargets: { x: number; y: number }[] = [];
  const animKeys = new Set<string>();
  const scene: any = {
    anims: {
      exists: (key: string) => animKeys.has(key),
      create: (cfg: { key: string }) => { animKeys.add(cfg.key); },
    },
    physics: {
      add: {
        staticGroup: () => ({
          create: (x: number, y: number) => {
            const sprite: any = {
              x, y,
              setDepth() { return sprite; },
              setScale() { return sprite; },
              refreshBody() { return sprite; },
              setAlpha() { return sprite; },
              setPosition(nx: number, ny: number) { sprite.x = nx; sprite.y = ny; return sprite; },
              setFrame() { return sprite; },
              setTint() { return sprite; },
              clearTint() { return sprite; },
              anims: { play() {}, stop() {} },
              body: { enable: true },
              destroy() {},
            };
            sprites.push(sprite);
            return sprite;
          },
        }),
      },
    },
    tweens: {
      add: (cfg: any) => {
        // Recorded so a test can see where a walk was aimed, and applied immediately so the
        // sprite's own x/y is the destination on the next line. Real Phaser interpolates over
        // time; nothing in AgentLayer depends on the journey, only on where it was sent.
        tweenTargets.push({ x: cfg.x, y: cfg.y });
        cfg.targets.x = cfg.x; cfg.targets.y = cfg.y;
        cfg.onComplete?.();
        return { stop() {} };
      },
    },
  };
  scene.madeSprites = sprites;
  scene.tweenTargets = tweenTargets;
  return scene;
}

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

function newOverlay() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  return { root, overlay: new Overlay(root) };
}

// Positioned at edgeFor()'s spawn point (TILE * 1.5, y) so AgentSprite's initial walkTo takes its
// synchronous under-1-pixel branch instead of needing a real tween.
const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', kind: 'session', name: 'a1', project: 'p', cwd: '/w/p1', startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0,
  position: { x: TILE * 1.5, y: 100 }, ...over,
});

const worldEvent = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'a1', project: 'p', owned: true, at: 0, ...over,
});

describe('AgentLayer needs-you marker', () => {
  // The marker has to clear on a read, not only appear on a new event: EventStore.markRead fires
  // its own listeners (EventStore.on), separate from Store's own event bus (Store.on only sees a
  // brand new 'event' StoreEvent when Store.apply({type:'event'}) runs, never a markRead). So
  // AgentLayer must react to EventStore directly, re-deriving every sprite's class, or a read event
  // would leave a stale marker on screen until something else happened to resync the layer.
  it('adds the needs-you class for an agent with an unread event, and drops it once the event is read', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [agent({ id: 'a1' })] };
    const { root, overlay } = newOverlay();
    new AgentLayer(fakeScene(), store, overlay);

    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(false);

    store.events.add(worldEvent({ id: 'e1', agentId: 'a1' }));
    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(true);

    store.events.markRead('e1');
    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(false);
  });
});

// Overlay.layout projects a world point through the camera; with the camera at the origin and
// zoom 1 the element's transform carries the sprite's own world coordinates, which is what makes
// "the label followed the sprite" observable from a test.
const originCam = (): any => ({ worldView: { x: 0, y: 0 }, zoom: 1, width: 800, height: 600 });

describe('AgentLayer motion', () => {
  const cub = { projectId: '/w/p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19 };
  const busy = (since: number) => agent({ activity: { kind: 'terminal', since } });

  function motionHarness(a: Agent) {
    const store = new Store();
    store.state = { ...store.state, agents: [a], cubicles: [cub] };
    const { root, overlay } = newOverlay();
    const scene = fakeScene();
    const layer = new AgentLayer(scene, store, overlay);
    return { store, root, overlay, scene, layer };
  }

  // Records every point update() aims a sprite at. The tween list alone cannot see a re-aim: the
  // fake tween lands the sprite on its destination instantly, so a second walkTo to the point the
  // sprite already stands on takes walkTo's own under-1-pixel shortcut and starts no tween at all.
  // Real Phaser interpolates over hundreds of milliseconds, so there the sprite would still be in
  // transit and every re-aim would stop the walk in flight and start it over from wherever it had
  // got to, which is the bug this guards.
  function aimSpy(layer: AgentLayer, id: string) {
    const s = layer.sprites.get(id)!;
    const aims: { x: number; y: number }[] = [];
    const real = s.walkTo.bind(s);
    s.walkTo = (x: number, y: number, onDone?: () => void) => { aims.push({ x, y }); real(x, y, onDone); };
    return aims;
  }

  it('walks a settled agent to its prop, and does not re-aim on later frames', () => {
    const { scene, layer } = motionHarness(busy(0));
    const aims = aimSpy(layer, 'a1');
    const before = scene.tweenTargets.length;

    layer.update(SETTLE_MS - 1, true);
    expect(scene.tweenTargets.length).toBe(before);

    layer.update(SETTLE_MS, true);
    expect(scene.tweenTargets.at(-1)).toEqual(propPoint(cub, 'terminal'));

    // update() runs every frame. Re-aiming at the point it is already heading to would stop and
    // restart the tween on each one, and the sprite would never arrive at all.
    const after = aims.length;
    layer.update(SETTLE_MS + 16, true);
    layer.update(SETTLE_MS + 32, true);
    expect(aims.length).toBe(after);
    expect(scene.tweenTargets.length).toBe(before + 1);
  });

  it('lingers at the prop, then walks back when the activity stops', () => {
    const { store, scene, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, true);
    const seat = agent().position;

    store.apply({ type: 'agent:upsert', agent: agent() });
    layer.update(SETTLE_MS + RETURN_MS - 1, true);
    expect(scene.tweenTargets.at(-1)).toEqual(propPoint(cub, 'terminal'));

    layer.update(SETTLE_MS + RETURN_MS, true);
    expect(scene.tweenTargets.at(-1)).toEqual(seat);
  });

  it('keeps the name and bubble over the sprite rather than over the empty chair', () => {
    const { root, overlay, scene, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, true);
    const sprite = scene.madeSprites[0];
    overlay.layout(originCam());
    const el = root.querySelector('.ov') as HTMLElement;
    expect(sprite.x).toBe(propPoint(cub, 'terminal').x);
    expect(sprite.y).toBe(propPoint(cub, 'terminal').y);
    // The seat is (48, 100), so this transform is one a sprite left behind on its chair could
    // never produce.
    expect(el.style.transform).toBe(`translate(${sprite.x}px, ${sprite.y}px)`);
  });

  it('holds an agent at its seat when motion is disabled', () => {
    const { scene, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, false);
    expect(scene.tweenTargets).toEqual([]);
  });

  it('leaves an agent with no cubicle at its seat rather than throwing', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [busy(0)], cubicles: [] };
    const { overlay } = newOverlay();
    const scene = fakeScene();
    const layer = new AgentLayer(scene, store, overlay);
    expect(() => layer.update(SETTLE_MS, true)).not.toThrow();
    expect(scene.tweenTargets).toEqual([]);
  });

  it('drops its per-sprite motion state when an agent leaves, so nothing accumulates', () => {
    const { store, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, true);
    store.apply({ type: 'agent:remove', id: 'a1' });
    // Reaching into the private maps is the only way to see a leak that is otherwise invisible
    // until a long-lived world has churned through thousands of sessions.
    expect((layer as any).aimed.size).toBe(0);
    expect((layer as any).lastActivity.size).toBe(0);
    // The stand-slot table is keyed by room and holds ids, so it leaks on both axes without
    // pruning: one reserved slot per departed session, and one table per cubicle that ever held
    // one.
    expect((layer as any).standSlots.size).toBe(0);
  });

  // FINDING: two agents in one project stacked on the same prop pixel and one became unreachable.
  // cubicleFor matches on cwd, so a second session in the same repository -- and every subagent,
  // which inherits its parent's cwd -- resolves to the same cubicle and the same three prop points.
  // pickNearest breaks an exact tie in favour of the first sprite in map order, so the second could
  // never be highlighted, opened with E, read or messaged while both were there, and their overlay
  // labels sat on top of each other. See the fan comment in props.ts.
  function crowdHarness(ids: string[], since = 0) {
    const store = new Store();
    const agents = ids.map((id) => agent({ id, name: id, activity: { kind: 'terminal', since } }));
    store.state = { ...store.state, agents, cubicles: [cub] };
    const { root, overlay } = newOverlay();
    const scene = fakeScene();
    return { store, root, overlay, scene, layer: new AgentLayer(scene, store, overlay) };
  }

  it('stands two agents at the same prop on two different points', () => {
    const { layer } = crowdHarness(['a1', 'a2']);
    layer.update(SETTLE_MS, true);
    const first = layer.sprites.get('a1')!.sprite;
    const second = layer.sprites.get('a2')!.sprite;
    expect(at(second)).not.toEqual(at(first));
    // Both are still AT the terminal, not scattered: near enough that the prop is what explains
    // where each of them is standing.
    for (const s of [first, second]) {
      expect(Math.hypot(s.x - propPoint(cub, 'terminal').x, s.y - propPoint(cub, 'terminal').y)).toBeLessThan(TILE);
    }
  });

  it('lets the interaction radius pick either of two agents at one prop, which is the whole point', () => {
    const { layer } = crowdHarness(['a1', 'a2']);
    layer.update(SETTLE_MS, true);
    const first = layer.sprites.get('a1')!.sprite;
    const second = layer.sprites.get('a2')!.sprite;
    // Standing on top of each of them in turn. With both on one pixel, pickNearest returned the
    // first sprite in map order for BOTH of these, and the second agent was unreachable.
    expect(layer.nearest(first.x, first.y, INTERACT_RADIUS)?.id).toBe('a1');
    expect(layer.nearest(second.x, second.y, INTERACT_RADIUS)?.id).toBe('a2');
  });

  it('does not move an agent that is already standing when a neighbour arrives or leaves', () => {
    const { store, layer } = crowdHarness(['a1', 'a2', 'a3']);
    layer.update(SETTLE_MS, true);
    const first = layer.sprites.get('a1')!.sprite;
    const third = layer.sprites.get('a3')!.sprite;
    const before = { first: at(first), third: at(third) };

    // The middle one leaves, and a fourth arrives to take the freed slot. An index into a sorted
    // list, or anything else recomputed from who happens to be present, would shuffle the two
    // still standing there; a sticky slot does not.
    store.apply({ type: 'agent:remove', id: 'a2' });
    store.apply({ type: 'agent:upsert', agent: agent({ id: 'a4', name: 'a4', activity: { kind: 'terminal', since: 0 } }) });
    layer.update(SETTLE_MS + 16, true);

    expect(at(first)).toEqual(before.first);
    expect(at(third)).toEqual(before.third);
    expect(at(layer.sprites.get('a4')!.sprite)).not.toEqual(before.first);
    expect(at(layer.sprites.get('a4')!.sprite)).not.toEqual(before.third);
  });

  // FINDING: an upsert landing while a sprite is away flipped its facing for a frame.
  // AgentSprite.apply walks the sprite back to its seat whenever the server position differs from
  // where it stands, and walkTo recomputes the direction from the reversed delta and plays the
  // matching walk animation. Dropping the aim so the NEXT frame put it right still left that one
  // frame drawn, and upserts land about once a second, so a 2.5 second library walk showed two or
  // three visible direction flips.
  it('re-aims at the prop inside the upsert itself, before any frame is drawn from the seat walk', () => {
    const { store, layer } = motionHarness(busy(0));
    layer.update(SETTLE_MS, true);
    const prop = propPoint(cub, 'terminal');
    const seat = agent().position;
    const aims = aimSpy(layer, 'a1');

    store.apply({ type: 'agent:upsert', agent: agent({ activity: { kind: 'terminal', since: 0 } }) });

    // apply()'s own walk home is still made -- this does not change AgentSprite -- but it is
    // overridden in the same tick, so the last thing the sprite was told during the upsert is the
    // prop it was already walking to, and the animation never has a frame to play the turn on.
    expect(aims).toEqual([seat, prop]);
  });

  // The mirror case, and the reason the correction is compared against the OLD seat rather than
  // simply reapplied: when the aim WAS the seat and a relayout moves it, apply() has already
  // walked the sprite to the new seat and re-aiming at the old point would BE the flicker.
  it('leaves a seated agent alone when a relayout moves its seat', () => {
    const { store, layer } = motionHarness(agent());
    layer.update(SETTLE_MS, true);
    const aims = aimSpy(layer, 'a1');
    const moved = { x: TILE * 9, y: 300 };

    store.apply({ type: 'agent:upsert', agent: agent({ position: moved }) });
    expect(aims).toEqual([moved]);
  });

  // The freeze toggle (Task 7) is tested end to end for its button and its preference elsewhere;
  // what is missing here is the TRANSITION -- what happens to an agent that is already standing
  // at a prop the moment the toggle flips off, and what happens to it the moment the toggle flips
  // back on. Both are the entire reason the control exists, and both cut straight through the
  // seam between SETTLE_MS and RETURN_MS that the three tests above this comment are already
  // guarding: `enabled` is read only by destinationFor's own early return, never by
  // effectiveActivity, so the linger and settle bookkeeping keeps running frame after frame
  // whether or not motion is switched on. These tests pin that down instead of leaving it to be
  // re-derived from the source every time someone asks what freezing actually does.
  it('sends a settled agent straight to its seat the instant motion is disabled, not held in place where it stands', () => {
    const { scene, layer } = motionHarness(busy(0));
    const sprite = scene.madeSprites[0];
    const prop = propPoint(cub, 'terminal');
    const seat = agent().position;

    layer.update(SETTLE_MS, true);
    expect(at(sprite)).toEqual(prop);

    // destinationFor's very first line is `if (!enabled || !activity) return seat;` -- it is
    // checked before the settle window, before the cubicle lookup, before anything else, and it
    // does not consult where the sprite currently stands. "Freeze" is the button's label, but
    // the code does not pause the sprite mid-scene the way that name suggests: it sends every
    // agent straight home, on the very next frame, regardless of how settled it was a moment
    // before.
    layer.update(SETTLE_MS + 1, false);
    expect(at(sprite)).toEqual(seat);
  });

  it('returns straight to the prop when motion is re-enabled, with no fresh settle wait, because the settle stamp is not reset by the toggle', () => {
    const { scene, layer } = motionHarness(busy(0));
    const sprite = scene.madeSprites[0];
    const prop = propPoint(cub, 'terminal');
    const seat = agent().position;

    layer.update(SETTLE_MS, true);
    expect(at(sprite)).toEqual(prop);

    layer.update(SETTLE_MS + 1, false);
    expect(at(sprite)).toEqual(seat);

    // Motion comes back on one frame later, with the SAME activity still on the wire (the agent
    // fixture below was never re-applied, so its `since: 0` is untouched). A reader would
    // reasonably expect "unfreezing" to behave like a first sighting: two seconds at the seat
    // before the walk earns itself again. It does not, and the reason is that the settle check
    // in destinationFor is `now - activity.since < SETTLE_MS`, and `since` is not a function of
    // the toggle at all -- effectiveActivity() keeps re-deriving it every frame, disabled frames
    // included, always carrying forward the ORIGINAL stamp from the very first sighting (see its
    // "resumed" branch). By the time motion is switched back on, that original stamp is already
    // far outside the settle window, so the walk is served immediately with nothing left to wait
    // out.
    layer.update(SETTLE_MS + 2, true);
    expect(at(sprite)).toEqual(prop);
  });

  it('does not corrupt the linger: an agent frozen mid-linger and then unfrozen ends up exactly where an agent that was never frozen does', () => {
    const prop = propPoint(cub, 'terminal');
    const seat = agent().position;

    // Two identical worlds driven by the identical sequence of activity changes, differing only
    // in whether motion is switched off for a stretch in the middle. If disabling motion were to
    // corrupt the linger's own bookkeeping -- the held entry's `seenAt`, or the `since` a
    // resumption carries forward -- the two would diverge once motion comes back on. If it does
    // not, an agent frozen mid-linger and then unfrozen is indistinguishable, once unfrozen, from
    // one that sat there enabled the entire time.
    const control = motionHarness(busy(0));
    const frozen = motionHarness(busy(0));
    const controlSprite = control.scene.madeSprites[0];
    const frozenSprite = frozen.scene.madeSprites[0];

    control.layer.update(SETTLE_MS, true);
    frozen.layer.update(SETTLE_MS, true);
    expect(at(controlSprite)).toEqual(prop);
    expect(at(frozenSprite)).toEqual(prop);

    // The activity stops on both -- the gap the linger exists to cover.
    control.store.apply({ type: 'agent:upsert', agent: agent() });
    frozen.store.apply({ type: 'agent:upsert', agent: agent() });

    // The control stays enabled and simply lingers at the prop through this frame. The frozen
    // twin gets the identical frame with motion off: forced to its seat, same as the standalone
    // disabled test above. The two are EXPECTED to diverge here -- that divergence is what
    // "frozen" means -- the question this test is actually asking is only settled once motion
    // comes back on.
    control.layer.update(3000, true);
    frozen.layer.update(3000, false);
    expect(at(controlSprite)).toEqual(prop);
    expect(at(frozenSprite)).toEqual(seat);

    // The same tool resumes on both. Late enough that the server, which cannot tell this is a
    // resumption rather than a new visit (see effectiveActivity's own comment on this), stamps a
    // brand new `since`. The frozen twin is STILL disabled on this frame -- and this is the crux
    // of the test, because effectiveActivity() runs unconditionally every frame no matter what
    // `enabled` is; only destinationFor's early return is gated on it. So the resumption has to
    // be folded into the frozen twin's held state on this very frame, even though its visible
    // answer this frame is still "seat".
    const resumedAt = 5000;
    control.store.apply({ type: 'agent:upsert', agent: agent({ activity: { kind: 'terminal', since: resumedAt } }) });
    frozen.store.apply({ type: 'agent:upsert', agent: agent({ activity: { kind: 'terminal', since: resumedAt } }) });
    control.layer.update(resumedAt, true);
    frozen.layer.update(resumedAt, false);
    expect(at(controlSprite)).toEqual(prop);
    expect(at(frozenSprite)).toEqual(seat);

    // Motion comes back on for the frozen twin, well after the ORIGINAL held seenAt's RETURN_MS
    // boundary (SETTLE_MS + RETURN_MS = 6000) but still inside the RESUMED activity's own settle
    // window if it had NOT carried its stamp forward (resumedAt + SETTLE_MS = 7000). Those two
    // boundaries are picked apart on purpose: if the frozen frame above had failed to fold the
    // resumption into the held entry -- for instance because some future change skipped
    // effectiveActivity() entirely while disabled -- the held entry's `seenAt` would still be
    // sitting at SETTLE_MS from the original visit, this frame would find it expired, the agent
    // would be judged as a brand-new visit starting from the RESUMED `since`, and it would land
    // on the seat, still waiting out a settle window it should not owe. Because the real code
    // keeps folding every frame's activity into the held entry regardless of `enabled`, none of
    // that happens: the frozen twin walks straight to the prop, matching the control exactly.
    frozen.layer.update(6500, true);
    control.layer.update(6500, true);
    expect(at(frozenSprite)).toEqual(prop);
    expect(at(frozenSprite)).toEqual(at(controlSprite));
  });

  // The three tests below are about the seam between the two rules, not about either one alone.
  // SETTLE_MS keeps an agent in its chair until an activity has held long enough to be worth
  // crossing the room for; RETURN_MS keeps it at the prop for a moment after the activity stops.
  // The server clears an agent's activity the instant the newest transcript record is not a tool
  // use, and stamps a fresh `since` when the next one starts, because that is all it can see from
  // the transcript. So a single stretch of one tool arrives at the client as several activities
  // with several `since` stamps, and the settle rule must not be served again for each of them
  // from a chair the agent is not sitting in.
  //
  // `sprite.x/y` is the assertion rather than the tween list because it says where the agent
  // actually IS at the end of a frame, which is the thing a person looking at the office sees.
  // (The fake tween lands the sprite on its destination immediately; see fakeScene.)
  const at = (s: { x: number; y: number }) => ({ x: s.x, y: s.y });

  it('stays at the prop when the same activity stops and starts again inside the linger', () => {
    const { store, scene, layer } = motionHarness(busy(0));
    const sprite = scene.madeSprites[0];
    const aims = aimSpy(layer, 'a1');
    const prop = propPoint(cub, 'terminal');
    const seat = agent().position;

    layer.update(SETTLE_MS, true);
    expect(at(sprite)).toEqual(prop);

    // The gap between two calls of the same tool: a text reply lands, the tracker sees a record
    // that is not a tool use, and the activity vanishes from the wire. The linger covers it.
    store.apply({ type: 'agent:upsert', agent: agent() });
    layer.update(3000, true);
    expect(at(sprite)).toEqual(prop);

    // The same tool resumes, late enough in the linger that the linger alone cannot cover the rest
    // of this test. The server has no way to know it is a resumption, so it stamps a brand new
    // `since`. Measured against that stamp the settle window has not passed, and an agent placed
    // by it would be sent home to a chair it is not sitting in -- for two seconds, then straight
    // back to the prop it never really left. Counting the aims made during this one frame is what
    // pins that down: the walk this frame must be to the prop, not to the seat.
    const resumedAt = 5000;
    store.apply({ type: 'agent:upsert', agent: agent({ activity: { kind: 'terminal', since: resumedAt } }) });
    const start = aims.length;
    layer.update(resumedAt, true);
    expect(aims.slice(start)).toEqual([prop]);
    expect(at(sprite)).toEqual(prop);
    expect(at(sprite)).not.toEqual(seat);

    // These two frames are the point of the test. The first is past RETURN_MS from the last frame
    // the ORIGINAL sighting was on the wire, so nothing is holding the sprite in place any more --
    // only the resumed activity's own `since` decides, and it has to be the carried one. The
    // second is the last frame before the server's fresh stamp would have settled, which is the
    // whole window the agent would otherwise have spent sitting in a chair it never left.
    layer.update(SETTLE_MS + RETURN_MS, true);
    expect(at(sprite)).toEqual(prop);
    layer.update(resumedAt + SETTLE_MS - 1, true);
    expect(at(sprite)).toEqual(prop);
  });

  it('serves the settle window again when the same activity returns after the linger has expired', () => {
    const { store, scene, layer } = motionHarness(busy(0));
    const sprite = scene.madeSprites[0];
    const prop = propPoint(cub, 'terminal');
    const seat = agent().position;

    layer.update(SETTLE_MS, true);
    expect(at(sprite)).toEqual(prop);

    // Long enough with no activity that the agent has given up and gone home.
    store.apply({ type: 'agent:upsert', agent: agent() });
    layer.update(SETTLE_MS + RETURN_MS, true);
    expect(at(sprite)).toEqual(seat);

    // This is a genuinely new visit, not a resumption: nothing is being carried over, so it earns
    // its walk the way any first sighting does. The boundary matters as much as the case above --
    // a linger that were carried forward unconditionally would teleport the agent to the prop on
    // the first frame of every later activity of the same kind, however long the office had been
    // quiet in between.
    const since = SETTLE_MS + RETURN_MS + 1000;
    store.apply({ type: 'agent:upsert', agent: agent({ activity: { kind: 'terminal', since } }) });
    layer.update(since, true);
    expect(at(sprite)).toEqual(seat);
    layer.update(since + SETTLE_MS - 1, true);
    expect(at(sprite)).toEqual(seat);
    layer.update(since + SETTLE_MS, true);
    expect(at(sprite)).toEqual(prop);
  });

  it('waits at the old prop while a different activity serves its settle window', () => {
    const { store, scene, layer } = motionHarness(busy(0));
    const sprite = scene.madeSprites[0];
    const terminal = propPoint(cub, 'terminal');
    const files = propPoint(cub, 'files');
    const seat = agent().position;

    layer.update(SETTLE_MS, true);
    expect(at(sprite)).toEqual(terminal);

    // A different tool starts while the agent is still standing at the terminal. Its settle window
    // has to be waited out somewhere, and the chair is the one wrong answer: the agent is not in
    // it, so serving the window from there means a walk home and a walk back out, which is the
    // flicker both rules exist to prevent. Waiting at the prop it is already at costs nothing.
    const since = 2500;
    store.apply({ type: 'agent:upsert', agent: agent({ activity: { kind: 'files', since } }) });
    layer.update(3000, true);
    expect(at(sprite)).toEqual(terminal);
    expect(at(sprite)).not.toEqual(seat);
    layer.update(since + SETTLE_MS - 1, true);
    expect(at(sprite)).toEqual(terminal);

    // Once the newcomer has held long enough to be worth the walk, it wins and the agent crosses
    // the room -- directly, without a detour through the chair.
    layer.update(since + SETTLE_MS, true);
    expect(at(sprite)).toEqual(files);
  });

  it('treats two different notes as two different visits, even though both are library reads', () => {
    // The only activity whose destination is not fixed by its kind: a library read walks to one
    // particular shelf across the map. So a second library read of a DIFFERENT note is a new
    // journey that has to earn its own settle window, exactly like a different kind would -- while
    // a resumption of the SAME note is the free case above. Matching on kind alone would collapse
    // the two and teleport the agent across the map on the first frame of the second read.
    const shelfA = { id: 'v/a', vaultId: 'v', title: 'a', folder: '', relPath: 'a.md', frontmatter: {}, position: { x: 900, y: 300 } };
    const shelfB = { ...shelfA, id: 'v/b', title: 'b', relPath: 'b.md', position: { x: 900, y: 500 } };
    const reading = (id: string, since: number) => agent({ activity: { kind: 'library' as const, noteId: id, since } });

    const store = new Store();
    store.state = { ...store.state, agents: [reading('v/a', 0)], cubicles: [cub], notes: [shelfA, shelfB] };
    const { overlay } = newOverlay();
    const scene = fakeScene();
    const layer = new AgentLayer(scene, store, overlay);
    const sprite = scene.madeSprites[0];

    layer.update(SETTLE_MS, true);
    expect(at(sprite)).toEqual(shelfA.position);

    const since = 3000;
    store.apply({ type: 'agent:upsert', agent: reading('v/b', since) });
    layer.update(since, true);
    expect(at(sprite)).toEqual(shelfA.position);
    layer.update(since + SETTLE_MS - 1, true);
    expect(at(sprite)).toEqual(shelfA.position);

    layer.update(since + SETTLE_MS, true);
    expect(at(sprite)).toEqual(shelfB.position);
  });
});
