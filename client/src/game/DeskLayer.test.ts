// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { SLOT_SPACING, type Agent, type Desk, type WorldState } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { Overlay, scaledNameWidth } from '../ui/overlay.js';
import { DeskLayer, isDeskOccupied } from './DeskLayer.js';

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', kind: 'session', name: 'a1', project: 'p', cwd: '/w/p1', startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 }, ...over,
});

const desk = (over: Partial<Desk> = {}): Desk => ({ id: '/w/p1', name: 'p1', path: '/w/p1', position: { x: 32, y: 32 }, ...over });

describe('isDeskOccupied', () => {
  it('reads occupied when a live session agent sits at the desk (cwd matches the project path)', () => {
    expect(isDeskOccupied(desk(), [agent({ cwd: '/w/p1' })])).toBe(true);
  });

  it('reads idle when no agent matches the desk path', () => {
    expect(isDeskOccupied(desk(), [agent({ cwd: '/w/other' })])).toBe(false);
  });

  it('reads idle when there are no agents at all', () => {
    expect(isDeskOccupied(desk(), [])).toBe(false);
  });

  // Only a session's own cwd seats it at a desk (see layout.ts server side); a subagent's cwd
  // matching the path is not what puts a session at a desk, so it must not read as occupied either.
  it('ignores a subagent whose cwd happens to match the desk path', () => {
    expect(isDeskOccupied(desk(), [agent({ kind: 'subagent', cwd: '/w/p1' })])).toBe(false);
  });
});

