// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { TILE, type Agent, type ReplayChange, type ReplayTimeline } from '@agent-world/shared';
import { Store, type ReplayState } from '../state/store.js';
import { Overlay } from '../ui/overlay.js';
import { AgentLayer } from './AgentLayer.js';
import { ATTENTION_DOT, colorForStatus, Minimap } from './Minimap.js';
import { propPoint, SETTLE_MS } from './core/props.js';
import { INTERACT_RADIUS } from './config.js';

// WorldScene imports the real Phaser package at module load and calls a handful of its runtime
// helpers (Phaser.Input.Keyboard.JustDown) inside update(), the method under test in the last
// describe block below. The real package boots device detection that needs a canvas 2d context
// jsdom does not provide, so it is mocked away entirely, same as WorldScene.hint.test.ts does.
// AgentLayer and Overlay only ever use Phaser as a TYPE (see their own imports), so this mock
// changes nothing about how the rest of this file's tests behave.
vi.mock('phaser', () => ({
  default: {
    Scene: class { constructor(_key?: unknown) {} },
    Input: { Keyboard: { JustDown: () => false } },
  },
}));

const { WorldScene } = await import('./WorldScene.js');

// A fixed instant, not "now": every ghost's `since` and every replay cursor below has to be a real
// epoch value the way worldAt() actually produces one, and a value fixed at import time is what
// lets the "cursor time, not wall clock" test tell the two clocks apart -- Date.now() when this
// suite actually runs is nowhere near this date, by years.
const T0 = Date.parse('2026-01-01T09:00:00.000Z');
const WINDOW_MS = 3_600_000;

// Positioned at edgeFor()'s spawn point (TILE * 1.5, y), matching the fixture AgentLayer.test.ts
// uses, so AgentSprite's initial walkTo takes its synchronous under-1-pixel branch instead of
// needing a real tween.
const ghost = (id: string, over: Partial<Agent> = {}): Agent => ({
  id, kind: 'session', name: id, project: 'p', cwd: '/w/p1', startedAt: T0, lastActivityAt: T0 + WINDOW_MS,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0,
  position: { x: TILE * 1.5, y: 100 }, ...over,
});

const liveAgent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id, kind: 'session', name: id, project: 'p', cwd: '/w/p1', startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0,
  position: { x: TILE * 1.5, y: 300 }, ...over,
});

const timeline = (agents: Agent[], changes: ReplayChange[]): ReplayTimeline =>
  ({ from: T0, to: T0 + WINDOW_MS, agents, changes, unreadable: 0 });

const replayAt = (tl: ReplayTimeline, cursor = tl.from): ReplayState =>
  ({ timeline: tl, from: tl.from, to: tl.to, cursor, playing: false });

// Same fake Phaser scene AgentLayer.test.ts builds: just enough surface for AgentSprite's
// constructor and AgentLayer.update's tweens, with the tween landing the sprite on its target
// immediately rather than interpolating over time.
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

/**
 * The same scene with tweens that do NOT land straight away, which is the only shape in which the
 * world-swap tests below mean anything.
 *
 * fakeScene above calls onComplete synchronously inside tweens.add, so a sprite asked to walk off
 * the edge is destroyed and its label removed before add() has even returned. That makes the
 * walk-out path and the immediate path indistinguishable, and a test written against it passes
 * whichever one the code takes. In a browser the walk lasts up to 2500ms, which is exactly how ten
 * live labels ended up sitting frozen on top of seven ghosts. Here the pending onComplete is held
 * so the test can assert on the state a real user would actually be looking at.
 */
