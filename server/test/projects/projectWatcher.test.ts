import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectWatcher } from '../../src/projects/projectWatcher.js';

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

  // This only proves that IF a rescan runs for a file event, the key comparison in rescan() keeps
  // it from being emitted (the file changes nothing discoverProjects would find, so the scanned
  // key matches `last` and nothing is emitted). It does NOT prove a file event is kept from
  // triggering a rescan in the first place -- a mutated watcher that subscribed to chokidar's
  // catch-all `'all'` event instead of just addDir/unlinkDir would still pass this test, because
  // the extra rescan it runs would still find the same key and still stay quiet. The scan-count
  // tests below ('does not scan for a file appearing at the root' and 'does not scan for a
  // directory created deeper than the root') are what actually pin the listener filter and
  // depth:0, by counting scans instead of only watching for emissions.
  it('says nothing for a file appearing at the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    const changes = await start(root);

    await writeFile(join(root, 'notes.md'), 'hello');
    await new Promise((r) => setTimeout(r, 400));
    expect(changes).toEqual([]);
  });

  // Pins the addDir/unlinkDir-only listeners: a watcher subscribed to chokidar's catch-all 'all'
  // event instead would still pass every emission-based test above (the key comparison in
  // rescan() hides the extra rescan, see the comment above), but it would still have RUN a scan it
  // should not have. Counting discoverProjects calls tells "did not scan" apart from "scanned and
  // found nothing new", which watching only for emissions cannot do.
  it('does not scan for a file appearing at the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    watcher = new ProjectWatcher({ roots: [root], usePolling: true, pollIntervalMs: 30, debounceMs: 60 });
    let scans = 0;
    const real = watcher.discoverProjects;
    watcher.discoverProjects = async (roots: string[]) => { scans++; return real(roots); };
    await watcher.start();
    scans = 0; // start() itself scans once, to seed `last`; only what happens after counts here.

    await writeFile(join(root, 'notes.md'), 'hello');
    await new Promise((r) => setTimeout(r, 400));
    expect(scans).toBe(0);
  });

  // Pins depth: 0: without it, chokidar walks the entire tree under each root, and a directory
  // created two levels down (inside an already-discovered project, the way a git clone or an npm
  // install fills one after it is created) would be watched and would trigger a rescan of its own
  // -- reproduced by the reviewer against a real workspace of 16 repositories: 21 directories and
  // 5ms to ready with depth: 0, versus 8,535 directories and still not ready after 60 seconds
  // without it. Counting scans catches this the same way as the file test above: a key-comparison
  // test alone cannot tell "no rescan ran" from "a rescan ran and found nothing new".
  it('does not scan for a directory created deeper than the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    watcher = new ProjectWatcher({ roots: [root], usePolling: true, pollIntervalMs: 30, debounceMs: 60 });
    let scans = 0;
    const real = watcher.discoverProjects;
    watcher.discoverProjects = async (roots: string[]) => { scans++; return real(roots); };
    await watcher.start();
    scans = 0; // start() itself scans once, to seed `last`; only what happens after counts here.

    await mkdir(join(root, 'one', 'nested'));
    await new Promise((r) => setTimeout(r, 400));
    expect(scans).toBe(0);
  });

  it('starts and stops cleanly with no roots configured', async () => {
    watcher = new ProjectWatcher({ roots: [] });
    await watcher.start();
    await watcher.stop();
  });

  // Regression for the race described in rescan(): two scans can be in flight at once, and
  // discoverProjects's real readdir/stat/realpath I/O gives no guarantee the two resolve in the
  // order they started. Reproducing that through the real filesystem is not reliable (it depends on
  // exactly how the OS schedules two directory reads), so discoverProjects is replaced with a stub
  // that reproduces the interleaving on purpose: its first call is the slow one and only resolves
  // after its second call already has. Against the pre-fix code this fails: the slow, stale first
  // scan resolves last, finds its own snapshot differs from what the fast scan just set, and
  // overwrites it, so the watcher emits the stale list a second time.
  it('never lets a slow, stale rescan overwrite a fresher one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    watcher = new ProjectWatcher({ roots: [root], usePolling: true, pollIntervalMs: 20, debounceMs: 30 });
    const changes: { name: string }[][] = [];
    watcher.on('change', (projects: { name: string }[]) => changes.push(projects));
    await watcher.start();

    let call = 0;
    watcher.discoverProjects = async () => {
      call++;
      if (call === 1) {
        // The first rescan: started first, but kept waiting well past the second one's resolution.
        await new Promise((r) => setTimeout(r, 150));
        return [{ id: 'slow', name: 'slow', path: 'slow' }];
      }
      // The second rescan: started later, but settles almost immediately.
      await new Promise((r) => setTimeout(r, 10));
      return [{ id: 'fast', name: 'fast', path: 'fast' }];
    };

    // Two directory events spaced further apart than debounceMs, so each gets its own debounce
    // cycle and its own rescan, rather than coalescing into a single scan.
    await mkdir(join(root, 'trigger-a'));
    await new Promise((r) => setTimeout(r, 100));
    await mkdir(join(root, 'trigger-b'));

    // Comfortably past both the fast (10ms) and slow (150ms) stubbed scans.
    await new Promise((r) => setTimeout(r, 300));

    expect(changes).toHaveLength(1);
    expect(changes[0].map((p) => p.name)).toEqual(['fast']);
  });

  // Every other test in this file drives one change and stops. A watcher that could only ever
  // schedule once (for example, a bug that failed to reset something schedule() or rescan() reads)
  // would still pass all of those and be broken in production, where a workspace root sees more
  // than one project arrive over its lifetime.
  it('reports a second directory created after the first has already been reported', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    const changes = await start(root);

    await mkdir(join(root, 'one'));
    await until('one to be discovered', () => changes.length > 0);
    expect(changes.at(-1)!.map((p) => p.name)).toEqual(['one']);

    await mkdir(join(root, 'two'));
    await until('two to be discovered', () => changes.length > 1);
    expect(changes.at(-1)!.map((p) => p.name).sort()).toEqual(['one', 'two']);
  });

  // Regression for the exact bug this whole branch exists to remove: index.ts scans once to seed
  // the store, then used to let start() scan again independently to seed `last`. Nothing compared
  // the two, so a project created in the few milliseconds between them landed in `last` but not in
  // the store's list, and since only the key changing triggers an emission, the store's stale list
  // was never corrected. Passing the caller's own list into start() removes the second scan
  // entirely, which removes the disagreement by construction rather than reconciling it after the
  // fact.
  it('does not scan again when the caller supplies the starting list', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    await mkdir(join(root, 'two'));
    // Mirrors index.ts, which discovers the list itself (via its own call to discoverProjects,
    // not through the watcher) before the watcher exists, then hands start() that exact list.
    const seed = [
      { id: join(root, 'one'), name: 'one', path: join(root, 'one') },
      { id: join(root, 'two'), name: 'two', path: join(root, 'two') },
    ];
    watcher = new ProjectWatcher({ roots: [root], usePolling: true, pollIntervalMs: 30, debounceMs: 60 });
    let scans = 0;
    const real = watcher.discoverProjects;
    watcher.discoverProjects = async (roots: string[]) => { scans++; return real(roots); };
    const changes: { name: string }[][] = [];
    watcher.on('change', (projects: { name: string }[]) => changes.push(projects));

    await watcher.start(seed);
    // The one scan start() used to always run is exactly what created the two-scans-disagreeing
    // window; it must not happen at all when the caller already did the work.
    expect(scans).toBe(0);

    // The seeded list still has to work as a real baseline for future comparisons, not just be
    // accepted and ignored: a later, unrelated directory event must still produce a correct,
    // complete change.
    await mkdir(join(root, 'three'));
    await until('three to be discovered', () => changes.length > 0);
    expect(changes.at(-1)!.map((p) => p.name).sort()).toEqual(['one', 'three', 'two']);
  });

  // stop() sets `stopped` and nothing used to clear it, so a watcher that was stopped and started
  // again was silently dead forever after: rescan() checks `stopped` first and returns
  // immediately. Nothing restarts a watcher in production today, which is exactly why this stayed
  // latent instead of being caught by any existing test.
  it('can be started again after being stopped, and still reports a change', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roots-'));
    await mkdir(join(root, 'one'));
    const changes = await start(root);

    await mkdir(join(root, 'two'));
    await until('two to be discovered', () => changes.length > 0);

    await watcher!.stop();
    await watcher!.start();

    await mkdir(join(root, 'three'));
    await until('three to be discovered after a restart', () => changes.length > 1);
    expect(changes.at(-1)!.map((p) => p.name).sort()).toEqual(['one', 'three', 'two']);
  });
});
