import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { AgentTracker } from '../src/claude/agentTracker.js';
import { VaultTracker } from '../src/vault/vaultTracker.js';
import { WorldStore } from '../src/world/world.js';
import { startServer } from '../src/ws.js';
import { SessionIndex } from '../src/history/indexer.js';
import { EventLog } from '../src/history/eventLog.js';
import type { Config } from '../src/config.js';
import type { AgentController } from '../src/control/types.js';
import * as L from './fixtures/lines.js';
import { makeClaudeHome, writeSession, appendSession } from './fixtures/claudeHome.js';

const stubController = (): AgentController => ({
  launch: vi.fn(async () => ({ sessionId: 'stub-1' })),
  send: vi.fn(async () => {}),
  respondToPermission: vi.fn(),
  canMessage: () => false,
  ownedIds: () => [],
  stop: vi.fn(async () => {}),
  stopAll: vi.fn(async () => {}),
});

const T0 = Date.parse('2026-09-02T01:33:00.000Z');
const CWD = '/Users/me/Workspace/demo';

function collect(ws: WebSocket) {
  const msgs: any[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  return msgs;
}
function waitFor(fn: () => boolean, ms = 3000) {
  return new Promise<void>((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => { if (fn()) { clearInterval(iv); res(); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout')); } }, 10);
  });
}

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.reverse()) await c(); cleanup = []; });

describe('server integration', () => {
  it('sends a snapshot, then deltas as the transcript grows, and answers note:get', async () => {
    const home = await makeClaudeHome();
    const vroot = await mkdtemp(join(tmpdir(), 'v-'));
    const vpath = join(vroot, 'Notes');
    await mkdir(vpath);
    await writeFile(join(vpath, 'overview.md'), '# Overview\nHello [[missing]]');
    const clock = { now: T0 };
    const path = await writeSession(home, CWD, 'sess1', [L.userPrompt, L.assistantToolUse], T0);

    const agents = new AgentTracker({ claudeHome: home, now: () => clock.now, isAlive: () => false });
    const vault = new VaultTracker([{ id: 'Notes', name: 'Notes', path: vpath, noteCount: 0 }], { usePolling: true });
    await vault.start(); cleanup.push(() => vault.stop());
    await agents.poll();
    const store = new WorldStore(agents, vault);
    const cfg = { port: 0, clientDist: undefined } as Config;
    // Never refreshed: this suite exercises snapshot/delta/note:get, not the history index, so an
    // instance that always reports zero sessions is enough to satisfy startServer's signature.
    const sessionIndex = new SessionIndex({ claudeHome: home, cachePath: join(home, 'index.json') });
    // A freshly loaded, empty EventLog: this suite exercises snapshot/delta/note:get, not the
    // event log itself.
    const eventLog = new EventLog(join(home, 'events.jsonl'));
    await eventLog.load();
    const server = await startServer(cfg, store, vault, stubController(), sessionIndex, eventLog); cleanup.push(() => server.close());

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    cleanup.push(async () => { ws.close(); });
    const msgs = collect(ws);
    await new Promise((r) => ws.on('open', r));
    await waitFor(() => msgs.length >= 1);
    expect(msgs[0].type).toBe('snapshot');
    expect(msgs[0].state.agents[0]).toMatchObject({ id: 'sess1', status: 'working', currentTool: 'Bash' });
    expect(msgs[0].state.notes[0].id).toBe('Notes/overview');
    expect(msgs[0].state.map.width).toBe(51);
    // The empty log's event:read, sent right after the (empty) replay on every connection.
    await waitFor(() => msgs.length >= 2);
    expect(msgs[1].type).toBe('event:read');

    await appendSession(path, [L.userToolResult, L.assistantText], T0 + 500);
    await agents.poll();
    await waitFor(() => msgs.length >= 4);
    expect(msgs.map((m) => m.type)).toEqual(['snapshot', 'event:read', 'agent:tail', 'agent:upsert']);
    expect(msgs[3].agent.status).toBe('waiting');

    ws.send(JSON.stringify({ type: 'note:get', id: 'Notes/overview' }));
    await waitFor(() => msgs.some((m) => m.type === 'note:body'));
    const body = msgs.find((m) => m.type === 'note:body');
    expect(body.html).toContain('<h1>Overview</h1>');
    expect(body.html).toContain('unresolved');

    // lastActivityAt is T0 + 500 (set by the second appendSession's mtime), so removal needs
    // now - lastActivityAt > LIVE_WINDOW (300000ms), i.e. now > T0 + 300500, not just T0 + 300001.
    clock.now = T0 + 301000;
    await agents.poll();
    await waitFor(() => msgs.some((m) => m.type === 'agent:remove'));
    expect(msgs[msgs.length - 1]).toEqual({ type: 'agent:remove', id: 'sess1' });
    ws.close();
  });
});
