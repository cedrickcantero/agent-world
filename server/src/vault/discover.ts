import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Vault } from '@agent-world/shared';

async function isDir(p: string) { try { return (await stat(p)).isDirectory(); } catch { return false; } }

export async function discoverVaults(registryPath: string, override?: string): Promise<Vault[]> {
  let paths: string[] = [];
  if (override && override.trim()) {
    paths = override.split(':').map((p) => p.trim()).filter(Boolean);
  } else {
    try {
      const raw = JSON.parse(await readFile(registryPath, 'utf8'));
      paths = Object.values(raw.vaults ?? {}).map((v: any) => v?.path).filter((p): p is string => typeof p === 'string');
    } catch { return []; }
  }
  const out: Vault[] = [];
  for (const p of paths) {
    if (!(await isDir(p))) { console.warn(`agent-world: vault path missing, skipping: ${p}`); continue; }
    const id = basename(p);
    if (out.some((v) => v.id === id)) continue;
    out.push({ id, name: id, path: p, noteCount: 0 });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