function slowScene() {
  const scene = fakeScene();
  const pending: (() => void)[] = [];
  scene.tweens = {
    add: (cfg: any) => {
      if (cfg.onComplete) pending.push(() => { cfg.targets.x = cfg.x; cfg.targets.y = cfg.y; cfg.onComplete(); });
      return { stop() {} };
    },
  };
  scene.settleTweens = () => { const due = pending.splice(0); for (const run of due) run(); };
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

describe('AgentLayer replay: which agents get sprites', () => {
  const cub = { projectId: '/w/p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19 };

  it('creates sprites for the ghosts and none for the live agents while replay is open', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('live1')] };
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { overlay } = newOverlay();
    const layer = new AgentLayer(fakeScene(), store, overlay);

    expect([...layer.sprites.keys()]).toEqual(['g1']);
  });

  // The mirror of the test above, and the reason this is a StoreEvent handler and not just a
  // constructor-time read: state.agents keeps changing while replay is open (see
  // store.replay.test.ts's "a live agent:upsert during replay still updates state.agents"), and
  // without a guard here that live traffic would splice a live sprite in next to the ghosts.
  it('ignores a live agent:upsert that arrives while replay is open', () => {
    const store = new Store();
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { overlay } = newOverlay();
    const layer = new AgentLayer(fakeScene(), store, overlay);
    expect([...layer.sprites.keys()]).toEqual(['g1']);

    store.apply({ type: 'agent:upsert', agent: liveAgent('live1') });
    expect([...layer.sprites.keys()]).toEqual(['g1']);
  });

  it('ignores a live agent:remove that arrives while replay is open', () => {
    // The ghost and the live session deliberately share an id. That is not contrived: a replay
    // window is a past day, and a session that started that day can still be running now, so the
    // same id is legitimately both a ghost and a live agent. AgentLayer.remove deletes by id and
    // does not know which it is holding, so without the guard a live session ending would delete
    // the ghost out of the replay you are watching.
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('g1')] };
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { overlay } = newOverlay();
    const layer = new AgentLayer(fakeScene(), store, overlay);
    expect([...layer.sprites.keys()]).toEqual(['g1']);

    store.apply({ type: 'agent:remove', id: 'g1' });
    expect([...layer.sprites.keys()]).toEqual(['g1']);
  });

  // Found by running it, not by a test: seventeen labels for seven figures. Entering replay took
  // the live sprites away through the walk-out path, which holds each label on screen until the
  // departure tween lands, so ten live labels sat frozen at their old seats on top of the ghosts.
  // Asserted on the OVERLAY rather than the sprite map, because the sprite map was already right:
  // the labels are a separate lifetime and only they were wrong.
  it('takes the live labels away the moment replay opens, with no walk out', () => {
    const store = new Store();
    // Seated well away from edgeFor()'s spawn point on purpose. The module's liveAgent fixture
    // sits exactly on it so the initial walkTo takes its synchronous under-one-pixel branch, and a
    // sprite that is already at the edge also LEAVES without a tween, which would hide the very
    // difference these two tests exist to measure.
    const away = { position: { x: TILE * 9.5, y: 300 } };
    store.state = { ...store.state, agents: [liveAgent('live1', away), liveAgent('live2', away)] };
    const { root, overlay } = newOverlay();
    const scene = slowScene();
    const layer = new AgentLayer(scene, store, overlay);
    // Let the arrival walk land first. A sprite is created at the edge and walks in, so until that
    // tween completes it is still standing ON the edge, and leaving from there is a zero distance
    // move that AgentSprite completes synchronously: the difference under test would vanish.
    scene.settleTweens();
    const names = () => [...root.querySelectorAll('.ov')].map((e) => (e.textContent || '').trim());
    expect(names()).toHaveLength(2);

    store.replay = replayAt(timeline([ghost('g1')], []));
    store.setCursor(store.replay.from);
    expect([...layer.sprites.keys()]).toEqual(['g1']);
    // One label, for the one ghost. No leftovers from the live world underneath it.
    expect(names()).toHaveLength(1);
    expect(names()[0]).toContain('g1');
  });

  it('takes the ghost labels away again the moment replay closes', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('live1')] };
    // Same reasoning as the test above, for the ghosts this time: a ghost already standing on the
    // edge would leave without a tween and the two paths would look identical.
    store.replay = replayAt(timeline([ghost('g1', { position: { x: TILE * 9.5, y: 100 } }), ghost('g2', { position: { x: TILE * 11.5, y: 100 } })], []));
    const { root, overlay } = newOverlay();
    const scene = slowScene();
    const layer = new AgentLayer(scene, store, overlay);
    // Same reason as the test above: the ghosts have to finish arriving before the swap, or they
    // are standing on the edge and leave it without a tween.
    scene.settleTweens();
    const names = () => [...root.querySelectorAll('.ov')].map((e) => (e.textContent || '').trim());
    expect(names()).toHaveLength(2);

    store.exitReplay();
    expect([...layer.sprites.keys()]).toEqual(['live1']);
    expect(names()).toHaveLength(1);
    expect(names()[0]).toContain('live1');
  });

  it('leaving replay restores the live agents sprites and removes the ghosts', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('live1')] };
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { overlay } = newOverlay();
    const layer = new AgentLayer(fakeScene(), store, overlay);
    expect([...layer.sprites.keys()]).toEqual(['g1']);

    store.exitReplay();
    expect([...layer.sprites.keys()]).toEqual(['live1']);
  });

  it('a ghost with a settled activity is walked to the prop, using the replay cursor rather than wall clock', () => {
    const store = new Store();
    store.state = { ...store.state, cubicles: [cub] };
    // Evidence runs past the instants this test probes, so the linger never enters into it: what
    // is under test is the settle window measured against the CURSOR.
    const tl = timeline([ghost('g1')], [{ agentId: 'g1', at: T0, kind: 'terminal', lastAt: T0 + WINDOW_MS }]);
    store.replay = replayAt(tl, T0);
    const { overlay } = newOverlay();
    const scene = fakeScene();
    const layer = new AgentLayer(scene, store, overlay);
    const sprite = scene.madeSprites[0];
    const seat = ghost('g1').position;
    const prop = propPoint(cub, 'terminal');

    // One millisecond short of SETTLE_MS measured against the CURSOR: still in its chair. T0 is a
    // fixed date years before whenever this suite actually runs, so if update() were ever handed
    // the wall clock instead of the cursor here, `now - since` would already be a span of years --
    // nowhere near this side of SETTLE_MS -- and the ghost would already be standing at the prop on
    // this very first frame. Seeing it still seated is only possible because the cursor was used.
    layer.update(T0 + SETTLE_MS - 1, true);
    expect({ x: sprite.x, y: sprite.y }).toEqual(seat);

    // Exactly at SETTLE_MS measured against the cursor: earns its walk.
    layer.update(T0 + SETTLE_MS, true);
    expect({ x: sprite.x, y: sprite.y }).toEqual(prop);
  });
});

