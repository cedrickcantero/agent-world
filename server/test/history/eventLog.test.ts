import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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

  // load() only skips the torn tail in memory. If the file on disk still ends with that
  // fragment, the next append writes its JSON straight after it with no newline in between,
  // fusing the fragment and the fresh event into one line neither this process nor a future
  // one can parse. That line then fails to parse on the next load and is dropped whole, so a
  // crash costs not just the originally truncated event but also the clean one appended after
  // recovery. Loading must therefore rewrite the file to drop the torn tail before anything
  // else can be appended after it.
  it('does not let a half written last line eat the next append', async () => {
    const { path, log } = await logIn();
    await writeFile(path, `${JSON.stringify(event({ id: 'a' }))}\n{"id":"b","kin`);
    await log.load();
    await log.append(event({ id: 'c' }));

    const second = new EventLog(path, { now: () => T0 });
    await second.load();
    expect(second.events().map((e) => e.id)).toEqual(['a', 'c']);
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

  // rewrite() caps events at LOG_MAX_LINES but then adds the surviving read markers on top of
  // that, so with R markers still alive the written body is LOG_MAX_LINES + R lines: still over
  // the threshold right after the very rewrite that was meant to fix that, so shouldCompact comes
  // back true immediately and every following append pays for a full file rewrite instead of a
  // plain one line append. Reproduced with read markers on events old enough to be trimmed away
  // by that same rewrite, the ordinary shape of a full log: something gets read, and later ages
  // out of the retained window while the marker is still sitting there.
  it('leaves the log in a state where the next append does not trigger another rewrite', async () => {
    const { path, log } = await logIn();
    await log.load();
    // LOG_MAX_LINES - 3 events plus 3 read markers on the oldest of them lands at exactly
    // LOG_MAX_LINES lines, one append short of the threshold.
    const n = LOG_MAX_LINES - 3;
    for (let i = 0; i < n; i++) await log.append(event({ id: `e${i}` }));
    await log.markRead('e0');
    await log.markRead('e1');
    await log.markRead('e2');

    // Tips the log over the threshold and triggers the one rewrite this whole flow needs.
    await log.append(event({ id: 'trigger' }));
    const afterRewrite = (await readFile(path, 'utf8')).trim().split('\n');
    expect(afterRewrite.length).toBeLessThanOrEqual(LOG_MAX_LINES);

    // A single further append has to be an ordinary one line append, not another full rewrite:
    // a rewrite regenerates the whole body from scratch (events, then markers) and so would
    // reorder or drop earlier lines, while a plain append can only ever add one line at the very
    // end. Checking the prefix is unchanged is a direct, black box way to tell the two apart.
    await log.append(event({ id: 'after' }));
    const afterNextAppend = (await readFile(path, 'utf8')).trim().split('\n');
    expect(afterNextAppend.length).toBeLessThanOrEqual(LOG_MAX_LINES);
    expect(afterNextAppend.length).toBe(afterRewrite.length + 1);
    expect(afterNextAppend.slice(0, afterRewrite.length)).toEqual(afterRewrite);
    expect(JSON.parse(afterNextAppend[afterNextAppend.length - 1]).id).toBe('after');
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

  // A missing file is the ordinary first run and says nothing. Anything else failing to read an
  // existing log (permission denied, the path being a directory, disk trouble) is not that, and
  // silently treating it the same way as "no history yet" hides a real problem: the user sees an
  // empty history with no explanation, unlike write() which already warns once for its own
  // failures. A directory in the log's place is a portable stand in for "exists but unreadable":
  // readFile on it fails with EISDIR, never ENOENT.
  it('warns once when load fails for a reason other than a missing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-log-'));
    const path = join(dir, 'events.jsonl');
    await mkdir(path);
    const warnings: string[] = [];
    const log = new EventLog(path, { now: () => T0, warn: (l) => warnings.push(l) });
    await log.load();
    expect(log.events()).toEqual([]);
    expect(log.readIds()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  // load() and write() share one warned flag on purpose: both failures point at the same
  // underlying problem (this path is not usable), and a run should say so once, not twice.
  it('does not warn twice when a write also fails after a load warning', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-log-'));
    const path = join(dir, 'events.jsonl');
    await mkdir(path);
    const warnings: string[] = [];
    const log = new EventLog(path, { now: () => T0, warn: (l) => warnings.push(l) });
    await log.load();
    await log.append(event({ id: 'a' }));
    expect(log.events().map((e) => e.id)).toEqual(['a']);
    expect(warnings).toHaveLength(1);
  });

  // append's dedupe is exercised here the same way markRead's already is above: appending
  // something under an id already held is a no-op, not a second copy.
  it('ignores an event whose id it already holds', async () => {
    const { log } = await logIn();
    await log.load();
    await log.append(event({ id: 'a', kind: 'turn:ended' }));
    await log.append(event({ id: 'a', kind: 'session:ended' }));
    expect(log.events()).toHaveLength(1);
    expect(log.events()[0].kind).toBe('turn:ended');
  });
});
