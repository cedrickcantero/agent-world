import net from 'node:net';
import { lstatSync } from 'node:fs';
import { SendFailure } from './types.js';

const DEFAULT_HALF_CLOSE_MS = 150;
const DEFAULT_CONNECT_TIMEOUT_MS = 3000;
/** How long canMessage may answer from a remembered stat. Defaults to one poll interval. */
const DEFAULT_STAT_CACHE_MS = 1000;
/** How long after the frame has actually flushed the socket is destroyed, if the peer has not
 *  closed it by then. Armed from the flush, never from a fixed delay after `end()`: `destroy()`
 *  throws away anything still in the write buffer, and `send` has already resolved by then, so a
 *  timer that could fire mid-write would truncate a message the user was told had been sent. */
const DESTROY_AFTER_FLUSH_MS = 1000;
/** The far end reads its inbox one line at a time with a 1 MiB cap, so a longer frame is read and
 *  discarded there. Includes the terminating newline, since that is part of the line it reads. */
const MAX_FRAME_BYTES = 1024 * 1024;
/** Upper bound on remembered refusals, so a long-running server cannot grow this map forever. */
const MAX_REMEMBERED_REFUSALS = 256;

/**
 * Whether a connect failure says anything about the peer. ECONNREFUSED is the stale socket file a
 * killed session leaves behind, and ENOENT means the path is not there at all. Everything else
 * (EACCES, EMFILE, ENFILE, and the rest) is a condition on this machine: the session on the other
 * end may be perfectly healthy, and holding a local failure against its socket file would leave it
 * unmessageable until its inode changed, which for a long running session is effectively never.
 */
export function isPeerRefusal(code: string | undefined): boolean {
  return code === 'ECONNREFUSED' || code === 'ENOENT';
}

export interface SocketAdapterOptions {
  socketPathFor: (agentId: string) => string | undefined;
  /** Delay between writing the frame and half closing the connection. macOS can lose a write made
   * right before `end()`. Claude Code's own sender waits this long on darwin before closing; this
   * adapter waits on every platform, since the wait costs nothing on a platform that does not need
   * it and the failure it prevents is silent. Configurable through SOCKET_HALF_CLOSE_MS. */
  halfCloseMs?: number;
  connectTimeoutMs?: number;
  /** How long one stat of a socket path may be reused by canMessage. */
  statCacheMs?: number;
  now?: () => number;
}

interface StatResult { ino: number | null }

/**
 * Delivers a message into a Claude Code session this process did not start,
 * over that session's inbox socket. Newline delimited JSON, one frame per
 * connection, no handshake and no auth line: on macOS and Linux the socket's
 * own file permissions are the security boundary, so there is nothing to
 * authenticate. Never reads a `.key` file.
 *
 * Fire and forget: the far end never writes anything back on this
 * connection, so `send` resolving means the frame was handed to the kernel,
 * not that the session read it.
 *
 * Only implements `send` and `canMessage`. A session reached this way was
 * never launched by us, so there is nothing here to `launch`, `stop`, or
 * track ownership of.
 */
export class SocketAdapter {
  private readonly socketPathFor: (agentId: string) => string | undefined;
  private readonly halfCloseMs: number;
  private readonly connectTimeoutMs: number;
  private readonly statCacheMs: number;
  private readonly now: () => number;
  /** One stat per path per poll. canMessage is called once per agent per relayout and a relayout
   *  runs once per agent upsert, so an unmemoized stat is quadratic in live agents every second. */
  private readonly statCache = new Map<string, { at: number; result: StatResult }>();
  /** Socket files that refused a connection, keyed by path and pinned to the inode that refused.
   *  A unix socket file outlives the process that bound it, so a stat cannot tell a live inbox
   *  from the leftovers of a session that was killed: the refusal is the only evidence there is,
   *  and forgetting it would leave the panel offering a message box whose every send fails. A
   *  restarted session unlinks the stale path and binds a new one, so the new inode clears it. */
  private readonly refused = new Map<string, number | null>();

  constructor(opts: SocketAdapterOptions) {
    this.socketPathFor = opts.socketPathFor;
    this.halfCloseMs = opts.halfCloseMs ?? DEFAULT_HALF_CLOSE_MS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.statCacheMs = opts.statCacheMs ?? DEFAULT_STAT_CACHE_MS;
    this.now = opts.now ?? Date.now;
  }

