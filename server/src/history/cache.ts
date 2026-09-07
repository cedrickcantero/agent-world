import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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
 * Whether a cached summary can be reused for the file as it stands now.
 *
 * mtime alone would be enough almost always. Size is checked too because a transcript is appended
 * to rather than replaced, and two writes inside the same millisecond are ordinary for an agent
 * mid-turn: without size, the second one would be missed for as long as the cache lived.
 */
export function isFresh(entry: CacheEntry | undefined, file: FileFacts): boolean {
  return entry !== undefined && entry.mtimeMs === file.mtimeMs && entry.size === file.size;
}

/**
 * Loads the cache, or an empty one. Never throws: a cache is a rebuildable optimisation, and
 * refusing to start because it is missing or corrupt would trade a slow first scan for no server.
 */
export async function readCache(path: string): Promise<IndexCache> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as IndexCache;
  } catch {
    return {};
  }
}

/**
 * Writes the cache atomically: a temporary file in the same directory, then a rename. A crash
 * partway through leaves the previous cache intact rather than a truncated one that would then be
 * discarded on the next read. Rename is atomic within a filesystem, which is why the temporary
 * file has to be a sibling and not in the system temp directory.
 */
export async function writeCache(path: string, cache: IndexCache): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(cache), 'utf8');
  await rename(tmp, path);
}
