import { describe, it, expect } from 'vitest';
import { rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import type { Agent, Note, SessionSummary, Vault } from '@agent-world/shared';
import { buildTimeline, streamLines } from '../../src/replay/timeline.js';
import { WorldStore } from '../../src/world/world.js';
import { makeClaudeHome, writeSession } from '../fixtures/claudeHome.js';

const T0 = Date.parse('2026-09-01T10:00:00.000Z');
const at = (offsetSec: number) => new Date(T0 + offsetSec * 1000).toISOString();

/** The only record shape that produces a change: an assistant turn carrying one tool_use. */
const tool = (offsetSec: number, name: string, input: unknown) => JSON.stringify({
  type: 'assistant', timestamp: at(offsetSec), sessionId: 's',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name, input }] },
});

/** The record that follows every tool call in a real transcript, and that no fixture in this
 *  directory used to contain. It changes no activity (see the fold in changes.ts), but leaving it
 *  out means these fixtures describe a file format that does not exist on disk, so every sequence
 *  of tool calls below is written with them. */
const result = (offsetSec: number) => JSON.stringify({
  type: 'user', timestamp: at(offsetSec), sessionId: 's',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
});

const DAY = 24 * 60 * 60 * 1000;
const WINDOW = { from: T0 - 1000, to: T0 + DAY };

/** A summary shaped exactly as SessionIndex produces one, so the reader is driven by the same
 *  values the live server hands it. */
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

class FakeAgents extends EventEmitter { parseFailures = 0; agents(): Agent[] { return []; } }
class FakeVault extends EventEmitter {
  constructor(private n: Note[] = [], private v: Vault[] = []) { super(); }
  notes() { return this.n; }
  links() { return []; }
  vaults() { return this.v; }
}

/** A real Layout, through the same entry point ws.ts uses, so the positions under test are the
 *  ones a client would actually receive. */
function layoutOf(notes: Note[] = [], vaults: Vault[] = []) {
  const store = new WorldStore(new FakeAgents() as any, new FakeVault(notes, vaults) as any);
  return (agents: Agent[]) => store.layoutFor(agents);
}

