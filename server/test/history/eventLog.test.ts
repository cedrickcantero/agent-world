import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldEvent } from '@agent-world/shared';
import { LOG_MAX_AGE_MS, LOG_MAX_LINES, LOG_TARGET_LINES } from '../../src/history/log.js';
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

/**
 * A loaded log whose file already holds `events` and a read marker for each id in `read`.
 *
 * Written in one go rather than appended a line at a time because every test below that is about
 * compaction needs a file of ten thousand lines to start from, and ten thousand real appends per
 * test is seconds of nothing. What load() folds from this file is byte for byte what it would have
 * folded from the same lines appended one by one.
 */
async function seeded(events: WorldEvent[], read: string[] = [], opts: { warn?: (l: string) => void } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-log-'));
  const path = join(dir, 'events.jsonl');
  const body = [
    ...events.map((e) => JSON.stringify(e)),
    ...read.map((id) => JSON.stringify({ read: id, at: T0 })),
  ];
  await writeFile(path, `${body.join('\n')}\n`);
  const log = new EventLog(path, { now: () => T0, ...opts });
  await log.load();
  return { path, log };
}

/** `n` events named e0..e(n-1), oldest first. */
const series = (n: number, over: Partial<WorldEvent> = {}) =>
  Array.from({ length: n }, (_, i) => event({ id: `e${i}`, ...over }));

