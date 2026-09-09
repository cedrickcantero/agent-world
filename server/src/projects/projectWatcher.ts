import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'chokidar';
import { discoverProjects as discoverProjectsImpl } from './projects.js';
import type { ProjectInput } from '../world/layout.js';

export interface ProjectWatcherOpts {
  roots: string[];
  /** Use chokidar's polling backend instead of native fs events. Default false. Tests set it true
   *  for the same reason VaultTracker's tests do: native events are not reliably prompt on macOS
   *  inside a test, and a suite that sleeps hoping for one is a suite that flakes. */
  usePolling?: boolean;
  /** Poll interval in ms, only used when usePolling is true. Default 100. */
  pollIntervalMs?: number;
  /** How long a burst of directory events must be quiet before re-scanning. Default 300. */
  debounceMs?: number;
}

/**
 * Watches each configured workspace root for a project appearing or disappearing directly inside
 * it, and emits the newly discovered list.
 *
 * Everything else in the world is already live: sessions are polled once a second and notes are
 * watched. Projects were the one thing read at startup and never again, so a project created after
 * the server booted had no desk and no cubicle, and since an agent with no cubicle has nowhere to
 * walk, it also never used any of the furniture.
 */
export class ProjectWatcher extends EventEmitter {
  private readonly watchers: FSWatcher[] = [];
  private readonly roots: string[];
  private readonly usePolling: boolean;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private timer: NodeJS.Timeout | null = null;
  private last: string | null = null;
  private stopped = false;
  /** Bumped at the start of every rescan and compared again after the await. See rescan() for why
   *  this exists: a property rather than a bare counter closed over the call, so it survives being
   *  read back after `this` has moved on to a newer scan. */
  private generation = 0;

  /**
   * The real scan, reassigned from the imported implementation. A property rather than a plain call
   * so a test can replace it with a stub that resolves on its own schedule, the same way
   * SessionIndex.readChunks is a replaceable property rather than a call to a free function: proving
   * the race in rescan() means controlling which of two concurrent scans resolves first, and nothing
   * about the real filesystem can be told to do that on demand.
   */
  discoverProjects: (roots: string[]) => Promise<ProjectInput[]> = discoverProjectsImpl;

  constructor(opts: ProjectWatcherOpts) {
    super();
    this.roots = [...opts.roots];
    this.usePolling = opts.usePolling ?? false;
    this.pollIntervalMs = opts.pollIntervalMs ?? 100;
    this.debounceMs = opts.debounceMs ?? 300;
  }

