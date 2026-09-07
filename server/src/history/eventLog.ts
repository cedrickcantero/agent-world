import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorldEvent } from '@agent-world/shared';
import { LOG_MAX_LINES, compact, foldLog, shouldCompact, type LogState } from './log.js';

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
  private readonly now: () => number;
  private readonly warn: (line: string) => void;

  constructor(private path: string, opts: { now?: () => number; warn?: (line: string) => void } = {}) {
    this.now = opts.now ?? Date.now;
    this.warn = opts.warn ?? ((line) => console.warn(line));
  }

  events(): WorldEvent[] { return [...this.state.events]; }
  readIds(): string[] { return [...this.state.read]; }
  isRead(id: string): boolean { return this.state.read.has(id); }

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
        await this.writeLines(this.state.events, this.state.read);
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
    await this.write(event);
  }

  async markRead(id: string): Promise<void> {
    if (this.state.read.has(id)) return;
    this.state.read.add(id);
    await this.write({ read: id, at: this.now() });
  }

  private async write(line: unknown): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, `${JSON.stringify(line)}\n`, 'utf8');
      this.lines++;
      if (shouldCompact(this.lines)) await this.rewrite();
    } catch (e) {
      // Warned once per run: an unwritable data directory is a permanent condition for that run, so
      // one line about it is information while one line per event is noise. Same posture the macOS
      // notification sink already takes.
      if (this.warned) return;
      this.warned = true;
      this.warn(`agent-world: the event log is memory only for this run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Rewrites the file from the compacted state, atomically. The in-memory events are deliberately
   * NOT trimmed to match: the process has them, and dropping what a running client may still be
   * showing to make a file smaller would be the wrong trade. The file catches up on the next start.
   */
  private async rewrite(): Promise<void> {
    const compacted = compact(this.state, this.now());
    // compact() only ages events out, and a burst of activity that all lands inside the retention
    // window (the common case for this test's fixed clock, and for any quiet period without a
    // thirty day gap) leaves it untouched. The file still has to stop growing, so once age based
    // compaction is done, cap what remains to the most recent events.
    //
    // The cap has to leave room for the read markers that ride along on top, or the body written
    // below is LOG_MAX_LINES events PLUS however many markers survived, which is over the line
    // count threshold again the instant this rewrite finishes. shouldCompact only looks at the
    // line count, so it would come back true immediately and every single append after this one
    // would pay for another full file rewrite, for the rest of the run, instead of the plain one
    // line append this is supposed to make cheap again. Reserving read.size worth of room up front
    // is what keeps the body (events + markers) at or under LOG_MAX_LINES, same as the cap alone
    // used to when nothing was ever marked read.
    const cap = Math.max(0, LOG_MAX_LINES - compacted.read.size);
    const events = compacted.events.length > cap
      ? compacted.events.slice(compacted.events.length - cap)
      : compacted.events;
    const alive = new Set(events.map((e) => e.id));
    const read = new Set([...compacted.read].filter((id) => alive.has(id)));
    await this.writeLines(events, read);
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
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, body.length ? `${body.join('\n')}\n` : '', 'utf8');
    await rename(tmp, this.path);
    this.lines = body.length;
  }
}
