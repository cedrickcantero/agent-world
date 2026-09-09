import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { AgentTracker } from '../../src/claude/agentTracker.js';
import * as L from '../fixtures/lines.js';
import { makeClaudeHome, writeSession, appendSession, writeSubagent, writeRegistry, FIXTURE_PROC_START } from '../fixtures/claudeHome.js';

const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const CWD = '/Users/me/Workspace/warehouse-tools';

function tracker(home: string, clock: { now: number }, alive: Set<number>) {
  return new AgentTracker({
    claudeHome: home, now: () => clock.now, isAlive: (pid) => alive.has(pid),
    liveWindowMs: 300000, idleAfterMs: 120000, subagentGraceMs: 60000,
    // Every fixture pid in this file "started" at FIXTURE_PROC_START, so a registry entry that
    // states the same start time is verified and keeps its socket path.
    procStartsFor: async (pids) => new Map(pids.map((pid) => [pid, FIXTURE_PROC_START])),
  });
}

describe('AgentTracker', () => {
  it('discovers a registry session and derives name, project, status, tail', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeRegistry(home, 100, 's1', CWD, 'pickeball-30');
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantThinking, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set([100]));
    const upserts: any[] = [];
    t.on('upsert', (a) => upserts.push(a));
    await t.poll();
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({ id: 's1', kind: 'session', name: 'pickeball-30', project: 'warehouse-tools', cwd: CWD, status: 'working', currentTool: 'Bash', model: 'claude-fable-5-1', gitBranch: 'staging' });
    expect(upserts[0].tail.map((l: any) => l.kind)).toEqual(['thinking', 'tool']);
  });

  it('discovers a transcript-only session within the live window and names it from custom-title', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 'abcd1234', [L.customTitle, L.userPrompt, L.assistantText], T0 - 1000);
    const t = tracker(home, clock, new Set());
    await t.poll();
    expect(t.agents()[0]).toMatchObject({ id: 'abcd1234', name: 'Host console rebuild', status: 'waiting' });
  });

  it('ignores a transcript-only session older than the live window', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 'old', [L.userPrompt, L.assistantText], T0 - 300001);
    const t = tracker(home, clock, new Set());
    await t.poll();
    expect(t.agents()).toEqual([]);
  });

  it('emits tail with only new lines and upsert when status changes', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    const p = await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    const events: string[] = [];
    t.on('upsert', (a) => events.push(`upsert:${a.status}`));
    t.on('tail', (_id, lines) => events.push(`tail:${lines.length}`));
    await t.poll();
    await appendSession(p, [L.userToolResult, L.assistantText], T0 + 1000);
    await t.poll();
    expect(events).toEqual(['upsert:working', 'tail:1', 'upsert:waiting']);
  });

  it('goes idle after idleAfter and offline/removed after liveWindow for transcript-only sessions', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantText], T0);
    const t = tracker(home, clock, new Set());
    const removed: string[] = [];
    t.on('remove', (id) => removed.push(id));
    await t.poll();
    clock.now = T0 + 120001;
    await t.poll();
    expect(t.agents()[0].status).toBe('idle');
    clock.now = T0 + 300001;
    await t.poll();
    expect(removed).toEqual(['s1']);
    expect(t.agents()).toEqual([]);
  });

  it('keeps a registry session with a live pid even when its transcript is stale', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeRegistry(home, 100, 's1', CWD);
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantText], T0 - 999999);
    const t = tracker(home, clock, new Set([100]));
    await t.poll();
    expect(t.agents()[0]).toMatchObject({ id: 's1', status: 'idle', name: 'warehouse-tools-s1' });
  });

  it('tracks subagents under their parent, finishes then removes them', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    await writeSubagent(home, CWD, 's1', 'a1b2c3', [L.userPrompt, L.assistantToolUse], { agentType: 'Explore', name: 'find-usages' }, T0);
    const t = tracker(home, clock, new Set());
    const removed: string[] = [];
    t.on('remove', (id) => removed.push(id));
    await t.poll();
    const sub = t.agents().find((a) => a.kind === 'subagent')!;
    expect(sub).toMatchObject({ id: 's1/a1b2c3', parentId: 's1', name: 'find-usages', status: 'working' });
    const subPath = join(home, 'projects', CWD.replace(/\//g, '-'), 's1', 'subagents', 'agent-a1b2c3.jsonl');
    await appendSession(subPath, [L.userToolResult, L.assistantText], T0);
    await t.poll();
    clock.now = T0 + 60001;
    await t.poll();
    expect(t.agents().find((a) => a.id === 's1/a1b2c3')!.status).toBe('finished');
    clock.now = T0 + 120001;
    await t.poll();
    expect(removed).toContain('s1/a1b2c3');
  });

  // The stored tail keeps 30 lines; the emitted delta must keep the same cap, or a transcript that
  // is truncated and re-read (or simply grows by a large batch between polls) ships the whole file
  // to every client in one message.
  it('caps the emitted tail delta at the stored tail length', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    const p = await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    const emitted: number[] = [];
    t.on('tail', (_id, lines) => emitted.push(lines.length));
    await t.poll();
    await appendSession(p, Array.from({ length: 40 }, () => L.assistantToolUse), T0 + 1000);
    await t.poll();
    expect(emitted.length).toBeGreaterThan(0);
    expect(Math.max(...emitted)).toBeLessThanOrEqual(30);
  });

  it('drops a subagent whose transcript file disappears', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const subPath = await writeSubagent(home, CWD, 's1', 'a1b2c3', [L.userPrompt, L.assistantToolUse], { agentType: 'Explore', name: 'find-usages' }, T0);
    const t = tracker(home, clock, new Set());
    const removed: string[] = [];
    t.on('remove', (id) => removed.push(id));
    await t.poll();
    expect(t.agents().some((a) => a.id === 's1/a1b2c3')).toBe(true);
    const { rm } = await import('node:fs/promises');
    await rm(subPath);
    await t.poll();
    expect(removed).toContain('s1/a1b2c3');
    expect(t.agents().some((a) => a.id === 's1/a1b2c3')).toBe(false);
  });

  it('counts malformed lines as parse failures and keeps going', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', ['{broken', L.userPrompt, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());
    await t.poll();
    expect(t.parseFailures).toBe(1);
    expect(t.agents()[0].status).toBe('working');
  });

  it('clears finishedAt and resumes working when a finished subagent produces new activity, staying tracked past 2x grace', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const subPath = await writeSubagent(home, CWD, 's1', 'a1b2c3', [L.userPrompt, L.assistantToolUse], { agentType: 'Explore', name: 'find-usages' }, T0);
    const t = tracker(home, clock, new Set());
    const removed: string[] = [];
    t.on('remove', (id) => removed.push(id));
    await t.poll();
    await appendSession(subPath, [L.userToolResult, L.assistantText], T0);
    await t.poll();
    clock.now = T0 + 60001;
    await t.poll();
    expect(t.agents().find((a) => a.id === 's1/a1b2c3')!.status).toBe('finished');

    await appendSession(subPath, [L.userToolResult, L.assistantToolUse], T0 + 60001);
    clock.now = T0 + 60002;
    await t.poll();
    expect(t.agents().find((a) => a.id === 's1/a1b2c3')!.status).toBe('working');

    clock.now = T0 + 60002 + 2 * 60000 + 1;
    await t.poll();
    expect(t.agents().find((a) => a.id === 's1/a1b2c3')).toBeDefined();
    expect(removed).not.toContain('s1/a1b2c3');
  });

  it('tracks a registry session before its transcript file exists, then continues once the file appears', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeRegistry(home, 100, 's1', CWD, 'pickeball-30');
    const t = tracker(home, clock, new Set([100]));
    await t.poll();
    expect(t.agents()).toHaveLength(1);
    expect(t.agents()[0]).toMatchObject({ id: 's1', status: 'starting', name: 'pickeball-30', cwd: CWD });

    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    await t.poll();
    expect(t.agents()).toHaveLength(1);
    expect(t.agents()[0]).toMatchObject({ id: 's1', status: 'working' });
  });

  it('attaches tasks and assigns a stable spriteIndex', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(home, 'tasks', 's1'));
    await writeFile(join(home, 'tasks', 's1', '1.json'), JSON.stringify({ id: '1', subject: 'Do it', status: 'in_progress' }));
    const t = tracker(home, clock, new Set());
    await t.poll();
    const a = t.agents()[0];
    expect(a.tasks).toEqual([{ id: '1', subject: 'Do it', status: 'in_progress' }]);
    expect(a.spriteIndex).toBeGreaterThanOrEqual(0);
    expect(a.spriteIndex).toBeLessThan(8);
    const t2 = tracker(home, clock, new Set());
    await t2.poll();
    expect(t2.agents()[0].spriteIndex).toBe(a.spriteIndex);
  });

  it('coalesces two concurrent poll() calls so a transcript is never double-ingested', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 'conc1', [L.userPrompt, L.assistantThinking, L.assistantToolUse], T0);
    const t = tracker(home, clock, new Set());

    // Fired back to back, with neither awaited before the second starts: without coalescing,
    // TranscriptTailer.readNew() is not re-entrant (it awaits stat then open between reading a
    // chunk and advancing its offset), so both calls would read the same bytes and ingest every
    // line twice.
    const p1 = t.poll();
    const p2 = t.poll();
    expect(p2).toBe(p1); // the second caller gets the exact same in-flight promise back
    await Promise.all([p1, p2]);

    const agent = t.agents()[0];
    expect(agent.tail.map((l) => l.kind)).toEqual(['thinking', 'tool']);

    // A poll after the first has fully settled is a normal, independent pass and must not be
    // coalesced away.
    await t.poll();
    expect(t.agents()[0].tail.map((l) => l.kind)).toEqual(['thinking', 'tool']);
  });

  it('threads the injected isOwned and canMessage predicates through to agents()', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 'sessA', [L.userPrompt], T0);
    await writeSession(home, CWD, 'sessB', [L.userPrompt], T0);
    const t = new AgentTracker({
      claudeHome: home, now: () => clock.now, isAlive: () => false,
      isOwned: (id) => id === 'sessA',
      canMessage: (id) => id === 'sessB',
    });
    await t.poll();
    const byId = Object.fromEntries(t.agents().map((a) => [a.id, a]));
    expect(byId.sessA).toMatchObject({ owned: true, messageable: false });
    expect(byId.sessB).toMatchObject({ owned: false, messageable: true });
  });

  it('defaults owned and messageable to false when no predicates are given', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeSession(home, CWD, 'plain1', [L.userPrompt], T0);
    const t = tracker(home, clock, new Set());
    await t.poll();
    expect(t.agents()[0]).toMatchObject({ owned: false, messageable: false });
  });

  // The socket path is read by the socket adapter through socketPathFor and by nobody else. It is
  // deliberately not on the broadcast Agent: the read-only half of the websocket is open to any
  // local client with no control token, and publishing the inbox path of every live session there
  // hands out a write channel into the user's sessions for no benefit at all.
  it('exposes the registry socket path through socketPathFor, and never on the broadcast agent', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeRegistry(home, 100, 's1', CWD, 'pickeball-30', '/tmp/agent-world-test-socks/100.sock', FIXTURE_PROC_START);
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const t = tracker(home, clock, new Set([100]));
    await t.poll();
    expect(t.socketPathFor('s1')).toBe('/tmp/agent-world-test-socks/100.sock');
    expect(JSON.stringify(t.agents()[0])).not.toContain('100.sock');
    expect((t.agents()[0] as unknown as Record<string, unknown>).socketPath).toBeUndefined();
  });

  it('leaves socketPathFor undefined when the registry states none', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeRegistry(home, 100, 's1', CWD, 'pickeball-30');
    await writeSession(home, CWD, 's1', [L.userPrompt], T0);
    const t = tracker(home, clock, new Set([100]));
    await t.poll();
    expect(t.socketPathFor('s1')).toBeUndefined();
  });

  it('never has a socket path for a subagent, even when its parent has one', async () => {
    const home = await makeClaudeHome();
    const clock = { now: T0 };
    await writeRegistry(home, 100, 's1', CWD, 'pickeball-30', '/tmp/agent-world-test-socks/100.sock', FIXTURE_PROC_START);
    await writeSession(home, CWD, 's1', [L.userPrompt, L.assistantToolUse], T0);
    await writeSubagent(home, CWD, 's1', 'a1b2c3', [L.userPrompt, L.assistantToolUse], { agentType: 'Explore', name: 'find-usages' }, T0);
    const t = tracker(home, clock, new Set([100]));
    await t.poll();
    const sub = t.agents().find((a) => a.kind === 'subagent')!;
    expect(t.socketPathFor(sub.id)).toBeUndefined();
  });
});
