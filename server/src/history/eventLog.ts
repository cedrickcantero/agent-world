import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorldEvent } from '@agent-world/shared';
import { LOG_TARGET_LINES, compact, fitToBudget, foldLog, shouldCompact, type LogState } from './log.js';

/**
 * The event stream and what has been seen of it, kept on disk so both outlive the process.
 *
 * Append only, one JSON object per line, because an event arriving is the common case and appending
 * one line is the cheapest durable thing there is. Read markers are their own lines rather than a
 * mutation of the event, for the same reason: rewriting an earlier line would mean rewriting the
 * file on every read.
 *
 * The in-memory state is authoritative for reads. The file is how it survives a restart, and every
 * write to it is best effort: an unwritable log costs persistence, never the running world.
 */
export class EventLog {
  private state: LogState = { events: [], read: new Set() };
  private lines = 0;
  private warned = false;
  /**
   * Ids of events whose append is queued but has not written its line yet.
   *
   * append() pushes into state.events synchronously and only then queues the write, so a rewrite
   * triggered by an EARLIER queued write already sees, and writes, events whose own append job has
   * not run. Measured: three unawaited appends against a 10,000 line log produced 5,002 lines
   * holding 5,000 unique ids, because the first append's rewrite wrote all three and the other two
   * then appended themselves again. foldLog dedupes so this was waste rather than corruption, and
   * this set is the cheap way to stop paying for it without touching the queue's structure or
   * append()'s synchronous visibility: writeLines() forgets every id it has just written, and a
   * queued append that finds itself already forgotten has nothing left to do.
   *
   * Events only. Pairing read markers into the same set would let an append and a markRead for the
   * same id cancel each other out, which would lose a read marker to save a duplicated line.
   */
  private pending = new Set<string>();
  // The tail of the write queue. Every touch of the file goes through serialise() below, so no two
  // of them can ever be in flight at once. See that method for what happened without it.
  private tail: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly warn: (line: string) => void;

  constructor(private path: string, opts: { now?: () => number; warn?: (line: string) => void } = {}) {
    this.now = opts.now ?? Date.now;
    this.warn = opts.warn ?? ((line) => console.warn(line));
  }

  events(): WorldEvent[] { return [...this.state.events]; }
  readIds(): string[] { return [...this.state.read]; }
  isRead(id: string): boolean { return this.state.read.has(id); }

  /**
   * The newest `n` events, oldest first, without copying the rest.
   *
   * Exists because every caller of events() so far wanted a bounded tail of it and paid for the
   * whole array to get one: ws.ts replayed `events().slice(-50)` on every connect and reconnect,
   * copying up to thirty days of events plus a compaction cycle's worth (5,000 lines of headroom)
   * to keep fifty of them. Oldest first is the order the client's EventStore unshifts into, and the
   * order the file itself holds.
   */
  recent(n: number): WorldEvent[] {
    if (n <= 0) return [];
    const events = this.state.events;
    return events.length <= n ? [...events] : events.slice(events.length - n);
  }

  /**
   * Which of `ids` this log has marked read.
   *
   * The bounded half of the pair above, and the reason it exists is an asymmetry that was measured
   * rather than reasoned about: the replay was capped at fifty events while the read state sent
   * beside it was the WHOLE read set, in one frame, on every connect. In-memory read state is
   * pruned only by a rewrite, roughly once per five thousand writes, so on a heavy month that frame
   * was plausibly tens of thousands of ids.
   *
   * The client's semantics are unchanged: it learns the read state of every event it actually
   * receives, which is all it can use. EventStore.markRead adds an id to a set whether or not it
   * holds a matching event, so the ids for events that were never sent only ever grew a set nothing
   * read from.
   */
  readAmong(ids: Iterable<string>): string[] {
    const out: string[] = [];
    for (const id of ids) if (this.state.read.has(id)) out.push(id);
    return out;
  }

