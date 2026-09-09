import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Agent, Note, NoteLink, Vault } from '@agent-world/shared';
import { WorldStore } from '../../src/world/world.js';

class FakeAgents extends EventEmitter { parseFailures = 0; list: Agent[] = []; agents() { return this.list; } }
class FakeVault extends EventEmitter {
  n: Note[] = []; v: Vault[] = []; l: NoteLink[] = [];
  linkCalls = 0; vaultCalls = 0;
  notes() { return this.n; }
  links() { this.linkCalls++; return this.l; }
  vaults() { this.vaultCalls++; return this.v; }
}

const agent = (id: string, project = 'p'): Agent => ({ id, kind: 'session', name: id, project, cwd: `/w/${project}`, startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 } });
const note = (name: string): Note => ({ id: `V/${name}`, vaultId: 'V', title: name, folder: '', relPath: `${name}.md`, frontmatter: {}, position: { x: 0, y: 0 } });
const vault = (noteCount: number): Vault => ({ id: 'V', name: 'V', path: '/v', noteCount });

describe('WorldStore', () => {
  it('emits agent:upsert with a position for a new agent', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    const msgs: any[] = [];
    store.on('message', (m) => msgs.push(m));
    a.list = [agent('s1')];
    a.emit('upsert', a.list[0]);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].type).toBe('agent:upsert');
    expect(msgs[0].agent.position.x).toBeGreaterThan(0);
    expect(store.snapshot().agents[0].id).toBe('s1');
  });
  it('emits a map message when a new project row moves nothing but grows the map, or when items move', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    const msgs: any[] = [];
    store.on('message', (m) => msgs.push(m));
    a.list = Array.from({ length: 30 }, (_, i) => agent(`s${i}`, 'p1'));
    a.emit('upsert', a.list[0]);
    a.list = [...a.list, agent('t', 'p2')];
    a.emit('upsert', a.list[30]);
    const last = msgs[msgs.length - 1];
    expect(['map', 'agent:upsert']).toContain(last.type);
    if (last.type === 'map') expect(last.agents.length).toBe(31);
  });
  it('forwards tail and remove', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    const msgs: any[] = [];
    store.on('message', (m) => msgs.push(m));
    a.list = [agent('s1')];
    a.emit('upsert', a.list[0]);
    a.emit('tail', 's1', [{ kind: 'text', text: 'hi', at: 1 }]);
    a.list = [];
    a.emit('remove', 's1');
    expect(msgs.map((m) => m.type)).toEqual(['agent:upsert', 'agent:tail', 'agent:remove']);
    expect(store.snapshot().agents).toEqual([]);
  });
  // Notes are laid out in title order, so adding one between two siblings moves the sibling and the
  // relayout takes the map branch instead of the note delta. The map message is therefore the
  // common path for a note change and must carry the graph, or the client keeps stale links,
  // stale per-vault counts and a stale parse-failure count until a reload.
  it('carries links, vaults and parseFailures on a map message caused by a note landing between siblings', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    v.n = [note('a'), note('c')];
    v.v = [vault(2)];
    const store = new WorldStore(a as any, v as any);
    const msgs: any[] = [];
    store.on('message', (m) => msgs.push(m));
    v.n = [note('a'), note('b'), note('c')];
    v.v = [vault(3)];
    v.l = [{ from: 'V/b', to: 'V/a', resolved: true }];
    a.parseFailures = 2;
    v.emit('note:upsert', v.n[1]);
    const last = msgs[msgs.length - 1];
    expect(last.type).toBe('map');
    expect(last.notes.map((n: Note) => n.id)).toEqual(['V/a', 'V/b', 'V/c']);
    expect(last.links).toEqual([{ from: 'V/b', to: 'V/a', resolved: true }]);
    expect(last.vaults[0].noteCount).toBe(3);
    expect(last.parseFailures).toBe(2);
  });

  it('carries the current parseFailures on a map message caused by an agent change', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    const msgs: any[] = [];
    store.on('message', (m) => msgs.push(m));
    a.list = Array.from({ length: 30 }, (_, i) => agent(`s${i}`, 'p1'));
    a.emit('upsert', a.list[0]);
    a.parseFailures = 7;
    a.list = [...a.list, agent('t', 'p2')];
    a.emit('upsert', a.list[30]);
    const maps = msgs.filter((m) => m.type === 'map');
    expect(maps.length).toBeGreaterThan(0);
    expect(maps[maps.length - 1].parseFailures).toBe(7);
  });

  // vault.links() is O(N^2) over the whole graph (41.6 ms at 246 notes / 2470 links) and agent
  // upserts fire about once per second per live agent, so recomputing it on an agent-only change
  // blocks the event loop for a large fraction of every second.
  it('does not recompute the vault link graph for an agent-only change', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    v.n = [note('a')]; v.v = [vault(1)];
    const store = new WorldStore(a as any, v as any);
    store.snapshot();
    const linkCalls = v.linkCalls;
    a.list = [agent('s1')];
    a.emit('upsert', a.list[0]);
    a.list = [...a.list, agent('s2')];
    a.emit('upsert', a.list[1]);
    a.emit('remove', 's1');
    expect(v.linkCalls).toBe(linkCalls);
  });

  it('recomputes the vault link graph when notes change', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    v.n = [note('a')]; v.v = [vault(1)];
    const store = new WorldStore(a as any, v as any);
    store.snapshot();
    const linkCalls = v.linkCalls;
    v.n = [note('a'), note('b')];
    v.v = [vault(2)];
    v.l = [{ from: 'V/b', to: 'V/a', resolved: true }];
    v.emit('note:upsert', v.n[1]);
    expect(v.linkCalls).toBeGreaterThan(linkCalls);
    expect(store.snapshot().links).toEqual([{ from: 'V/b', to: 'V/a', resolved: true }]);
    expect(store.snapshot().vaults[0].noteCount).toBe(2);
  });

  it('includes parseFailures and map in the snapshot', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    a.parseFailures = 3;
    const store = new WorldStore(a as any, v as any);
    expect(store.snapshot().parseFailures).toBe(3);
    expect(store.snapshot().map.width).toBe(51);
  });

  it('carries desks for the configured projects in the snapshot', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const projects = [{ id: '/w/p1', name: 'p1', path: '/w/p1' }];
    const store = new WorldStore(a as any, v as any, projects);
    const desks = store.snapshot().desks;
    expect(desks).toHaveLength(1);
    expect(desks[0]).toMatchObject({ id: '/w/p1', name: 'p1', path: '/w/p1' });
  });

  it('carries desks on a map message caused by a growing agent group', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const projects = [{ id: '/w/p1', name: 'p1', path: '/w/p1' }];
    const store = new WorldStore(a as any, v as any, projects);
    const msgs: any[] = [];
    store.on('message', (m) => msgs.push(m));
    // Growing a project group from empty to 30 agents in one relayout always crosses a row
    // boundary (ceil(30/8) = 4 rows vs 1), so the map itself grows and this is guaranteed to be a
    // 'map' message rather than a single agent:upsert delta.
    a.list = Array.from({ length: 30 }, (_, i) => agent(`s${i}`, 'other'));
    a.emit('upsert', a.list[0]);
    expect(msgs[0].type).toBe('map');
    expect(msgs[0].desks).toEqual(store.snapshot().desks);
  });

  it('carries a cubicle for the configured project in the snapshot', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const projects = [{ id: '/w/p1', name: 'p1', path: '/w/p1' }];
    const store = new WorldStore(a as any, v as any, projects);
    const cubicles = store.snapshot().cubicles;
    expect(cubicles).toHaveLength(1);
    expect(cubicles[0].projectId).toBe('/w/p1');
  });

  it('carries cubicles on a map message caused by a growing agent group', () => {
    const a = new FakeAgents(); const v = new FakeVault();
    const projects = [{ id: '/w/p1', name: 'p1', path: '/w/p1' }];
    const store = new WorldStore(a as any, v as any, projects);
    const msgs: any[] = [];
    store.on('message', (m) => msgs.push(m));
    a.list = Array.from({ length: 30 }, (_, i) => agent(`s${i}`, 'other'));
    a.emit('upsert', a.list[0]);
    expect(msgs[0].type).toBe('map');
    expect(msgs[0].cubicles).toHaveLength(1);
    expect(msgs[0].cubicles).toEqual(store.snapshot().cubicles);
  });
});