describe('buildTimeline', () => {
  it('turns one session into its changes, in time order', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, '/w/repo', 's1', [
      tool(0, 'Bash', { command: 'npm test' }), result(1),
      tool(30, 'Read', { file_path: '/w/repo/src/main.ts' }), result(31),
    ]);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({ sessionId: 's1', cwd: '/w/repo' })],
    });

    expect(out.changes.map((c) => [c.at - T0, c.kind])).toEqual([[0, 'terminal'], [30_000, 'files']]);
    expect(out.unreadable).toBe(0);
    expect(out.from).toBe(WINDOW.from);
    expect(out.to).toBe(WINDOW.to);
  });

  it('includes a session that started before the window and ended inside it', async () => {
    // Selection is by OVERLAP, never by endedAt alone the way the history panel's perDay buckets:
    // a session that ran through midnight did most of its work on the earlier day, and an endedAt
    // test would make it invisible there. This session's startedAt is an hour before `from`.
    const home = await makeClaudeHome();
    await writeSession(home, '/w/repo', 'overnight', [tool(0, 'Bash', { command: 'npm test' }), result(1)]);

    const out = await buildTimeline({
      from: T0 - 1000, to: T0 + DAY, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({ sessionId: 'overnight', cwd: '/w/repo', startedAt: T0 - 3_600_000, endedAt: T0 + 60_000 })],
    });

    expect(out.agents.map((a) => a.id)).toEqual(['overnight']);
    expect(out.changes.map((c) => c.kind)).toEqual(['terminal']);
  });

  it('includes a session that started inside the window and is still running past it', async () => {
    // The other half of the overlap guarantee, and the half an endedAt-only filter actually drops.
    // The previous test's session has its endedAt INSIDE the window, so a filter of
    // `endedAt >= from && endedAt <= to` (the exact perDay bucketing bug the spec warns against)
    // would still select it, leaving that half of the overlap filter unguarded. This session's
    // startedAt is inside the window and its endedAt is an hour AFTER `to`: it is still running
    // when the day's window closes, which is exactly the case an endedAt-only filter loses.
    const home = await makeClaudeHome();
    await writeSession(home, '/w/repo', 'stillRunning', [tool(0, 'Bash', { command: 'npm test' }), result(1)]);

    const out = await buildTimeline({
      from: T0 - 1000, to: T0 + DAY, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({
        sessionId: 'stillRunning', cwd: '/w/repo', startedAt: T0 + 1000, endedAt: T0 + DAY + 3_600_000,
      })],
    });

    expect(out.agents.map((a) => a.id)).toEqual(['stillRunning']);
    expect(out.changes.map((c) => c.kind)).toEqual(['terminal']);
  });

  it('leaves a session outside the window alone and never opens its transcript', async () => {
    const home = await makeClaudeHome();
    const inside = await writeSession(home, '/w/repo', 'inside', [tool(0, 'Bash', { command: 'ls' }), result(1)]);
    const outside = await writeSession(home, '/w/repo', 'outside', [tool(0, 'Bash', { command: 'ls' }), result(1)]);

    const opened: string[] = [];
    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [
        summary({ sessionId: 'inside', cwd: '/w/repo' }),
        summary({ sessionId: 'outside', cwd: '/w/repo', startedAt: T0 + 10 * DAY, endedAt: T0 + 11 * DAY }),
      ],
      readLines: (p) => { opened.push(p); return streamLines(p); },
    });

    expect(opened).toEqual([inside]);
    expect(opened).not.toContain(outside);
    expect(out.agents.map((a) => a.id)).toEqual(['inside']);
  });

  it('returns agents that have been positioned, one seat each', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, '/w/repo', 's1', [tool(0, 'Bash', { command: 'ls' }), result(1)]);
    await writeSession(home, '/w/repo', 's2', [tool(5, 'Read', { file_path: '/w/repo/a.ts' }), result(6)]);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({ sessionId: 's1', cwd: '/w/repo' }), summary({ sessionId: 's2', cwd: '/w/repo' })],
    });

    expect(out.agents).toHaveLength(2);
    for (const a of out.agents) expect(a.position).not.toEqual({ x: 0, y: 0 });
    // Two sessions in one project are two people, so they cannot share a seat.
    expect(out.agents[0].position).not.toEqual(out.agents[1].position);
  });

  it('counts a transcript the index knows about but disk no longer has, and carries on', async () => {
    const home = await makeClaudeHome();
    const gone = await writeSession(home, '/w/repo', 'gone', [tool(0, 'Bash', { command: 'ls' }), result(1)]);
    await writeSession(home, '/w/repo', 'here', [tool(10, 'Bash', { command: 'ls' }), result(11)]);
    await rm(gone);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({ sessionId: 'gone', cwd: '/w/repo' }), summary({ sessionId: 'here', cwd: '/w/repo' })],
    });

    expect(out.unreadable).toBe(1);
    expect(out.changes.map((c) => c.agentId)).toEqual(['here']);
    // The session still ran, so it still gets a ghost. It simply has nothing to do.
    expect(out.agents.map((a) => a.id).sort()).toEqual(['gone', 'here']);
  });

  it('merges the changes of two sessions into one time-ordered list', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, '/w/repo', 's1', [
      tool(0, 'Bash', { command: 'ls' }), result(1),
      tool(20, 'Read', { file_path: '/w/repo/a.ts' }), result(21),
    ]);
    await writeSession(home, '/w/other', 's2', [
      tool(10, 'Read', { file_path: '/w/other/b.ts' }), result(11),
      tool(30, 'Bash', { command: 'ls' }), result(31),
    ]);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({ sessionId: 's1', cwd: '/w/repo' }), summary({ sessionId: 's2', cwd: '/w/other' })],
    });

    expect(out.changes.map((c) => [c.agentId, c.at - T0])).toEqual([
      ['s1', 0], ['s2', 10_000], ['s1', 20_000], ['s2', 30_000],
    ]);
  });

  it('resolves a read of a note into a library visit', async () => {
    // The resolver is not a nicety: activityFrom never returns library, so without one this whole
    // trip to the shelves would collapse into the surrounding files activity and vanish.
    const home = await makeClaudeHome();
    const vaultPath = `${home}/vault`;
    await writeSession(home, '/w/repo', 's1', [
      tool(0, 'Read', { file_path: '/w/repo/src/main.ts' }), result(1),
      tool(10, 'Read', { file_path: `${vaultPath}/notes/one.md` }), result(11),
    ]);
    const vaults: Vault[] = [{ id: 'v', name: 'v', path: vaultPath, noteCount: 1 }];
    const notes: Note[] = [{
      id: 'v/notes/one', vaultId: 'v', title: 'one', folder: 'notes', relPath: 'notes/one.md',
      frontmatter: {}, position: { x: 0, y: 0 },
    }];

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes, vaults, layout: layoutOf(notes, vaults),
      sessions: [summary({ sessionId: 's1', cwd: '/w/repo' })],
    });

    expect(out.changes.map((c) => c.kind)).toEqual(['files', 'library']);
    expect(out.changes[1].noteId).toBe('v/notes/one');
  });

  it('finds a transcript whose directory name cannot be derived from the cwd', async () => {
    // Claude Code's encoded directory names are lossy (a dot in the path becomes a dash too), which
    // is why the index refuses to decode them and why this reader locates a transcript by walking
    // the directory rather than by re-encoding the summary's cwd.
    const home = await makeClaudeHome();
    await writeSession(home, '/Users/me/.config/tool', 'dotted', [tool(0, 'Bash', { command: 'ls' }), result(1)]);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({ sessionId: 'dotted', cwd: '/Users/me/.config/tool', project: 'tool' })],
    });

    expect(out.unreadable).toBe(0);
    expect(out.changes.map((c) => c.kind)).toEqual(['terminal']);
  });

  it('labels a ghost the way the history panel labels the same session', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, '/w/repo', 'abcd1234', [tool(0, 'Bash', { command: 'ls' }), result(1)]);
    await writeSession(home, '/w/repo', 'efgh5678', [tool(0, 'Bash', { command: 'ls' }), result(1)]);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [
        summary({ sessionId: 'abcd1234', cwd: '/w/repo', title: 'Host console rebuild' }),
        summary({ sessionId: 'efgh5678', cwd: '/w/repo' }),
      ],
    });

    const byId = new Map(out.agents.map((a) => [a.id, a]));
    expect(byId.get('abcd1234')!.name).toBe('Host console rebuild');
    expect(byId.get('efgh5678')!.name).toBe('repo-efgh');
    expect(byId.get('efgh5678')!.cwd).toBe('/w/repo');
    expect(byId.get('efgh5678')!.project).toBe('repo');
  });

  it('produces one ghost and one set of changes when a session id appears in several projects', async () => {
    // NOT a hypothetical. `ed8846ee-18c0-4aac-874c-cdbca381cbe0.jsonl` sits in three project
    // directories on the development machine, a repo and two of its `.claude-worktrees` siblings,
    // because resuming a session from a worktree writes a copy of it under that worktree's own
    // encoded directory. SessionIndex keys its cache by PATH and takes the id from the basename, so
    // all three reach buildTimeline as summaries carrying one sessionId. Left alone that was three
    // ghosts sharing one id and one seat, three folds of whichever single file the id-keyed
    // transcript map happened to hand back, and therefore every change emitted three times:
    // measured on a real window, 12 agents of which only 10 ids were unique and 670 of 3657 changes
    // exact duplicates.
    const home = await makeClaudeHome();
    const lines = [tool(0, 'Bash', { command: 'ls' }), result(1)];
    await writeSession(home, '/w/repo', 'shared', lines);
    await writeSession(home, '/w/repo/.claude-worktrees/one', 'shared', lines);
    await writeSession(home, '/w/repo/.claude-worktrees/two', 'shared', lines);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [
        summary({ sessionId: 'shared', cwd: '/w/repo', bytes: 300 }),
        summary({ sessionId: 'shared', cwd: '/w/repo/.claude-worktrees/one', bytes: 100 }),
        summary({ sessionId: 'shared', cwd: '/w/repo/.claude-worktrees/two', bytes: 200 }),
      ],
    });

    expect(out.agents.map((a) => a.id)).toEqual(['shared']);
    // lastAt is the tool_result at 1s, the last record that still said the Bash was running.
    expect(out.changes).toEqual([{ agentId: 'shared', at: T0, kind: 'terminal', lastAt: T0 + 1_000 }]);
  });

  it('keeps the largest copy when a session id appears in several projects', async () => {
    // Which copy wins is a deliberate choice, not readdir order (the old "first wins" rule would
    // take the 1.9MB copy of that session as readily as the 2.7MB one). These are copies of ONE
    // conversation that diverged when it was resumed, so the longest holds the most of it. The
    // small copy here stops after the Bash; the large one goes on to read a file, so the extra
    // `files` change is the proof that the large one was the file actually folded. The ghost has to
    // come from the same copy, which is why the summaries are deduped on `bytes`, the very stat
    // size transcriptPaths compares.
    const home = await makeClaudeHome();
    await writeSession(home, '/w/small', 'shared', [tool(0, 'Bash', { command: 'ls' }), result(1)]);
    await writeSession(home, '/w/large', 'shared', [
      tool(0, 'Bash', { command: 'ls' }), result(1),
      tool(30, 'Read', { file_path: '/w/large/a.ts' }), result(31),
    ]);

    const out = await buildTimeline({
      ...WINDOW, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [
        summary({ sessionId: 'shared', cwd: '/w/small', title: 'the short copy', bytes: 100 }),
        summary({ sessionId: 'shared', cwd: '/w/large', title: 'the long copy', bytes: 400 }),
      ],
    });

    expect(out.changes.map((c) => c.kind)).toEqual(['terminal', 'files']);
    expect(out.agents.map((a) => a.name)).toEqual(['the long copy']);
    expect(out.agents[0].cwd).toBe('/w/large');
  });

  it('says nothing at all when no session overlaps the window', async () => {
    const home = await makeClaudeHome();
    await writeSession(home, '/w/repo', 's1', [tool(0, 'Bash', { command: 'ls' }), result(1)]);

    const out = await buildTimeline({
      from: T0 + 10 * DAY, to: T0 + 11 * DAY, claudeHome: home, notes: [], vaults: [], layout: layoutOf(),
      sessions: [summary({ sessionId: 's1', cwd: '/w/repo' })],
    });

    expect(out).toEqual({ from: T0 + 10 * DAY, to: T0 + 11 * DAY, agents: [], changes: [], unreadable: 0 });
  });
});
