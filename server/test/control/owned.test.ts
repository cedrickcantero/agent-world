import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownedPath, readOwned, writeOwned } from '../../src/control/owned.js';

describe('owned', () => {
  it('round-trips ids and creates the directory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'owned-'));
    await writeOwned(home, ['a', 'b']);
    expect(await readOwned(home)).toEqual(['a', 'b']);
    expect(JSON.parse(await readFile(ownedPath(home), 'utf8'))).toEqual(['a', 'b']);
  });
  it('returns empty for a missing file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'owned-'));
    expect(await readOwned(home)).toEqual([]);
  });
  it('returns empty for malformed or wrongly shaped content', async () => {
    const home = await mkdtemp(join(tmpdir(), 'owned-'));
    await mkdir(join(home, 'agent-world'), { recursive: true });
    await writeFile(ownedPath(home), '{not json');
    expect(await readOwned(home)).toEqual([]);
    await writeFile(ownedPath(home), JSON.stringify({ a: 1 }));
    expect(await readOwned(home)).toEqual([]);
    await writeFile(ownedPath(home), JSON.stringify(['ok', 3, null]));
    expect(await readOwned(home)).toEqual(['ok']);
  });
});
