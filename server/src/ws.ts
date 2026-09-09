import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
// CONTROL_MESSAGE_TYPES is imported, never redeclared here: the client attaches the token from
// the same list (client/src/net/controlToken.ts), and a local copy on either side is exactly how
// agent:watch once ended up gated by the server and never signed by the client. Everything not in
// that set is read-only, and deliberately stays open to a client that sends no Origin header
// (this repo's suites, the Playwright fixture, curl) exactly as in phase 1.
import { CONTROL_MESSAGE_TYPES, type ClientMessage, type ServerMessage, type WorldEvent } from '@agent-world/shared';
import { allowedOrigins, isLoopbackHost, type Config } from './config.js';
import type { WorldStore } from './world/world.js';
import type { VaultTracker } from './vault/vaultTracker.js';
import type { SessionIndex } from './history/indexer.js';
import type { EventLog } from './history/eventLog.js';
import { SendFailure, type AgentController } from './control/types.js';
import { buildTimeline } from './replay/timeline.js';
import { writeOwned, readOwned } from './control/owned.js';

/** What to tell a person about a failed send. A SendFailure already carries a sentence written for
 *  that; anything else is an adapter error whose own message is the best there is. Never the raw
 *  errno or socket path, and never the agent id: the client names the agent itself. */
function reasonFor(e: unknown): string {
  if (e instanceof SendFailure) return e.reason;
  return e instanceof Error ? e.message : String(e);
}

const ALLOWED_PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan']);

/** The widest window one replay:timeline request may ask for. A replay is entered from a day bar,
 *  so a day is the whole of what the client can want, and the cap is what stops a hand-written
 *  request from walking a month of transcripts (853MB across about a thousand files on the machine
 *  this was measured on) in a single message handler.
 *
 *  Named REPLAY_TIMELINE, not REPLAY_MAX, on purpose: this file also has a REPLAY_MAX further down,
 *  which is the event-log backlog size sent on connect and predates the replay:timeline feature
 *  entirely. The two are unrelated caps on unrelated things; a name that differed only by a suffix
 *  was too easy to confuse from a screen away. */
const REPLAY_TIMELINE_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

/** Quotes a value for safe embedding in a single-quoted POSIX shell string. Exported for direct
 *  unit testing; not part of the module's runtime API otherwise. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** What each connected client has told us about itself. Absent until the client reports. */
export interface ClientPresence {
  focused: boolean;
  canNotify: boolean;
}

/**
 * Picks the one client that should be asked to raise the browser notification for an event, or
 * undefined when no connected client can raise one.
 *
 * It must be a client whose *own* presence says canNotify, not merely any client: the policy
 * aggregates canNotify across every connection with .some(), so two tabs where only the second has
 * notification permission still yield interrupt: 'client'. Handing the line to the first tab there
 * would display nothing, and the osascript fallback has already been skipped on the strength of
 * that same aggregate, so the notification would be lost with no trace.
 *
 * The first eligible client in insertion order is chosen, which is stable for as long as that
 * connection lasts, and returning exactly one keeps the guarantee that two open tabs cannot both
 * notify about the same event.
 *
 * Pure and generic over the client type so it can be tested without opening a socket.
 */
export function pickNotifier<T>(clients: Iterable<T>, presenceByClient: ReadonlyMap<T, ClientPresence>): T | undefined {
  for (const c of clients) {
    if (presenceByClient.get(c)?.canNotify) return c;
  }
  return undefined;
}

// How long the generated .command script is left on disk before cleanup is attempted. Terminal
// reads the script when it opens the new window; this just has to outlast that, not the whole
// session, since claude --resume itself has already started running from the shell it launched.
const SCRIPT_CLEANUP_DELAY_MS = 5000;

/** Whether a string is safe to hand to `claude --resume` as its value.
 *
 *  shQuote already makes any string harmless to the SHELL, but the shell is not the only parser in
 *  the line: `claude --resume [value]` takes an OPTIONAL value, so a correctly quoted argument that
 *  merely BEGINS with a dash is read by claude as a flag of its own rather than as the session to
 *  resume. Session ids are not something the server invents either. They are the basenames of the
 *  transcript files on disk, so a file planted at
 *  `$CLAUDE_HOME/projects/<anything>/--some-flag.jsonl` would otherwise appear in the history panel
 *  as an ordinary row and run `claude --resume --some-flag` on a click.
 *
 *  The rule is a leading alphanumeric followed by an id-shaped tail, which every real session id
 *  satisfies (all 110 on the machine this was measured on are UUIDs). Deliberately looser than a
 *  UUID pattern: refusing a legitimate id would silently break the one thing the row does, and the
 *  property that actually closes the hole is only that the value cannot start with a dash and
 *  cannot carry a path separator or whitespace.
 */
