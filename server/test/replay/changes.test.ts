import { describe, it, expect } from 'vitest';
import { foldChanges, changeFolder } from '../../src/replay/changes.js';

const T0 = Date.parse('2026-09-01T10:00:00.000Z');
const at = (offsetSec: number) => new Date(T0 + offsetSec * 1000).toISOString();

// A minimal assistant entry carrying one tool_use, which is the only shape that produces a change.
const tool = (offsetSec: number, name: string, input: unknown) => JSON.stringify({
  type: 'assistant', timestamp: at(offsetSec), sessionId: 's1',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name, input }] },
});
const text = (offsetSec: number) => JSON.stringify({
  type: 'assistant', timestamp: at(offsetSec), sessionId: 's1',
  message: { role: 'assistant', content: [{ type: 'text', text: 'thinking out loud' }] },
});

const WIDE = { from: T0 - 60_000, to: T0 + 3_600_000 };

// Stands in for the path-to-note map the caller builds from the real vaults. Only vault paths
// resolve; a repo file returns undefined and stays a plain files activity.
const notes = (path: string) => (path.startsWith('/vaults/v/') ? `v/${path.slice('/vaults/v/'.length, -3)}` : undefined);

describe('foldChanges', () => {
  it('collapses a run of one kind into a single change', () => {
    // The whole reason a day fits in one message. Three Reads in a row are one visit to the filing
    // cabinet, not three, exactly as Activity.since already treats them live.
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/w/a.ts' }),
      tool(5, 'Read', { file_path: '/w/b.ts' }),
      tool(9, 'Read', { file_path: '/w/c.ts' }),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([{ agentId: 's1', at: T0, kind: 'files' }]);
  });

  it('records a change when the kind actually changes', () => {
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/w/a.ts' }),
      tool(10, 'Bash', { command: 'npm test' }),
      tool(20, 'Read', { file_path: '/w/b.ts' }),
    ], notes, WIDE.from, WIDE.to);
    expect(out.map((c) => [c.at - T0, c.kind])).toEqual([[0, 'files'], [10_000, 'terminal'], [20_000, 'files']]);
  });

  it('records the end of an activity as a null kind', () => {
    // Null rather than absent, and this is the entry that walks a replayed agent back to its seat.
    const out = foldChanges('s1', [tool(0, 'Bash', { command: 'ls' }), text(30)], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([
      { agentId: 's1', at: T0, kind: 'terminal' },
      { agentId: 's1', at: T0 + 30_000, kind: null },
    ]);
  });

  it('says nothing for a tool the world has no scenery for', () => {
    const out = foldChanges('s1', [tool(0, 'WebFetch', { url: 'https://example.com' })], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([]);
  });

  it('turns a read of a note into a library visit', () => {
    // activityFrom never returns library: it says files, and the resolver is what makes it a trip
    // to the shelves. A fold that collapsed on activityFrom's kind alone would lose this entirely.
    const out = foldChanges('s1', [tool(0, 'Read', { file_path: '/vaults/v/one.md' })], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([{ agentId: 's1', at: T0, kind: 'library', noteId: 'v/one' }]);
  });

  it('treats a repo file and a note as two different visits', () => {
    // Both are files to activityFrom, so this is the case the naive fold gets wrong.
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/w/src/main.ts' }),
      tool(10, 'Read', { file_path: '/vaults/v/one.md' }),
    ], notes, WIDE.from, WIDE.to);
    expect(out.map((c) => c.kind)).toEqual(['files', 'library']);
  });

  it('treats two different notes as two visits', () => {
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/vaults/v/one.md' }),
      tool(10, 'Read', { file_path: '/vaults/v/two.md' }),
    ], notes, WIDE.from, WIDE.to);
    expect(out.map((c) => c.noteId)).toEqual(['v/one', 'v/two']);
  });

  it('collapses a run over one note into a single visit', () => {
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/vaults/v/one.md' }),
      tool(5, 'Edit', { file_path: '/vaults/v/one.md' }),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toHaveLength(1);
  });

  it('skips a line that will not parse without counting it as a failure', () => {
    // Transcripts are read in pieces and a fragment is not a failure. The history spec says the
    // same thing for the same reason.
    const out = foldChanges('s1', ['{ not json', tool(0, 'Bash', { command: 'ls' })], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([{ agentId: 's1', at: T0, kind: 'terminal' }]);
  });

  it('keeps only changes inside the window', () => {
    // This scenario is exactly the shape the review flagged: a Bash before the window opens, then a
    // Read that changes kind inside it. The old assertion here only checked the kinds and only
    // expected 'files', which happened to pass under a plain filter for the wrong reason (the
    // pre-window Bash was silently dropped, not correctly clamped). The correct behavior keeps BOTH:
    // the pre-window state, clamped to `from`, and the in-window change that follows it, in order.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'early' }),
      tool(600, 'Read', { file_path: '/w/a.ts' }),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out).toEqual([
      { agentId: 's1', at: T0 + 300_000, kind: 'terminal' },
      { agentId: 's1', at: T0 + 600_000, kind: 'files' },
    ]);
  });

  it('clamps an activity that started before the window and continues unchanged into it', () => {
    // The review's reproduction: two Bash calls of the SAME kind fold into a single change at t=0,
    // so nothing new ever happens inside the window. A plain filter over the finished list drops that
    // one change because it falls before `from`, and reports the agent as gone for the whole window
    // even though it never left the terminal. Clamping must keep it, moved to `from`.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'early' }),
      tool(600, 'Bash', { command: 'still going' }),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out).toEqual([{ agentId: 's1', at: T0 + 300_000, kind: 'terminal' }]);
  });

  it('reports nothing for a transcript entirely before the window whose last state is null', () => {
    // Decision from the review: a clamped null entry would say "the agent was doing nothing when the
    // window opened," which is already the implicit default for an agent with no changes at all, so
    // it is dropped rather than emitted. A transcript that goes idle (a text-only entry, no tool_use)
    // before the window even opens must therefore report nothing, not a null entry pinned to `from`.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'ls' }),
      text(30),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out).toEqual([]);
  });

  it('reports nothing for a transcript entirely after the window', () => {
    const out = foldChanges('s1', [
      tool(1_000, 'Bash', { command: 'later' }),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out).toEqual([]);
  });

  it('returns nothing for an empty transcript', () => {
    expect(foldChanges('s1', [], notes, WIDE.from, WIDE.to)).toEqual([]);
  });
});

