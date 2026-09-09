import { loadConfig } from './config.js';
import { AgentTracker } from './claude/agentTracker.js';
import { discoverVaults } from './vault/discover.js';
import { discoverProjects } from './projects/projects.js';
import { ProjectWatcher } from './projects/projectWatcher.js';
import type { ProjectInput } from './world/layout.js';
import { VaultTracker } from './vault/vaultTracker.js';
import { WorldStore } from './world/world.js';
import { startServer } from './ws.js';
import { SessionIndex } from './history/indexer.js';
import { EventLog } from './history/eventLog.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { SdkAdapter, type QueryFn } from './control/sdkAdapter.js';
import { SocketAdapter } from './control/socketAdapter.js';
import { CompositeController } from './control/composite.js';
import { readOwned } from './control/owned.js';
import type { AgentController } from './control/types.js';
import type { ServerMessage, WorldEvent } from '@agent-world/shared';
import { InterruptPolicy } from './awareness/policy.js';
import { makeDispatch } from './awareness/dispatch.js';
import { notifyMacOS } from './awareness/osascript.js';

// The SDK's own `query` has types specific to it (SDKUserMessage, Options, Query) that
// SdkAdapter deliberately does not depend on, so it can be tested against a fake with no real
// SDK types in play. This is the one place, and the only import of the SDK in the whole
// server, that bridges the two: the shapes are compatible at runtime (SdkAdapter only ever
// pushes plain user messages and reads a generic `session_id` field), so the cast is safe.
const queryFn: QueryFn = query as unknown as QueryFn;

