import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultTracker } from '../../src/vault/vaultTracker.js';

async function makeVault(name: string) {
  const root = await mkdtemp(join(tmpdir(), 'vault-'));
  const p = join(root, name);
  await mkdir(join(p, 'wiki', 'entities'), { recursive: true });
  await mkdir(join(p, '.obsidian'));
  await writeFile(join(p, '.obsidian', 'app.md'), 'ignored');
  await writeFile(join(p, 'overview.md'), '# Overview\n[[wellspring]] [[missing]]');
  await writeFile(join(p, 'wiki', 'entities', 'wellspring.md'), '---\ntitle: WellSpring\n---\nSee [[overview]]');
  return { id: name, name, path: p, noteCount: 0 };
}

function waitFor(fn: () => boolean, ms = 5000) {
  return new Promise<void>((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => { if (fn()) { clearInterval(iv); res(); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout')); } }, 20);
  });
}

let tracker: VaultTracker | null = null;
afterEach(async () => { await tracker?.stop(); tracker = null; });

describe('VaultTracker', () => {
  it('scans notes, ignores dot dirs, counts per vault, resolves links', async () => {
    const v = await makeVault('Notes');
    tracker = new VaultTracker([v], { usePolling: true });
    await tracker.start();
    expect(tracker.notes().map((n) => n.id).sort()).toEqual(['Notes/overview', 'Notes/wiki/entities/wellspring']);
    expect(tracker.vaults()[0].noteCount).toBe(2);
    expect(tracker.links()).toEqual(expect.arrayContaining([
      { from: 'Notes/overview', to: 'Notes/wiki/entities/wellspring', resolved: true },
      { from: 'Notes/overview', to: 'missing', resolved: false },
      { from: 'Notes/wiki/entities/wellspring', to: 'Notes/overview', resolved: true },
    ]));
  });
  it('renders a body on demand with resolved links', async () => {
    const v = await makeVault('Notes');
    tracker = new VaultTracker([v], { usePolling: true });
    await tracker.start();
    const html = await tracker.body('Notes/wiki/entities/wellspring');
    expect(html).toContain('data-note-id="Notes/overview"');
    expect(await tracker.body('Notes/nope')).toBeNull();
  });
  it('picks up added and removed notes', async () => {
    const v = await makeVault('Notes');
    tracker = new VaultTracker([v], { usePolling: true });
    await tracker.start();
    await writeFile(join(v.path, 'new.md'), 'hello');
    await waitFor(() => tracker!.notes().some((n) => n.id === 'Notes/new'));
    await rm(join(v.path, 'new.md'));
    await waitFor(() => !tracker!.notes().some((n) => n.id === 'Notes/new'));
    expect(tracker.vaults()[0].noteCount).toBe(2);
  });
  // links() caches the per-vault note map instead of rebuilding it once per stored note. The cache
  // has to follow adds, edits and deletes, or the graph silently keeps resolving against notes that
  // are gone (or fails to resolve ones that just arrived).
  it('keeps the link graph correct across an add, an edit and a delete', async () => {
    const v = await makeVault('Notes');
    tracker = new VaultTracker([v], { usePolling: true });
    await tracker.start();
    expect(tracker.links().filter((l) => l.from === 'Notes/overview')).toEqual([
      { from: 'Notes/overview', to: 'Notes/wiki/entities/wellspring', resolved: true },
      { from: 'Notes/overview', to: 'missing', resolved: false },
    ]);

    await writeFile(join(v.path, 'missing.md'), '# Missing');
    await waitFor(() => tracker!.notes().some((n) => n.id === 'Notes/missing'));
    expect(tracker.links()).toContainEqual({ from: 'Notes/overview', to: 'Notes/missing', resolved: true });
    expect(tracker.vaults()[0].noteCount).toBe(3);

    await writeFile(join(v.path, 'overview.md'), '# Overview\n[[missing]]');
    await waitFor(() => tracker!.links().filter((l) => l.from === 'Notes/overview').length === 1);
    expect(tracker.links().filter((l) => l.from === 'Notes/overview')).toEqual([
      { from: 'Notes/overview', to: 'Notes/missing', resolved: true },
    ]);

    await rm(join(v.path, 'missing.md'));
    await waitFor(() => !tracker!.notes().some((n) => n.id === 'Notes/missing'));
    expect(tracker.links().filter((l) => l.from === 'Notes/overview')).toEqual([
      { from: 'Notes/overview', to: 'missing', resolved: false },
    ]);
    expect(tracker.vaults()[0].noteCount).toBe(2);
  });

  it('watches a vault whose root sits under a dot-prefixed ancestor directory', async () => {
    const dotRoot = await mkdtemp(join(tmpdir(), '.dot-vault-'));
    const p = join(dotRoot, 'Notes');
    await mkdir(join(p, '.obsidian'), { recursive: true });
    await writeFile(join(p, '.obsidian', 'app.md'), 'ignored');
    await writeFile(join(p, 'overview.md'), '# Overview');
    const v = { id: 'Notes', name: 'Notes', path: p, noteCount: 0 };
    tracker = new VaultTracker([v], { usePolling: true });
    await tracker.start();
    expect(tracker.notes().map((n) => n.id)).toEqual(['Notes/overview']);
    await writeFile(join(p, 'new.md'), 'hello');
    await waitFor(() => tracker!.notes().some((n) => n.id === 'Notes/new'));
    await writeFile(join(p, '.obsidian', 'workspace.md'), 'still ignored');
    await new Promise((r) => setTimeout(r, 300));
    expect(tracker.notes().some((n) => n.id === 'Notes/.obsidian/workspace')).toBe(false);
  });
});
