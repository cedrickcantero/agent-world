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
    } catch {
      this.state = { events: [], read: new Set() };
      this.lines = 0;
      return;
    }
    const lines = text.split('\n').filter((l) => l.trim());
    this.lines = lines.length;
    this.state = foldLog(lines);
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
    // compaction is done, cap what remains to the most recent LOG_MAX_LINES events and drop the
    // read markers that no longer point at a surviving event, same as compact() already does.
    const events = compacted.events.length > LOG_MAX_LINES
      ? compacted.events.slice(compacted.events.length - LOG_MAX_LINES)
      : compacted.events;
    const alive = new Set(events.map((e) => e.id));
    const read = new Set([...compacted.read].filter((id) => alive.has(id)));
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