async function main() {
  const cfg = loadConfig();
  if (!existsSync(cfg.claudeHome)) {
    console.error(`agent-world: CLAUDE_HOME not found at ${cfg.claudeHome}`);
    process.exit(1);
  }

  const sessionIndex = new SessionIndex({ claudeHome: cfg.claudeHome, cachePath: join(cfg.dataDir, 'index.json') });
  // Deliberately not awaited: the first scan of every transcript on disk is slower than everything
  // else in startup put together, and the world is useful before the history is. Caught like the
  // interval's call below, so a rejection here is a logged line rather than an unhandled rejection.
  // Overlapping with the interval's first scan is handled inside SessionIndex.refresh(), which
  // joins a scan already running rather than starting a second one.
  void sessionIndex.refresh().catch((e) => console.error('history refresh failed', e));

  const vaults = await discoverVaults(cfg.obsidianRegistry, cfg.vaultDirs);
  if (vaults.length === 0) {
    console.error('agent-world: no Obsidian vaults found. Set VAULT_DIRS=/path/a:/path/b or open a vault in Obsidian once.');
    process.exit(1);
  }

  // Set once their real targets exist, so callbacks built before those targets do can still
  // close over them.
  let broadcast: (msg: ServerMessage) => void = () => {};
  let pollNow: () => void = () => {};
  // AgentTracker's isOwned/canMessage predicates read the composite controller through this ref,
  // filled in once the controller exists. The tracker is built first (see below, for why), so at
  // construction time there is nothing yet to read; the predicates close over the ref instead of
  // the controller itself, keeping the tracker -> control dependency one way (a plain function,
  // never an import of a controller type).
  let controllerRef: AgentController | undefined;
  // dispatch itself is built after the server exists (it delivers through server.presence/
  // isWatched/deliver), but the tracker that needs to call it is built first, for the same reason
  // the controller predicates above go through a ref instead of a direct reference.
  let dispatchRef: (events: WorldEvent[]) => void = () => {};

  // Ids owned by a previous run of this server. Their SDK streams are gone (nothing in this
  // process resumed them), so they are marked owned and the SDK adapter can never message them.
  // Since phase 3 that no longer settles the question: if such a session is still running and the
  // registry states its inbox socket, the socket adapter can reach it, so it can be messageable
  // through that path like any other session this process did not launch.
  const ownedFromDisk = await readOwned(cfg.claudeHome);
  const agents = new AgentTracker({
    claudeHome: cfg.claudeHome, liveWindowMs: cfg.liveWindowMs, idleAfterMs: cfg.idleAfterMs, subagentGraceMs: cfg.subagentGraceMs,
    isOwned: (id) => ownedFromDisk.includes(id) || (controllerRef?.ownedIds().includes(id) ?? false),
    canMessage: (id) => controllerRef?.canMessage(id) ?? false,
    onEvents: (events) => dispatchRef(events),
  });
  pollNow = () => { agents.poll().catch((e) => console.error('poll after launch failed', e)); };

  const sdkController = new SdkAdapter({
    claudeHome: cfg.claudeHome,
    permissionTimeoutMs: cfg.permissionTimeoutMs,
    queryFn,
    onPermission: (req) => {
      broadcast({ type: 'agent:permission', agentId: req.agentId, requestId: req.requestId, tool: req.tool, input: req.input, context: req.context });
      const agent = agents.agents().find((a) => a.id === req.agentId);
      if (!agent) return;
      dispatchRef([{
        id: req.requestId, kind: 'permission:requested', agentId: agent.id, agentName: agent.name,
        project: agent.project, owned: agent.owned, at: Date.now(), tool: req.tool, requestId: req.requestId,
      }]);
    },
    onPermissionResolved: (agentId, requestId) => broadcast({ type: 'agent:permission:resolved', agentId, requestId }),
    onSessionId: () => pollNow(),
    onError: (message) => broadcast({ type: 'error', message }),
  });

  // Reaches sessions this process did not launch, over the socket path the session registry
  // states for them (never guessed from a pid, see registry.ts). Only send and canMessage:
  // launching, stopping, and permission handling over a socket are not possible.
  //
  // socketPathFor is wired to agents.socketPathFor, which reads tracked state directly, not to
  // agents.agents(). agents() builds each Agent through toAgent, which calls the injected
  // canMessage predicate above; once that predicate reads controllerRef and falls through to
  // this very socket adapter, going through agents() here would call back into toAgent and
  // recurse forever the first time any non-owned session is tracked.
  const socketController = new SocketAdapter({
    socketPathFor: (id) => agents.socketPathFor(id),
    // The documented mitigation for the lost write the spike found on macOS, so it is settable
    // from the environment rather than hardcoded here (SOCKET_HALF_CLOSE_MS).
    halfCloseMs: cfg.socketHalfCloseMs,
    // canMessage stats the socket path, and it is asked once per agent per relayout, which itself
    // runs once per agent upsert. One stat per path per poll is enough.
    statCacheMs: cfg.pollMs,
  });

  // The single AgentController the rest of the server talks to. launch/stop/respondToPermission
  // always go to sdkController; send/canMessage fall through to socketController for ids
  // sdkController does not own, so an external session with a live socket is messageable too.
  const controller = new CompositeController(sdkController, socketController);
  controllerRef = controller;

  const vault = new VaultTracker(vaults);
  await vault.start();
  await agents.poll();
  const projects = await discoverProjects(cfg.projectDirs);
  const store = new WorldStore(agents, vault, projects);
  // The floor keeps up with the disk. Sessions are polled and notes are watched, and projects used
  // to be the one thing read once at boot: a project created since then had no desk and no
  // cubicle, and an agent with no cubicle never walks to any of the furniture either.
  const projectWatcher = new ProjectWatcher({ roots: cfg.projectDirs });
  projectWatcher.on('change', (next: ProjectInput[]) => store.setProjects(next));
  // Hands over the list already discovered above rather than letting start() scan again: two
  // independent scans a few milliseconds apart could disagree with each other (see the comment
  // in ProjectWatcher.start()), and the store has already been seeded from this exact list.
  await projectWatcher.start(projects);

  // Loaded before startServer, not alongside it: a client can connect the instant the server
  // starts listening, and an unloaded log would tell that first connection its backlog is empty,
  // which is indistinguishable from an actually empty history.
  const eventLog = new EventLog(join(cfg.dataDir, 'events.jsonl'));
  await eventLog.load();
  const server = await startServer(cfg, store, vault, controller, sessionIndex, eventLog);
  broadcast = server.broadcast;

  const policy = new InterruptPolicy({ osascript: cfg.notify });
  // The whole rule is in makeDispatch, in its own module, so a test can drive this exact seam
  // against a real server socket instead of a copy of it living in main().
  dispatchRef = makeDispatch({
    policy,
    presence: server.presence,
    isWatched: server.isWatched,
    deliver: server.deliver,
    notifyDesktop: (text) => { void notifyMacOS(text); },
  });

  console.log(`agent-world server on http://127.0.0.1:${server.port}  vaults: ${vaults.map((v) => v.name).join(', ')}`);

  let polling = false;
  const timer = setInterval(async () => {
    if (!polling) {
      polling = true;
      try { await agents.poll(); } catch (e) { console.error('poll failed', e); } finally { polling = false; }
    }
  }, cfg.pollMs);

  // Its own timer, at its own much slower interval (HISTORY_POLL_MS, a minute by default). Sharing
  // the 1s agent poll meant a readdir per project directory and a stat per transcript every second
  // for as long as the server ran, and agent presence is the only thing that has to feel live: a
  // past session's summary cannot change. Not awaited, and no guard here: a scan can run longer
  // than the interval, and refresh() joins the scan already running rather than starting a second.
  const historyTimer = setInterval(() => {
    sessionIndex.refresh().catch((e) => console.error('history refresh failed', e));
  }, cfg.historyPollMs);

  // Each step runs even if an earlier one throws, so e.g. a stuck agent stream cannot prevent the
  // server socket from closing and the process from exiting. Guarded against re-entry so a second
  // SIGINT (or SIGTERM racing SIGINT) while shutdown is already in flight is a no-op rather than
  // running every step twice.
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    clearInterval(historyTimer);
    const steps: Array<[string, () => Promise<unknown>]> = [
      ['stop agents', () => controller.stopAll()],
      ['stop vault watcher', () => vault.stop()],
      ['stop project watcher', () => projectWatcher.stop()],
      ['close server', () => server.close()],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (e) { console.error(`shutdown: ${label} failed`, e); }
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e: unknown) => {
  // A port collision is the common way this fails, and a raw stack trace buries the one fact
  // that matters: something is already on that port, most often a dev server from an earlier run.
  const err = e as NodeJS.ErrnoException;
  if (err && err.code === 'EADDRINUSE') {
    const cfg = loadConfig();
    console.error(
      `agent-world: port ${cfg.port} is already in use, so the server did not start.\n` +
      `  Another agent-world server is probably still running from an earlier session.\n` +
      `  Find it with:  lsof -nP -iTCP:${cfg.port} -sTCP:LISTEN\n` +
      `  Or run this one elsewhere with:  PORT=4311 npm run dev`,
    );
    process.exit(1);
  }
  console.error(e);
  process.exit(1);
});
