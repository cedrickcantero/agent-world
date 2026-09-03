import { mkdtemp, mkdir, writeFile, appendFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function makeClaudeHome() {
  const home = await mkdtemp(join(tmpdir(), 'claude-home-'));
  await mkdir(join(home, 'sessions'));
  await mkdir(join(home, 'projects'));
  await mkdir(join(home, 'tasks'));
  return home;
}

export function encodeCwd(cwd: string) { return cwd.replace(/\//g, '-'); }

export async function writeSession(home: string, cwd: string, sessionId: string, lines: string[], mtimeMs?: number) {
  const dir = join(home, 'projects', encodeCwd(cwd));
  await mkdir(dir, { recursive: true });
  const p = join(dir, `${sessionId}.jsonl`);
  await writeFile(p, lines.map((l) => l + '\n').join(''));
  if (mtimeMs !== undefined) await utimes(p, mtimeMs / 1000, mtimeMs / 1000);
  return p;
}

export async function appendSession(path: string, lines: string[], mtimeMs?: number) {
  await appendFile(path, lines.map((l) => l + '\n').join(''));
  if (mtimeMs !== undefined) await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
}

export async function writeSubagent(home: string, cwd: string, sessionId: string, agentId: string, lines: string[], meta?: Record<string, unknown>, mtimeMs?: number) {
  const dir = join(home, 'projects', encodeCwd(cwd), sessionId, 'subagents');
  await mkdir(dir, { recursive: true });
  const p = join(dir, `agent-${agentId}.jsonl`);
  await writeFile(p, lines.map((l) => l + '\n').join(''));
  if (meta) await writeFile(join(dir, `agent-${agentId}.meta.json`), JSON.stringify(meta));
  if (mtimeMs !== undefined) await utimes(p, mtimeMs / 1000, mtimeMs / 1000);
  return p;
}

/** procStart is what readRegistry checks a pid against before it passes a socket path on, so any
 *  fixture that expects its socket path to survive has to state one and be paired with a matching
 *  procStartsFor (see FIXTURE_PROC_START). */
export const FIXTURE_PROC_START = 'Wed Sep  2 18:04:50 2026';

export async function writeRegistry(home: string, pid: number, sessionId: string, cwd: string, name?: string, messagingSocketPath?: string, procStart?: string) {
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, cwd, name, startedAt: 1000, kind: 'interactive', messagingSocketPath, procStart }));
}
