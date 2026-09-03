import { describe, it, expect } from 'vitest';
import type { Agent, Note, Vault } from '@agent-world/shared';
import { TILE } from '@agent-world/shared';
import { Layout } from '../src/layout.js';

const agent = (id: string, project: string, parentId?: string): Agent => ({
  id, kind: parentId ? 'subagent' : 'session', parentId, name: id, project, cwd: `/w/${project}`, startedAt: 0, lastActivityAt: 0,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 },
});
const note = (vaultId: string, relPath: string): Note => ({
  id: `${vaultId}/${relPath.replace(/\.md$/, '')}`, vaultId, title: relPath, folder: relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '', relPath, frontmatter: {}, position: { x: 0, y: 0 },
});
const vault = (id: string): Vault => ({ id, name: id, path: `/v/${id}`, noteCount: 0 });
const proj = (name: string, path: string) => ({ id: path, name, path });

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
    expect(r.desks[0].position).toEqual({ x: 2 * TILE + TILE / 2, y: 4 * TILE + TILE / 2 });
    expect(r.desks[1].position).toEqual({ x: 4 * TILE + TILE / 2, y: 4 * TILE + TILE / 2 });
    expect(r.desks[2].position).toEqual({ x: 6 * TILE + TILE / 2, y: 4 * TILE + TILE / 2 });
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
  // the second unreachable (pickNearest in agentLayer.ts breaks an exact tie in favour of the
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
});
