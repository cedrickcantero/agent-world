import { describe, it, expect } from 'vitest';
import type { Agent, Note, Vault } from '@agent-world/shared';
import { TILE } from '@agent-world/shared';
import { Layout } from '../../src/world/layout.js';

const agent = (id: string, project: string, parentId?: string): Agent => ({
  id, kind: parentId ? 'subagent' : 'session', parentId, name: id, project, cwd: `/w/${project}`, startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 },
});
const note = (vaultId: string, relPath: string): Note => ({
  id: `${vaultId}/${relPath.replace(/\.md$/, '')}`, vaultId, title: relPath, folder: relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '', relPath, frontmatter: {}, position: { x: 0, y: 0 },
});
const vault = (id: string): Vault => ({ id, name: id, path: `/v/${id}`, noteCount: 0 });
const proj = (name: string, path: string) => ({ id: path, name, path });

// Which literal tile a raw pixel coordinate falls in, tile k spanning [k*TILE, (k+1)*TILE). Used
// instead of dividing a pixel position by TILE and comparing against a tile-center-relative
// offset: the seat fan (server/src/world/layout.ts) steps in half tiles, so an agent's pixel position is
// not always a tile center, and a center-relative comparison put a point exactly on a wall tile's
// own left edge on the wrong side of a strict `<`.
const tileIndexOf = (v: number) => Math.floor(v / TILE);

// Strictly inside a cubicle's four walls: the pixel's own tile is a genuine interior tile, not the
// wall ring itself and not past it.
const strictlyInside = (c: { x: number; y: number; w: number; h: number }, p: { x: number; y: number }) => {
  const tx = tileIndexOf(p.x), ty = tileIndexOf(p.y);
  return tx > c.x && tx < c.x + c.w - 1 && ty > c.y && ty < c.y + c.h - 1;
};

// Fully outside a cubicle's rectangle, wall ring included -- the complement a caller actually
// wants when asserting a position does not belong to a cubicle at all. Deliberately not just
// `!strictlyInside`: that also calls a point standing ON the wall "outside", which would let a
// session drawn on top of a wall tile pass a test meant to prove it is nowhere near the cubicle.
const outside = (c: { x: number; y: number; w: number; h: number }, p: { x: number; y: number }) => {
  const tx = tileIndexOf(p.x), ty = tileIndexOf(p.y);
  return tx < c.x || tx > c.x + c.w - 1 || ty < c.y || ty > c.y + c.h - 1;
};

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// The corridor tile a doorway opens onto, one step past whichever wall the door sits on.
const doorOutward = (c: { x: number; y: number; w: number; h: number; doorX: number; doorY: number }) => {
  if (c.doorY === c.y + c.h - 1) return { x: c.doorX, y: c.doorY + 1 }; // bottom wall
  if (c.doorY === c.y) return { x: c.doorX, y: c.doorY - 1 }; // top wall
  if (c.doorX === c.x + c.w - 1) return { x: c.doorX + 1, y: c.doorY }; // right wall
  return { x: c.doorX - 1, y: c.doorY }; // left wall
};

// True when (tx, ty) sits on some cubicle's wall ring, excluding that cubicle's own doorway tile
// (which is the one gap in the ring). Cubicle interiors are not walls, so a tile inside one is
// passable here too -- this is only asked of tiles outside the cubicles, to check the corridor
// network between doorways, not to model movement inside a room.
const isWallTile = (cubicles: { x: number; y: number; w: number; h: number; doorX: number; doorY: number }[], tx: number, ty: number) =>
  cubicles.some((c) => {
    if (tx === c.doorX && ty === c.doorY) return false;
    const onVerticalWall = (tx === c.x || tx === c.x + c.w - 1) && ty >= c.y && ty <= c.y + c.h - 1;
    const onHorizontalWall = (ty === c.y || ty === c.y + c.h - 1) && tx >= c.x && tx <= c.x + c.w - 1;
    return onVerticalWall || onHorizontalWall;
  });

