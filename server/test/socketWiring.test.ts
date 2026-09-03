import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentTracker } from '../src/claude/agentTracker.js';
import { CompositeController } from '../src/control/composite.js';
import { SocketAdapter } from '../src/control/socketAdapter.js';
import type { AgentController, LaunchRequest } from '../src/control/types.js';
import { makeClaudeHome, writeRegistry, FIXTURE_PROC_START } from './fixtures/claudeHome.js';

// SAFETY: this suite constructs the real object graph index.ts wires together (AgentTracker,
// CompositeController, SocketAdapter), which is exactly why it exists: none of the other 156
// tests build that real graph, so none of them could catch the wiring recursing on itself. Any
// socket bound here is created by this test in its own mkdtemp temp directory and torn down
// afterwards. Nothing here ever connects to, or even names, a real Claude Code session's socket,
// and nothing here reads a `.key` file or sends an auth line.

const noopOwned: AgentController = {
  launch: async (_req: LaunchRequest) => { throw new Error('not exercised by this test'); },
  send: async () => {},
  respondToPermission: () => {},
  canMessage: () => false,
  ownedIds: () => [],
  stop: async () => {},
  stopAll: async () => {},
};

/** Builds the same object graph index.ts builds: AgentTracker's canMessage predicate reads the
 *  composite through a forward-declared ref (the tracker has to exist before the socket adapter,
 *  whose socketPathFor reads the tracker directly), and the socket adapter's socketPathFor reads
 *  agents.socketPathFor rather than agents.agents(). See index.ts for why going through agents()
 *  would recurse. */
function wireLikeIndexTs(home: string) {
  let controllerRef: AgentController | undefined;
  const agents = new AgentTracker({
    claudeHome: home,
    isAlive: () => true,
    procStartsFor: async (pids) => new Map(pids.map((pid) => [pid, FIXTURE_PROC_START])),
    isOwned: (id) => controllerRef?.ownedIds().includes(id) ?? false,
    canMessage: (id) => controllerRef?.canMessage(id) ?? false,
  });
  const socket = new SocketAdapter({ socketPathFor: (id) => agents.socketPathFor(id) });
  const controller = new CompositeController(noopOwned, socket);
  controllerRef = controller;
  return { agents, controller };
}

describe('wiring AgentTracker + CompositeController + SocketAdapter as index.ts does', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('poll() completes without throwing for an external session whose socket path does not exist, and it is not messageable', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wiring-'));
    const home = await makeClaudeHome();
    // Named <pid>.sock for the pid the registry entry states: readRegistry drops a socket path
    // whose basename does not match, so a fixture that ignored that would never reach the adapter.
    const missingPath = join(dir, '100.sock');
    await writeRegistry(home, 100, 'ext-1', '/some/external/cwd', 'external-session', missingPath, FIXTURE_PROC_START);

    const { agents } = wireLikeIndexTs(home);

    await expect(agents.poll()).resolves.toBeUndefined();

    const agent = agents.agents().find((a) => a.id === 'ext-1');
    expect(agent).toBeDefined();
    expect(agent!.messageable).toBe(false);
  });

  it('poll() completes without throwing for an external session with a live socket, and it is messageable', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wiring-'));
    const home = await makeClaudeHome();
    const livePath = join(dir, '200.sock');
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject);
      server.listen(livePath, () => resolve());
    });
    try {
      await writeRegistry(home, 200, 'ext-2', '/some/external/cwd', 'external-session-2', livePath, FIXTURE_PROC_START);

      const { agents } = wireLikeIndexTs(home);

      await expect(agents.poll()).resolves.toBeUndefined();

      const agent = agents.agents().find((a) => a.id === 'ext-2');
      expect(agent).toBeDefined();
      expect(agent!.messageable).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // The property that matters if the undocumented procStart convention ever changes under us: the
  // session is still discovered and still in the world. Only its message box is gone, and the
  // terminal button (which needs nothing but the session id and cwd) still works.
  it('still discovers a session whose start time cannot be verified, and only makes it unmessageable', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wiring-'));
    const home = await makeClaudeHome();
    const livePath = join(dir, '300.sock');
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject);
      server.listen(livePath, () => resolve());
    });
    try {
      await writeRegistry(home, 300, 'ext-3', '/some/external/cwd', 'external-session-3', livePath, 'Fri Jan  1 00:00:00 1999');

      const { agents } = wireLikeIndexTs(home);
      await agents.poll();

      const agent = agents.agents().find((a) => a.id === 'ext-3');
      expect(agent).toBeDefined();
      expect(agent!.name).toBe('external-session-3');
      expect(agent!.messageable).toBe(false);
      expect(agents.socketPathFor('ext-3')).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
