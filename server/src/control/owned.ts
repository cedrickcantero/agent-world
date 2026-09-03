import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function ownedPath(claudeHome: string): string {
  return join(claudeHome, 'agent-world', 'owned.json');
}

export async function readOwned(claudeHome: string): Promise<string[]> {
  try {
    const raw = JSON.parse(await readFile(ownedPath(claudeHome), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is string => typeof x === 'string');
  } catch {
    return [];
  }
}

export async function writeOwned(claudeHome: string, ids: string[]): Promise<void> {
  const p = ownedPath(claudeHome);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(ids, null, 2));
}