describe('AgentLayer replay: scrubbing to an instant agrees with playing up to it', () => {
  // The property the whole replay rendering rests on. worldAt derives the linger and the
  // resumption rule from the timeline, so effectiveActivity must NOT also run its own frame-based
  // versions of them on top: that would hold a ghost at its prop for a second RETURN_MS after the
  // derived one expired, which nothing would do on a cold jump, and the same instant would then
  // draw differently depending on how you got there. Dragging the scrubber is the normal way to
  // move around a replay, so the two paths have to agree.
  // Same cubicle fixture the block above uses; scoped per describe so neither can be changed out
  // from under the other.
  const cub = { projectId: '/w/p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19 };

  const settled = () => {
    const store = new Store();
    store.state = { ...store.state, cubicles: [cub] };
    const tl = timeline([ghost('g1')], [
      // The terminal is reported until 10s in, and the agent then goes quiet, so its linger runs
      // from 10s and expires at 14s: AFTER is inside the window where a frame cache and the derived
      // rule would disagree.
      { agentId: 'g1', at: T0, kind: 'terminal', lastAt: T0 + 10_000 },
      { agentId: 'g1', at: T0 + 10_000, kind: null, lastAt: T0 + 10_000 },
    ]);
    store.replay = replayAt(tl, T0);
    const { overlay } = newOverlay();
    const scene = fakeScene();
    const layer = new AgentLayer(scene, store, overlay);
    return { store, layer, sprite: scene.madeSprites[0] };
  };

  // Chosen to sit inside the window where the two rules would disagree, which is the only place a
  // test can see the difference. The activity stops at T0 + 10_000, so the derived linger expires
  // at T0 + 14_000 and the ghost belongs in its chair from then on. A frame-based cache, though,
  // measures its own RETURN_MS from the last frame it happened to SEE the activity, which on the
  // played-through path below is T0 + 13_000, so it would hold the ghost at the prop until
  // T0 + 17_000. An instant past T0 + 17_000 would agree by accident and prove nothing.
  const AFTER = T0 + 15_000;

  it('a cold jump straight to the instant puts the ghost back at its seat', () => {
    const { store, layer, sprite } = settled();
    store.setCursor(AFTER);
    layer.update(AFTER, true);
    expect({ x: sprite.x, y: sprite.y }).toEqual(ghost('g1').position);
  });

  it('playing through to the same instant lands in the same place', () => {
    const { store, layer, sprite } = settled();
    for (const t of [T0 + 2_000, T0 + 9_000, T0 + 11_000, T0 + 13_000, AFTER]) {
      store.setCursor(t);
      layer.update(t, true);
    }
    expect({ x: sprite.x, y: sprite.y }).toEqual(ghost('g1').position);
  });
});

describe('AgentLayer replay: nearest() is gated', () => {
  it('finds nothing while replay is open, however close the coordinates are to a ghost', () => {
    const store = new Store();
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { overlay } = newOverlay();
    const layer = new AgentLayer(fakeScene(), store, overlay);
    const sprite = layer.sprites.get('g1')!.sprite;

    // Standing exactly on the ghost's own sprite would ordinarily be the easiest possible hit.
    expect(layer.nearest(sprite.x, sprite.y, INTERACT_RADIUS)).toBeNull();
  });

  it('finds a live agent again once replay is left, so the gate is on store.replay and not a one-way switch', () => {
    const store = new Store();
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { overlay } = newOverlay();
    const layer = new AgentLayer(fakeScene(), store, overlay);
    const ghostSprite = layer.sprites.get('g1')!.sprite;
    expect(layer.nearest(ghostSprite.x, ghostSprite.y, INTERACT_RADIUS)).toBeNull();

    // Leaving replay clears store.replay (sync() drops the ghost via the 'replay' StoreEvent), and
    // this live agent then arrives the ordinary way, over agent:upsert.
    store.exitReplay();
    store.apply({ type: 'agent:upsert', agent: liveAgent('live1', { position: { x: ghostSprite.x, y: ghostSprite.y } }) });
    const live = layer.sprites.get('live1')!.sprite;
    expect(layer.nearest(live.x, live.y, INTERACT_RADIUS)?.id).toBe('live1');
  });
});

describe('AgentLayer replay: a ghost never wears the needs-you badge', () => {
  // Same reasoning as the minimap dot below. The badge means "this session is waiting on you right
  // now", which is never true of a figure in a replay, and the id collision makes it possible to
  // render anyway: a session that ran on the replayed day can still be running today.
  it('does not badge a ghost for an event outstanding today', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('g1')] };
    store.events.add({ id: 'e1', kind: 'permission:requested', agentId: 'g1', at: Date.now(), text: 'needs you' } as never);
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { root, overlay } = newOverlay();
    new AgentLayer(fakeScene(), store, overlay);

    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(false);
  });

  it('still badges the same id once replay is left', () => {
    // The other half: the suppression has to be replay-scoped, not a blanket removal of the badge.
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('g1')] };
    store.events.add({ id: 'e1', kind: 'permission:requested', agentId: 'g1', at: Date.now(), text: 'needs you' } as never);
    store.replay = replayAt(timeline([ghost('g1')], []));
    const { root, overlay } = newOverlay();
    new AgentLayer(fakeScene(), store, overlay);
    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(false);

    store.exitReplay();
    expect(root.querySelector('.ov')!.classList.contains('needs-you')).toBe(true);
  });
});