describe('changeFolder agrees with foldChanges', () => {
  // foldChanges is now a thin wrapper over changeFolder (push every line, then finish once), so
  // this is not testing two independent implementations that happen to match: it is a guard against
  // the wrapper ever drifting from the thing it wraps, which is the whole risk a push/finish split
  // introduces. If a future edit touches one and not the other, this is what catches it.
  //
  // The scenario below is deliberately busy: a run that collapses (three Reads), a kind change
  // (into terminal), a library visit through noteIdFor, a run over the SAME note that collapses, a
  // switch to a different note, an unparseable fragment that must not count as a change, and a tail
  // that goes idle (a text-only entry) so the null-kind ending is exercised too.
  const lines = [
    tool(0, 'Read', { file_path: '/w/a.ts' }),
    tool(5, 'Read', { file_path: '/w/b.ts' }),
    tool(9, 'Read', { file_path: '/w/c.ts' }),
    tool(15, 'Bash', { command: 'npm test' }),
    tool(20, 'Read', { file_path: '/vaults/v/one.md' }),
    tool(25, 'Edit', { file_path: '/vaults/v/one.md' }),
    tool(30, 'Read', { file_path: '/vaults/v/two.md' }),
    '{ not json',
    text(40),
  ];

  it('matches foldChanges over the whole window', () => {
    const viaFold = foldChanges('s1', lines, notes, WIDE.from, WIDE.to);

    const folder = changeFolder('s1', notes);
    for (const line of lines) folder.push(line);
    const viaFolder = folder.finish(WIDE.from, WIDE.to);

    expect(viaFolder).toEqual(viaFold);
  });

  it('matches foldChanges when the window clamps a pre-window state in', () => {
    const from = T0 + 12_000;
    const to = T0 + 3_600_000;
    const viaFold = foldChanges('s1', lines, notes, from, to);

    const folder = changeFolder('s1', notes);
    for (const line of lines) folder.push(line);
    const viaFolder = folder.finish(from, to);

    expect(viaFolder).toEqual(viaFold);
    // Not a vacuous comparison: this window starts after the first two changes, so there is
    // something for the clamp to actually carry in.
    expect(viaFold.length).toBeGreaterThan(0);
  });
});
