import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Task } from '@agent-world/shared';

const STATUSES = new Set(['pending', 'in_progress', 'completed']);

export async function readTasks(tasksRoot: string, sessionId: string): Promise<Task[]> {
  const dir = join(tasksRoot, sessionId);
  let files: string[];
  try { files = await readdir(dir); } catch { return []; }
  const out: Task[] = [];
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const raw = JSON.parse(await readFile(join(dir, f), 'utf8'));
      const t: Task = {
        id: String(raw.id ?? f.replace('.json', '')),
        subject: String(raw.subject ?? ''),
        status: STATUSES.has(raw.status) ? raw.status : 'pending',
      };
      if (typeof raw.activeForm === 'string') t.activeForm = raw.activeForm;
      out.push(t);
    } catch { /* skip */ }
  }
  return out.sort((a, b) => Number(a.id) - Number(b.id));
}