describe('Minimap replay', () => {
  // Just enough of a Phaser scene for Minimap's own constructor and update(), same shape as
  // Minimap.test.ts's own fakeScene.
  function fakeMinimapScene() {
    const circles: { x: number; y: number; color: number }[] = [];
    const cam = { setBackgroundColor: () => cam, setPosition: () => cam, setZoom: () => cam, centerOn: () => cam, zoom: 1 };
    // The colour is captured alongside the position because a dot's colour is the whole point of
    // the needs-you test below: fillStyle is called immediately before the fillCircle it applies
    // to, so the last one set is the one this circle is drawn in.
    let color = 0;
    const dots = {
      setDepth: () => dots, destroy: () => {}, clear: () => { circles.length = 0; },
      fillStyle: (c: number) => { color = c; return dots; },
      fillRect: () => dots,
      fillCircle: (x: number, y: number) => { circles.push({ x, y, color }); return dots; },
      lineStyle: () => dots, strokeRect: () => dots,
    };
    return {
      circles,
      cameras: { add: () => cam, main: { ignore: () => {}, worldView: { x: 0, y: 0, width: 800, height: 600 } }, remove: () => {} },
      add: { graphics: () => dots },
      scale: { width: 800, height: 600, on: () => {}, off: () => {} },
    };
  }

  it('draws the ghosts, not the live agents, reading the same list AgentLayer builds its sprites from', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('live1')] };
    store.replay = replayAt(timeline([ghost('g1')], []));
    const scene = fakeMinimapScene();
    const map = new Minimap(scene as any, store);
    map.update({ x: 0, y: 0 });

    const seat = ghost('g1').position;
    expect(scene.circles.map((c) => ({ x: c.x, y: c.y }))).toEqual([{ x: seat.x, y: seat.y }]);
  });

  // A ghost's id IS a live session id, since a replay window is a past day and a session from that
  // day can still be running now. So an unread event for that id is a fact about TODAY, and
  // colouring yesterday's dot with it reports a prompt that is waiting somewhere the replay cannot
  // take you, on the one figure nearest() deliberately refuses to select.
  it('does not give a ghost the attention colour for an event outstanding today', () => {
    const store = new Store();
    store.state = { ...store.state, agents: [liveAgent('g1')] };
    store.events.add({ id: 'e1', kind: 'permission:requested', agentId: 'g1', at: Date.now(), text: 'needs you' } as never);
    store.replay = replayAt(timeline([ghost('g1')], []));
    const scene = fakeMinimapScene();
    const map = new Minimap(scene as any, store);
    map.update({ x: 0, y: 0 });

    expect(scene.circles).toHaveLength(1);
    expect(scene.circles[0].color).not.toBe(ATTENTION_DOT);
    expect(scene.circles[0].color).toBe(colorForStatus(ghost('g1').status));
  });
});

