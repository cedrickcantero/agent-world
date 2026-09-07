import { describe, it, expect } from 'vitest';
import type { TranscriptFacts } from '../../src/history/facts.js';
import { summarize } from '../../src/history/summarize.js';

const CWD = '/Users/me/Workspace/warehouse-tools';
const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const file = { mtimeMs: T0 + 60_000, size: 4096 };

/** A head fold, as the indexer would hand one over: first value per field. */
const head = (over: TranscriptFacts = {}): TranscriptFacts => ({ at: T0, cwd: CWD, ...over });
/** A tail fold, whose `at` is the LAST timestamp in the file, not the first. */
const tail = (over: TranscriptFacts = {}): TranscriptFacts => ({ at: T0 + 60_000, ...over });

describe('summarize', () => {
  it('takes the id, size and project from what it is given', () => {
    const s = summarize('s1', head(), tail(), file);
    expect(s).toMatchObject({ sessionId: 's1', cwd: CWD, project: 'warehouse-tools', bytes: 4096 });
  });

  it('takes startedAt from the head, never from the tail', () => {
    const s = summarize('s1', head({ at: T0 + 5 }), tail({ at: T0 + 90_000 }), file);
    expect(s.startedAt).toBe(T0 + 5);
  });

  it('takes the title from the head', () => {
    expect(summarize('s1', head({ title: 'Host console rebuild' }), tail(), file).title).toBe('Host console rebuild');
  });

  // A custom-title record is written when the session is NAMED, which is long after its first 64KB:
  // 84 of 110 real transcripts carry one, and only 5 of those state it in their head chunk.
  it('fills the title from the tail when the head has none', () => {
    expect(summarize('s1', head(), tail({ title: 'Host console rebuild' }), file).title).toBe('Host console rebuild');
  });

  it('fills cwd and project from the tail when the head has neither', () => {
    const s = summarize('s1', { at: T0 }, tail({ cwd: CWD }), file);
    expect(s.cwd).toBe(CWD);
    expect(s.project).toBe('warehouse-tools');
  });

  it('prefers the head over the tail for cwd', () => {
    expect(summarize('s1', head(), tail({ cwd: '/somewhere/else' }), file).cwd).toBe(CWD);
  });

  it('leaves the title undefined when the transcript has none', () => {
    expect(summarize('s1', head(), tail(), file).title).toBeUndefined();
  });

  it('takes model and branch from the head when it states them', () => {
    const s = summarize('s1', head({ model: 'claude-opus-5', gitBranch: 'staging' }), tail(), file);
    expect(s.model).toBe('claude-opus-5');
    expect(s.gitBranch).toBe('staging');
  });

  // The measured case: 110 of 110 real transcripts state a branch in their tail, but only 3 of 110
  // stated one anywhere the old reader looked. A head that never says must not leave the field
  // blank when the tail says plainly.
  it('fills model and branch from the tail when the head has neither', () => {
    const s = summarize('s1', head(), tail({ model: 'claude-opus-5', gitBranch: 'staging' }), file);
    expect(s.model).toBe('claude-opus-5');
    expect(s.gitBranch).toBe('staging');
  });

  it('prefers the head over the tail for model and branch', () => {
    const s = summarize('s1', head({ model: 'claude-opus-5', gitBranch: 'main' }), tail({ model: 'other', gitBranch: 'staging' }), file);
    expect(s.model).toBe('claude-opus-5');
    expect(s.gitBranch).toBe('main');
  });

  it('takes endedAt from the tail when it has one', () => {
    const s = summarize('s1', head(), tail({ at: T0 + 90_000 }), file);
    expect(s.endedAt).toBe(T0 + 90_000);
    expect(s.durationMs).toBe(90_000);
  });

  // A 64KB tail can miss a complete final line on a transcript whose last entry is enormous. The
  // file's mtime is correct to within its last write, which is close enough for a list.
  it('falls back to the file mtime for endedAt when the tail states no time', () => {
    const s = summarize('s1', head(), {}, file);
    expect(s.endedAt).toBe(file.mtimeMs);
  });

  // Real transcripts open with records stating no timestamp, so a head can legitimately carry none
  // at all. Showing the session with a poor timestamp beats hiding it.
  it('falls back to the file mtime for startedAt when the head states no time', () => {
    const s = summarize('s1', { title: 'only a title' }, {}, file);
    expect(s.startedAt).toBe(file.mtimeMs);
    expect(s.durationMs).toBe(0);
  });

  it('never reports a negative duration', () => {
    const s = summarize('s1', head({ at: T0 + 1000 }), tail({ at: T0 }), file);
    expect(s.durationMs).toBe(0);
  });

  it('falls back to an empty cwd and project when neither end carries one', () => {
    const s = summarize('s1', {}, {}, file);
    expect(s.cwd).toBe('');
    expect(s.project).toBe('');
  });
});
