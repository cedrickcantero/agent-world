import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionSummary } from '@agent-world/shared';
import { isFresh, readCache, writeCache, type CacheEntry } from '../../src/history/cache.js';

const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: 's1', cwd: '/w/demo', project: 'demo', startedAt: 0, endedAt: 1, durationMs: 1,
  bytes: 10, ...over,
});

const entry = (over: Partial<CacheEntry> = {}): CacheEntry =>
  ({ mtimeMs: 100, size: 4096, summary: summary(), ...over });

describe('isFresh', () => {
  it('reuses an entry whose file has not changed', () => {
    expect(isFresh(entry(), { mtimeMs: 100, size: 4096 })).toBe(true);
  });

  // An appended transcript keeps its inode and its name. mtime is the signal, and size is the
  // belt-and-braces for a write inside the same millisecond.
  it('rejects an entry whose file was written since', () => {
    expect(isFresh(entry(), { mtimeMs: 101, size: 4096 })).toBe(false);
  });

  it('rejects an entry whose file changed size at the same mtime', () => {
    expect(isFresh(entry(), { mtimeMs: 100, size: 8192 })).toBe(false);
  });

  it('rejects a missing entry', () => {
    expect(isFresh(undefined, { mtimeMs: 100, size: 4096 })).toBe(false);
  });
});

describe('readCache and writeCache', () => {
  it('round trips', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'index.json');
    const cache = { '/a/b.jsonl': entry() };
    await writeCache(path, cache);
    expect(await readCache(path)).toEqual(cache);
  });

  it('returns an empty cache when the file does not exist', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    expect(await readCache(join(dir, 'nope.json'))).toEqual({});
  });

  // A cache is a rebuildable optimisation. Refusing to start because it is corrupt would trade a
  // slow first scan for no server at all.
  it('returns an empty cache when the file is corrupt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'index.json');
    await writeFile(path, '{not json');
    expect(await readCache(path)).toEqual({});
  });

  // Written to a temporary name and renamed, so a crash mid-write leaves the previous cache intact
  // rather than a truncated one. Rename is atomic within a filesystem.
  it('leaves no temporary file behind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'index.json');
    await writeCache(path, { '/a/b.jsonl': entry() });
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(dir)).toEqual(['index.json']);
  });

  it('creates the directory it is asked to write into', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'nested', 'index.json');
    await writeCache(path, {});
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({});
  });
});
