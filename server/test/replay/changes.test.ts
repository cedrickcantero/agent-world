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

// THE RECORD THAT MAKES THESE FIXTURES REAL TRANSCRIPTS. Every tool call in a Claude Code
// transcript is followed by a `user` record carrying its tool_result, so consecutive tool calls are
// never actually consecutive on disk: the shape is assistant, assistant, user, user, assistant.
// Not one fixture in this directory used to contain one of these, which is exactly why nine rounds
// of fixes and 516 tests never noticed that the fold was ending an activity at every tool result
// and walking the agent back to its seat between two Bash calls. Every sequence of tool calls below
// is now interleaved with these the way a real transcript interleaves them.
const result = (offsetSec: number) => JSON.stringify({
  type: 'user', timestamp: at(offsetSec), sessionId: 's1',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
});

// The other `user` record: a person typing. Carries no tool_result, and unlike the one above it
// genuinely does end whatever the agent was doing.
const prompt = (offsetSec: number) => JSON.stringify({
  type: 'user', timestamp: at(offsetSec), sessionId: 's1',
  message: { role: 'user', content: [{ type: 'text', text: 'try it the other way' }] },
});

const WIDE = { from: T0 - 60_000, to: T0 + 3_600_000 };

// Stands in for the path-to-note map the caller builds from the real vaults. Only vault paths
// resolve; a repo file returns undefined and stays a plain files activity.
const notes = (path: string) => (path.startsWith('/vaults/v/') ? `v/${path.slice('/vaults/v/'.length, -3)}` : undefined);

