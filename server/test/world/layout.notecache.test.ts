import { describe, it, expect, vi } from 'vitest';
import type { Agent, Note, Vault } from '@agent-world/shared';

// A counting stub over the key builder pathKey wraps, not a fake vault or note: the point of
// this file is to prove noteIndex only ever pays for pathKey (and, through it, realpathSync --
// see paths.ts) once per distinct set of notes/vaults, not once per assign() call. vi.importActual
// keeps the real implementation underneath, so every existing behavior (including the symlink
// resolution layout.activity.test.ts already covers) is unchanged; only the call count is spied on.
vi.mock('../../src/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/paths.js')>('../../src/paths.js');
  return { ...actual, pathKey: vi.fn(actual.pathKey) };
});

import { pathKey } from '../../src/paths.js';
import { Layout } from '../../src/world/layout.js';

const pathKeyMock = pathKey as unknown as ReturnType<typeof vi.fn>;

const agentWith = (activity: unknown): Agent => ({
  id: 's1', kind: 'session', name: 'a', project: 'demo', cwd: '/w/demo',
  startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [],
  messageable: false, owned: true, spriteIndex: 0, position: { x: 0, y: 0 },
  ...(activity ? { activity } : {}),
} as Agent);

const vault: Vault = { id: 'v', name: 'v', path: '/vaults/v', noteCount: 1 };
const note: Note = { id: 'v/notes/one', vaultId: 'v', title: 'one', folder: 'notes', relPath: 'notes/one.md', frontmatter: {}, position: { x: 0, y: 0 } };

describe('Layout: note-path cache', () => {
  it('does not repeat note-path resolution on a second assign with the same notes and vaults', () => {
    // No agents: assignAgents also calls pathKey once per session (matching cwd against desks),
    // which is a separate cost this test is not about. An empty agent list isolates the count to
    // exactly what noteIndex's own note-path resolution spends.
    const layout = new Layout();
    layout.assign([], [note], [vault]);
    const callsAfterFirst = pathKeyMock.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0); // sanity: resolution actually ran once

    layout.assign([], [note], [vault]);
    const callsAfterSecond = pathKeyMock.mock.calls.length;

    // Without the cache this doubles (one more pathKey call per note, same as the first call);
    // with it, the second call is a pure cache hit and adds nothing.
    expect(callsAfterSecond).toBe(callsAfterFirst);
  });

  it('re-resolves, and resolves correctly, when a note is added to the same Layout instance', () => {
    const layout = new Layout();
    layout.assign([agentWith(null)], [note], [vault]);
    const callsAfterFirst = pathKeyMock.mock.calls.length;

    const note2: Note = { id: 'v/notes/two', vaultId: 'v', title: 'two', folder: 'notes', relPath: 'notes/two.md', frontmatter: {}, position: { x: 0, y: 0 } };
    const out = layout.assign(
      [agentWith({ kind: 'files', path: '/vaults/v/notes/two.md', since: 5 })],
      [note, note2],
      [vault],
    );
    const callsAfterSecond = pathKeyMock.mock.calls.length;

    // The cache must not serve the stale map built before note2 existed: more pathKey work
    // happened (the new note set was actually resolved)...
    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst);
    // ...and, more importantly, the newly added note actually resolves -- a cache that merely
    // avoided a crash but kept serving the old map would still leak the raw path here.
    expect(out.agents[0].activity).toEqual({ kind: 'library', noteId: 'v/notes/two', since: 5 });
  });

  it('re-resolves, and resolves correctly, when a vault moves to a new path', () => {
    const layout = new Layout();
    layout.assign([agentWith(null)], [note], [vault]);
    const callsAfterFirst = pathKeyMock.mock.calls.length;

    const movedVault: Vault = { ...vault, path: '/vaults/v-moved' };
    const out = layout.assign(
      [agentWith({ kind: 'files', path: '/vaults/v-moved/notes/one.md', since: 5 })],
      [note],
      [movedVault],
    );
    const callsAfterSecond = pathKeyMock.mock.calls.length;

    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst);
    expect(out.agents[0].activity).toEqual({ kind: 'library', noteId: 'v/notes/one', since: 5 });
  });
});
