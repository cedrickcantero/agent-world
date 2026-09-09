import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { AgentTracker } from '../../src/claude/agentTracker.js';
import * as L from '../fixtures/lines.js';
import { makeClaudeHome, writeSession, appendSession, writeSubagent, encodeCwd, FIXTURE_PROC_START } from '../fixtures/claudeHome.js';

const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const CWD = '/Users/me/Workspace/warehouse-tools';

// A Read on an ordinary repo file. Kept here rather than added to fixtures/lines.ts because only
// this suite needs a tool other than Bash, and a new shared line would change what every other
// suite's tail and status assertions see.
const assistantRead = JSON.stringify({
  type: 'assistant', timestamp: '2026-09-02T01:32:46.000Z', gitBranch: 'staging', sessionId: 's1',
  message: { model: 'claude-fable-5-1', role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/Users/me/Workspace/warehouse-tools/src/a.ts' } }] },
});

// A Bash call marked end_turn. Real transcripts do not really shape a message this way, but it is
// the only way to prove toAgent's own suppression actually does the suppressing, rather than the
// test passing by accident because activityFrom already returns undefined for a plain end-turn text
// block (as it does for L.assistantText).
const assistantToolUseEndTurn = JSON.stringify({
  type: 'assistant', timestamp: '2026-09-02T01:32:44.809Z', gitBranch: 'staging', sessionId: 's1',
  message: { model: 'claude-fable-5-1', role: 'assistant', stop_reason: 'end_turn',
    content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } }] },
});

function tracker(home: string, clock: { now: number }, alive: Set<number>) {
  return new AgentTracker({
    claudeHome: home, now: () => clock.now, isAlive: (pid) => alive.has(pid),
    liveWindowMs: 300000, idleAfterMs: 120000, subagentGraceMs: 60000,
    procStartsFor: async (pids) => new Map(pids.map((pid) => [pid, FIXTURE_PROC_START])),
  });
}

const transcript = (home: string) => join(home, 'projects', encodeCwd(CWD), 's1.jsonl');

describe('AgentTracker activity', () => {
  it('stamps since when the kind changes, and holds it while the kind repeats', async () => {
    // Two Bash calls in a row are ONE visit to the terminal. If `since` moved on the second, the
    // client's settle rule could never fire for a busy agent: every poll would look like a brand
    // new activity and the sprite would restart its walk before ever finishing it.
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    await t.poll();
    expect(t.agents()[0].activity).toEqual({ kind: 'terminal', since: T0 });

    clock.now = T0 + 1000;
    await appendSession(transcript(home), [L.assistantToolUse], clock.now);
    await t.poll();
    expect(t.agents()[0].activity).toEqual({ kind: 'terminal', since: T0 });
  });

  it('restamps when the kind actually changes', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    await t.poll();

    clock.now = T0 + 1000;
    await appendSession(transcript(home), [assistantRead], clock.now);
    await t.poll();
    // assistantRead's tool input carries a string file_path, so activityFrom returns a path
    // alongside the kind, and toAgent rides it onto the wire shape (see the comment on that
    // assignment). The brief's own draft of this assertion omitted it; included here because it is
    // the actual, spec-correct output of the exact code the brief also specifies for toAgent.
    expect(t.agents()[0].activity).toEqual({ kind: 'files', path: '/Users/me/Workspace/warehouse-tools/src/a.ts', since: T0 + 1000 });
  });

  it('drops the activity when the tool stops', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    await t.poll();

    clock.now = T0 + 1000;
    await appendSession(transcript(home), [L.assistantText], clock.now);
    await t.poll();
    expect(t.agents()[0].activity).toBeUndefined();
  });

  it('does not restamp since when agents() is called again with no new lines', async () => {
    // toAgent is a read accessor, and WorldStore.relayout reaches it through agents() on every
    // note change. If `since` were computed there, editing any note in any vault would reset every
    // agent's walk timer and nothing in the office would ever settle. This is the exact shape of a
    // defect the awareness sub-project shipped and had to move out of toAgent.
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    await t.poll();

    const first = t.agents()[0].activity;
    clock.now = T0 + 60_000;
    expect(t.agents()[0].activity).toEqual(first);
    expect(t.agents()[0].activity).toEqual({ kind: 'terminal', since: T0 });
  });

  // FINDING: a session that stopped mid-tool stood at its prop indefinitely.
  //
  // ingest() returns early the moment no new lines arrived, so t.activity is only ever recomputed
  // when the transcript grows, and only a new non-tool entry clears it. A session whose last line
  // is an assistant tool_use and which then goes quiet -- Ctrl-C'd, crashed, or waiting on
  // something that never comes -- kept reporting that tool for as long as its registry entry lived.
  // The client cannot fix that on its own: its RETURN_MS linger measures the activity leaving the
  // wire, and this one never left. The design document says the opposite in as many words: an agent
  // that finished ten minutes ago is sitting down, not standing at a filing cabinet forever.
  it('takes the activity off a session that has gone quiet, however its transcript ended', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    await t.poll();
    expect(t.agents()[0].status).toBe('working');
    expect(t.agents()[0].activity).toEqual({ kind: 'terminal', since: T0 });

    // Past idleAfterMs with nothing appended, and nothing ever will be, which is what makes this
    // unfixable downstream: it is the exact shape a Ctrl-C'd session leaves behind. Reproduced by
    // execution before the fix at 200 seconds, still reporting {kind:'terminal', since: T0}
    // alongside a status of 'idle'.
    clock.now = T0 + 200_000;
    await t.poll();
    const quiet = t.agents()[0];
    expect(quiet.status).toBe('idle');
    expect(quiet.activity).toBeUndefined();
  });

  it('gives a finished subagent no activity, whatever its last tool block said', async () => {
    // The same rule the status derivation already applies at the attach point: a finished subagent
    // is done. Without it, every subagent that ever ran would stand at a prop forever, because
    // nothing more is ever appended to its transcript to clear the activity.
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    await writeSubagent(home, CWD, 's1', 'a1b2c3', [L.userPrompt, assistantToolUseEndTurn], { agentType: 'Explore', name: 'find-usages' }, T0);
    const t = tracker(home, clock, new Set());
    await t.poll();
    const sub = t.agents().find((a) => a.kind === 'subagent')!;
    expect(sub.activity).toEqual({ kind: 'terminal', since: T0 });

    // Past the grace period with nothing new appended: the transcript never changes again, so the
    // only thing that can clear the activity is toAgent's status gate (which this subagent now
    // fails, its status having been forced to 'finished' just above it), not a fresh ingest() call.
    clock.now = T0 + 60001;
    await t.poll();
    const finished = t.agents().find((a) => a.id === 's1/a1b2c3')!;
    expect(finished.status).toBe('finished');
    expect(finished.activity).toBeUndefined();
  });
});
