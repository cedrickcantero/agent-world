import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

/** Which way round the client is being served. Development is the default: this is a local tool
 *  the user starts by hand, and the Vite dev server is how they run it. Production is a deliberate
 *  act (AGENT_WORLD_ENV=production), never inferred from what happens to be on disk. */
export type AppMode = 'development' | 'production';

export interface Config {
  mode: AppMode;
  claudeHome: string;
  obsidianRegistry: string;
  vaultDirs?: string;
  /** Colon separated absolute paths, each read one level deep for project directories. Defaults
   *  to an empty list: no configured root means no desks, not an error. */
  projectDirs: string[];
  port: number;
  pollMs: number;
  /** How long the history index waits between scans. Much longer than pollMs on purpose: agent
   *  presence has to feel live, while a past session's summary cannot change at all and a new
   *  transcript showing up a minute late in a history panel is nothing. Sharing the 1s agent poll
   *  meant a readdir per project directory and a stat per transcript every second, forever. */
  historyPollMs: number;
  liveWindowMs: number;
  idleAfterMs: number;
  subagentGraceMs: number;
  /** The built client to serve, in production mode only. Undefined in development, where the
   *  Vite dev server is the client. */
  clientDist?: string;
  /** Port the Vite dev server runs on. Its origin is accepted by the /ws upgrade check. */
  devClientPort: number;
  /** An unanswered agent permission request is denied after this many ms. */
  permissionTimeoutMs: number;
  /** Whether to send macOS desktop notifications on world events. */
  notify: boolean;
  /** Where the transcript history index cache lives. Its own directory, never inside claudeHome:
   *  that belongs to Claude Code, and this is the first persistent state this server writes. */
  dataDir: string;
  /** How long the socket adapter waits between writing a message frame into an external session's
   *  inbox and half closing the connection. macOS can lose a write made right before the close,
   *  and this wait is the mitigation, so it is settable without editing code. */
  socketHalfCloseMs: number;
}

const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

/**
 * The slowest the history index is allowed to be asked to scan.
 *
 * HISTORY_POLL_MS=0 is accepted by Number() like any other numeric string, and setInterval(fn, 0)
 * fires continuously: a readdir per project directory and a stat per transcript, back to back, for
 * as long as the server runs. SessionIndex.refresh() joins the scan already in flight rather than
 * starting a second, so it degrades into one continuous scan instead of piling up, but a variable
 * whose entire purpose is to keep this slow should not be able to ask for that. A second matches
 * the agent poll, which is the fastest anything in here has ever needed to be.
 */
export const HISTORY_POLL_FLOOR_MS = 1000;

/** Default Vite dev server port, matching client/playwright.config.ts and the dev script. */
export const DEV_CLIENT_PORT = 5173;

// The websocket upgrade is the only door into the whole snapshot (agent cwds, branches, tasks,
// transcript tails, every note id) and into note:get, which renders any note body. WebSockets are
// exempt from the same origin policy, so a page on any site the user visits could otherwise open
// one. Browsers always send Origin on an upgrade, so an unknown origin is a cross-site page and is
// refused; a missing Origin is a non-browser client (this suite, the Playwright fixture client,
// curl) and is allowed. Built here rather than in ws.ts so the dev origin lives in one place.
// Because a missing Origin is allowed, this check alone cannot keep a local process off the
// socket, which is why the control messages (CONTROL_MESSAGE_TYPES in shared/src/protocol.ts)
// additionally require a per-run token. ws.ts
// passes devClientPort as 0 in production mode, where the Vite dev server is not the client, so
// there is no reason to name a port the server does not own.
export function allowedOrigins(port: number, devClientPort: number = DEV_CLIENT_PORT): Set<string> {
  const out = new Set<string>();
  for (const p of [port, devClientPort]) {
    if (!p) continue;
    for (const host of ['localhost', '127.0.0.1']) out.add(`http://${host}:${p}`);
  }
  return out;
}

/**
 * True when a Host header names a loopback address. Rejecting anything else is what stops a DNS
 * rebinding attack: the attacker's name resolves to 127.0.0.1 but the browser keeps sending the
 * attacker's hostname, so both the upgrade and the static route refuse it.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  let name = host.trim().toLowerCase();
  if (name.startsWith('[')) {
    const end = name.indexOf(']');
    if (end === -1) return false;
    name = name.slice(1, end);
  } else if (name.split(':').length === 2) {
    name = name.slice(0, name.lastIndexOf(':'));
  }
  return name === 'localhost' || name === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dist = join(process.cwd(), '..', 'client', 'dist');
  // One explicit signal, defaulting to development. Deliberately not inferred from whether a build
  // happens to exist: a single `npm run build` (or a test run that builds) would otherwise flip
  // every later run into production mode and stop the dev client from connecting.
  const mode: AppMode = env.AGENT_WORLD_ENV === 'production' ? 'production' : 'development';
  return {
    mode,
    claudeHome: env.CLAUDE_HOME || join(homedir(), '.claude-personal'),
    obsidianRegistry: env.OBSIDIAN_REGISTRY || join(homedir(), 'Library', 'Application Support', 'obsidian', 'obsidian.json'),
    vaultDirs: env.VAULT_DIRS || undefined,
    projectDirs: env.PROJECT_DIRS ? env.PROJECT_DIRS.split(':').map((p) => p.trim()).filter(Boolean) : [],
    port: num(env.PORT, 4310),
    pollMs: num(env.POLL_MS, 1000),
    historyPollMs: Math.max(HISTORY_POLL_FLOOR_MS, num(env.HISTORY_POLL_MS, 60000)),
    liveWindowMs: num(env.LIVE_WINDOW, 300000),
    idleAfterMs: num(env.IDLE_AFTER, 120000),
    subagentGraceMs: num(env.SUBAGENT_GRACE, 60000),
    devClientPort: num(env.DEV_CLIENT_PORT, DEV_CLIENT_PORT),
    permissionTimeoutMs: num(env.PERMISSION_TIMEOUT, 600000),
    notify: env.NOTIFY !== '0',
    dataDir: env.DATA_DIR || join(homedir(), '.agent-world'),
    socketHalfCloseMs: num(env.SOCKET_HALF_CLOSE_MS, 150),
    // Served only when production mode was actually asked for, and only if the build is there.
    clientDist: mode === 'production' && existsSync(join(dist, 'index.html')) ? dist : undefined,
  };
}
