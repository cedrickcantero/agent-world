import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'chokidar';
import { discoverProjects } from './projects.js';
import type { ProjectInput } from './layout.js';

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

  constructor(opts: ProjectWatcherOpts) {
    super();
    this.roots = [...opts.roots];
    this.usePolling = opts.usePolling ?? false;
    this.pollIntervalMs = opts.pollIntervalMs ?? 100;
    this.debounceMs = opts.debounceMs ?? 300;
  }

  async start(): Promise<void> {
    // The starting list, remembered but never emitted: index.ts has already discovered it and
    // handed it to the store, so emitting here would relayout the whole world on boot for nothing.
    this.last = key(await discoverProjects(this.roots));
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
    let projects: ProjectInput[];
    try {
      projects = await discoverProjects(this.roots);
    } catch (e) {
      // discoverProjects already swallows a missing or unreadable root, so reaching here means
      // something unexpected. The watcher keeps running: the next event tries again.
      console.warn('agent-world: project rescan failed:', e);
      return;
    }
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
 *  sorted by name. Two scans with the same key describe the same floor. */
const key = (projects: ProjectInput[]): string => projects.map((p) => p.id).join('\n');