  /** Reads the log, or starts empty. A missing file is the ordinary first run, not an error. */
  async load(): Promise<void> {
    let text = '';
    try {
      text = await readFile(this.path, 'utf8');
    } catch (e) {
      this.state = { events: [], read: new Set() };
      this.lines = 0;
      // ENOENT is the ordinary first run and says nothing. Anything else failing to read an
      // EXISTING log (permission denied, a directory sitting where the file should be, disk
      // trouble) is a real problem: silently treating it the same as "no history yet" leaves the
      // user staring at an empty history with no idea why. Warned through the same flag write()
      // uses, so a run that hits both a bad load and a bad write only ever says so once.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT' && !this.warned) {
        this.warned = true;
        this.warn(`agent-world: could not read the event log, starting empty: ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
    const lines = text.split('\n').filter((l) => l.trim());
    this.lines = lines.length;
    this.state = foldLog(lines);

    // foldLog() only drops a half written final line IN MEMORY. If the file on disk still ends
    // with that fragment, the next append writes its JSON straight after it with no newline in
    // between, fusing the fragment and the fresh event into one line nobody can parse. That fused
    // line then fails to parse on the NEXT load and is dropped whole, so a crash would end up
    // costing not just the originally truncated event but also the clean one appended after
    // recovery, defeating the guarantee that a torn line loses only itself. Rewriting here, once,
    // before anything else can be appended after the torn tail, is what keeps that guarantee true.
    // Cheap enough not to worry about: this only runs once per load, and only after an unclean
    // shutdown left the file without a trailing newline.
    if (text.length > 0 && !text.endsWith('\n')) {
      try {
        // Through the queue like every other write, even though nothing else can be queued this
        // early: one door to the file is what makes "no two writes overlap" a property of the
        // class rather than of the order its callers happen to run in.
        await this.serialise(() => this.writeLines(this.state.events, this.state.read));
      } catch (e) {
        // Best effort, same as every other write here: the in-memory state folded above is
        // already correct regardless, so a failed repair costs a future crash the same
        // protection this one would have had, not anything about THIS run.
        if (!this.warned) {
          this.warned = true;
          this.warn(`agent-world: could not repair a torn last line in the event log: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  async append(event: WorldEvent): Promise<void> {
    if (this.state.events.some((e) => e.id === event.id)) return;
    this.state.events.push(event);
    this.pending.add(event.id);
    await this.write(event, event.id);
  }

  async markRead(id: string): Promise<void> {
    if (this.state.read.has(id)) return;
    this.state.read.add(id);
    await this.write({ read: id, at: this.now() });
  }

  /**
   * Runs `job` after every write already queued, and before every write queued after it.
   *
   * Nothing here is atomic on its own: write() awaits mkdir before it appends, and a rewrite awaits
   * a whole file write before it renames, so two writes issued in the same tick used to interleave
   * freely. Both of the log's callers issue exactly that: ws.ts's deliver() fires a `void`ed
   * append() for every event, and the event:read handler fires a `void`ed markRead() beside it.
   * Measured before this queue existed: three appends in one tick on a full log had all three
   * rewrite, all three write the same temporary file, and the second and third rename fail with
   * ENOENT because the first had already renamed it away. Worse than losing those writes, the
   * failure ran write()'s catch and burned the warn-once flag, so every genuinely unwritable-log
   * failure for the rest of the run was swallowed and the user was told the log was memory only
   * when it was not.
   *
   * The queue's own tail never rejects (jobs are chained onto it with their outcome flattened), so
   * one failed write cannot stop the ones behind it; the caller still sees its own rejection.
   */
  private serialise<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job, job);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async write(line: unknown, eventId?: string): Promise<void> {
    return this.serialise(async () => {
      // A rewrite that ran while this append sat in the queue has already written this event (see
      // the `pending` field). Appending it a second time costs a line the next fold would only
      // throw away.
      if (eventId !== undefined && !this.pending.delete(eventId)) return;
      try {
        await mkdir(dirname(this.path), { recursive: true });
        await appendFile(this.path, `${JSON.stringify(line)}\n`, 'utf8');
        this.lines++;
        if (shouldCompact(this.lines)) await this.rewrite();
      } catch (e) {
        // Warned once per run: an unwritable data directory is a permanent condition for that run,
        // so one line about it is information while one line per event is noise. Same posture the
        // macOS notification sink already takes. This flag is only worth anything because the
        // queue above removed the spurious rename failures that used to consume it.
        if (this.warned) return;
        this.warned = true;
        this.warn(`agent-world: the event log is memory only for this run: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  }

  /**
   * Rewrites the file from the compacted state, atomically, in three steps and in this order.
   *
   * 1. Drop events past the retention window. That is compact()'s whole job.
   * 2. ASSIGN THE PRUNED STATE BACK to this.state. The previous version built a pruned read set
   *    into a local and threw it away, so the in-memory read set grew forever while the file's
   *    event budget was computed by subtracting that set's size: history was destroyed in
   *    proportion to how much of it had been read (5,101 events all marked read recovered 1,006
   *    across a restart), and once the set passed the budget the file was written out empty. The
   *    events are assigned back too, so that pruning the read set to "the ids of surviving events"
   *    can never quietly un-read an event this process is still holding.
   * 3. Fit what remains into LOG_TARGET_LINES, newest first, each event charged for itself and for
   *    its own read marker. Nothing is reserved in advance and no marker evicts an event that is
   *    not its own.
   *
   * The budget trims the FILE only, never memory: the process has its events and dropping what a
   * running client may still be showing, to make a file smaller, would be the wrong trade. The
   * file catches up on the next start. The age based step above is different, and does apply to
   * memory: a thirty day old event is past anything a client replays or displays.
   */
  private async rewrite(): Promise<void> {
    this.state = compact(this.state, this.now());
    const kept = fitToBudget(this.state, LOG_TARGET_LINES);
    await this.writeLines(kept.events, kept.read);
  }

  /** Writes events and read markers as the file's whole new content, atomically (temp sibling
   *  then rename), and updates the line count to match what was actually written. Shared by the
   *  compacting rewrite and by load()'s self heal of a torn final line, which needs the exact same
   *  atomic swap but from the freshly folded state rather than a compacted one. */
  private async writeLines(events: WorldEvent[], read: Set<string>): Promise<void> {
    const body = [
      ...events.map((e) => JSON.stringify(e)),
      ...[...read].map((id) => JSON.stringify({ read: id, at: this.now() })),
    ];
    // Uniquely named, and a sibling of the target so the rename stays a same-filesystem atomic
    // swap. A single fixed `${path}.tmp` is not enough even with the write queue above: a second
    // server process pointed at the same DATA_DIR would write and rename the same path from under
    // this one. The name is the only thing that varies; the swap is unchanged.
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, body.length ? `${body.join('\n')}\n` : '', 'utf8');
      await rename(tmp, this.path);
    } catch (e) {
      // Unique names mean a failed rewrite leaves litter behind rather than overwriting its own
      // leftovers next time, so clean up after ourselves. Best effort: the file may never have
      // been created, and the original failure is the one worth reporting.
      await unlink(tmp).catch(() => {});
      throw e;
    }
    this.lines = body.length;
    // Everything just written is on disk, so any append still queued for one of these events would
    // only duplicate a line. Done here rather than in rewrite() because load()'s torn-line repair
    // writes through this method too, and the same reasoning holds for it.
    for (const e of events) this.pending.delete(e.id);
  }
}
