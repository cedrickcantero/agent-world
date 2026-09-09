import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SocketAdapter, isPeerRefusal } from '../../src/control/socketAdapter.js';

// SAFETY: every socket used here is bound by this test, in a throwaway
// temp directory it created and removes afterwards. Nothing here ever
// connects to a real Claude Code session's socket
// (/tmp/cc-socks/*.sock), and nothing here reads a `.key` file or sends
// an auth line.

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A tiny NDJSON unix-socket server that records connections and lines. */
function startRecordingServer(path: string) {
  const lines: string[] = [];
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        lines.push(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
  });
  return new Promise<{
    server: net.Server;
    lines: string[];
    connectionCount: () => number;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.on('error', reject);
    server.listen(path, () => {
      resolve({
        server,
        lines,
        connectionCount: () => connections,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

/** Binds a socket in a child process, then kills it, leaving a stale
 * socket file that exists on disk but refuses connections. Used to test
 * the "path exists, nothing listening" case without touching any real
 * session's socket. */
async function createDeadSocket(path: string): Promise<ChildProcess> {
  const script = `const net = require('node:net'); net.createServer().listen(${JSON.stringify(path)});`;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    if (existsSync(path)) break;
    await sleep(20);
  }
  child.kill('SIGKILL');
  await sleep(150);
  return child;
}

/** A server that accepts, refuses to read for `stallMs`, then drains. Stands in for a session that
 * is busy: the write blocks in the kernel until it reads, which is exactly when a destroy armed on
 * a fixed timer would cut the frame in half. */
function startSlowReader(path: string, stallMs: number) {
  let received = '';
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.pause();
    setTimeout(() => {
      socket.on('data', (chunk) => { received += chunk; });
      socket.resume();
    }, stallMs);
  });
  return new Promise<{ received: () => string; close: () => Promise<void> }>((resolve, reject) => {
    server.on('error', reject);
    server.listen(path, () => resolve({
      received: () => received,
      close: () => new Promise((res) => server.close(() => res())),
    }));
  });
}

describe('SocketAdapter', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('send delivers exactly one newline terminated frame, no session_id, no auth line', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'a.sock');
    const rec = await startRecordingServer(sockPath);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath });
      await adapter.send('agent-1', 'hello there');
      await sleep(50);

      expect(rec.lines).toHaveLength(1);
      const parsed = JSON.parse(rec.lines[0]);
      expect(parsed).toEqual({ type: 'user', message: { role: 'user', content: 'hello there' } });
      expect(parsed.session_id).toBeUndefined();
      expect(parsed.type).not.toBe('auth');
    } finally {
      await rec.close();
    }
  });

  it('delivers two sends in a row as two separate frames, second not lost', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'b.sock');
    const rec = await startRecordingServer(sockPath);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath, halfCloseMs: 10 });
      await adapter.send('agent-1', 'first');
      await adapter.send('agent-1', 'second');
      await sleep(50);

      expect(rec.lines).toHaveLength(2);
      expect(JSON.parse(rec.lines[0]).message.content).toBe('first');
      expect(JSON.parse(rec.lines[1]).message.content).toBe('second');
    } finally {
      await rec.close();
    }
  });

  it('rejects with a message naming the agent when socketPathFor returns undefined', async () => {
    const adapter = new SocketAdapter({ socketPathFor: () => undefined });
    await expect(adapter.send('missing-agent', 'hi')).rejects.toThrow(/missing-agent/);
  });

  it('rejects when the path exists but nothing is listening', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'dead.sock');
    const child = await createDeadSocket(sockPath);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath, connectTimeoutMs: 1000 });
      await expect(adapter.send('dead-agent', 'hi')).rejects.toThrow(/dead-agent/);
    } finally {
      child.kill();
    }
  });

  it('canMessage: false for unknown agent, false for a regular file, true for a live socket, and never connects', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'c.sock');
    const regularFile = join(dir, 'not-a-socket.txt');
    writeFileSync(regularFile, 'just some text');
    const rec = await startRecordingServer(sockPath);
    try {
      const adapter = new SocketAdapter({
        socketPathFor: (id) => (id === 'live' ? sockPath : id === 'regular' ? regularFile : undefined),
      });

      expect(adapter.canMessage('unknown')).toBe(false);
      expect(adapter.canMessage('regular')).toBe(false);
      expect(adapter.canMessage('live')).toBe(true);

      expect(rec.connectionCount()).toBe(0);
    } finally {
      await rec.close();
    }
  });

  // A unix socket file outlives the process that bound it, so a session killed abruptly leaves a
  // path that still stats as a socket while nothing is listening. Statting cannot tell the two
  // apart, so a refusal at connect time is the evidence, and it has to be remembered: otherwise
  // the panel keeps offering a message box whose every send fails.
  it('canMessage stops being true for a path that has already refused a connection', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'dead2.sock');
    const child = await createDeadSocket(sockPath);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath, connectTimeoutMs: 1000 });

      // Stat alone still says socket, which is exactly the lie being fixed.
      expect(adapter.canMessage('dead-agent')).toBe(true);

      await expect(adapter.send('dead-agent', 'hi')).rejects.toThrow();

      expect(adapter.canMessage('dead-agent')).toBe(false);
    } finally {
      child.kill();
    }
  });

  it('canMessage is true again once the socket file is replaced by a fresh listener', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'reborn.sock');
    const child = await createDeadSocket(sockPath);
    const adapter = new SocketAdapter({ socketPathFor: () => sockPath, connectTimeoutMs: 1000, statCacheMs: 0 });
    await expect(adapter.send('reborn-agent', 'hi')).rejects.toThrow();
    expect(adapter.canMessage('reborn-agent')).toBe(false);

    // What a restarted session does: unlink the stale path, then bind a new socket there. The new
    // socket is a different inode, so the remembered refusal no longer describes it.
    unlinkSync(sockPath);
    const rec = await startRecordingServer(sockPath);
    try {
      expect(adapter.canMessage('reborn-agent')).toBe(true);
    } finally {
      await rec.close();
      child.kill();
    }
  });

  // canMessage is called once per agent per relayout, and a relayout runs once per agent upsert,
  // so an unmemoized stat is quadratic in the number of live agents every poll.
  it('canMessage answers from a memoized stat for the length of one poll, then re-stats', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'memo.sock');
    const rec = await startRecordingServer(sockPath);
    const adapter = new SocketAdapter({ socketPathFor: () => sockPath, statCacheMs: 200 });
    try {
      expect(adapter.canMessage('live')).toBe(true);
      await rec.close(); // closing the listener unlinks the socket file
      expect(existsSync(sockPath)).toBe(false);
      // Still the cached answer: the file is gone but the window has not closed.
      expect(adapter.canMessage('live')).toBe(true);
      await sleep(250);
      expect(adapter.canMessage('live')).toBe(false);
    } finally {
      try { await rec.close(); } catch { /* already closed */ }
    }
  });

  // The far end reads its inbox a line at a time with a 1 MiB cap, so a longer frame is discarded
  // there. Rejecting here is the difference between the user being told and the user being told
  // nothing while the message vanishes.
  it('rejects a message too long for the peer line cap, and writes nothing', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'long.sock');
    const rec = await startRecordingServer(sockPath);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath });
      await expect(adapter.send('agent-1', 'x'.repeat(1024 * 1024 + 1))).rejects.toThrow(/too long/);
      await sleep(50);
      expect(rec.lines).toHaveLength(0);
      expect(rec.connectionCount()).toBe(0);
    } finally {
      await rec.close();
    }
  });

  // send resolves at the half close, before the peer has necessarily read anything, and the client
  // clears the user's box on that resolution. So the safety net that stops a stuck peer leaking an
  // fd must never be able to cut the frame short: a destroy() throws away whatever is still in the
  // write buffer. Arming it from the flush rather than from a fixed delay is the difference between
  // a leaked fd and a silently truncated message.
  it('delivers a whole large frame to a peer that does not read for longer than the destroy delay', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'slow.sock');
    const rec = await startSlowReader(sockPath, 1400);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath, halfCloseMs: 10 });
      const text = 'z'.repeat(600 * 1024);
      await adapter.send('slow-agent', text);
      // Well past both the stall and the destroy delay.
      await sleep(2200);
      const lines = rec.received().split('\n').filter((l) => l.length > 0);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]).message.content).toBe(text);
    } finally {
      await rec.close();
    }
  }, 15000);

  // A refusal says something about the peer. EMFILE, EACCES and friends say something about this
  // machine, and remembering them against the socket file would leave a healthy long running
  // session unmessageable until its inode changed, which is effectively never.
  it('does not hold a local connect error against the peer', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'perm.sock');
    const rec = await startRecordingServer(sockPath);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath, connectTimeoutMs: 1000, statCacheMs: 0 });
      expect(adapter.canMessage('busy-agent')).toBe(true);

      chmodSync(sockPath, 0o000); // connect now fails with EACCES, and the listener is untouched
      await expect(adapter.send('busy-agent', 'hi')).rejects.toThrow();
      expect(adapter.canMessage('busy-agent')).toBe(true);

      chmodSync(sockPath, 0o700);
      await adapter.send('busy-agent', 'hi again');
      await sleep(50);
      expect(rec.lines).toHaveLength(1);
      expect(JSON.parse(rec.lines[0]).message.content).toBe('hi again');
    } finally {
      await rec.close();
    }
  });

  it('classifies only a peer-level connect failure as evidence about the peer', () => {
    expect(isPeerRefusal('ECONNREFUSED')).toBe(true);
    expect(isPeerRefusal('ENOENT')).toBe(true);
    expect(isPeerRefusal('EACCES')).toBe(false);
    expect(isPeerRefusal('EMFILE')).toBe(false);
    expect(isPeerRefusal('ENFILE')).toBe(false);
    expect(isPeerRefusal(undefined)).toBe(false);
  });

  it('delivers text with a newline, a quote and a non-ASCII character exactly', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-'));
    const sockPath = join(dir, 'd.sock');
    const rec = await startRecordingServer(sockPath);
    try {
      const adapter = new SocketAdapter({ socketPathFor: () => sockPath });
      const text = 'line one\nline two "quoted" éà中文';
      await adapter.send('agent-1', text);
      await sleep(50);

      expect(rec.lines).toHaveLength(1);
      const parsed = JSON.parse(rec.lines[0]);
      expect(parsed.message.content).toBe(text);
    } finally {
      await rec.close();
    }
  });
});