// A scene stub with just the surface DeskLayer's constructor touches: a graphics factory that
// hands back a fake graphics object, so DeskMarker can wrap it without a real Phaser scene. Same
// pattern as LibraryLayer.escaping.test.ts's fakeScene().
function fakeScene() {
  // One graphics object per add.graphics() call, honouring the {x, y} config and setPosition, so a
  // marker's actual world position is observable: DeskMarker only ever moved its overlay label,
  // never the marker itself, and a shared stub could not have caught that.
  const made: any[] = [];
  const graphics = (cfg: { x?: number; y?: number } = {}) => {
    const gfx: any = {
      x: cfg.x ?? 0, y: cfg.y ?? 0, destroyed: false,
      fillStyle() { return gfx; }, fillRect() { return gfx; }, lineStyle() { return gfx; }, strokeRect() { return gfx; },
      setDepth() { return gfx; }, setAlpha() { return gfx; }, clear() { return gfx; },
      setPosition(x: number, y: number) { gfx.x = x; gfx.y = y; return gfx; },
      destroy() { gfx.destroyed = true; },
    };
    made.push(gfx);
    return gfx;
  };
  const scene = { add: { graphics } } as any;
  scene.madeGraphics = made;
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

const stateWith = (desks: Desk[], agents: Agent[] = []): WorldState =>
  ({ agents, notes: [], vaults: [], links: [], desks, cubicles: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

// Fake camera, same shape Overlay.layout() reads from: worldView (for the screen-space
// projection) and zoom (for the spacingPx-scaled name width). Matches the pattern used in
// overlay.test.ts's fakeCam().
function fakeCam(zoom: number) {
  return { worldView: { x: 0, y: 0 }, zoom, width: 2000, height: 2000 } as any;
}

describe('DeskLayer', () => {
  // Real trigger: standing at the user's own 14 real project directories at zoom 0.85, desks sit
  // DESK_SPACING (64 world px) apart, 54px on screen at that zoom -- narrower than the general
  // .ov .name 90px cap, so 8 of 14 desk labels collided. Desk labels need the same zoom-aware
  // treatment shelf names already have (see scaledNameWidth() in overlay.ts), sized to the desk
  // spacing rather than the tile size, so the fix is the same mechanism, not a second one.
  it('passes SLOT_SPACING as spacingPx, so Overlay.layout scales the desk label width by zoom', () => {
    const store = new Store();
    store.state = stateWith([desk({ id: '/w/p1', name: 'a-long-project-directory-name', path: '/w/p1' })]);
    const { root, overlay } = newOverlay();
    new DeskLayer(fakeScene(), store, overlay);
    overlay.layout(fakeCam(1.5));
    const name = root.querySelector('.ov.desk .name') as HTMLElement;
    expect(name.style.maxWidth).toBe(`${scaledNameWidth(SLOT_SPACING, 1.5)}px`);
  });

  it('draws a desk with its project name, unescaped, and dims the label when a session sits there', () => {
    const store = new Store();
    store.state = stateWith(
      [desk({ id: '/w/p1', name: "O'Brien & <Co>", path: '/w/p1' }), desk({ id: '/w/p2', name: 'p2', path: '/w/p2', position: { x: 64, y: 32 } })],
      [agent({ id: 'a1', cwd: '/w/p1' })],
    );
    const { root, overlay } = newOverlay();
    new DeskLayer(fakeScene(), store, overlay);

    const items = [...root.querySelectorAll('.ov.desk')] as HTMLElement[];
    expect(items).toHaveLength(2);

    const occupiedName = items.find((el) => el.classList.contains('occupied'))!.querySelector('.name')!;
    // The bug this guards against: escaped entities appearing as literal visible text (see
    // LibraryLayer.escaping.test.ts, the same real trigger applies to a project's basename).
    expect(occupiedName.textContent).toBe("O'Brien & <Co>");
    expect(occupiedName.textContent).not.toContain('&#39;');
    expect(occupiedName.textContent).not.toContain('&amp;');

    const idleItem = items.find((el) => !el.classList.contains('occupied'))!;
    expect(idleItem.querySelector('.name')!.textContent).toBe('p2');
  });

  it('replaces its desks wholesale on a map message, removing stale overlay items', () => {
    const store = new Store();
    store.state = stateWith([desk({ id: '/w/p1' })]);
    const { root, overlay } = newOverlay();
    new DeskLayer(fakeScene(), store, overlay);
    expect(root.querySelectorAll('.ov.desk')).toHaveLength(1);

    store.apply({
      type: 'map',
      map: { width: 51, height: 20, dividerX: 23 },
      agents: [], notes: [], desks: [desk({ id: '/w/p2', name: 'p2', path: '/w/p2' })], cubicles: [],
      links: [], vaults: [], parseFailures: 0,
    });
    const items = [...root.querySelectorAll('.ov.desk')] as HTMLElement[];
    expect(items).toHaveLength(1);
    expect(items[0].querySelector('.name')!.textContent).toBe('p2');
  });

  it('updates occupied/idle when an agent arrives or leaves, without re-adding the desk', () => {
    const store = new Store();
    store.state = stateWith([desk({ id: '/w/p1', path: '/w/p1' })]);
    const { root, overlay } = newOverlay();
    new DeskLayer(fakeScene(), store, overlay);
    expect(root.querySelector('.ov.desk')!.classList.contains('occupied')).toBe(false);

    store.apply({ type: 'agent:upsert', agent: agent({ id: 'a1', cwd: '/w/p1' }) });
    expect(root.querySelector('.ov.desk')!.classList.contains('occupied')).toBe(true);

    store.apply({ type: 'agent:remove', id: 'a1' });
    expect(root.querySelector('.ov.desk')!.classList.contains('occupied')).toBe(false);
  });
  // The client reconnects on its own and the README documents restarting the server to pick up a
  // new project directory, so a project that sorts early shifts every later desk. The overlay
  // label moved because sync() re-set it every time; the marker never did, because it was only
  // ever created, never applied. Compare LibraryLayer.sync, which calls apply on an existing
  // shelf.
  it('moves an existing desk marker when the same desk arrives at a new position', () => {
    const store = new Store();
    store.state = stateWith([desk({ id: '/w/p1', path: '/w/p1', position: { x: 80, y: 144 } })]);
    const scene = fakeScene();
    const { root, overlay } = newOverlay();
    new DeskLayer(scene, store, overlay);
    expect(scene.madeGraphics).toHaveLength(1);
    expect({ x: scene.madeGraphics[0].x, y: scene.madeGraphics[0].y }).toEqual({ x: 80, y: 144 });

    store.apply({
      type: 'map',
      map: { width: 51, height: 20, dividerX: 23 },
      agents: [], notes: [], desks: [desk({ id: '/w/p1', path: '/w/p1', position: { x: 208, y: 144 } })], cubicles: [],
      links: [], vaults: [], parseFailures: 0,
    });
    // Still the same marker, moved -- not a second one drawn on top of a stale first.
    expect(scene.madeGraphics.filter((g: any) => !g.destroyed)).toHaveLength(1);
    expect({ x: scene.madeGraphics[0].x, y: scene.madeGraphics[0].y }).toEqual({ x: 208, y: 144 });
    expect(root.querySelectorAll('.ov.desk')).toHaveLength(1);
  });

  // Two projects can share a directory name under different roots (workspace/api and
  // archive/api), and the label is short by design, so the full path is what tells them apart on
  // hover -- the same escape hatch folder labels already use.
  it('puts the project path on the desk label as a title for hover', () => {
    const store = new Store();
    store.state = stateWith([desk({ id: '/w/a/api', name: 'api', path: '/w/a/api' })]);
    const { root, overlay } = newOverlay();
    new DeskLayer(fakeScene(), store, overlay);
    expect((root.querySelector('.ov.desk') as HTMLElement).title).toBe('/w/a/api');
  });

  // Whether a desk reads as occupied is a fact about the agent list, and replay swaps which list
  // that is. Reading state.agents here lit the nameplates up for the sessions running RIGHT NOW
  // while you watched a past day, and left the desks that day's agents were sitting at reading
  // empty: the world and the desks disagreeing about the same office.
  it('reads occupancy from the replayed day, not from the sessions running now', () => {
    const store = new Store();
    store.state = stateWith([desk({ id: '/w/p1' }), desk({ id: '/w/p2', name: 'p2', path: '/w/p2', position: { x: 96, y: 32 } })],
      [agent({ id: 'live', cwd: '/w/p1' })]);
    const { root, overlay } = newOverlay();
    new DeskLayer(fakeScene(), store, overlay);
    const cls = () => [...root.querySelectorAll('.ov.desk')].map((e) => e.className);
    expect(cls()[0]).toContain('occupied');
    expect(cls()[1]).not.toContain('occupied');

    // A past day in which the OTHER project was the busy one.
    const ghost = agent({ id: 'g1', cwd: '/w/p2', startedAt: 1_000, lastActivityAt: 9_000 });
    store.replay = { timeline: { from: 1_000, to: 9_000, agents: [ghost], changes: [], unreadable: 0 }, from: 1_000, to: 9_000, cursor: 5_000, playing: false };
    store.setCursor(5_000);
    expect(cls()[0]).not.toContain('occupied');
    expect(cls()[1]).toContain('occupied');
  });

  it('removes its overlay items on destroy, the same ones sync() adds', () => {
    const store = new Store();
    store.state = stateWith([desk({ id: '/w/p1' }), desk({ id: '/w/p2', name: 'p2', path: '/w/p2', position: { x: 96, y: 32 } })]);
    const { root, overlay } = newOverlay();
    const layer = new DeskLayer(fakeScene(), store, overlay);
    expect(root.querySelectorAll('.ov.desk')).toHaveLength(2);
    layer.destroy();
    expect(root.querySelectorAll('.ov.desk')).toHaveLength(0);
  });
});
