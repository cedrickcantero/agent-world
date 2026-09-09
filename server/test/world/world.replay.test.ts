import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Agent, Note, Vault } from '@agent-world/shared';
import { WorldStore } from '../../src/world/world.js';

class FakeAgents extends EventEmitter { parseFailures = 0; list: Agent[] = []; agents() { return this.list; } }
class FakeVault extends EventEmitter {
  notes(): Note[] { return []; }
  links() { return []; }
  vaults(): Vault[] { return []; }
}

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id, kind: 'session', name: id, project: 'demo', cwd: '/w/demo',
  startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [],
  messageable: false, owned: true, spriteIndex: 0, position: { x: 0, y: 0 }, ...over,
});

function store(live: Agent[]) {
  const a = new FakeAgents(); a.list = live;
  const v = new FakeVault();
  return new WorldStore(a as any, v as any, [{ id: '/w/demo', name: 'demo', path: '/w/demo' }]);
}

describe('WorldStore.layoutFor', () => {
  it('positions an arbitrary agent set', () => {
    const s = store([agent('live1')]);
    const out = s.layoutFor([agent('ghost1'), agent('ghost2')]);
    expect(out.map((x) => x.id)).toEqual(['ghost1', 'ghost2']);
    for (const g of out) expect(g.position).not.toEqual({ x: 0, y: 0 });
    expect(out[0].position).not.toEqual(out[1].position);
  });

  // This is the reason WorldStore.replayLayout (the second Layout instance, see world.ts) exists
  // at all, and the reason this test cannot be the simple before/after snapshot() check it looks
  // like it should be.
  //
  // layoutFor never writes WorldStore.current, and snapshot() only ever returns the LayoutResult
  // cached there from the last real relayout. So calling snapshot() before layoutFor and again
  // right after compares that cache against itself -- it can never observe a seat getting
  // corrupted, because layoutFor's only effect (if it ran ghosts through the live Layout instance
  // instead of its own) would be inside Layout's own private groups/deskSeats/noteIndexCache,
  // which nothing here reads directly. The damage only shows up on the NEXT real relayout, when
  // the live agents get laid out again and the polluted seat state gets read back out. So this
  // test has to force one.
  //
  // A forced relayout by itself is still not enough. If the live agent list comes back from
  // agents() in the same order it went in, a from-scratch refill of a fully wiped desk happens to
  // land every live agent back on the exact seat index it started on (first agent to an empty
  // seat list lands on seat 0, second on seat 1, and so on) -- coincidentally reproducing the
  // right answer even from corrupted state, and hiding the bug. Reordering the live list before
  // the forced relayout is what defeats that coincidence, and it is not a contrived reorder:
  // AgentTracker keeps agents in a Map (server/src/claude/agentTracker.ts), so a session that
  // drops out and reconnects genuinely can come back in a different position in agents() than it
  // held before. A Layout whose live seats were left alone (replayLayout, the fix) is stable
  // across that reorder regardless of order; a Layout whose live seats were wiped out from under
  // it by a replay call (this.layout, the bug) rebuilds them in whatever order agents() now hands
  // back, and lands the two live agents on each other's former seats.
  it('does not move the live agents', () => {
    const a = new FakeAgents();
    const live1 = agent('live1');
    const live2 = agent('live2');
    a.list = [live1, live2];
    const v = new FakeVault();
    // Both live agents share one desk (the default agent() cwd matches this project's path), so a
    // shared seat array is actually in play, not two independent unrelated slots.
    const s = new WorldStore(a as any, v as any, [{ id: '/w/demo', name: 'demo', path: '/w/demo' }]);
    const before = s.snapshot().agents.map((x) => ({ id: x.id, ...x.position }));

    // A different, larger ghost set at the SAME desk: enough seats that a shared Layout instance
    // would have to evict the live occupants to make room for them.
    s.layoutFor([agent('ghost1'), agent('ghost2'), agent('ghost3'), agent('ghost4')]);

    // Force a genuine relayout, with the live agents handed back in a different order than they
    // went in -- see the comment above for why that reorder is what actually exposes the bug.
    a.list = [live2, live1];
    a.emit('upsert', live1);

    const after = s.snapshot().agents.map((x) => ({ id: x.id, ...x.position }));
    // Compare by id, not by list order: relayout output order legitimately follows agents()
    // order, and this test deliberately reordered it. What must not change is where each live
    // agent, by id, actually sits.
    const byId = (list: typeof before) => [...list].sort((x, y) => x.id.localeCompare(y.id));
    expect(byId(after)).toEqual(byId(before));
  });

  it('is stable across calls, so scrubbing does not reshuffle the ghosts', () => {
    const s = store([]);
    const first = s.layoutFor([agent('g1'), agent('g2')]);
    const second = s.layoutFor([agent('g1'), agent('g2')]);
    expect(second.map((a) => a.position)).toEqual(first.map((a) => a.position));
  });

  it('returns an empty list unchanged', () => {
    expect(store([]).layoutFor([])).toEqual([]);
  });
});
