import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as L from '../fixtures/lines.js';
import { makeClaudeHome, writeSession, appendSession, writeSubagent } from '../fixtures/claudeHome.js';
import { SessionIndex } from '../../src/history/indexer.js';

const CWD = '/Users/me/Workspace/warehouse-tools';
const T0 = Date.parse('2026-09-02T01:33:00.000Z');

async function indexIn(home: string) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-index-'));
  return new SessionIndex({ claudeHome: home, cachePath: join(dir, 'index.json') });
}

describe('SessionIndex', () => {
  it('summarises every transcript it finds', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantText], T0);
    await writeSession(home, CWD, 's2', [L.userPrompt], T0 + 1000);
    const index = await indexIn(home);
    const found = await index.refresh();
    expect(found.map((s) => s.sessionId).sort()).toEqual(['s1', 's2']);
  });

  it('takes cwd and project from inside the transcript, never from the directory name', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const index = await indexIn(home);
    const [s] = await index.refresh();
    expect(s.cwd).toBe(CWD);
    expect(s.project).toBe('warehouse-tools');
  });

  // The finding this reader was rewritten for. A real transcript's head is mostly attachment and
  // queue-operation records, which parseEntry returns null for, and it is the attachment records
  // that state cwd and gitBranch. Reading only what parseEntry recognised left cwd empty for 11 of
  // 110 real sessions and a branch missing for 107 of them.
  it('takes cwd and branch from an attachment record, which parseEntry ignores', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.queueOp, L.attachmentCwd], T0);
    const index = await indexIn(home);
    const [s] = await index.refresh();
    expect(s.cwd).toBe(CWD);
    expect(s.project).toBe('warehouse-tools');
    expect(s.gitBranch).toBe('staging');
  });

  // 110 of 110 real transcripts state a branch in their tail, even when nothing in their head does.
  // The filler is what makes this real: it pushes the only record that states a branch past the
  // head chunk entirely, so a reader that scans the head alone cannot answer.
  it('uses a branch and model that only the tail states', async () => {
    const home = await makeClaudeHome();
    const bare = (n: number) => JSON.stringify({
      type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-02T01:20:00.000Z',
      prompt: `queued ${n} `.padEnd(1200, '.'),
    });
    const filler = Array.from({ length: 200 }, (_, n) => bare(n));
    await writeSession(home, CWD, 's1', [...filler, L.assistantText], T0);
    const index = await indexIn(home);
    const [s] = await index.refresh();
    expect(s.gitBranch).toBe('staging');
    expect(s.model).toBe('claude-fable-5-1');
  });

  // 84 of 110 real transcripts carry a custom-title record and only 5 state it in their head chunk:
  // a session is named long after it starts, so the title usually lives well past the first 64KB.
  it('reads a custom title that only the tail states', async () => {
    const home = await makeClaudeHome();
    const filler = Array.from({ length: 200 }, (_, n) => JSON.stringify({
      type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-02T01:20:00.000Z',
      prompt: `queued ${n} `.padEnd(1200, '.'),
    }));
    await writeSession(home, CWD, 's1', [...filler, L.customTitle, L.assistantText], T0);
    const index = await indexIn(home);
    expect((await index.refresh())[0].title).toBe('Host console rebuild');
  });

  it('reads a custom title when the transcript has one', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.customTitle, L.userPrompt], T0);
    const index = await indexIn(home);
    expect((await index.refresh())[0].title).toBe('Host console rebuild');
  });

  it('returns the newest session first', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 'old', [L.userPrompt], T0);
    await writeSession(home, CWD, 'new', [L.userPrompt], T0 + 60_000);
    const index = await indexIn(home);
    expect((await index.refresh()).map((s) => s.sessionId)).toEqual(['new', 'old']);
  });

  // The whole point of the cache. A thousand unchanged files must cost a stat each, not a read.
  it('does not re-read a file whose mtime and size are unchanged', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const index = await indexIn(home);
    await index.refresh();
    const reads: string[] = [];
    const original = index.readChunks;
    index.readChunks = async (path, size) => { reads.push(path); return original.call(index, path, size); };
    await index.refresh();
    expect(reads).toEqual([]);
  });

  it('re-reads a file that grew since the last pass', async () => {
    const home = await makeClaudeHome();
    const path = await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const index = await indexIn(home);
    await index.refresh();
    await appendSession(path, [L.assistantText], T0 + 30_000);
    const [s] = await index.refresh();
    expect(s.endedAt).toBeGreaterThan(s.startedAt);
  });

  it('persists the cache so a second index does not re-read either', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const dir = await mkdtemp(join(tmpdir(), 'aw-index-'));
    const cachePath = join(dir, 'index.json');
    await new SessionIndex({ claudeHome: home, cachePath }).refresh();
    const second = new SessionIndex({ claudeHome: home, cachePath });
    const reads: string[] = [];
    const original = second.readChunks;
    second.readChunks = async (p, size) => { reads.push(p); return original.call(second, p, size); };
    expect((await second.refresh()).map((s) => s.sessionId)).toEqual(['s1']);
    expect(reads).toEqual([]);
  });

  // Real transcripts open with lines parseEntry returns null for. A file made entirely of them is
  // not a crash, it is a session with a poor timestamp.
  it('keeps a transcript whose head parses to nothing, dated by its mtime', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', ['{"type":"queue-operation","operation":"enqueue"}'], T0);
    const index = await indexIn(home);
    const [s] = await index.refresh();
    expect(s.sessionId).toBe('s1');
    expect(s.durationMs).toBe(0);
  });

  it('counts a transcript it cannot read at all rather than failing', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const index = await indexIn(home);
    index.readChunks = async () => { throw new Error('EACCES'); };
    expect(await index.refresh()).toEqual([]);
    expect(index.unreadable).toBe(1);
  });

  // The spec's rule: history is a convenience, not a precondition. An unwritable data directory
  // costs a slow next start, never the scan that already succeeded.
  it('still returns its summaries when the cache cannot be written, warning once', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const warnings: string[] = [];
    const index = new SessionIndex(
      { claudeHome: home, cachePath: '/proc/definitely/not/writable/index.json' },
      (line) => warnings.push(line),
    );
    expect((await index.refresh()).map((s) => s.sessionId)).toEqual(['s1']);
    // A second session, so the second refresh has a genuine change to write and really does try
    // again. Without it the write-only-when-changed rule would make this pass for the wrong reason.
    await writeSession(home, CWD, 's2', [L.userPrompt], T0 + 1000);
    await index.refresh();
    expect(warnings).toHaveLength(1);
  });

  // The case every real transcript hits and no small fixture does: chunks are byte slices, so a file
  // larger than one chunk always has a fragment at the boundary. Files average about 4MB each on a
  // real machine, so getting this wrong empties the index in production while the suite stays
  // green.
  it('indexes a transcript larger than a chunk, whose head and tail end mid line', async () => {
    const home = await makeClaudeHome();
    // Enough padded lines to push well past two 64KB chunks, so both ends land mid line.
    const filler = Array.from({ length: 400 }, () => L.assistantToolUse);
    // An mtime well after the last line's own timestamp, so an endedAt taken from the file rather
    // than from the transcript is visibly wrong instead of coincidentally equal.
    const mtime = T0 + 300_000;
    await writeSession(home, CWD, 's1', [L.customTitle, L.userPrompt, ...filler, L.assistantText], mtime);
    const index = await indexIn(home);
    const found = await index.refresh();
    expect(found.map((s) => s.sessionId)).toEqual(['s1']);
    expect(found[0].title).toBe('Host console rebuild');
    // Against the final line's own timestamp, not just "not a crash": asserting only head-derived
    // facts here would still pass if endedAt always fell back to the file's mtime.
    expect(found[0].endedAt).toBe(Date.parse('2026-09-02T01:33:00.000Z'));
    expect(found[0].endedAt).not.toBe(mtime);
    expect(index.unreadable).toBe(0);
  });

  it('reports an empty list when there is nothing to index', async () => {
    const home = await makeClaudeHome();
    const index = await indexIn(home);
    expect(await index.refresh()).toEqual([]);
  });

  // The guard used to live in the interval in index.ts, which left the startup refresh outside it:
  // with a 1s poll a second scan began while the first ran, and both write the same `.tmp` path
  // before renaming it over the cache, so an interleaved pair could rename invalid JSON into place.
  it('runs one scan for two overlapping refreshes, and answers both with it', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const index = await indexIn(home);
    const reads: string[] = [];
    const original = index.readChunks;
    index.readChunks = async (p, size) => { reads.push(p); return original.call(index, p, size); };
    const [a, b] = await Promise.all([index.refresh(), index.refresh()]);
    expect(reads).toHaveLength(1);
    expect(a).toBe(b);
    expect(a.map((s) => s.sessionId)).toEqual(['s1']);
  });

  it('scans again once the in-flight scan has finished', async () => {
    const home = await makeClaudeHome();
    const path = await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const index = await indexIn(home);
    await Promise.all([index.refresh(), index.refresh()]);
    await appendSession(path, [L.assistantText], T0 + 30_000);
    const [s] = await index.refresh();
    expect(s.endedAt).toBeGreaterThan(s.startedAt);
  });

  // The cache was rewritten in full on every pass: a whole-file write of every summary, once a
  // second, forever, for a directory that mostly does not change.
  it('does not rewrite the cache when nothing has changed', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const dir = await mkdtemp(join(tmpdir(), 'aw-index-'));
    const cachePath = join(dir, 'index.json');
    const index = new SessionIndex({ claudeHome: home, cachePath });
    await index.refresh();
    // A sentinel the index would have to overwrite to write at all. Safe to leave invalid: the
    // cache is only re-read when the in-memory one is empty, which it no longer is.
    await writeFile(cachePath, 'SENTINEL', 'utf8');
    await index.refresh();
    expect(await readFile(cachePath, 'utf8')).toBe('SENTINEL');
  });

  it('writes the cache again as soon as something does change', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const dir = await mkdtemp(join(tmpdir(), 'aw-index-'));
    const cachePath = join(dir, 'index.json');
    const index = new SessionIndex({ claudeHome: home, cachePath });
    await index.refresh();
    await writeFile(cachePath, 'SENTINEL', 'utf8');
    await writeSession(home, CWD, 's2', [L.userPrompt], T0 + 1000);
    await index.refresh();
    const written = JSON.parse(await readFile(cachePath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written)).toHaveLength(2);
  });

  // 997 nested subagent transcripts against 110 real sessions on this machine: a walk that
  // recursed would inflate the list roughly tenfold with things nobody can resume. The two-level
  // walk in transcripts() is deliberate, and this is the test that fails if it ever becomes
  // recursive.
  it('does not index a nested subagent transcript', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    await writeSubagent(home, CWD, 's1', 'sub1', [L.userPrompt], undefined, T0);
    await writeSubagent(home, CWD, 's1', 'sub2', [L.userPrompt], undefined, T0);
    const index = await indexIn(home);
    expect((await index.refresh()).map((s) => s.sessionId)).toEqual(['s1']);
    expect(index.unreadable).toBe(0);
  });

  // A cache file with one malformed entry used to be terminal, and silently so. isFresh guarded
  // `!== undefined` and then read entry.mtimeMs, so a null entry threw; the throw escaped scan(),
  // refresh() rejected, index.ts logged it, and because the poisoned cache had already been
  // latched in memory the repaired one was never written. Every scan of every later run failed
  // identically and sessions() stayed empty for ever.
  it.each([
    ['a null entry', null],
    ['a null summary', { mtimeMs: 1, size: 2, summary: null }],
    ['an entry with no mtimeMs', { size: 2, summary: { sessionId: 's1', cwd: '/w/x', project: 'x', startedAt: 1, endedAt: 2, durationMs: 1, bytes: 3 } }],
  ])('rebuilds from %s in the cache, and stays rebuilt on the next scan', async (_label, poison) => {
    const home = await makeClaudeHome();
    const path = await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const dir = await mkdtemp(join(tmpdir(), 'aw-index-'));
    const cachePath = join(dir, 'index.json');
    await writeFile(cachePath, JSON.stringify({ [path]: poison }), 'utf8');

    const index = new SessionIndex({ claudeHome: home, cachePath });
    expect((await index.refresh()).map((s) => s.sessionId)).toEqual(['s1']);
    // The second scan is the half that used to be impossible: the poison is gone from memory AND
    // from the file, so a fresh process reading the same cache is sound too.
    expect((await index.refresh()).map((s) => s.sessionId)).toEqual(['s1']);
    expect(JSON.parse(await readFile(cachePath, 'utf8'))).toEqual({ [path]: expect.objectContaining({ summary: expect.objectContaining({ sessionId: 's1' }) }) });
    expect((await new SessionIndex({ claudeHome: home, cachePath }).refresh()).map((s) => s.sessionId)).toEqual(['s1']);
  });

  // The malformed entry names a transcript that no longer exists, so nothing else about this scan
  // changes and the write-only-when-changed rule would leave the bad file on disk for ever.
  it('writes the repaired cache back even when the scan changes nothing else', async () => {
    const home = await makeClaudeHome();
    const dir = await mkdtemp(join(tmpdir(), 'aw-index-'));
    const cachePath = join(dir, 'index.json');
    await writeFile(cachePath, JSON.stringify({ '/gone/s9.jsonl': null }), 'utf8');
    const index = new SessionIndex({ claudeHome: home, cachePath });
    expect(await index.refresh()).toEqual([]);
    expect(JSON.parse(await readFile(cachePath, 'utf8'))).toEqual({});
  });

  // "I could not read the directory" is not "there are no transcripts", and the two used to be the
  // same empty array: the cache was overwritten with {}, the list went blank with unreadable: 0,
  // and the next scan paid a full cold rebuild.
  it('keeps the previous scan and its cache when a directory walk fails', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const dir = await mkdtemp(join(tmpdir(), 'aw-index-'));
    const cachePath = join(dir, 'index.json');
    const warnings: string[] = [];
    const index = new SessionIndex({ claudeHome: home, cachePath }, (l) => warnings.push(l));
    await index.refresh();
    const before = await readFile(cachePath, 'utf8');

    // A symlink pointing at itself: readdir on it fails with ELOOP whoever is running the suite,
    // unlike a chmod, which root would walk straight through.
    await symlink('loop', join(home, 'projects', 'loop'));
    expect((await index.refresh()).map((s) => s.sessionId)).toEqual(['s1']);
    expect(index.sessions().map((s) => s.sessionId)).toEqual(['s1']);
    expect(await readFile(cachePath, 'utf8')).toBe(before);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/could not read all of/);

    // And it picks straight back up once the failure goes away, without a restart.
    await rm(join(home, 'projects', 'loop'));
    await writeSession(home, CWD, 's2', [L.userPrompt], T0 + 1000);
    expect((await index.refresh()).map((s) => s.sessionId).sort()).toEqual(['s1', 's2']);
  });

  // The everyday contents of ~/.claude/projects on a Mac. Neither is a directory, and treating
  // either as a failed walk would freeze the index for the whole run over a Finder artefact.
  it('ignores a stray file among the project directories', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    await writeFile(join(home, 'projects', '.DS_Store'), 'junk');
    const index = await indexIn(home);
    expect((await index.refresh()).map((s) => s.sessionId)).toEqual(['s1']);
    expect(index.unreadable).toBe(0);
  });

  // A project directory removed between the two readdirs is a race, not a failure: freezing the
  // index for the run because a directory was deleted would be worse than the deletion.
  it('reports an empty list when there is no projects directory at all', async () => {
    const home = await makeClaudeHome();
    await rm(join(home, 'projects'), { recursive: true });
    const index = await indexIn(home);
    expect(await index.refresh()).toEqual([]);
  });

  it('serves the last refresh from sessions() without touching the disk again', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const index = await indexIn(home);
    await index.refresh();
    expect(index.sessions().map((s) => s.sessionId)).toEqual(['s1']);
  });
});
