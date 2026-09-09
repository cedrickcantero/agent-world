import { describe, it, expect } from 'vitest';
import { foldChanges } from '../../src/replay/changes.js';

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
    const out = foldChanges('s1', [
      tool(0, 'Bash', { command: 'early' }),
      tool(600, 'Read', { file_path: '/w/a.ts' }),
    ], notes, T0 + 300_000, T0 + 900_000);
    expect(out.map((c) => c.kind)).toEqual(['files']);
  });

  it('returns nothing for an empty transcript', () => {
    expect(foldChanges('s1', [], notes, WIDE.from, WIDE.to)).toEqual([]);
  });
});
