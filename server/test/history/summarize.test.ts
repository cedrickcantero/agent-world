import { describe, it, expect } from 'vitest';
import type { Entry } from '../../src/claude/entry.js';
import { summarize } from '../../src/history/summarize.js';

const CWD = '/Users/me/Workspace/warehouse-tools';
const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const file = { mtimeMs: T0 + 60_000, size: 4096 };

const user = (over: Partial<Extract<Entry, { kind: 'user' }>> = {}): Entry =>
  ({ kind: 'user', at: T0, cwd: CWD, isToolResult: false, ...over });
const assistant = (over: Partial<Extract<Entry, { kind: 'assistant' }>> = {}): Entry =>
  ({ kind: 'assistant', at: T0, cwd: CWD, model: 'claude-opus-5', gitBranch: 'main', blocks: [], ...over });

describe('summarize', () => {
  it('takes the id, size and project from what it is given', () => {
    const s = summarize('s1', [user()], user({ at: T0 + 60_000 }), file);
    expect(s).toMatchObject({ sessionId: 's1', cwd: CWD, project: 'warehouse-tools', bytes: 4096 });
  });

  it('takes startedAt from the first entry carrying one, not the first entry', () => {
    const head: Entry[] = [{ kind: 'title', title: 'Host console rebuild' }, user({ at: T0 + 5 })];
    expect(summarize('s1', head, null, file).startedAt).toBe(T0 + 5);
  });

  it('takes the title from a title entry anywhere in the head', () => {
    const head: Entry[] = [user(), { kind: 'title', title: 'Host console rebuild' }];
    expect(summarize('s1', head, null, file).title).toBe('Host console rebuild');
  });

  it('leaves the title undefined when the transcript has none', () => {
    expect(summarize('s1', [user()], null, file).title).toBeUndefined();
  });

  it('takes model and branch from the first assistant entry that has them', () => {
    const head: Entry[] = [user(), assistant({ model: 'claude-opus-5', gitBranch: 'staging' })];
    const s = summarize('s1', head, null, file);
    expect(s.model).toBe('claude-opus-5');
    expect(s.gitBranch).toBe('staging');
  });

  // Per field, not per entry. A head whose first assistant entry carries only a model must still
  // find the branch the next one states.
  it('takes model and branch from different assistant entries when it has to', () => {
    const head: Entry[] = [
      assistant({ model: 'claude-opus-5', gitBranch: undefined }),
      assistant({ model: undefined, gitBranch: 'staging' }),
    ];
    const s = summarize('s1', head, null, file);
    expect(s.model).toBe('claude-opus-5');
    expect(s.gitBranch).toBe('staging');
  });

  it('takes endedAt from the last entry when it has one', () => {
    const s = summarize('s1', [user()], user({ at: T0 + 90_000 }), file);
    expect(s.endedAt).toBe(T0 + 90_000);
    expect(s.durationMs).toBe(90_000);
  });

  // A 64KB tail can miss a complete final line on a transcript whose last entry is enormous. The
  // file's mtime is correct to within its last write, which is close enough for a list.
  it('falls back to the file mtime for endedAt when there is no last entry', () => {
    const s = summarize('s1', [user()], null, file);
    expect(s.endedAt).toBe(file.mtimeMs);
  });

  // Real transcripts open with lines parseEntry returns null for, so a head can legitimately carry
  // no timestamp at all. Showing the session with a poor timestamp beats hiding it.
  it('falls back to the file mtime for startedAt when nothing in the head has one', () => {
    const head: Entry[] = [{ kind: 'title', title: 'only a title' }];
    const s = summarize('s1', head, null, file);
    expect(s.startedAt).toBe(file.mtimeMs);
    expect(s.durationMs).toBe(0);
  });

  it('never reports a negative duration', () => {
    const s = summarize('s1', [user({ at: T0 + 1000 })], user({ at: T0 }), file);
    expect(s.durationMs).toBe(0);
  });

  it('falls back to an empty cwd and project when no entry carries one', () => {
    const s = summarize('s1', [{ kind: 'title', title: 't' }], null, file);
    expect(s.cwd).toBe('');
    expect(s.project).toBe('');
  });
});
