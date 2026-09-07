import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldEvent } from '@agent-world/shared';
import { LOG_MAX_LINES } from '../../src/history/log.js';
import { EventLog } from '../../src/history/eventLog.js';

const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: T0, ...over,
});

async function logIn(name = 'events.jsonl') {
  const dir = await mkdtemp(join(tmpdir(), 'aw-log-'));
  const path = join(dir, name);
  return { path, log: new EventLog(path, { now: () => T0 }) };
}

describe('EventLog', () => {
  it('starts empty when there is no file', async () => {
    const { log } = await logIn();
    await log.load();
    expect(log.events()).toEqual([]);
    expect(log.readIds()).toEqual([]);
  });

  it('holds what it appended', async () => {
    const { log } = await logIn();
    await log.load();
    await log.append(event({ id: 'a' }));
    expect(log.events().map((e) => e.id)).toEqual(['a']);
  });

  // The whole point: read state has to outlive the process, or a refresh replays events you cleared.
  it('survives a restart, events and read state alike', async () => {
    const { path, log } = await logIn();
    await log.load();
    await log.append(event({ id: 'a' }));
    await log.append(event({ id: 'b' }));
    await log.markRead('a');

    const second = new EventLog(path, { now: () => T0 });
    await second.load();
    expect(second.events().map((e) => e.id)).toEqual(['a', 'b']);
    expect(second.isRead('a')).toBe(true);
    expect(second.isRead('b')).toBe(false);
  });

  it('ignores a second read marker for the same event', async () => {
    const { log } = await logIn();
    await log.load();
    await log.append(event({ id: 'a' }));
    await log.markRead('a');
    await log.markRead('a');
    expect(log.readIds()).toEqual(['a']);
  });

  it('creates the directory it writes into', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-log-'));
    const path = join(dir, 'nested', 'events.jsonl');
    const log = new EventLog(path, { now: () => T0 });
    await log.load();
    await log.append(event({ id: 'a' }));
    expect((await readFile(path, 'utf8')).trim().split('\n')).toHaveLength(1);
  });

  it('reads a log whose last line was half written', async () => {
    const { path, log } = await logIn();
    await writeFile(path, `${JSON.stringify(event({ id: 'a' }))}\n{"id":"b","kin`);
    await log.load();
    expect(log.events().map((e) => e.id)).toEqual(['a']);
  });

  // Compaction is what stops an append only file growing without bound.
  it('rewrites the file once it grows past the threshold', async () => {
    const { path, log } = await logIn();
    await log.load();
    for (let i = 0; i <= LOG_MAX_LINES; i++) await log.append(event({ id: `e${i}` }));
    const written = (await readFile(path, 'utf8')).trim().split('\n');
    expect(written.length).toBeLessThanOrEqual(LOG_MAX_LINES);
    expect(log.events()).toHaveLength(LOG_MAX_LINES + 1);
  });

  // History is a convenience, never a precondition. An unwritable log costs persistence, not the
  // world, and it says so once rather than once per event.
  it('keeps working in memory when the file cannot be written, warning once', async () => {
    const warnings: string[] = [];
    const log = new EventLog('/proc/definitely/not/writable/events.jsonl', { now: () => T0, warn: (l) => warnings.push(l) });
    await log.load();
    await log.append(event({ id: 'a' }));
    await log.append(event({ id: 'b' }));
    expect(log.events().map((e) => e.id)).toEqual(['a', 'b']);
    expect(warnings).toHaveLength(1);
  });
});
