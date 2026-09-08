import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SessionSummary } from '@agent-world/shared';
import type { FileFacts } from './summarize.js';

/** One cached summary, with the facts about the file it was built from. */
export interface CacheEntry extends FileFacts {
  summary: SessionSummary;
}

/** Keyed by absolute transcript path. */
export type IndexCache = Record<string, CacheEntry>;

/**
 * Whether a value read back from the cache file is an entry the index can actually use.
 *
 * The file is JSON this process wrote, but it is still a plain file on a disk that anything can
 * truncate, hand-edit, or half write, so what comes back is unknown data and is treated as such.
 * This matters far more than the shape of the check suggests. A single `null` entry used to throw
 * inside isFresh (which guarded `!== undefined` and then read `.mtimeMs`), and a null `summary`
 * used to throw at the indexer's sort. Either throw escaped scan(), so refresh() rejected, the
 * poisoned entry had already been latched into the in-memory cache, the repaired cache was never
 * written back, and every scan of every future run failed the same way: an empty session list,
 * for ever, with nothing said. Validating here, at the one place unknown data enters, is what makes
 * that unreachable rather than merely unlikely.
 *
 * Every required field of SessionSummary is checked, not only the two the old crashes went through:
 * a partially valid summary would reach the client and the panel would render it, and the point of
 * a validation boundary is that what passes it is usable.
 */
export function isCacheEntry(value: unknown): value is CacheEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.mtimeMs !== 'number' || typeof entry.size !== 'number') return false;
  const s = entry.summary;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  const summary = s as Record<string, unknown>;
  return typeof summary.sessionId === 'string'
    && typeof summary.cwd === 'string'
    && typeof summary.project === 'string'
    && typeof summary.startedAt === 'number'
    && typeof summary.endedAt === 'number'
    && typeof summary.durationMs === 'number'
    && typeof summary.bytes === 'number';
}

/**
 * Whether a cached summary can be reused for the file as it stands now.
 *
 * mtime alone would be enough almost always. Size is checked too because a transcript is appended
 * to rather than replaced, and two writes inside the same millisecond are ordinary for an agent
 * mid-turn: without size, the second one would be missed for as long as the cache lived.
 *
 * Shape is re-checked here rather than assumed from the type, and the result is a type predicate so
 * the caller keeps a checked entry instead of asserting one with `!`. readCache already drops
 * anything malformed, so this is belt and braces for a cache that reached the index some other way,
 * and it costs a handful of typeof checks per file per scan.
 */
export function isFresh(entry: CacheEntry | undefined, file: FileFacts): entry is CacheEntry {
  return isCacheEntry(entry) && entry.mtimeMs === file.mtimeMs && entry.size === file.size;
}

/**
 * Loads the cache, or an empty one. Never throws: a cache is a rebuildable optimisation, and
 * refusing to start because it is missing or corrupt would trade a slow first scan for no server.
 *
 * Entries are validated one by one and the bad ones are dropped rather than the whole file being
 * thrown away, so one corrupt line's worth of damage costs one transcript a re-read instead of all
 * of them. `onDiscarded` reports how many went, which is how the indexer knows to write the
 * repaired cache back even when nothing else about this scan changed: without that, a file holding
 * a malformed entry for a transcript that no longer exists would be re-read and re-discarded on
 * every run for ever, silently.
 */
export async function readCache(path: string, onDiscarded?: (count: number) => void): Promise<IndexCache> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const cache: IndexCache = {};
    let discarded = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isCacheEntry(value)) cache[key] = value;
      else discarded++;
    }
    if (discarded > 0) onDiscarded?.(discarded);
    return cache;
  } catch {
    return {};
  }
}

/**
 * Writes the cache atomically: a temporary file in the same directory, then a rename. A crash
 * partway through leaves the previous cache intact rather than a truncated one that would then be
 * discarded on the next read. Rename is atomic within a filesystem, which is why the temporary
 * file has to be a sibling and not in the system temp directory.
 *
 * The temporary name is unique as well as a sibling, for the reason eventLog.writeLines() gives for
 * its own: DATA_DIR defaults to ~/.agent-world whatever the port, and index.ts tells the user to
 * start a second server on another port when the first one is in use, so two processes pointed at
 * the same directory is a documented way to run this. A fixed `${path}.tmp` would have each of them
 * truncating and renaming the same path from under the other, which is exactly how invalid JSON
 * gets renamed into place as the cache.
 */
export async function writeCache(path: string, cache: IndexCache): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(cache), 'utf8');
    await rename(tmp, path);
  } catch (e) {
    // Unique names mean a failed write leaves litter behind rather than overwriting its own
    // leftovers next time, so clean up after ourselves. Best effort: the file may never have been
    // created, and the original failure is the one worth reporting.
    await unlink(tmp).catch(() => {});
    throw e;
  }
}
