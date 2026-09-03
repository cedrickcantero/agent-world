import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface RegistryEntry {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string;
  startedAt: number;
  /** The session's inbox socket, only when the registry states one that survives validation. */
  messagingSocketPath?: string;
  /** The process start time the registry states, in ctime form ("Wed Sep  2 18:04:50 2026").
   *  Kept on the entry so a caller can see what the pid was checked against. */
  procStart?: string;
}

/** Reports whether a pid names a process at all. Says nothing about which process: see
 *  startTimeMatches for why that is not enough on its own. */
export function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** Observes the real start time of each pid, keyed by pid, in the same ctime form the registry
 *  states. Rendered under TZ=UTC because that is the zone the registry's own `procStart` is
 *  written in (verified against both live sessions on this machine, whose local zone is not UTC).
 *  A pid that has exited is simply absent from the result. */
export type ProcStartsFor = (pids: number[]) => Promise<Map<number, string>>;

export const readProcStarts: ProcStartsFor = async (pids) => {
  const out = new Map<number, string>();
  if (pids.length === 0) return out;
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], {
      env: { ...process.env, TZ: 'UTC' },
      timeout: 2000,
    });
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
      if (!m) continue;
      out.set(Number(m[1]), m[2]);
    }
  } catch {
    // ps missing, refusing, or timing out yields an empty map, which readRegistry reads as "not
    // observable". No session is ever dropped for it; the sessions that stated a socket path just
    // lose it, and say so once each.
  }
  return out;
};

/**
 * True when the start time the registry states and the one observed for that pid describe the same
 * instant. Both are second-resolution ctime strings. The stated one is compared as UTC first,
 * which is how Claude Code writes it here, and then as local time, because that zone is not part
 * of any documented contract and reading it the wrong way round would make every session
 * unmessageable on a machine whose clock is not UTC.
 *
 * Anything it cannot make sense of is false, not true: failing this check costs a session its
 * message box and nothing else (see readRegistry), so the cautious answer is the cheap one here.
 */
export function startTimeMatches(stated: string, observedUtc: string): boolean {
  const a = stated.trim().replace(/\s+/g, ' ');
  const b = observedUtc.trim().replace(/\s+/g, ' ');
  if (a === b) return true;
  const observed = Date.parse(`${b} UTC`);
  if (Number.isNaN(observed)) return false;
  for (const candidate of [Date.parse(`${a} UTC`), Date.parse(a)]) {
    if (!Number.isNaN(candidate) && candidate === observed) return true;
  }
  return false;
}

/** Session ids already reported as not messageable, so a poll that runs every second says it once
 *  rather than every time. Bounded, and only ever holds ids of sessions seen in this run. */
const reportedUnverified = new Set<string>();

function reportUnverified(sessionId: string, why: string): void {
  if (reportedUnverified.has(sessionId)) return;
  if (reportedUnverified.size > 512) reportedUnverified.clear();
  reportedUnverified.add(sessionId);
  console.warn(`agent-world: session ${sessionId} is not messageable: ${why}. It is still shown in the world, and "open in terminal" still works.`);
}

/**
 * Checks the socket path the registry states, returning either the path or the reason it cannot be
 * trusted. Nothing stated is neither: a session that publishes no inbox is an ordinary state and
 * has nothing to report.
 *
 * This is the one string in this codebase that a process is later told to connect to and write
 * into, taken from a file written by another program in a format the phase 3 spike found
 * undocumented and churning, so it is checked here, once, at the boundary:
 *
 * - it must be absolute, since a relative path would be resolved against this server's cwd, which
 *   has nothing to do with where sockets live;
 * - it must already be normalized, so a traversal segment cannot hide behind a well formed looking
 *   tail;
 * - its basename must be exactly `<pid>.sock` for the pid the same entry names, so an entry cannot
 *   point the sender at some other session's inbox (or at a path that is not an inbox at all).
 *
 * This validates what the registry states; it never fills in a path the registry omits. A guessed
 * path would be worse than an absent one.
 */
function checkSocketPath(raw: unknown, pid: number): { path?: string; why?: string } {
  if (typeof raw !== 'string' || !raw) return {};
  if (!isAbsolute(raw)) return { why: `its registry entry states ${raw}, which is not an absolute path` };
  const path = normalize(raw);
  if (path !== raw) return { why: `its registry entry states ${raw}, which is not a normalized path` };
  if (basename(path) !== `${pid}.sock`) return { why: `its registry entry states ${raw}, which is not the ${pid}.sock this session's own pid requires` };
  return { path };
}

export async function readRegistry(
  dir: string,
  isAlive: (pid: number) => boolean = isPidAlive,
  procStartsFor: ProcStartsFor = readProcStarts,
): Promise<RegistryEntry[]> {
  let files: string[];
  try { files = await readdir(dir); } catch { return []; }
  const out: RegistryEntry[] = [];
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const raw = JSON.parse(await readFile(join(dir, f), 'utf8'));
      if (typeof raw.pid !== 'number' || typeof raw.sessionId !== 'string' || typeof raw.cwd !== 'string') continue;
      if (!isAlive(raw.pid)) continue;
      const entry: RegistryEntry = { pid: raw.pid, sessionId: raw.sessionId, cwd: raw.cwd, startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0 };
      if (typeof raw.name === 'string' && raw.name) entry.name = raw.name;
      if (typeof raw.procStart === 'string' && raw.procStart) entry.procStart = raw.procStart;
      // Reported here rather than in the start-time pass below, which only ever sees entries that
      // still carry a path: a path rejected on this line would otherwise vanish in silence.
      const { path, why } = checkSocketPath(raw.messagingSocketPath, raw.pid);
      if (path) entry.messagingSocketPath = path;
      else if (why) reportUnverified(entry.sessionId, why);
      out.push(entry);
    } catch { /* skip unreadable */ }
  }

  // A live pid is not the same thing as a live session: pids are reused, so an entry left behind by
  // a session that exited can outlive it for as long as the poll interval and, in that window, send
  // a message addressed to one session into whatever now holds that pid and that socket path. The
  // registry states the process start time, so it is checked, in one batched `ps` for every pid
  // whose entry actually carries a socket path.
  //
  // What a failure costs is the point. This check rests on an undocumented string whose timezone,
  // locale and format are nobody's contract, so it decides one thing only: whether the socket path
  // survives. It never removes a session. Discovery is phase 1's core function and stays on the pid
  // probe alone, exactly as it was before messaging existed, so a `procStart` convention that
  // changes under us costs the message box and leaves the world, the transcript and the terminal
  // button intact. An unverifiable start time (nothing stated, nothing observable, nothing
  // parseable) is treated the same as a mismatch: the path only survives a positive match.
  const withPath = out.filter((e) => e.messagingSocketPath);
  if (withPath.length === 0) return out;
  const observed = await procStartsFor([...new Set(withPath.map((e) => e.pid))]);
  for (const e of withPath) {
    const seen = observed.get(e.pid);
    let why: string | undefined;
    if (!e.procStart) why = 'its registry entry states no process start time to check its pid against';
    else if (seen === undefined) why = `the start time of pid ${e.pid} could not be observed`;
    else if (!startTimeMatches(e.procStart, seen)) why = `pid ${e.pid} no longer has the start time its registry entry states, so the pid has been reused`;
    if (!why) continue;
    delete e.messagingSocketPath;
    reportUnverified(e.sessionId, why);
  }
  return out;
}