describe('foldChanges', () => {
  it('collapses a run of one kind into a single change', () => {
    // THE HEADLINE. The whole reason a day fits in one message: three Reads in a row are one visit
    // to the filing cabinet, not three, exactly as Activity.since already treats them live. Written
    // with the tool_result records a real transcript puts between them, because the version of this
    // test without them passed while the promise it asserts was false on every file on disk.
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/w/a.ts' }),
      tool(5, 'Read', { file_path: '/w/b.ts' }),
      tool(9, 'Read', { file_path: '/w/c.ts' }),
      result(10), result(11), result(12),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([{ agentId: 's1', at: T0, kind: 'files', lastAt: T0 + 12_000 }]);
  });

  it('does not send the agent home between two tool calls', () => {
    // The exact record order a real transcript uses, and the one the fold used to get wrong: two
    // Bash calls, then their two results. Every null in here was a replayed agent standing up,
    // walking to its chair and walking straight back, sometimes 169 milliseconds later.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'npm test' }),
      tool(1, 'Bash', { command: 'npm run lint' }),
      result(2),
      result(3),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([{ agentId: 's1', at: T0, kind: 'terminal', lastAt: T0 + 3_000 }]);
  });

  it('records a change when the kind actually changes', () => {
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/w/a.ts' }), result(1),
      tool(10, 'Bash', { command: 'npm test' }), result(11),
      tool(20, 'Read', { file_path: '/w/b.ts' }), result(21),
    ], notes, WIDE.from, WIDE.to);
    expect(out.map((c) => [c.at - T0, c.kind])).toEqual([[0, 'files'], [10_000, 'terminal'], [20_000, 'files']]);
  });

  it('records the end of an activity as a null kind', () => {
    // Null rather than absent, and this is the entry that walks a replayed agent back to its seat.
    // The tool_result in the middle must NOT be the thing that ends it; the assistant's text reply
    // afterwards is.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'ls' }),
      result(1),
      text(30),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([
      // The terminal's last evidence is its tool_result at 1s, NOT the text reply at 30s that
      // ended it: the agent stopped being at the terminal when the tool stopped reporting.
      { agentId: 's1', at: T0, kind: 'terminal', lastAt: T0 + 1_000 },
      { agentId: 's1', at: T0 + 30_000, kind: null, lastAt: T0 + 30_000 },
    ]);
  });

  it('ends an activity when a person types rather than when a tool returns', () => {
    // The two `user` records pulled apart. deriveStatus in server/src/claude/status.ts draws the
    // same line off the same flag: a tool_result reports `working`, a prompt does not.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'ls' }),
      result(1),
      prompt(40),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([
      { agentId: 's1', at: T0, kind: 'terminal', lastAt: T0 + 1_000 },
      { agentId: 's1', at: T0 + 40_000, kind: null, lastAt: T0 + 40_000 },
    ]);
  });

  it('says nothing for a tool the world has no scenery for', () => {
    const out = foldChanges('s1', [
      tool(0, 'WebFetch', { url: 'https://example.com' }), result(1),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([]);
  });

  it('turns a read of a note into a library visit', () => {
    // activityFrom never returns library: it says files, and the resolver is what makes it a trip
    // to the shelves. A fold that collapsed on activityFrom's kind alone would lose this entirely.
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/vaults/v/one.md' }), result(1),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([{ agentId: 's1', at: T0, kind: 'library', noteId: 'v/one', lastAt: T0 + 1_000 }]);
  });

  it('treats a repo file and a note as two different visits', () => {
    // Both are files to activityFrom, so this is the case the naive fold gets wrong.
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/w/src/main.ts' }), result(1),
      tool(10, 'Read', { file_path: '/vaults/v/one.md' }), result(11),
    ], notes, WIDE.from, WIDE.to);
    expect(out.map((c) => c.kind)).toEqual(['files', 'library']);
  });

  it('treats two different notes as two visits', () => {
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/vaults/v/one.md' }), result(1),
      tool(10, 'Read', { file_path: '/vaults/v/two.md' }), result(11),
    ], notes, WIDE.from, WIDE.to);
    expect(out.map((c) => c.noteId)).toEqual(['v/one', 'v/two']);
  });

  it('collapses a run over one note into a single visit', () => {
    const out = foldChanges('s1', [
      tool(0, 'Read', { file_path: '/vaults/v/one.md' }), result(1),
      tool(5, 'Edit', { file_path: '/vaults/v/one.md' }), result(6),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toHaveLength(1);
  });

  it('skips a line that will not parse without counting it as a failure', () => {
    // Transcripts are read in pieces and a fragment is not a failure. The history spec says the
    // same thing for the same reason.
    const out = foldChanges('s1', [
      '{ not json', tool(0, 'Bash', { command: 'ls' }), result(1),
    ], notes, WIDE.from, WIDE.to);
    expect(out).toEqual([{ agentId: 's1', at: T0, kind: 'terminal', lastAt: T0 + 1_000 }]);
  });

  it('keeps only changes inside the window', () => {
    // This scenario is exactly the shape the review flagged: a Bash before the window opens, then a
    // Read that changes kind inside it. The old assertion here only checked the kinds and only
    // expected 'files', which happened to pass under a plain filter for the wrong reason (the
    // pre-window Bash was silently dropped, not correctly clamped). The correct behavior keeps BOTH:
    // the pre-window state, clamped to `from`, and the in-window change that follows it, in order.
    // The Bash is a long one: it starts before the window and its tool_result lands INSIDE it, so
    // the agent is demonstrably still at the terminal when the window opens and the clamp is
    // correct to seat it there. Without a tool_result at all (how this fixture used to read) the
    // last evidence for that Bash would be five minutes before `from`, and the staleness bound in
    // changes.ts would rightly refuse to seat a ghost on it.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'early' }),
      result(310),
      tool(600, 'Read', { file_path: '/w/a.ts' }), result(601),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out).toEqual([
      // `at` is clamped to the window's start, lastAt is not: it is a fact about the transcript,
      // and here it falls INSIDE the window because the long Bash returned at 310s.
      { agentId: 's1', at: T0 + 300_000, kind: 'terminal', lastAt: T0 + 310_000 },
      { agentId: 's1', at: T0 + 600_000, kind: 'files', lastAt: T0 + 601_000 },
    ]);
  });

  it('clamps an activity that started before the window and continues unchanged into it', () => {
    // The review's reproduction: two Bash calls of the SAME kind fold into a single change at t=0,
    // so nothing new ever happens inside the window. A plain filter over the finished list drops that
    // one change because it falls before `from`, and reports the agent as gone for the whole window
    // even though it never left the terminal. Clamping must keep it, moved to `from`.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'early' }), result(1),
      tool(600, 'Bash', { command: 'still going' }), result(601),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out).toEqual([{ agentId: 's1', at: T0 + 300_000, kind: 'terminal', lastAt: T0 + 601_000 }]);
  });

  it('will not seat a ghost on an activity whose last evidence is far older than the window', () => {
    // The staleness bound. Real session spans in this corpus reach 36 days, so without one a Bash
    // from a fortnight earlier clamps in at `from` and seats a ghost at the terminal for an entire
    // replayed day. Here the terminal activity's last word is its tool_result a day before the
    // window; the session then says nothing at all until it reads a file well inside it. The Read
    // is reported, the fortnight-old terminal is not.
    const from = T0 + 2 * 86_400_000;
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'long ago' }),
      result(1),
      tool(2 * 86_400 + 600, 'Read', { file_path: '/w/a.ts' }), result(2 * 86_400 + 601),
    ], notes, from, from + 3_600_000);
    expect(out).toEqual([{ agentId: 's1', at: T0 + (2 * 86_400 + 600) * 1000, kind: 'files', lastAt: T0 + (2 * 86_400 + 601) * 1000 }]);
  });

  it('still seats a ghost on an activity whose evidence reaches the edge of the window', () => {
    // The other side of the same bound, and the reason it is measured from the last evidence rather
    // than from the change's own timestamp. This Bash STARTED a day before the window, which would
    // fail any bound applied to `at`, but the transcript was still producing results for it one
    // second before `from`. That is an agent standing at the terminal as the window opens, and the
    // bound (four seconds, matching the live world's RETURN_MS) must let it through.
    const from = T0 + 86_400_000;
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'a very long build' }),
      result(86_400 - 1),
    ], notes, from, from + 3_600_000);
    expect(out).toEqual([{ agentId: 's1', at: from, kind: 'terminal', lastAt: T0 + (86_400 - 1) * 1000 }]);
  });

  it('reports nothing for a transcript entirely before the window whose last state is null', () => {
    // Decision from the review: a clamped null entry would say "the agent was doing nothing when the
    // window opened," which is already the implicit default for an agent with no changes at all, so
    // it is dropped rather than emitted. A transcript that goes idle (a text-only entry, no tool_use)
    // before the window even opens must therefore report nothing, not a null entry pinned to `from`.
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'ls' }),
      result(1),
      text(30),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out).toEqual([]);
  });

  it('pins the staleness bound at exactly four seconds, so widening it is a deliberate choice', () => {
    // STALE_MS is chosen to match the live world's RETURN_MS, not derived from a gap in the corpus:
    // real gaps land at all scales, including one just 17 seconds stale. Nothing else in this file
    // pins the bound tightly enough to catch a widening: the existing edge test below is stale by
    // only one second, which a shrink of the bound breaks but a widening sails past. This test's
    // evidence is stale by exactly one millisecond more than STALE_MS, so it fails the instant the
    // bound moves in either direction, and it must keep failing for any widened value at least this
    // large, since a wider bound would then accept the same evidence and seat the ghost.
    const from = T0 + 10_000;
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'just past the bound' }),
      result(5.999), // lastAt = from - 4001ms: four seconds stale, plus one millisecond.
    ], notes, from, from + 3_600_000);
    expect(out).toEqual([]);
  });

  it('reports nothing for a transcript entirely after the window', () => {
    const out = foldChanges('s1', [
      tool(1_000, 'Bash', { command: 'later' }), result(1_001),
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
  // that goes idle (a text-only entry) so the null-kind ending is exercised too. Every tool call is
  // followed by its tool_result, and a person's prompt appears too, so the two `user` variants are
  // both driven through both code paths rather than only through one.
  const lines = [
    tool(0, 'Read', { file_path: '/w/a.ts' }),
    tool(5, 'Read', { file_path: '/w/b.ts' }),
    result(6),
    tool(9, 'Read', { file_path: '/w/c.ts' }),
    result(10),
    result(11),
    tool(15, 'Bash', { command: 'npm test' }), result(16),
    tool(20, 'Read', { file_path: '/vaults/v/one.md' }), result(21),
    tool(25, 'Edit', { file_path: '/vaults/v/one.md' }), result(26),
    tool(30, 'Read', { file_path: '/vaults/v/two.md' }), result(31),
    '{ not json',
    text(40),
    prompt(50),
    tool(55, 'Bash', { command: 'once more' }), result(56),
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
