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
  private warnedWalk = false;
  /** Set when readCache dropped a malformed entry, so the repaired cache is written back even if
   *  this scan changed nothing else. See scan(). */
  private cacheRepaired = false;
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
    if (!Object.keys(this.cache).length) {
      // A malformed entry is dropped as it is read (see cache.ts). Remembering that it happened is
      // what gets the repaired cache back onto disk: an entry for a transcript that has since been
      // deleted would otherwise change nothing about this scan, so `changed` below would be false,
      // the file would never be rewritten, and every future run would read and discard it again.
      this.cache = await readCache(this.opts.cachePath, () => { this.cacheRepaired = true; });
    }

    // The directory walk happens BEFORE the counters are reset, so a walk that fails leaves the
    // previous pass's numbers, cache and session list exactly as they were.
    const walk = await this.transcripts();
    if (!walk.complete) {
      // A readdir that fails is NOT "there are no transcripts", and the two used to be
      // indistinguishable: an empty result meant an empty `next`, `changed` was true because the
      // entry count differed, and writeCache overwrote a perfectly good cache with {}. The session
      // list went blank with unreadable: 0, saying nothing, and the next scan paid a full cold
      // rebuild of every file. Keeping what we already have is the only honest answer to "I could
      // not look". Warned once per run, the same posture as the unwritable cache below: a
      // permission problem on CLAUDE_HOME is a permanent condition for the run, and one line about
      // it is information while one line per minute is noise.
      if (!this.warnedWalk) {
        this.warnedWalk = true;
        this.warn(`agent-world: could not read all of ${join(this.opts.claudeHome, 'projects')}, keeping the history index as it was`);
      }
      return this.latest;
    }

    const next: IndexCache = {};
    const out: SessionSummary[] = [];
    this.unreadableCount = 0;
    // Whether anything at all was summarised this pass. Every entry in `next` that was not
    // summarised here was copied unchanged from the previous cache, so no reads plus the same
    // number of entries means `next` is entry for entry what is already on disk.
    let summarised = 0;

    for (const path of walk.paths) {
      let facts;
      try {
        const s = await stat(path);
        facts = { mtimeMs: s.mtimeMs, size: s.size };
      } catch {
        this.unreadableCount++;
        continue;
      }
      const cached = this.cache[path];
      // isFresh is a type predicate that re-validates the entry's shape, so what lands in `next`
      // and in `out` here is a checked entry rather than an asserted one. It used to be `cached!`,
      // and a null entry in the cache file therefore threw its way out of the whole scan.
      if (isFresh(cached, facts)) {
        next[path] = cached;
        out.push(cached.summary);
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

    const changed = summarised > 0 || this.cacheRepaired || Object.keys(next).length !== Object.keys(this.cache).length;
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
        // Only once the repair is actually on disk. A failed write leaves the flag set so the next
        // scan tries again rather than leaving the malformed entry there until a restart.
        this.cacheRepaired = false;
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

  /**
   * Every transcript under $CLAUDE_HOME/projects, and whether the walk actually got to look at all
   * of it.
   *
   * `complete` is the whole reason this returns an object. An empty list has two utterly different
   * meanings, "this machine has no history yet" and "I could not read the directory", and the
   * caller has to be able to tell them apart before it decides to persist the result.
   *
   * Deliberately two levels deep and no deeper. `<sessionId>/subagents/*.jsonl` sits three levels
   * down and must NOT be indexed: a subagent is not a session anyone can resume, and there are 997
   * of those files against 110 real sessions on this machine, so a recursive walk would inflate the
   * list roughly tenfold. There is a test for it in indexer.test.ts; do not turn this into a
   * recursive walk without reading it.
   */
  private async transcripts(): Promise<{ paths: string[]; complete: boolean }> {
    const root = join(this.opts.claudeHome, 'projects');
    const top = await listDir(root);
    if (!top.ok) return { paths: [], complete: false };
    const paths: string[] = [];
    let complete = true;
    for (const dir of top.entries) {
      const inner = await listDir(join(root, dir));
      // One project directory we cannot list is a hole in the result, not an empty result: say so
      // rather than quietly dropping whatever it held from the cache we are about to write.
      if (!inner.ok) { complete = false; continue; }
      for (const f of inner.entries) if (f.endsWith('.jsonl')) paths.push(join(root, dir, f));
    }
    return { paths, complete };
  }
}

/**
 * One directory's entries, and whether the read is to be believed.
 *
 * `ok: false` means the read FAILED. A missing directory and a plain file where a directory was
 * expected are deliberately not failures, and the distinction is not pedantic: `~/.claude/projects`
 * simply does not exist on a machine that has never run Claude Code, and a stray `.DS_Store` sits
 * alongside the project directories on any Mac that has opened the folder in Finder. Treating
 * either as a failed walk would freeze the whole index for the run over something entirely normal.
 * A permission error or an IO error is the case that means "there is more here than I was allowed
 * to see", and that is the one the caller must not persist a cache from.
 */
async function listDir(path: string): Promise<{ entries: string[]; ok: boolean }> {
  try {
    return { entries: await readdir(path), ok: true };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return { entries: [], ok: code === 'ENOENT' || code === 'ENOTDIR' };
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