  send(agentId: string, text: string): Promise<void> {
    const path = this.socketPathFor(agentId);
    if (!path) {
      return Promise.reject(new SendFailure(agentId, 'no messaging socket is known for it'));
    }

    // Exactly this shape. No session_id (a mismatch would drop the message),
    // no auth line: both are deliberately omitted, see the module doc.
    const frame = `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;
    if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
      // Refused before connecting: a frame over the peer's line cap is read and thrown away there,
      // so sending it would look like success and deliver nothing.
      return Promise.reject(new SendFailure(agentId, 'the message is too long to deliver (the limit is about 1 MB of text)'));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection({ path });

      // Declared before anything that clears it, so no handler closes over a binding that is still
      // in its temporal dead zone when an error arrives synchronously.
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let halfCloseTimer: ReturnType<typeof setTimeout> | undefined;

      const fail = (reason: string, cause?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(halfCloseTimer);
        socket.destroy();
        reject(new SendFailure(agentId, reason, { cause }));
      };

      connectTimer = setTimeout(() => {
        fail('its messaging socket did not answer in time');
      }, this.connectTimeoutMs);

      // Stays attached for the socket's whole lifetime, including after
      // `settled` flips, so a late error (e.g. during the half close) is
      // swallowed here instead of becoming an unhandled 'error' event.
      socket.on('error', (err: NodeJS.ErrnoException) => {
        // A refusal is the evidence that this socket file is leftovers, so remember it and stop
        // advertising a box whose sends cannot work. A local error is not evidence about the peer
        // at all, so it fails this one send and nothing more.
        const refused = isPeerRefusal(err.code);
        if (refused && !settled) this.rememberRefusal(path);
        fail(
          refused
            ? 'its messaging socket is no longer accepting connections'
            : 'this machine could not open a connection to its messaging socket',
          err,
        );
      });

      socket.once('connect', () => {
        clearTimeout(connectTimer);
        socket.write(frame);
        halfCloseTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          // The destroy is armed from the flush, not from the call: `end`'s callback runs on
          // 'finish', once every byte has left for the kernel. A peer that accepts and then stalls
          // would otherwise have its frame cut off mid write by a fixed timer, after `send` had
          // already resolved and the client had already cleared the user's box. A peer that never
          // drains at all keeps this one fd until it exits, which is the right way round: a leaked
          // descriptor is recoverable, a silently truncated message is not.
          socket.end(() => {
            const destroyTimer = setTimeout(() => socket.destroy(), DESTROY_AFTER_FLUSH_MS);
            destroyTimer.unref(); // never keeps the process alive on shutdown
            socket.once('close', () => clearTimeout(destroyTimer));
          });
          resolve();
        }, this.halfCloseMs);
        halfCloseTimer.unref();
      });
    });
  }

  /** True only when a path is known for the agent, that path is currently a unix socket on disk,
   *  and no connection to that same socket file has already been refused. Never connects: a stat
   *  only tells us the file exists and its type, and probing on this path would mean a connection
   *  per agent per poll into sessions the user is working in. */
  canMessage(agentId: string): boolean {
    const path = this.socketPathFor(agentId);
    if (!path) return false;
    const { ino } = this.statSocket(path);
    if (ino === null) {
      // Nothing there any more, so nothing to remember about it either.
      this.refused.delete(path);
      return false;
    }
    return this.refused.get(path) !== ino;
  }

  private rememberRefusal(path: string): void {
    // Read through the cache deliberately: the inode that refused is the one canMessage will
    // compare against for the rest of this poll.
    const { ino } = this.statSocket(path);
    if (ino === null) return; // already gone; canMessage is false on its own
    if (this.refused.size >= MAX_REMEMBERED_REFUSALS && !this.refused.has(path)) {
      const oldest = this.refused.keys().next();
      if (!oldest.done) this.refused.delete(oldest.value);
    }
    this.refused.set(path, ino);
  }

  /** The inode of the socket at `path`, or null when it is missing or is not a socket. lstat, not
   *  stat: only the final component matters here, and a symlink standing where the inbox should be
   *  is not an inbox. Memoized for statCacheMs. */
  private statSocket(path: string): StatResult {
    const now = this.now();
    const hit = this.statCache.get(path);
    if (hit && now - hit.at < this.statCacheMs) return hit.result;
    let result: StatResult = { ino: null };
    try {
      const st = lstatSync(path);
      if (st.isSocket()) result = { ino: st.ino };
    } catch { /* missing or unreadable: not messageable */ }
    if (this.statCache.size >= MAX_REMEMBERED_REFUSALS && !this.statCache.has(path)) {
      const oldest = this.statCache.keys().next();
      if (!oldest.done) this.statCache.delete(oldest.value);
    }
    this.statCache.set(path, { at: now, result });
    return result;
  }
}