  async start(seedProjects?: ProjectInput[]): Promise<void> {
    // A watcher that was stopped and started again used to stay silently dead: stop() sets
    // `stopped` and nothing ever cleared it, so rescan() kept returning immediately forever.
    // Nothing restarts a watcher today, but there is no reason the next thing that does should
    // have to know about a flag this class owns and never resets.
    this.stopped = false;
    // The starting list, remembered but never emitted: index.ts has already discovered it and
    // handed it to the store, so emitting here would relayout the whole world on boot for nothing.
    //
    // When the caller already ran its own discovery, it can hand that exact list in as
    // seedProjects instead of letting this method scan a second time. The two scans used to be
    // independent: a project created in the few milliseconds between index.ts's scan and this
    // one landed in this method's `last` but not in the list the store had already been given,
    // and since only the key changing triggers an emission, nothing would ever tell the store
    // about it -- the store's stale list and this method's fresher one simply never disagreed
    // loudly enough to be noticed. Reusing the caller's own list removes the second scan
    // entirely, so there is nothing left for it to disagree with.
    this.last = key(seedProjects ?? await this.discoverProjects(this.roots));
    await Promise.all(this.roots.map((root) => new Promise<void>((resolve) => {
      const w = watch(root, {
        ignoreInitial: true,
        // Only the root's own children. Without this chokidar walks the entire tree, which for a
        // workspace of real repositories means watching every file in every node_modules.
        depth: 0,
        ...(this.usePolling ? { usePolling: true, interval: this.pollIntervalMs } : {}),
      });
      // Directories only. A file written at the top of a workspace root is not a project, and
      // reacting to one would relayout the world every time anything at all was saved there.
      w.on('addDir', () => this.schedule());
      w.on('unlinkDir', () => this.schedule());
      // A root that cannot be watched is skipped rather than fatal, matching how discoverProjects
      // already treats a root that has been deleted or made unreadable. The other roots keep
      // working, which is the whole reason PROJECT_DIRS takes a list.
      w.on('error', (e) => console.warn(`agent-world: cannot watch project root ${root}:`, e));
      w.on('ready', () => resolve());
      this.watchers.push(w);
    })));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await Promise.all(this.watchers.map((w) => w.close()));
    this.watchers.length = 0;
    // A watcher can fire once more between "this.timer cleared" above and the close() it raced
    // against resolving: that call reaches schedule() (stopped is only checked in rescan(), not in
    // schedule()) and sets a fresh this.timer. Harmless on its own, since rescan() checks stopped
    // and returns before touching anything, but it would leave a live handle on this instance that
    // stop() never accounted for. Clearing again after the watchers are actually closed catches it.
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /** Restarts the quiet period. A git clone writes a directory and then fills it, so the events
   *  arrive in a burst and only the settled result is worth a scan. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.rescan(); }, this.debounceMs);
    // Never hold the process open for a scan that has not been asked for yet.
    this.timer.unref?.();
  }

  private async rescan(): Promise<void> {
    if (this.stopped) return;
    // Claimed synchronously, before the only await in this method, so it is unique to this call no
    // matter how many rescans are in flight at once.
    //
    // Why this is needed at all: schedule() only tracks the debounce timer, not whether a rescan is
    // already running. The naive version of this method nulled the timer and awaited
    // discoverProjects with nothing else guarding it, so a filesystem event arriving during that
    // await went straight to schedule() and armed a new timer immediately. That timer can fire, and
    // a second rescan() can start, before the first one's discoverProjects has resolved.
    // discoverProjects does per-root readdir/stat/realpath I/O, so nothing guarantees the two calls
    // resolve in the order they started: the second (newer) one can finish first. If both were
    // allowed to apply their result unconditionally, the sequence is: scan B (newer) resolves,
    // updates `last` and emits the current truth; scan A (older, slower) resolves after it, sees its
    // own stale snapshot differs from the now-current `last`, and "wins" by overwriting `last` and
    // emitting the STALE list. The floor would regress to a state that is no longer true and stay
    // wrong until some unrelated filesystem event happened to correct it. Comparing the generation
    // after the await is what stops a slow, stale scan from ever being treated as the current one.
    const gen = ++this.generation;
    let projects: ProjectInput[];
    try {
      projects = await this.discoverProjects(this.roots);
    } catch (e) {
      // discoverProjects already swallows a missing or unreadable root, so reaching here means
      // something unexpected. The watcher keeps running: the next event tries again.
      console.warn('agent-world: project rescan failed:', e);
      return;
    }
    // A newer rescan started (and claimed a higher generation) while this one was awaiting I/O.
    // Whatever this call found is superseded no matter how accurate it is: do not touch `last` and
    // do not emit, or a stale result could win the race described above.
    if (gen !== this.generation) return;
    if (this.stopped) return;
    const next = key(projects);
    // Most directory events are not a project arriving: a build directory, a rename inside one, a
    // temporary directory from a tool. Comparing keeps the world still for all of them.
    if (next === this.last) return;
    this.last = next;
    this.emit('change', projects);
  }
}

/** Identity of a discovered list: the ids, in the order discoverProjects returns them, which is
 *  sorted by name. Two scans with the same key describe the same floor.
 *
 *  Joining on a newline assumes no project id contains one. A path can technically contain a
 *  newline, in which case two different lists could join to the same string; this is accepted
 *  rather than designed around, since a project directory named with a newline in it is not a case
 *  worth spending a real delimiter or a structural comparison on. */
const key = (projects: ProjectInput[]): string => projects.map((p) => p.id).join('\n');
