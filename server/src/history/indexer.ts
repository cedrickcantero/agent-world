import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { SessionSummary } from '@agent-world/shared';
import { isFresh, readCache, writeCache, type IndexCache } from './cache.js';
import { foldFacts, type TranscriptFacts } from './facts.js';
import { summarize } from './summarize.js';

/** How much of each end of a transcript is read. Big enough to clear the queue-operation records
 *  and hook attachments that open a real transcript, small enough that a hundred files is cheap. */
export const CHUNK = 64 * 1024;

export interface SessionIndexOptions {
  claudeHome: string;
  cachePath: string;
}

/**
 * Turns the transcripts under $CLAUDE_HOME/projects into summaries, reading only the ends of each
 * file and reusing a cache for the ones that have not changed.
 *
 * The three rules this exists to honour: never decode a project path from the encoded directory
 * name (lossy, and it has produced paths that do not exist), never read a whole transcript (110
 * files totalling 440MB on a real machine, averaging about 4MB each), and take each field from
 * whatever record states it rather than from the three types parseEntry recognises (see facts.ts).
 */
export class SessionIndex {
  private cache: IndexCache = {};
  private latest: SessionSummary[] = [];
  private unreadableCount = 0;
  private warnedCache = false;
  /** The scan currently running, if any. See refresh() for why the guard lives in here. */
  private inFlight: Promise<SessionSummary[]> | null = null;

  constructor(private opts: SessionIndexOptions, private warn: (line: string) => void = console.warn) {}

  /** Transcripts this pass could not stat or read at all. NOT a count of parse failures, which is
   *  what this used to be called: a line that will not parse is skipped by design (chunk boundaries
   *  produce fragments constantly, so a fragment is the normal case), and a transcript whose ends
   *  state nothing useful is kept and dated by its mtime rather than counted. The old name promised
   *  a number nothing in here measures. */
  get unreadable(): number { return this.unreadableCount; }
  sessions(): SessionSummary[] { return [...this.latest]; }

  /**
   * Reads the first and last CHUNK bytes of a file. A property rather than a method so a test can
   * replace it to prove a cached file was never touched, which is the guarantee that makes a
   * hundred-file scan viable.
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

  /**
   * Scans, or joins the scan already running.
   *
   * The overlap guard lives HERE, inside the class, and not at the call site on purpose. It used to
   * live in the interval in index.ts, which left the startup refresh outside it: with a 1s poll a
   * second full scan began while the first was still running, both reached writeCache, and both
   * truncate and write the same `${path}.tmp` before renaming it over the real cache, so an
   * interleaved pair could rename invalid JSON into place. The failure counter was reset mid scan
   * too. A guard inside the object cannot be reintroduced by a new call site.
   */
  async refresh(): Promise<SessionSummary[]> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.scan().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async scan(): Promise<SessionSummary[]> {
    this.cache = Object.keys(this.cache).length ? this.cache : await readCache(this.opts.cachePath);
    const next: IndexCache = {};
    const out: SessionSummary[] = [];
    this.unreadableCount = 0;
    // Whether anything at all was summarised this pass. Every entry in `next` that was not
    // summarised here was copied unchanged from the previous cache, so no reads plus the same
    // number of entries means `next` is entry for entry what is already on disk.
    let summarised = 0;

    for (const path of await this.transcripts()) {
      let facts;
      try {
        const s = await stat(path);
        facts = { mtimeMs: s.mtimeMs, size: s.size };
      } catch {
        this.unreadableCount++;
        continue;
      }
      const cached = this.cache[path];
      if (isFresh(cached, facts)) {
        next[path] = cached!;
        out.push(cached!.summary);
        continue;
      }
      try {
        const chunks = await this.readChunks(path, facts.size);
        const summary = summarize(basename(path, '.jsonl'), headFacts(chunks.head), tailFacts(chunks.tail), facts);
        next[path] = { ...facts, summary };
        out.push(summary);
        summarised++;
      } catch {
        // One unreadable transcript is a gap in a list, never a reason to abandon the rest, the same
        // posture the note tracker's parseFailures already takes for notes.
        this.unreadableCount++;
      }
    }

    const changed = summarised > 0 || Object.keys(next).length !== Object.keys(this.cache).length;
    this.cache = next;
    // Written only when the scan actually found something new. Unconditional writes cost a full
    // JSON.stringify and a whole-file write of every summary on every pass, forever, for a
    // directory that mostly does not change; on the old shared 1s interval that was once a second
    // for as long as the server ran.
    //
    // A cache that cannot be written is a slow next start, never a reason to lose the scan that has
    // already succeeded. Warned about once per run rather than once per refresh: an unwritable data
    // directory is a permanent condition for that run, and one line about it is information while
    // one line per refresh is noise. Same posture the notification sink takes.
    if (changed) {
      try {
        await writeCache(this.opts.cachePath, next);
      } catch (e) {
        if (!this.warnedCache) {
          this.warnedCache = true;
          this.warn(`agent-world: history index cache is off for this run: ${e instanceof Error ? e.message : String(e)}`);
        }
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

/** The head chunk read forwards: the first record to state each field wins, because the head is
 *  where a session says what it is. */
function headFacts(chunk: string): TranscriptFacts {
  return foldFacts(chunk.split('\n'));
}

/**
 * The tail chunk, folded in BOTH directions, because the two questions it answers want opposite
 * ends of it. `at` must be the LAST timestamp in the file, since that is when the session ended.
 * The branch and the model are wanted from the first record that states one, exactly as in the
 * head, so that a tail whose final records are bare tool results still answers them. One fold
 * cannot do both, so this does two over an already sliced 64KB string.
 */
function tailFacts(chunk: string): TranscriptFacts {
  const lines = chunk.split('\n');
  const forwards = foldFacts(lines);
  const backwards = foldFacts([...lines].reverse());
  return { ...forwards, at: backwards.at };
}
