import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Agent, Note, ServerMessage, Vault } from '@agent-world/shared';
import { WorldStore } from '../../src/world/world.js';

class FakeAgents extends EventEmitter { parseFailures = 0; list: Agent[] = []; agents() { return this.list; } }
class FakeVault extends EventEmitter {
  notes(): Note[] { return []; }
  links() { return []; }
  vaults(): Vault[] { return []; }
}

const project = (name: string) => ({ id: `/w/${name}`, name, path: `/w/${name}` });

function store(projects: { id: string; name: string; path: string }[] = []) {
  const a = new FakeAgents();
  const v = new FakeVault();
  const s = new WorldStore(a as any, v as any, projects);
  const messages: ServerMessage[] = [];
  s.on('message', (m: ServerMessage) => messages.push(m));
  return { s, messages };
}

describe('WorldStore.setProjects', () => {
  it('puts a new project on the floor as a desk and a cubicle', () => {
    const { s } = store([project('one')]);
    s.setProjects([project('one'), project('two')]);
    const snap = s.snapshot();
    expect(snap.desks.map((d) => d.name).sort()).toEqual(['one', 'two']);
    expect(snap.cubicles).toHaveLength(2);
  });

  it('takes a desk away when its project is gone', () => {
    const { s } = store([project('one'), project('two')]);
    s.setProjects([project('one')]);
    expect(s.snapshot().desks.map((d) => d.name)).toEqual(['one']);
  });

  // The one that matters. relayout's own checks are the map's dimensions and whether an agent or a
  // note moved, and none of them can see a desk appear. With no agents and no notes at all, nothing
  // can move, so if the map message is not forced this emits nothing and the desk never arrives.
  //
  // The cubicle grid is 4 columns wide, so five starting projects already fill row 0 (four) and
  // open row 1 with one more. Adding a sixth project that sorts into that same, still-open row
  // reaches neither a new rightmost column nor a new row, so the map's width and height are
  // identical before and after. That isolates the final assertion to the forcing behavior alone;
  // with fewer starting projects, the block would still be filling its first row and the map
  // would grow for the ordinary reason, proving nothing about the id-blind checks relayout
  // normally makes.
  it('broadcasts the map even when nothing it usually watches has changed', () => {
    const filled = ['a', 'b', 'c', 'd', 'one'].map(project);
    const { s, messages } = store(filled);
    const before = s.snapshot().map;
    s.setProjects([...filled, project('two')]);
    const map = messages.find((m) => m.type === 'map');
    expect(map).toBeDefined();
    expect((map as any).desks.map((d: any) => d.name).sort()).toEqual(['a', 'b', 'c', 'd', 'one', 'two']);
    expect((map as any).cubicles).toHaveLength(6);
    // Proves the assertion above is not passing for the trivial reason that the map got bigger.
    expect(s.snapshot().map).toEqual(before);
  });

  it('says nothing when the list has not actually changed', () => {
    const { s, messages } = store([project('one')]);
    s.setProjects([project('one')]);
    expect(messages).toHaveLength(0);
  });
});
