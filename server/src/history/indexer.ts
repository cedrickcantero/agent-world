import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { SessionSummary } from '@agent-world/shared';
import { parseEntry, type Entry } from '../claude/entry.js';
import { isFresh, readCache, writeCache, type IndexCache } from './cache.js';
import { summarize } from './summarize.js';

/** How much of each end of a transcript is read. Big enough to clear the queue-operation records
 *  and hook attachments that open a real transcript, small enough that a thousand files is cheap. */
export const CHUNK = 64 * 1024;

export interface SessionIndexOptions {
  claudeHome: string;
  cachePath: string;
}

/**
 * Turns the transcripts under $CLAUDE_HOME/projects into summaries, reading only the ends of each
 * file and reusing a cache for the ones that have not changed.
 *
 * The two rules this exists to honour: never decode a project path from the encoded directory name
 * (lossy, and it has produced paths that do not exist), and never read a whole transcript (853MB
 * across about a thousand files on a real machine).
 */
export class SessionIndex {
  private cache: IndexCache = {};
  private latest: SessionSummary[] = [];
  private failures = 0;
  private warnedCache = false;

  constructor(private opts: SessionIndexOptions, private warn: (line: string) => void = console.warn) {}

  get parseFailures(): number { return this.failures; }
  sessions(): SessionSummary[] { return [...this.latest]; }

  /**
   * Reads the first and last CHUNK bytes of a file. A property rather than a method so a test can
   * replace it to prove a cached file was never touched, which is the guarantee that makes a
   * thousand-file scan viable.
   */
  readChunks = async (path: string, size: number): Promise<{ head: string; tail: string }> => {
    const handle = await open(path, 'r');
    try {
      const headLen = Math.min(CHUNK, size);
      const head = Buffer.alloc(headLen);
      await handle.read(head, 0, headLen, 0);
      // Overlapping is fine and simpler than special casing a small file: for anything under 2 * CHUNK
      // the tail simply repeats part of the head, and the last complete line is the same either way.
      const tailLen = Math.min(CHUNK, size);
      const tail = Buffer.alloc(tailLen);
      await handle.read(tail, 0, tailLen, Math.max(0, size - tailLen));
      return { head: head.toString('utf8'), tail: tail.toString('utf8') };
    } finally {
      await handle.close();
    }
  };

  async refresh(): Promise<SessionSummary[]> {
    this.cache = Object.keys(this.cache).length ? this.cache : await readCache(this.opts.cachePath);
    const next: IndexCache = {};
    const out: SessionSummary[] = [];
    this.failures = 0;

    for (const path of await this.transcripts()) {
      let facts;
      try {
        const s = await stat(path);
        facts = { mtimeMs: s.mtimeMs, size: s.size };
      } catch {
        this.failures++;
        continue;
      }
      const cached = this.cache[path];
      if (isFresh(cached, facts)) {
        next[path] = cached!;
        out.push(cached!.summary);
        continue;
      }
      try {
        const { head, tail } = await this.readChunks(path, facts.size);
        const summary = summarize(basename(path, '.jsonl'), entriesIn(head), lastEntryIn(tail), facts);
        next[path] = { ...facts, summary };
        out.push(summary);
      } catch {
        // One unreadable transcript is a gap in a list, never a reason to abandon the rest, the same
        // posture parseFailures already takes for notes.
        this.failures++;
      }
    }

    this.cache = next;
    // A cache that cannot be written is a slow next start, never a reason to lose the scan that has
    // already succeeded. Warned about once per run rather than once per refresh: an unwritable data
    // directory is a permanent condition for that run, and one line about it is information while
    // one line per refresh is noise. Same posture the notification sink takes.
    try {
      await writeCache(this.opts.cachePath, next);
    } catch (e) {
      if (!this.warnedCache) {
        this.warnedCache = true;
        this.warn(`agent-world: history index cache is off for this run: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Newest first: a history list is read top down and the most recent session is the one you are
    // most likely to want.
    this.latest = out.sort((a, b) => b.endedAt - a.endedAt);
    return this.latest;
  }

  private async transcripts(): Promise<string[]> {
    const root = join(this.opts.claudeHome, 'projects');
    let dirs: string[];
    try {
      dirs = await readdir(root);
    } catch {
      return [];
    }
    const paths: string[] = [];
    for (const dir of dirs) {
      let files: string[];
      try {
        files = await readdir(join(root, dir));
      } catch {
        continue;
      }
      for (const f of files) if (f.endsWith('.jsonl')) paths.push(join(root, dir, f));
    }
    return paths;
  }
}

/** Every entry a chunk yields, in order, skipping the lines parseEntry does not recognise. The head
 *  is scanned rather than indexed because the first useful entry is rarely the first line. */
function entriesIn(chunk: string): Entry[] {
  const out: Entry[] = [];
  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue;
    // parseEntry calls JSON.parse without a guard, so it THROWS on a partial line rather than
    // returning null. Chunks are byte slices, not line aligned, so every transcript larger than one
    // chunk ends its head and begins its tail mid-line by construction: a fragment here is the
    // normal case, not an error. Without this catch the throw escapes to refresh(), which drops the
    // whole file and counts it as a parse failure, so the index would be empty for essentially
    // every real transcript while every small fixture still passed.
    let entry: Entry | null = null;
    try {
      entry = parseEntry(line);
    } catch {
      continue;
    }
    if (entry) out.push(entry);
  }
  return out;
}

/** The last entry a tail chunk yields. The first line of a tail is usually a fragment of a line that
 *  began before the chunk did, which parseEntry rejects, so scanning to the end is what finds it. */
function lastEntryIn(chunk: string): Entry | null {
  const entries = entriesIn(chunk);
  return entries.length ? entries[entries.length - 1] : null;
}
