import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTasks } from '../../src/claude/tasks.js';

describe('readTasks', () => {
  it('reads tasks sorted by numeric id and ignores lock files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tasks-'));
    await mkdir(join(root, 's1'));
    await writeFile(join(root, 's1', '.lock'), '');
    await writeFile(join(root, 's1', '10.json'), JSON.stringify({ id: '10', subject: 'ten', status: 'pending' }));
    await writeFile(join(root, 's1', '2.json'), JSON.stringify({ id: '2', subject: 'two', status: 'completed', activeForm: 'Doing two' }));
    expect(await readTasks(root, 's1')).toEqual([
      { id: '2', subject: 'two', status: 'completed', activeForm: 'Doing two' },
      { id: '10', subject: 'ten', status: 'pending' },
    ]);
  });
  it('returns empty when the session has no task dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tasks-'));
    expect(await readTasks(root, 'nope')).toEqual([]);
  });
  it('coerces an unknown or missing status to pending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tasks-'));
    await mkdir(join(root, 's2'));
    await writeFile(join(root, 's2', '1.json'), JSON.stringify({ id: '1', subject: 'bogus status', status: 'bogus' }));
    await writeFile(join(root, 's2', '2.json'), JSON.stringify({ id: '2', subject: 'no status' }));
    expect(await readTasks(root, 's2')).toEqual([
      { id: '1', subject: 'bogus status', status: 'pending' },
      { id: '2', subject: 'no status', status: 'pending' },
    ]);
  });
});
