import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionSummary } from '@agent-world/shared';
import { isCacheEntry, isFresh, readCache, writeCache, type CacheEntry } from '../../src/history/cache.js';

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

  // The crash this guard exists for: isFresh used to check `entry !== undefined` and then read
  // entry.mtimeMs, so a null entry in the cache file threw its way out of the whole scan.
  it('rejects a null entry rather than throwing', () => {
    expect(isFresh(null as unknown as CacheEntry, { mtimeMs: 100, size: 4096 })).toBe(false);
  });

  it('rejects an entry with no summary', () => {
    const broken = { mtimeMs: 100, size: 4096 } as unknown as CacheEntry;
    expect(isFresh(broken, { mtimeMs: 100, size: 4096 })).toBe(false);
  });
});

describe('isCacheEntry', () => {
  it('accepts a well formed entry', () => {
    expect(isCacheEntry(entry())).toBe(true);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'nope'],
    ['a null summary', { mtimeMs: 1, size: 2, summary: null }],
    ['no summary at all', { mtimeMs: 1, size: 2 }],
    ['no mtimeMs', { size: 2, summary: summary() }],
    ['a string mtimeMs', { mtimeMs: '1', size: 2, summary: summary() }],
    ['a summary with no endedAt', { mtimeMs: 1, size: 2, summary: { ...summary(), endedAt: undefined } }],
    ['a summary with no sessionId', { mtimeMs: 1, size: 2, summary: { ...summary(), sessionId: 42 } }],
  ])('rejects %s', (_label, value) => {
    expect(isCacheEntry(value)).toBe(false);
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

  // The whole file used to be trusted once it parsed as an object. A single malformed entry then
  // threw out of the scan, and because the poisoned cache was latched in memory before the write,
  // the bad file stayed on disk and every scan of every future run failed identically.
  it('discards a malformed entry and keeps the rest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'index.json');
    await writeFile(path, JSON.stringify({
      '/a/good.jsonl': entry(),
      '/a/null.jsonl': null,
      '/a/nosummary.jsonl': { mtimeMs: 1, size: 2, summary: null },
      '/a/nomtime.jsonl': { size: 2, summary: summary() },
    }));
    expect(await readCache(path)).toEqual({ '/a/good.jsonl': entry() });
  });

  it('reports how many entries it discarded', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'index.json');
    await writeFile(path, JSON.stringify({ '/a/b.jsonl': null, '/a/c.jsonl': entry() }));
    const discarded: number[] = [];
    await readCache(path, (n) => discarded.push(n));
    expect(discarded).toEqual([1]);
  });

  it('says nothing when every entry is sound', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'index.json');
    await writeCache(path, { '/a/b.jsonl': entry() });
    const discarded: number[] = [];
    await readCache(path, (n) => discarded.push(n));
    expect(discarded).toEqual([]);
  });

  // The reason eventLog's rewrite already names its temporary file uniquely: DATA_DIR defaults to
  // ~/.agent-world whatever the port, and the server tells the user to start a second one on
  // another port, so two processes writing the same fixed `${path}.tmp` is a documented way to run
  // this. Overlapping writes must each swap in a whole valid file, never each other's halves.
  it('survives two overlapping writes, leaving one valid cache and no litter', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'index.json');
    const a = { '/a/one.jsonl': entry() };
    const b = { '/b/two.jsonl': entry({ mtimeMs: 200 }) };
    await Promise.all([writeCache(path, a), writeCache(path, b)]);
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(dir)).toEqual(['index.json']);
    const written = JSON.parse(await readFile(path, 'utf8'));
    expect([a, b]).toContainEqual(written);
  });

  it('creates the directory it is asked to write into', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-cache-'));
    const path = join(dir, 'nested', 'index.json');
    await writeCache(path, {});
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({});
  });
});
