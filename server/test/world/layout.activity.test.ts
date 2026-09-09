import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Layout } from '../../src/world/layout.js';
import type { Agent, Note, Vault } from '@agent-world/shared';

const agentWith = (activity: unknown): Agent => ({
  id: 's1', kind: 'session', name: 'a', project: 'demo', cwd: '/w/demo',
  startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [],
  messageable: false, owned: true, spriteIndex: 0, position: { x: 0, y: 0 },
  ...(activity ? { activity } : {}),
} as Agent);

const vault: Vault = { id: 'v', name: 'v', path: '/vaults/v', noteCount: 1 };
const note: Note = { id: 'v/notes/one', vaultId: 'v', title: 'one', folder: 'notes', relPath: 'notes/one.md', frontmatter: {}, position: { x: 0, y: 0 } };

describe('Layout: activity paths', () => {
  it('turns a file activity on a note into a library activity', () => {
    const out = new Layout().assign([agentWith({ kind: 'files', path: '/vaults/v/notes/one.md', since: 5 })], [note], [vault]);
    expect(out.agents[0].activity).toEqual({ kind: 'library', noteId: 'v/notes/one', since: 5 });
  });

  it('leaves a file activity that is not a note alone, and never leaks the path', () => {
    const out = new Layout().assign([agentWith({ kind: 'files', path: '/w/demo/src/main.ts', since: 5 })], [note], [vault]);
    expect(out.agents[0].activity).toEqual({ kind: 'files', since: 5 });
  });

  it('leaves terminal and search activities untouched', () => {
    for (const kind of ['terminal', 'search'] as const) {
      const out = new Layout().assign([agentWith({ kind, since: 5 })], [note], [vault]);
      expect(out.agents[0].activity).toEqual({ kind, since: 5 });
    }
  });

  it('resolves a note in the second of two vaults', () => {
    const v2: Vault = { id: 'w', name: 'w', path: '/vaults/w', noteCount: 1 };
    const n2: Note = { id: 'w/deep/two', vaultId: 'w', title: 'two', folder: 'deep', relPath: 'deep/two.md', frontmatter: {}, position: { x: 0, y: 0 } };
    const out = new Layout().assign([agentWith({ kind: 'files', path: '/vaults/w/deep/two.md', since: 5 })], [note, n2], [vault, v2]);
    expect(out.agents[0].activity).toEqual({ kind: 'library', noteId: 'w/deep/two', since: 5 });
  });

  it('leaves an agent with no activity with no activity', () => {
    const out = new Layout().assign([agentWith(null)], [note], [vault]);
    expect(out.agents[0].activity).toBeUndefined();
  });

  it('resolves a note reached through a symlinked vault root', async () => {
    // Real directories, because pathKey calls realpathSync: a fake path resolves to itself and the
    // test would pass without proving anything. A vault reached through a symlink has to behave the
    // way a project reached through one already does, which is the whole reason pathKey exists.
    const base = await mkdtemp(join(tmpdir(), 'aw-vault-'));
    const real = join(base, 'real-vault');
    await mkdir(join(real, 'notes'), { recursive: true });
    await writeFile(join(real, 'notes', 'one.md'), '# one');
    const link = join(base, 'linked-vault');
    await symlink(real, link);

    const v: Vault = { id: 'v', name: 'v', path: real, noteCount: 1 };
    const n: Note = { id: 'v/notes/one', vaultId: 'v', title: 'one', folder: 'notes', relPath: 'notes/one.md', frontmatter: {}, position: { x: 0, y: 0 } };
    // The agent reports the path it actually opened, which came through the link.
    const touched = join(link, 'notes', 'one.md');

    const out = new Layout().assign([agentWith({ kind: 'files', path: touched, since: 5 })], [n], [v]);
    expect(out.agents[0].activity).toEqual({ kind: 'library', noteId: 'v/notes/one', since: 5 });
  });
});