// Flood fill over passable tiles (not on any cubicle's wall ring) within [0, mapW) x [0, mapH), so
// a test can assert every doorway is reachable from every other one through the open floor.
const reachableFrom = (
  cubicles: { x: number; y: number; w: number; h: number; doorX: number; doorY: number }[],
  mapW: number, mapH: number, start: { x: number; y: number },
) => {
  const key = (x: number, y: number) => `${x},${y}`;
  const seen = new Set([key(start.x, start.y)]);
  const queue = [start];
  while (queue.length) {
    const { x, y } = queue.shift()!;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= mapW || ny >= mapH) continue;
      if (isWallTile(cubicles, nx, ny)) continue;
      const k = key(nx, ny);
      if (seen.has(k)) continue;
      seen.add(k);
      queue.push({ x: nx, y: ny });
    }
  }
  return seen;
};

describe('Layout', () => {
  it('places sessions of one project in a row, subagents under their parent, on tile centers', () => {
    const l = new Layout();
    const r = l.assign([agent('a', 'p1'), agent('b', 'p1'), agent('a/x', 'p1', 'a')], [], []);
    const a = r.agents.find((x) => x.id === 'a')!;
    const b = r.agents.find((x) => x.id === 'b')!;
    const sub = r.agents.find((x) => x.id === 'a/x')!;
    expect(a.position).toEqual({ x: 2 * TILE + TILE / 2, y: 4 * TILE + TILE / 2 });
    expect(b.position.y).toBe(a.position.y);
    expect(b.position.x).toBe(a.position.x + 2 * TILE);
    expect(sub.position.y).toBe(a.position.y + TILE);
    expect(sub.position.x).toBe(a.position.x);
  });
  it('wraps a 5th subagent onto a second row under its parent, with no two subagents sharing a position', () => {
    const l = new Layout();
    const subs = Array.from({ length: 5 }, (_, i) => agent(`a/x${i}`, 'p1', 'a'));
    const r = l.assign([agent('a', 'p1'), ...subs], [], []);
    const parent = r.agents.find((x) => x.id === 'a')!;
    const s = subs.map((sub) => r.agents.find((x) => x.id === sub.id)!);
    expect(s[0].position.y).toBe(parent.position.y + TILE);
    expect(s[1].position.y).toBe(parent.position.y + TILE);
    expect(s[2].position.y).toBe(parent.position.y + TILE);
    expect(s[3].position.y).toBe(parent.position.y + TILE);
    expect(s[4].position.y).toBe(parent.position.y + TILE * 2);
    const positions = s.map((x) => `${x.position.x},${x.position.y}`);
    expect(new Set(positions).size).toBe(positions.length);
  });
  it('keeps an agent in its slot when a neighbour leaves and gives a new agent the lowest free slot', () => {
    const l = new Layout();
    l.assign([agent('a', 'p1'), agent('b', 'p1')], [], []);
    const r1 = l.assign([agent('b', 'p1')], [], []);
    expect(r1.agents[0].position.x).toBe(2 * TILE + TILE / 2 + 2 * TILE);
    const r2 = l.assign([agent('b', 'p1'), agent('c', 'p1')], [], []);
    expect(r2.agents.find((x) => x.id === 'c')!.position.x).toBe(2 * TILE + TILE / 2);
  });
  it('stacks project groups and grows the map height', () => {
    const l = new Layout();
    const many = Array.from({ length: 9 }, (_, i) => agent(`a${i}`, 'p1'));
    const r = l.assign([...many, agent('z', 'p2')], [], []);
    const z = r.agents.find((x) => x.id === 'z')!;
    const a8 = r.agents.find((x) => x.id === 'a8')!;
    expect(a8.position.y).toBeGreaterThan(r.agents[0].position.y);
    expect(z.position.y).toBeGreaterThan(a8.position.y);
    expect(r.map.height).toBeGreaterThanOrEqual(20);
  });
  it('places notes in wings by vault, rows by folder, right of the divider', () => {
    const l = new Layout();
    const r = l.assign([], [note('Notes', 'overview.md'), note('Notes', 'wiki/a.md'), note('Alpha', 'x.md')], [vault('Notes'), vault('Alpha')]);
    const alpha = r.notes.find((n) => n.id === 'Alpha/x')!;
    const notesRoot = r.notes.find((n) => n.id === 'Notes/overview')!;
    const notesWiki = r.notes.find((n) => n.id === 'Notes/wiki/a')!;
    expect(alpha.position.x).toBe(25 * TILE + TILE / 2);
    expect(notesRoot.position.y).toBeGreaterThan(alpha.position.y);
    expect(notesWiki.position.y).toBeGreaterThan(notesRoot.position.y);
    expect(r.map.dividerX).toBe(23);
    expect(r.map.width).toBe(51);
  });
  it('wraps a folder with more than 24 notes onto a second row', () => {
    const l = new Layout();
    const notes = Array.from({ length: 25 }, (_, i) => note('Beta', `n${String(i).padStart(2, '0')}.md`));
    const r = l.assign([], notes, [vault('Beta')]);
    const ys = new Set(r.notes.map((n) => n.position.y));
    expect(ys.size).toBe(2);
  });

  it('gives three projects three desks at distinct positions ordered by name, never in agents', () => {
    const l = new Layout();
    const projects = [proj('zebra', '/w/zebra'), proj('alpha', '/w/alpha'), proj('mango', '/w/mango')];
    const r = l.assign([], [], [], projects);
    expect(r.desks.map((d) => d.name)).toEqual(['alpha', 'mango', 'zebra']);
    // The first desk sits at a fixed anchor inside the first cubicle; the rest follow the same
    // cubicle grid, one cubicle pitch further right, all sharing the first row's height.
    expect(r.desks[0].position).toEqual({ x: 4 * TILE + TILE / 2, y: 6 * TILE + TILE / 2 });
    expect(r.desks[1].position.y).toBe(r.desks[0].position.y);
    expect(r.desks[2].position.y).toBe(r.desks[0].position.y);
    expect(r.desks[1].position.x).toBeGreaterThan(r.desks[0].position.x);
    expect(r.desks[2].position.x).toBeGreaterThan(r.desks[1].position.x);
    const positions = r.desks.map((d) => `${d.position.x},${d.position.y}`);
    expect(new Set(positions).size).toBe(3);
    expect(r.agents).toEqual([]);
  });

  it('places a session whose cwd matches a project at that desk position, with its subagent beneath it', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const r = l.assign([agent('s', 'alpha'), agent('s/x', 'alpha', 's')], [], [], projects);
    const desk = r.desks.find((d) => d.name === 'alpha')!;
    const s = r.agents.find((x) => x.id === 's')!;
    const sub = r.agents.find((x) => x.id === 's/x')!;
    expect(s.position).toEqual(desk.position);
    expect(sub.position.y).toBe(desk.position.y + TILE);
    expect(sub.position.x).toBe(desk.position.x);
  });

  it('gives a session with no matching project its own slot laid out after the desks, not overlapping any desk', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const r = l.assign([agent('s', 'other')], [], [], projects);
    const desk = r.desks.find((d) => d.name === 'alpha')!;
    const s = r.agents.find((x) => x.id === 's')!;
    expect(s.position).not.toEqual(desk.position);
    expect(s.position.y).toBeGreaterThan(desk.position.y);
  });

  it('keeps desk positions stable when an unrelated agent comes and goes', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha'), proj('beta', '/w/beta')];
    const r1 = l.assign([agent('s', 'other')], [], [], projects);
    const r2 = l.assign([agent('s', 'other'), agent('t', 'other')], [], [], projects);
    const r3 = l.assign([], [], [], projects);
    expect(r2.desks).toEqual(r1.desks);
    expect(r3.desks).toEqual(r1.desks);
  });
  // Regression, phase 1 guarantee: two terminals open in the same repository is the ordinary case
  // on this machine. Before the desk work every session got its own slot; seating every matching
  // session at the desk with no occupancy tracking collapsed them onto one point, which also made
  // the second unreachable (pickNearest in AgentLayer.ts breaks an exact tie in favour of the
  // first sprite, so the second could never be highlighted, opened, read or messaged).
  it('fans a second and a third session sharing one project cwd around the desk instead of stacking them', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const r = l.assign(
      [agent('s1', 'alpha'), agent('s2', 'alpha'), agent('s3', 'alpha'),
       agent('s1/x', 'alpha', 's1'), agent('s2/x', 'alpha', 's2'), agent('s3/x', 'alpha', 's3')],
      [], [], projects,
    );
    const deskPos = r.desks.find((d) => d.name === 'alpha')!.position;
    const at = (id: string) => r.agents.find((x) => x.id === id)!.position;

    // The first matching session keeps the desk itself; the rest fan off it.
    expect(at('s1')).toEqual(deskPos);
    const sessions = ['s1', 's2', 's3'].map((id) => `${at(id).x},${at(id).y}`);
    expect(new Set(sessions).size).toBe(3);

    // Each fanned session's own subagent hangs under that session, not under the desk.
    for (const id of ['s1', 's2', 's3']) {
      expect(at(`${id}/x`).x).toBe(at(id).x);
      expect(at(`${id}/x`).y).toBe(at(id).y + TILE);
    }
    const subs = ['s1/x', 's2/x', 's3/x'].map((id) => `${at(id).x},${at(id).y}`);
    expect(new Set(subs).size).toBe(3);

    // Nothing in the whole result shares a point with anything else.
    const all = r.agents.map((a) => `${a.position.x},${a.position.y}`);
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps a fanned session in its seat when an earlier session at the same desk leaves', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const first = l.assign([agent('s1', 'alpha'), agent('s2', 'alpha')], [], [], projects);
    const s2Before = first.agents.find((a) => a.id === 's2')!.position;
    const after = l.assign([agent('s2', 'alpha')], [], [], projects);
    expect(after.agents.find((a) => a.id === 's2')!.position).toEqual(s2Before);
  });

  it('matches a session cwd to a desk path across a trailing separator and a case difference', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha/')];
    const s = { ...agent('s', 'alpha'), cwd: '/W/Alpha' };
    const r = l.assign([s], [], [], projects);
    expect(r.agents[0].position).toEqual(r.desks[0].position);
  });

  it('gives three projects three non-overlapping cubicles, each holding its own desk clear of the wall', () => {
    const l = new Layout();
    const projects = [proj('zebra', '/w/zebra'), proj('alpha', '/w/alpha'), proj('mango', '/w/mango')];
    const r = l.assign([], [], [], projects);
    expect(r.cubicles).toHaveLength(3);
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]] as const) expect(overlaps(r.cubicles[a], r.cubicles[b])).toBe(false);
    for (const desk of r.desks) {
      const c = r.cubicles.find((x) => x.projectId === desk.id)!;
      expect(c).toBeDefined();
      expect(strictlyInside(c, desk.position)).toBe(true);
    }
  });

  it('gives every cubicle exactly one doorway tile, on an edge and never a corner', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha'), proj('beta', '/w/beta'), proj('gamma', '/w/gamma')];
    const r = l.assign([], [], [], projects);
    expect(r.cubicles).toHaveLength(3);
    for (const c of r.cubicles) {
      const onLeftOrRightWall = c.doorX === c.x || c.doorX === c.x + c.w - 1;
      const onTopOrBottomWall = c.doorY === c.y || c.doorY === c.y + c.h - 1;
      // On exactly one wall (an edge), never both at once (a corner), and never neither (floating
      // in open interior space, which would not be a doorway at all).
      expect(onLeftOrRightWall !== onTopOrBottomWall).toBe(true);
      // Wherever it lands, the tile itself is within the rectangle's own bounds.
      expect(c.doorX).toBeGreaterThanOrEqual(c.x);
      expect(c.doorX).toBeLessThanOrEqual(c.x + c.w - 1);
      expect(c.doorY).toBeGreaterThanOrEqual(c.y);
      expect(c.doorY).toBeLessThanOrEqual(c.y + c.h - 1);
    }
  });

  it('keeps two sessions sharing a project, and their subagents, inside that project cubicle', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const r = l.assign(
      [agent('s1', 'alpha'), agent('s2', 'alpha'), agent('s1/x', 'alpha', 's1'), agent('s2/x', 'alpha', 's2')],
      [], [], projects,
    );
    const c = r.cubicles.find((x) => x.projectId === '/w/alpha')!;
    for (const id of ['s1', 's2', 's1/x', 's2/x']) {
      const pos = r.agents.find((a) => a.id === id)!.position;
      expect(strictlyInside(c, pos)).toBe(true);
    }
  });

  // Critical regression, round 2: the seat-wrap fix for containment (see the SEAT_COLS/SEAT_ROWS
  // constants) kept every seat's own point distinct and inside the cubicle, but never checked that
  // a seat's subagent fan avoids every OTHER seat's points -- and it does not. Minimal repro: s1's
  // second subagent (n = 1) and s2's first subagent (n = 0) both resolve to deskPos + (16, 32).
  // Two sessions in one project, a couple of subagents between them, is this codebase's own
  // definition of the ordinary case, not an edge case.
  it('never lands two different agents at one desk -- session or subagent -- on the same point', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const r = l.assign(
      [
        agent('s1', 'alpha'), agent('s1/x0', 'alpha', 's1'), agent('s1/x1', 'alpha', 's1'),
        agent('s2', 'alpha'), agent('s2/x0', 'alpha', 's2'),
      ],
      [], [], projects,
    );
    const points = r.agents.map((a) => `${a.position.x},${a.position.y}`);
    expect(new Set(points).size).toBe(points.length);
  });

  // Generalises the repro above into an actual stress case, so the global-uniqueness guarantee is
  // tested rather than argued from one hand-picked pair: 10 concurrent sessions at one desk, each
  // running 3 subagents (40 agents total), asserting every one of them -- not just the sessions --
  // lands on a distinct point, and strictly inside the cubicle.
  it('keeps many seats, each running several subagents, all at distinct points inside the cubicle', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const sessionCount = 10, subagentsPerSession = 3;
    const agents = [];
    for (let s = 0; s < sessionCount; s++) {
      agents.push(agent(`s${s}`, 'alpha'));
      for (let x = 0; x < subagentsPerSession; x++) agents.push(agent(`s${s}/x${x}`, 'alpha', `s${s}`));
    }
    const r = l.assign(agents, [], [], projects);
    const c = r.cubicles.find((x) => x.projectId === '/w/alpha')!;
    const positions = r.agents.map((a) => a.position);
    for (const pos of positions) expect(strictlyInside(c, pos)).toBe(true);
    const points = positions.map((p) => `${p.x},${p.y}`);
    expect(new Set(points).size).toBe(points.length);
  });

  it('puts a session matching no project outside every cubicle, in its own group slot', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha'), proj('beta', '/w/beta')];
    const r = l.assign([agent('s', 'other')], [], [], projects);
    const pos = r.agents.find((a) => a.id === 's')!.position;
    expect(r.cubicles.length).toBeGreaterThan(0);
    for (const c of r.cubicles) expect(outside(c, pos)).toBe(true);
  });

  // A cubicle is a fixed-size room; the seat fan that puts extra concurrent sessions at one desk
  // (SEAT_DX/SEAT_DY in server/src/world/layout.ts) is not itself bounded by session count, so it has to
  // be wrapped to stay inside the room instead. 12 sessions is comfortably past both the room's
  // naive capacity along the old unwrapped diagonal (the 12th session used to land exactly on the
  // right wall) and the "two terminals is ordinary" case this codebase otherwise expects.
  it('keeps a dozen concurrent sessions at one desk strictly inside the cubicle, all at distinct positions', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha')];
    const sessions = Array.from({ length: 12 }, (_, i) => agent(`s${i}`, 'alpha'));
    const r = l.assign(sessions, [], [], projects);
    const c = r.cubicles.find((x) => x.projectId === '/w/alpha')!;
    const positions = sessions.map((s) => r.agents.find((a) => a.id === s.id)!.position);
    for (const pos of positions) expect(strictlyInside(c, pos)).toBe(true);
    const distinct = new Set(positions.map((p) => `${p.x},${p.y}`));
    expect(distinct.size).toBe(positions.length);
  });

  it('never lets a cubicle cross the divider or spill outside the map', () => {
    const l = new Layout();
    const projects = Array.from({ length: 6 }, (_, i) => proj(`p${i}`, `/w/p${i}`));
    const r = l.assign([], [], [], projects);
    for (const c of r.cubicles) {
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.y).toBeGreaterThanOrEqual(0);
      expect(c.x + c.w).toBeLessThanOrEqual(r.map.dividerX);
      expect(c.y + c.h).toBeLessThanOrEqual(r.map.height);
    }
  });

  // A cubicle with no reachable doorway is a defect, not a cosmetic issue (a user could never walk
  // in to reach that project's desk). Six projects span two cubicle rows and more than one column,
  // so this exercises both the horizontal corridor between columns and the vertical one between
  // rows, not just a single row of doors all opening onto the same strip.
  it('keeps the tile outside every doorway walkable, and every doorway reachable through the corridors', () => {
    const l = new Layout();
    const projects = Array.from({ length: 6 }, (_, i) => proj(`p${i}`, `/w/p${i}`));
    const r = l.assign([], [], [], projects);
    for (const c of r.cubicles) {
      const out = doorOutward(c);
      expect(isWallTile(r.cubicles, out.x, out.y)).toBe(false);
    }
    const seen = reachableFrom(r.cubicles, r.map.dividerX, r.map.height, doorOutward(r.cubicles[0]));
    for (const c of r.cubicles) {
      const out = doorOutward(c);
      expect(seen.has(`${out.x},${out.y}`)).toBe(true);
    }
  });

  // Before live discovery, the project list was fixed at boot, so deskSeats (one entry per
  // project path, see seatsFor) was bounded by however many projects the server started with.
  // Once projects can appear and disappear on their own (server/src/projects/projectWatcher.ts), an
  // unpruned deskSeats would grow by one entry for every project the process ever saw across its
  // whole lifetime, never shrinking. Reaching into the private field with `as any` here is the
  // same pattern the rest of this suite would use if it needed to -- there is no public way to
  // observe this array's size, which is exactly the point: nothing outside Layout should ever
  // need to.
  it('prunes desk seats for projects that have left, so the structure does not grow across churn', () => {
    const l = new Layout();
    for (let i = 0; i < 500; i++) {
      const projects = [proj(`p${i}`, `/w/p${i}`)];
      l.assign([agent('s', `p${i}`)], [], [], projects);
    }
    expect((l as unknown as { deskSeats: unknown[] }).deskSeats.length).toBe(1);
  });

  it('keeps identical seat assignments for a project across an unrelated project list change', () => {
    const l = new Layout();
    const projects = [proj('alpha', '/w/alpha'), proj('beta', '/w/beta')];
    const before = l.assign([agent('s1', 'alpha'), agent('s2', 'alpha')], [], [], projects);
    const s1Before = before.agents.find((a) => a.id === 's1')!.position;
    const s2Before = before.agents.find((a) => a.id === 's2')!.position;

    // beta leaves the workspace; alpha's own seats must land exactly where they did before,
    // proving the prune above touches only the entries whose project actually disappeared.
    const after = l.assign([agent('s1', 'alpha'), agent('s2', 'alpha')], [], [], [proj('alpha', '/w/alpha')]);
    expect(after.agents.find((a) => a.id === 's1')!.position).toEqual(s1Before);
    expect(after.agents.find((a) => a.id === 's2')!.position).toEqual(s2Before);
  });
});