describe('WorldScene.update: replayNow wiring', () => {
  // One frame of WorldScene.update without a Phaser game, built off the prototype the way
  // WorldScene.travel.test.ts and WorldScene.hint.test.ts already do it, with every collaborator
  // update() reaches stubbed out except agentLayer.update, which is the one call under test.
  function harness(replayNow: () => number | null) {
    const updateCalls: [number, boolean][] = [];
    const scene = Object.create(WorldScene.prototype) as any;
    Object.assign(scene, {
      ready: true,
      overlay: { setHint: () => {}, layout: () => {} },
      avatarRef: { position: { x: 0, y: 0 }, update: () => {} },
      edgePan: () => {},
      walker: { update: () => {} },
      minimap: { update: () => {} },
      agentLayer: { update: (now: number, enabled: boolean) => updateCalls.push([now, enabled]), nearest: () => null },
      libraryLayer: { nearest: () => null, updateFocus: () => {} },
      cameras: { main: {} },
      keyE: {}, keyEsc: {}, keySpace: {}, keySlash: {}, keyN: {},
      motionEnabled: () => true,
      replayNow,
    });
    return { scene, updateCalls };
  }

  it('hands agentLayer.update the replay cursor while replay is open, not the wall clock', () => {
    // A fixed cursor nowhere near Date.now(), so passing the wall clock instead is unmistakable.
    const CURSOR = T0 + 12_345;
    const { scene, updateCalls } = harness(() => CURSOR);
    scene.update(0, 16);
    expect(updateCalls).toEqual([[CURSOR, true]]);
  });

  it('falls back to the wall clock when replayNow returns null, so live behaviour is unchanged', () => {
    const { scene, updateCalls } = harness(() => null);
    const before = Date.now();
    scene.update(0, 16);
    const after = Date.now();
    expect(updateCalls).toHaveLength(1);
    const [now, enabled] = updateCalls[0];
    expect(enabled).toBe(true);
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(after);
  });
});
