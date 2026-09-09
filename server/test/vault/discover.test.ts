import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverVaults } from '../../src/vault/discover.js';

describe('discoverVaults', () => {
  it('reads vault paths from the obsidian registry and skips missing dirs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vaults-'));
    await mkdir(join(root, 'Notes'));
    const reg = join(root, 'obsidian.json');
    await writeFile(reg, JSON.stringify({ vaults: { a: { path: join(root, 'Notes'), ts: 1 }, b: { path: join(root, 'Gone'), ts: 2 } } }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await discoverVaults(reg);
    expect(out).toEqual([{ id: 'Notes', name: 'Notes', path: join(root, 'Notes'), noteCount: 0 }]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
  it('uses the override list instead of the registry when given', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vaults-'));
    await mkdir(join(root, 'A'));
    await mkdir(join(root, 'B'));
    const out = await discoverVaults('/nonexistent/obsidian.json', `${join(root, 'B')}:${join(root, 'A')}`);
    expect(out.map((v) => v.id)).toEqual(['A', 'B']);
  });
  it('returns empty when the registry is missing and no override', async () => {
    expect(await discoverVaults('/nonexistent/obsidian.json')).toEqual([]);
  });
});