function isSafeSessionId(v: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);
}

/** Opens Terminal.app on a small generated script that cds into the agent's cwd and resumes its
 *  session, so `open -a Terminal` (the only supported way to hand Terminal.app a command to run)
 *  never has to interpolate agent-supplied text into a shell string passed through execFile. */
async function openTerminalFor(cwd: string, sessionId: string): Promise<void> {
  const scriptPath = join(tmpdir(), `agent-world-resume-${randomUUID()}.command`);
  const script = `#!/bin/bash\ncd -- ${shQuote(cwd)} || exit 1\nexec claude --resume ${shQuote(sessionId)}\n`;
  // 0o700: os.tmpdir() falls back to the world-readable /tmp when TMPDIR is unset, and this
  // script embeds the agent's cwd, so it must not be readable by other local users.
  await writeFile(scriptPath, script, { mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    execFile('open', ['-a', 'Terminal', scriptPath], (err) => (err ? reject(err) : resolve()));
  });
  // Best effort cleanup: Terminal has its own copy of the file's contents open by the time it
  // has read the script, so removing it later does not affect the already-running session.
  // unref() keeps this timer from holding the process open, and a missing file (already cleaned
  // up, or never written because open() rejected) is not an error.
  setTimeout(() => { unlink(scriptPath).catch(() => {}); }, SCRIPT_CLEANUP_DELAY_MS).unref();
}

// Exported as a replaceable property rather than called directly, so tests can observe the
// request without really opening Terminal.app. Both handlers go through it, so neither can
// drift into calling the real opener behind a test's back.
export const terminal = { open: openTerminalFor };

