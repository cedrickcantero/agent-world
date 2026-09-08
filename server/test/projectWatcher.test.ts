import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectWatcher } from '../src/projectWatcher.js';

let watcher: ProjectWatcher | null = null;
afterEach(async () => { await watcher?.stop(); watcher = null; });

// Polling, and a short debounce, for the same reason vaultTracker.test.ts polls: native fs events
// are not reliably prompt on macOS inside a test, and a suite that sleeps hoping for one flakes.
const start = async (root: string) => {
  watcher = new ProjectWatcher({ roots: [root], usePolling: true, pollIntervalMs: 30, debounceMs: 60 });
  const changes: { name: string }[][] = [];
  watcher.on('change', (projects: { name: string }[]) => changes.push(projects));
  await watcher.start();
  return changes;
};

// Waits for a condition rather than for a fixed duration, so a slow machine does not fail and a
// fast one does not wait. Fails loudly on timeout instead of letting the assertion below say
// something vaguer about an empty array.
async function until(what: string, cond: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('ProjectWatcher', () => {
  it('reports a project directory created after it started', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    const changes = await start(root);

    await mkdir(join(root, 'two'));
    await until('two to be discovered', () => changes.length > 0);
    expect(changes.at(-1)!.map((p) => p.name).sort()).toEqual(['one', 'two']);
  });

  it('reports a project directory that has gone away', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    await mkdir(join(root, 'two'));
    const changes = await start(root);

    await rm(join(root, 'two'), { recursive: true });
    await until('two to disappear', () => changes.length > 0);
    expect(changes.at(-1)!.map((p) => p.name)).toEqual(['one']);
  });

  // A git clone writes a directory and then fills it. Without the debounce that is one scan per
  // file written and one broadcast per scan, and the world relayouts dozens of times for one
  // arriving project.
  it('coalesces a burst into one change', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    const changes = await start(root);

    await mkdir(join(root, 'a'));
    await mkdir(join(root, 'b'));
    await mkdir(join(root, 'c'));
    await until('the burst to settle', () => changes.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(changes).toHaveLength(1);
    expect(changes[0].map((p) => p.name).sort()).toEqual(['a', 'b', 'c']);
  });

  // A file is not a project, and neither is a dotfile. Emitting for one would relayout the entire
  // world every time anything at all was written at the top of a workspace root.
  it('says nothing for a file appearing at the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    const changes = await start(root);

    await writeFile(join(root, 'notes.md'), 'hello');
    await new Promise((r) => setTimeout(r, 400));
    expect(changes).toEqual([]);
  });

  it('starts and stops cleanly with no roots configured', async () => {
    watcher = new ProjectWatcher({ roots: [] });
    await watcher.start();
    await watcher.stop();
  });
});
