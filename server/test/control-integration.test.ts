import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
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
import { makeClaudeHome } from './fixtures/claudeHome.js';

const waitFor = (fn: () => boolean, ms = 3000) => new Promise<void>((res, rej) => {
  const t0 = Date.now();
  const iv = setInterval(() => { if (fn()) { clearInterval(iv); res(); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout')); } }, 10);
});

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.reverse()) await c(); cleanup = []; });

async function harness(controller: AgentController) {
  const home = await makeClaudeHome();
  const vroot = await mkdtemp(join(tmpdir(), 'v-'));
  const vpath = join(vroot, 'Notes');
  await mkdir(vpath);
  await writeFile(join(vpath, 'n.md'), '# N');
  const agents = new AgentTracker({ claudeHome: home, isAlive: () => false });
  const vault = new VaultTracker([{ id: 'Notes', name: 'Notes', path: vpath, noteCount: 0 }], { usePolling: true });
  await vault.start(); cleanup.push(() => vault.stop());
  await agents.poll();
  const store = new WorldStore(agents, vault);
  // Never refreshed: this suite exercises control messages, not the history index, so an
  // instance that always reports zero sessions is enough to satisfy startServer's signature.
  const sessionIndex = new SessionIndex({ claudeHome: home, cachePath: join(home, 'index.json') });
  // A freshly loaded, empty EventLog: this suite exercises control messages, not the event log
  // itself.
  const eventLog = new EventLog(join(home, 'events.jsonl'));
  await eventLog.load();
  const server = await startServer({ port: 0, permissionTimeoutMs: 1000 } as Config, store, vault, controller, sessionIndex, eventLog);
  cleanup.push(() => server.close());
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  cleanup.push(async () => ws.close());
  const msgs: any[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  await new Promise((r) => ws.on('open', r));
  await waitFor(() => msgs.length >= 1);
  // The four control messages require this run's token (see ws.ts). Taken straight off the server
  // handle rather than through /control-token, since this suite is in the same process.
  return { ws, msgs, home, token: server.controlToken };
}

const stub = (over: Partial<AgentController> = {}): AgentController => ({
  launch: vi.fn(async () => ({ sessionId: 'new-1' })),
  send: vi.fn(async () => {}),
  respondToPermission: vi.fn(),
  canMessage: () => true,
  ownedIds: () => [],
  stop: vi.fn(async () => {}),
  stopAll: vi.fn(async () => {}),
  ...over,
});

describe('control over the websocket', () => {
  it('launches and broadcasts agent:launched', async () => {
    const c = stub();
    const { ws, msgs, token } = await harness(c);
    ws.send(JSON.stringify({ type: 'agent:launch', cwd: process.cwd(), prompt: 'go', model: 'claude-opus-5', permissionMode: 'default', token }));
    await waitFor(() => msgs.some((m) => m.type === 'agent:launched'));
    expect(c.launch).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'go', permissionMode: 'default' }));
    expect(msgs.find((m) => m.type === 'agent:launched').agentId).toBe('new-1');
  });

  it('rejects a launch with a bad cwd or a disallowed permission mode', async () => {
    const c = stub();
    const { ws, msgs, token } = await harness(c);
    ws.send(JSON.stringify({ type: 'agent:launch', cwd: '/definitely/not/here', prompt: 'go', model: 'm', permissionMode: 'default', token }));
    await waitFor(() => msgs.some((m) => m.type === 'error'));
    ws.send(JSON.stringify({ type: 'agent:launch', cwd: process.cwd(), prompt: 'go', model: 'm', permissionMode: 'bypassPermissions', token }));
    await waitFor(() => msgs.filter((m) => m.type === 'error').length >= 2);
    expect(c.launch).not.toHaveBeenCalled();
  });

  it('forwards send and permission decisions, and reports send failures', async () => {
    const c = stub({ send: vi.fn(async () => { throw new Error('stream closed'); }) });
    const { ws, msgs, token } = await harness(c);
    ws.send(JSON.stringify({ type: 'agent:send', agentId: 'a', text: 'hello', token }));
    await waitFor(() => msgs.some((m) => m.type === 'agent:send:result' && m.ok === false));
    const failed = msgs.find((m) => m.type === 'agent:send:result' && m.ok === false);
    expect(failed.agentId).toBe('a');
    expect(failed.reason).toMatch(/stream closed/);
    ws.send(JSON.stringify({ type: 'agent:permission', agentId: 'a', requestId: 'r1', decision: 'allow', token }));
    await waitFor(() => (c.respondToPermission as any).mock.calls.length === 1);
    expect((c.respondToPermission as any).mock.calls[0]).toEqual(['a', 'r1', 'allow']);
  });

  // The client keeps the user's typed text until the server says the frame was handed off, so the
  // outcome of a send has to come back over the socket. Nothing here claims delivery: the result
  // only says the server got as far as handing the message to the agent.
  it('answers a successful send with agent:send:result ok', async () => {
    const c = stub();
    const { ws, msgs, token } = await harness(c);
    ws.send(JSON.stringify({ type: 'agent:send', agentId: 'a', text: 'hello', token }));
    await waitFor(() => msgs.some((m) => m.type === 'agent:send:result'));
    const result = msgs.find((m) => m.type === 'agent:send:result');
    expect(result).toMatchObject({ agentId: 'a', ok: true });
    expect(c.send).toHaveBeenCalledWith('a', 'hello');
  });
});