export async function startServer(cfg: Config, store: WorldStore, vault: VaultTracker, controller: AgentController, sessionIndex: SessionIndex, eventLog: EventLog) {
  const app = Fastify({ logger: false });
  await app.register(websocket);

  // One secret per server run, never persisted. It gates every message in CONTROL_MESSAGE_TYPES so
  // that merely being able to open a socket to the port is no longer enough to run code as this
  // user. See the README's security section for what this does and does not protect against.
  const controlToken = randomUUID();

  // In production mode the Vite dev server is not the client, so its origin is not named here.
  // This is tidiness, not a security boundary: what the origin check actually stops is a remote
  // page opening a socket to loopback, and that is refused in both modes because its origin matches
  // neither port. Keyed off the explicit mode, never off whether a build exists on disk, so a
  // leftover client/dist cannot silently stop the dev client from connecting.
  const devOriginPort = cfg.mode === 'production' ? 0 : cfg.devClientPort;

  // Resolved after listen(), because cfg.port may be 0 (tests, and any caller that wants an
  // ephemeral port): the origin the browser sends carries the real port, not the requested one.
  let boundPort = cfg.port;
  app.addHook('onRequest', async (req, reply) => {
    if (!isLoopbackHost(req.headers.host)) {
      return reply.code(403).send({ error: 'forbidden: host must be loopback' });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins(boundPort, devOriginPort).has(origin.trim().toLowerCase())) {
      return reply.code(403).send({ error: 'forbidden: cross-origin request' });
    }
  });
  const clients = new Set<WebSocket>();
  const send = (ws: WebSocket, msg: ServerMessage) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };
  const onMessage = (msg: ServerMessage) => { for (const c of clients) send(c, msg); };
  store.on('message', onMessage);

  // Per-connection presence, so the policy can tell "nobody is here" from "a tab is open but
  // behind something else". A client that never reports is assumed unfocused and unable to notify,
  // which is the conservative reading: it sends the notification somewhere that definitely works.
  const presenceByClient = new Map<WebSocket, ClientPresence>();
  // Watches are held per connection rather than in one flat set, so closing a tab takes its watches
  // with it. A single shared set could never be pruned on disconnect (nothing records who asked for
  // an entry), and a closed tab's watches would keep raising desktop notifications for external
  // agents until the server process exited.
  const watchedByClient = new Map<WebSocket, Set<string>>();
  const presence = () => ({
    clients: clients.size,
    focused: [...presenceByClient.values()].some((p) => p.focused),
    canNotify: [...presenceByClient.values()].some((p) => p.canNotify),
  });
  /** Whether any still-connected client has asked to be interrupted about this agent. */
  const isWatched = (agentId: string) => [...watchedByClient.values()].some((s) => s.has(agentId));

  // How many of the log's most recent events are replayed to a freshly connected client. Matches
  // the client's own EVENT_MAX, so a replay can never be longer than the list it is refilling.
  // Unrelated to REPLAY_TIMELINE_MAX_WINDOW_MS above (the replay:timeline window cap, a different
  // feature entirely): this one predates it and only bounds the event-log backlog sent on connect.
  const REPLAY_MAX = 50;

  /**
   * Sends one event to every client, giving the interrupt line to at most one of them. Two open
   * tabs must not both raise a notification for the same event, and picking a single recipient
   * here is the only place that can be guaranteed. Which one is pickNotifier's decision: it has to
   * be a client that can actually display the thing.
   *
   * `sound` goes to every client instead, because the cue is an in-app channel and every open tab
   * plays it. Both flags come from the interrupt policy; this function only routes them.
   */
  const deliver = (event: WorldEvent, opts: { interrupt?: string; sound?: boolean } = {}) => {
    const target = opts.interrupt === undefined ? undefined : pickNotifier(clients, presenceByClient);
    const base = opts.sound ? { ...event, sound: true } : event;
    for (const c of clients) {
      send(c, { type: 'event', event: c === target ? { ...base, interrupt: opts.interrupt } : base });
    }
    // Persisted WITHOUT interrupt or sound: a replay must never re-notify or re-chime for something
    // that already happened, and those two flags are the only thing that would make it. Best
    // effort and fire and forget: append() never throws, and deliver() itself is not async.
    void eventLog.append(event);
  };

  // How the page the server serves, and the Vite dev client through its proxy, learn the secret.
  // POST rather than GET on purpose: a browser omits the Origin header on a same-origin GET, so a
  // GET endpoint could not tell a page apart from a bare local process. A present, allowed Origin
  // is required here (the global hook above still lets a missing one through, for the read-only
  // paths the suites use), and the loopback Host check has already run.
  app.post('/control-token', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin === undefined || !allowedOrigins(boundPort, devOriginPort).has(origin.trim().toLowerCase())) {
      return reply.code(403).send({ error: 'forbidden: control token requires a same-origin request' });
    }
    return { token: controlToken };
  });

  app.get('/ws', { websocket: true }, (socket) => {
    clients.add(socket);
    presenceByClient.set(socket, { focused: false, canNotify: false });
    send(socket, { type: 'snapshot', state: store.snapshot() });
    // Rebuild this page's attention queue after a refresh or a reconnect. Oldest first, because
    // the client's EventStore unshifts, so replaying in order leaves it newest-first as usual.
    //
    // Bounded on BOTH halves, and backed by the log rather than an in-process array, so the backlog
    // survives a server restart too. Followed by one event:read naming which of the events just
    // sent are already read, so a reconnecting page knows what it has already dealt with instead of
    // showing a cleared backlog as unread again.
    //
    // Both bounds go through the log's own accessors rather than through events() and readIds().
    // The replay used to copy the entire event array to keep fifty of it, and the read frame used
    // to carry the whole read set: the log holds thirty days of events plus up to a compaction
    // cycle's headroom, so that frame was plausibly tens of thousands of ids on a heavy month, sent
    // on every connect and every reconnect. Ids for events the client was never sent told it
    // nothing it could use.
    const recentEvents = eventLog.recent(REPLAY_MAX);
    for (const event of recentEvents) send(socket, { type: 'event', event });
    send(socket, { type: 'event:read', ids: eventLog.readAmong(recentEvents.map((e) => e.id)) });
    socket.on('message', async (data) => {
      try {
        let parsed: unknown;
        try { parsed = JSON.parse(String(data)); } catch { return send(socket, { type: 'error', message: 'bad json' }); }
        if (!parsed || typeof parsed !== 'object' || typeof (parsed as any).type !== 'string') {
          return send(socket, { type: 'error', message: 'bad message' });
        }
        const msg = parsed as ClientMessage;
        if (CONTROL_MESSAGE_TYPES.has(msg.type) && (parsed as any).token !== controlToken) {
          return send(socket, { type: 'error', message: `${msg.type} requires this server run's control token` });
        }
        if (msg.type === 'client:presence') {
          presenceByClient.set(socket, { focused: !!msg.focused, canNotify: !!msg.canNotify });
          return;
        }
        if (msg.type === 'agent:watch') {
          // Validated like agent:launch's fields beside it: agentId lands in a Set that is later
          // compared against a real agent id, and an unvalidated non-string would sit there
          // forever, matching nothing and never being removable by a well formed unwatch.
          if (typeof msg.agentId !== 'string') {
            return send(socket, { type: 'error', message: 'agentId must be a string' });
          }
          const mine = watchedByClient.get(socket) ?? new Set<string>();
          if (msg.watch) mine.add(msg.agentId); else mine.delete(msg.agentId);
          watchedByClient.set(socket, mine);
          return;
        }
        if (msg.type === 'event:read') {
          if (typeof msg.id !== 'string') return send(socket, { type: 'error', message: 'id must be a string' });
          void eventLog.markRead(msg.id);
          // Told to the other tabs immediately, not only to the next connection. Events are already
          // broadcast to every client unconditionally, so a read that was not would leave two open
          // tabs disagreeing about the same queue: clear a row in one and the other keeps counting
          // it, marking its character and lighting its minimap dot, until it happens to reload.
          //
          // Not sent back to the tab that reported it: it is the one that already knows, and its
          // own echo guard would drop the message anyway (client/src/state/store.ts).
          for (const c of clients) if (c !== socket) send(c, { type: 'event:read', ids: [msg.id] });
          return;
        }
        if (msg.type === 'note:get') {
          const html = await vault.body(msg.id);
          if (html === null) return send(socket, { type: 'error', message: `unknown note ${msg.id}` });
          return send(socket, { type: 'note:body', id: msg.id, html });
        }
        if (msg.type === 'agent:launch') {
          if (typeof msg.prompt !== 'string' || typeof msg.model !== 'string') {
            return send(socket, { type: 'error', message: 'prompt and model must be strings' });
          }
          if (!(await isDirectory(msg.cwd))) {
            return send(socket, { type: 'error', message: `cwd does not exist: ${msg.cwd}` });
          }
          if (!ALLOWED_PERMISSION_MODES.has(msg.permissionMode)) {
            return send(socket, { type: 'error', message: `disallowed permission mode: ${msg.permissionMode}` });
          }
          try {
            const { sessionId } = await controller.launch({
              cwd: msg.cwd, prompt: msg.prompt, model: msg.model, permissionMode: msg.permissionMode,
            });
            // Best effort: the agent is already live once launch() resolves, so a failure to
            // persist its id (e.g. an unwritable claudeHome) should not be reported as a launch
            // failure. It only means the agent will not be recognized as owned across a restart.
            try {
              const owned = new Set([...(await readOwned(cfg.claudeHome)), sessionId]);
              await writeOwned(cfg.claudeHome, [...owned]);
            } catch (e) {
              console.error('failed to persist owned agent id', e);
            }
            onMessage({ type: 'agent:launched', agentId: sessionId });
          } catch (e) {
            send(socket, { type: 'error', message: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        if (msg.type === 'agent:send') {
          if (typeof msg.text !== 'string') {
            return send(socket, { type: 'error', message: 'text must be a string' });
          }
          // Answered on this socket rather than broadcast as a generic error: the client that
          // typed the message is the one holding the text, and it needs the outcome to know
          // whether to clear its box or keep what the user wrote.
          try {
            await controller.send(msg.agentId, msg.text);
            send(socket, { type: 'agent:send:result', agentId: msg.agentId, ok: true });
          } catch (e) {
            send(socket, { type: 'agent:send:result', agentId: msg.agentId, ok: false, reason: reasonFor(e) });
          }
          return;
        }
        if (msg.type === 'agent:permission') {
          controller.respondToPermission(msg.agentId, msg.requestId, msg.decision);
          return;
        }
        if (msg.type === 'history:sessions') {
          return send(socket, {
            type: 'history:sessions',
            sessions: sessionIndex.sessions(),
            unreadable: sessionIndex.unreadable,
          });
        }
        if (msg.type === 'replay:timeline') {
          // Read only, like history:sessions beside it: it reads transcripts already on disk and
          // writes nothing, so it carries no control token. Answered on the asking socket alone,
          // for the same reason the index is: a day's timeline is a large message and no other tab
          // asked for it.
          if (typeof msg.from !== 'number' || typeof msg.to !== 'number' || !(msg.to > msg.from)) {
            return send(socket, { type: 'error', message: 'replay:timeline needs a from before a to' });
          }
          if (msg.to - msg.from > REPLAY_TIMELINE_MAX_WINDOW_MS) {
            return send(socket, { type: 'error', message: 'replay window is capped at 24 hours' });
          }
          const timeline = await buildTimeline({
            from: msg.from,
            to: msg.to,
            sessions: sessionIndex.sessions(),
            notes: vault.notes(),
            vaults: vault.vaults(),
            // The ghosts go through WorldStore's own replay Layout, which is a separate instance
            // from the live one: seating them anywhere near the live world would move every sprite
            // in it the moment somebody opened a replay.
            layout: (agents) => store.layoutFor(agents),
            claudeHome: cfg.claudeHome,
          });
          return send(socket, { type: 'replay:timeline', timeline });
        }
        if (msg.type === 'agent:openTerminal') {
          const agent = store.snapshot().agents.find((a) => a.id === msg.agentId);
          if (!agent) return send(socket, { type: 'error', message: `unknown agent ${msg.agentId}` });
          const sessionId = agent.id.split('/')[0];
          // Checked here for exactly the reason session:open checks below, and resolving the agent
          // first buys nothing: an agent id IS a transcript basename (agentTracker discovers these
          // by reading the same directory the history index reads), so a planted file becomes a
          // live agent in the world and its terminal button carries that name into claude's argv.
          if (!isSafeSessionId(sessionId)) {
            return send(socket, { type: 'error', message: `refusing to resume ${sessionId}` });
          }
          try {
            await terminal.open(agent.cwd, sessionId);
          } catch (e) {
            send(socket, { type: 'error', message: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        if (msg.type === 'session:open') {
          // Validated here rather than trusted: both of these come straight from the client and are
          // about to become a path and an argument in a generated script. agent:openTerminal above
          // needs the same id check for the same reason, since the agent it resolves was itself
          // discovered from a filename rather than created by this server.
          if (typeof msg.sessionId !== 'string' || typeof msg.cwd !== 'string') {
            return send(socket, { type: 'error', message: 'sessionId and cwd must be strings' });
          }
          // The type check above is not the validation this needs: see isSafeSessionId for why a
          // well quoted sessionId is still dangerous once claude, rather than the shell, parses it.
          if (!isSafeSessionId(msg.sessionId)) {
            return send(socket, { type: 'error', message: `refusing to resume ${msg.sessionId}` });
          }
          // Checked the same way agent:launch checks its cwd. Without it the generated script's cd
          // fails inside a Terminal window that then closes, so the click appears to do nothing at
          // all and the socket is told nothing either.
          if (!(await isDirectory(msg.cwd))) {
            return send(socket, { type: 'error', message: `not a directory: ${msg.cwd}` });
          }
          try {
            await terminal.open(msg.cwd, msg.sessionId);
          } catch (e) {
            send(socket, { type: 'error', message: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        send(socket, { type: 'error', message: `unknown message ${(msg as any).type}` });
      } catch (e) {
        console.error('ws message handler failed', e);
        send(socket, { type: 'error', message: 'internal error' });
      }
    });
    socket.on('close', () => { clients.delete(socket); presenceByClient.delete(socket); watchedByClient.delete(socket); });
  });

  if (cfg.clientDist) {
    await app.register(fastifyStatic, { root: cfg.clientDist, prefix: '/' });
  } else {
    app.get('/', async () => 'agent-world server is running. Start the client with: npm run dev --workspace client');
  }

  await app.listen({ host: '127.0.0.1', port: cfg.port });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : cfg.port;
  boundPort = port;
  return {
    port,
    // Returned so an in-process caller (the test suite) can speak the control protocol without a
    // round trip through /control-token. Never logged and never written to disk.
    controlToken,
    // Exposed so callers can wire the controller's out-of-band events (permission requests,
    // resolutions, adapter errors) to every connected client without ws.ts importing the
    // controller's concrete implementation.
    broadcast: onMessage,
    // Exposed so index.ts's dispatch function can read who is watching and looking without
    // reaching into the client set itself.
    presence,
    isWatched,
    deliver,
    close: async () => { store.off('message', onMessage); for (const c of clients) c.close(); await app.close(); },
  };
}