const linesOf = async (path: string) => {
  const text = await readFile(path, 'utf8');
  return text.trim() ? text.trim().split('\n') : [];
};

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
  it('rewrites the file down to the low water mark once it passes the high one', async () => {
    const { path, log } = await seeded(series(LOG_MAX_LINES));
    expect(await linesOf(path)).toHaveLength(LOG_MAX_LINES);

    await log.append(event({ id: 'trigger' }));
    const written = await linesOf(path);
    expect(written.length).toBeGreaterThan(0);
    expect(written.length).toBeLessThanOrEqual(LOG_TARGET_LINES);
    // The file shrank; the process did not forget anything it was already holding.
    expect(log.events()).toHaveLength(LOG_MAX_LINES + 1);
  });

  // THE WORST BUG THIS FILE HAS HAD. The rewrite used to reserve room for the whole read set up
  // front (cap = LOG_MAX_LINES - read.size) while never assigning its pruned read set back to the
  // in-memory state, so the set grew forever and ate the event budget as it went: measured at
  // 5,101 events every one of them read, the file kept 2,012 lines and a restart recovered 1,006
  // of the 5,101, and once the read set passed the cap the whole log was written out as an empty
  // string with no warning. Reading your history must never be what deletes it.
  it('keeps a fully read log across a restart, however much of it has been read', async () => {
    const n = 5101;
    const { path, log } = await seeded(series(n), series(n).map((e) => e.id));
    await log.append(event({ id: 'trigger' }));

    const second = new EventLog(path, { now: () => T0 });
    await second.load();
    // Every kept event costs two lines, its own and its marker's, except the unread trigger at the
    // very end which costs one: 1 + 2 * 2499 = 4999 lines, one short of the budget.
    expect(second.events()).toHaveLength(LOG_TARGET_LINES / 2);
    expect(second.events().at(-1)!.id).toBe('trigger');
    expect(second.readIds()).toHaveLength(LOG_TARGET_LINES / 2 - 1);
    // A marker never outlives, and is never separated from, the event it belongs to.
    for (const e of second.events()) {
      expect(second.isRead(e.id)).toBe(e.id !== 'trigger');
    }
  });

  // The other half of the same bug: the pruned read set has to be assigned BACK. Without that the
  // in-memory set keeps a marker for every event that has ever been read, including ones aged out
  // of the log entirely, and grows for as long as the process runs.
  it('prunes the in-memory read set when a rewrite ages events out', async () => {
    const old = event({ id: 'old', at: T0 - LOG_MAX_AGE_MS - 1 });
    const { log } = await seeded([old, ...series(LOG_MAX_LINES - 2)], ['old']);
    await log.append(event({ id: 'trigger' }));

    expect(log.readIds()).toEqual([]);
    expect(log.isRead('old')).toBe(false);
    expect(log.events().some((e) => e.id === 'old')).toBe(false);
  });

  // The anti-thrash property, and the reason there are two water marks rather than one. The test
  // this replaces left exactly one append of margin and asserted only that the NEXT append was not
  // another rewrite, which the thrashing implementation passed: it rewrote to exactly its own
  // trigger and re-triggered one append later, measured at 20 rewrites over 20 appends. What the
  // low water mark actually buys is thousands of ordinary appends between rewrites, so that is
  // what is asserted. A rewrite regenerates the whole body from scratch, so an unchanged prefix
  // plus one new line per append is a black box way to tell "appended" from "rewritten".
  it('does not rewrite again for thousands of appends after one', async () => {
    const { path, log } = await seeded(series(LOG_MAX_LINES));
    await log.append(event({ id: 'trigger' }));
    const afterRewrite = await linesOf(path);
    expect(afterRewrite.length).toBeLessThanOrEqual(LOG_TARGET_LINES);

    const more = LOG_TARGET_LINES / 2;
    for (let i = 0; i < more; i++) await log.append(event({ id: `after${i}` }));

    const afterAppends = await linesOf(path);
    expect(afterAppends).toHaveLength(afterRewrite.length + more);
    expect(afterAppends.slice(0, afterRewrite.length)).toEqual(afterRewrite);
    expect(JSON.parse(afterAppends[afterAppends.length - 1]).id).toBe(`after${more - 1}`);
  });

  // Both of the log's callers fire writes without awaiting them: ws.ts's deliver() voids an
  // append() for every event and the event:read handler voids a markRead() beside it, so two
  // writes in one tick are routine rather than exotic. Before the write queue they interleaved,
  // and on a full log all of them rewrote, wrote the same ${path}.tmp and raced to rename it:
  // measured as ENOENT on the second and third rename, three events lost from the file, and, worst
  // of all, the warn-once flag burned by a failure that was the log's own fault, so every genuine
  // unwritable-log failure for the rest of the run was silent.
  it('does not corrupt the log, or burn the warning, when writes are issued in the same tick', async () => {
    const warnings: string[] = [];
    const { path, log } = await seeded(series(LOG_MAX_LINES), [], { warn: (l) => warnings.push(l) });

    await Promise.all([
      log.append(event({ id: 'x1' })),
      log.append(event({ id: 'x2' })),
      log.append(event({ id: 'x3' })),
    ]);

    expect(warnings).toEqual([]);
    const written = await linesOf(path);
    for (const line of written) expect(() => JSON.parse(line)).not.toThrow();
    const second = new EventLog(path, { now: () => T0 });
    await second.load();
    const ids = second.events().map((e) => e.id);
    expect(ids.slice(-3)).toEqual(['x1', 'x2', 'x3']);

    // Asserting the ids merely APPEAR passed happily while the file held them twice: append()
    // pushes into state.events synchronously and only then queues its write, so the rewrite the
    // first append triggered wrote all three events and the other two then appended themselves
    // again (measured: 5,002 lines holding 5,000 unique ids). foldLog dedupes, so it was waste
    // rather than corruption, and it is the file that has to be checked to see it at all.
    const eventIds = written.map((l) => JSON.parse(l)).filter((v) => typeof v.id === 'string').map((v) => v.id);
    expect(new Set(eventIds).size).toBe(eventIds.length);
  });

  // The replay used to copy the whole event array to keep the newest fifty of it, and the read
  // state sent beside it was the ENTIRE read set in one frame on every connect and reconnect. The
  // events side was capped and the read side was not, which is the asymmetry these two close.
  describe('bounded accessors', () => {
    it('returns the newest n events, oldest first', async () => {
      const { log } = await seeded(series(10));
      expect(log.recent(3).map((e) => e.id)).toEqual(['e7', 'e8', 'e9']);
    });

    it('returns everything when it holds fewer than n', async () => {
      const { log } = await seeded(series(2));
      expect(log.recent(50).map((e) => e.id)).toEqual(['e0', 'e1']);
    });

    it('returns nothing for a non-positive n, and copies rather than exposing its own array', async () => {
      const { log } = await seeded(series(3));
      expect(log.recent(0)).toEqual([]);
      log.recent(3).push(event({ id: 'intruder' }));
      expect(log.events().map((e) => e.id)).toEqual(['e0', 'e1', 'e2']);
    });

    it('names only the read ids among the ones it was asked about', async () => {
      const { log } = await seeded(series(4), ['e0', 'e2', 'e3']);
      expect(log.readAmong(['e2', 'e1', 'e3'])).toEqual(['e2', 'e3']);
    });

    // The client learns the read state of every event it actually receives, and nothing else: an
    // id for an event it was never sent only ever grew a set nothing reads from.
    it('says nothing about read ids outside the slice being replayed', async () => {
      const { log } = await seeded(series(200), series(200).map((e) => e.id));
      const replayed = log.recent(50);
      expect(log.readAmong(replayed.map((e) => e.id))).toHaveLength(50);
      expect(log.readIds()).toHaveLength(200);
    });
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
