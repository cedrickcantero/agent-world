import { describe, it, expect, vi } from 'vitest';
import type { Agent, SessionSummary } from '@agent-world/shared';
import { makeClaudeHome, writeSession } from '../fixtures/claudeHome.js';

// changes.ts's real changeFolder.push is written to never throw on well-formed input (a bad line
// is caught and skipped inside push itself). To exercise "the consumer throws mid-transcript",
// the case the narrow catch in buildTimeline is deliberately letting propagate, this mock stands
// in for it and always throws. The point of this file is entirely downstream of that throw: it
// proves the line generator that fed the throwing consumer still gets closed.
vi.mock('../../src/replay/changes.js', () => ({
  changeFolder: () => ({
    push: () => { throw new Error('fold boom'); },
    finish: () => [],
  }),
}));

const { buildTimeline } = await import('../../src/replay/timeline.js');

const T0 = Date.parse('2026-09-01T10:00:00.000Z');

function summary(over: Partial<SessionSummary> & { sessionId: string; cwd: string }): SessionSummary {
  return {
    project: over.project ?? over.cwd.split('/').pop()!,
    startedAt: T0,
    endedAt: T0 + 60_000,
    durationMs: 60_000,
    bytes: 0,
    ...over,
  };
}

describe('buildTimeline finalises an abandoned line generator', () => {
  it('closes the transcript generator even when the fold throws mid-transcript', async () => {
    const home = await makeClaudeHome();
    // Content is irrelevant: readLines is overridden below, this file only needs to exist so
    // transcriptPaths finds a path to hand buildTimeline for the session.
    await writeSession(home, '/w/repo', 's1', ['unused, readLines is overridden below']);

    // Stands in for streamLines (see timeline.ts): a real transcript reader opens a file handle
    // in `try` and releases it only in `finally`. JavaScript generators do NOT run that `finally`
    // on abandonment or garbage collection, only on exhaustion (done: true) or an explicit
    // `.return()`/`.throw()`. This fixture records whether ITS OWN finally ran, which is exactly
    // what a leaked readline interface and file descriptor would fail to do.
    let finalised = false;
    async function* trackedLines(): AsyncIterable<string> {
      try {
        yield 'one line is enough to reach the mocked, throwing push';
      } finally {
        finalised = true;
      }
    }

    // The fold error must still surface as a rejection, never be swallowed into `unreadable`:
    // that is the whole reason buildTimeline's catch is narrowed to `iterator.next()` alone.
    await expect(buildTimeline({
      from: T0 - 1000, to: T0 + 1_000_000,
      claudeHome: home, notes: [], vaults: [],
      layout: (agents: Agent[]) => agents,
      sessions: [summary({ sessionId: 's1', cwd: '/w/repo' })],
      readLines: () => trackedLines(),
    })).rejects.toThrow('fold boom');

    // Without finalising the abandoned generator on the way out, this stays false: the throw from
    // `folder.push` leaves `trackedLines` suspended inside its own `try`, and its `finally` never
    // runs on its own.
    expect(finalised).toBe(true);
  });
});
