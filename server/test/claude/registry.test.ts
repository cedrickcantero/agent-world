import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRegistry, isPidAlive } from '../../src/claude/registry.js';

describe('readRegistry', () => {
  it('reads live entries and skips dead pids, key files, and junk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reg-'));
    await writeFile(join(dir, '100.json'), JSON.stringify({ pid: 100, sessionId: 'a', cwd: '/p/a', name: 'alpha', startedAt: 1 }));
    await writeFile(join(dir, '200.json'), JSON.stringify({ pid: 200, sessionId: 'b', cwd: '/p/b', startedAt: 2 }));
    await writeFile(join(dir, '100.abc.key'), 'secret');
    await writeFile(join(dir, 'junk.json'), '{not json');
    const out = await readRegistry(dir, (pid) => pid === 100);
    expect(out).toEqual([{ pid: 100, sessionId: 'a', cwd: '/p/a', name: 'alpha', startedAt: 1 }]);
  });
  it('returns empty for a missing dir', async () => {
    expect(await readRegistry('/nonexistent/sessions', () => true)).toEqual([]);
  });
  it('skips a numerically named file with unparseable JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reg-'));
    await writeFile(join(dir, '100.json'), JSON.stringify({ pid: 100, sessionId: 'a', cwd: '/p/a', name: 'alpha', startedAt: 1 }));
    await writeFile(join(dir, '300.json'), '{not json');
    const out = await readRegistry(dir, (pid) => pid === 100);
    expect(out).toEqual([{ pid: 100, sessionId: 'a', cwd: '/p/a', name: 'alpha', startedAt: 1 }]);
  });
});

describe('isPidAlive', () => {
  it('is true for this process and false for an absurd pid', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(2 ** 22 - 1)).toBe(false);
  });
});

// The registry file is written by another program, in a format the phase 3 spike described as
// undocumented and churning, and its socket path is the one string in this codebase that a
// process is then told to connect to and write into. These cases pin the validation that happens
// at that boundary. Every one of them asserts the session itself survives: discovery is phase 1's
// job and must never depend on any of this. SAFETY: no path here is ever connected to;
// readRegistry only reads JSON.
describe('readRegistry: messagingSocketPath validation', () => {
  const START = 'Wed Sep  2 18:04:50 2026';
  const observed = async (pids: number[]) => new Map(pids.map((p) => [p, START]));

  async function dirWith(entry: Record<string, unknown>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'reg-'));
    await writeFile(join(dir, `${entry.pid}.json`), JSON.stringify(entry));
    return dir;
  }

  const base = { pid: 100, sessionId: 'a', cwd: '/p/a', startedAt: 1, procStart: START };

  it('keeps an absolute path whose basename is <pid>.sock', async () => {
    const dir = await dirWith({ ...base, messagingSocketPath: '/tmp/agent-world-test-socks/100.sock' });
    const out = await readRegistry(dir, () => true, observed);
    expect(out).toHaveLength(1);
    expect(out[0].messagingSocketPath).toBe('/tmp/agent-world-test-socks/100.sock');
  });

  it('drops a relative path but keeps the session', async () => {
    const dir = await dirWith({ ...base, messagingSocketPath: 'agent-world-test-socks/100.sock' });
    const out = await readRegistry(dir, () => true, observed);
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('a');
    expect(out[0].messagingSocketPath).toBeUndefined();
  });

  it('drops a path whose basename names a different pid than the entry does, and keeps the session', async () => {
    const dir = await dirWith({ ...base, messagingSocketPath: '/tmp/agent-world-test-socks/999.sock' });
    const out = await readRegistry(dir, () => true, observed);
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('a');
    expect(out[0].messagingSocketPath).toBeUndefined();
  });

  it('drops a path outside any socket directory, and keeps the session', async () => {
    const dir = await dirWith({ ...base, messagingSocketPath: '/etc/passwd' });
    const out = await readRegistry(dir, () => true, observed);
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('a');
    expect(out[0].messagingSocketPath).toBeUndefined();
  });

  it('drops a path that is a directory traversal dressed up as a socket name, and keeps the session', async () => {
    const dir = await dirWith({ ...base, messagingSocketPath: '/tmp/agent-world-test-socks/../../etc/100.sock' });
    const out = await readRegistry(dir, () => true, observed);
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('a');
    expect(out[0].messagingSocketPath).toBeUndefined();
  });
});

// A pid alone cannot say a session is still the session the entry describes: pids are reused, and
// a reused one would let a send addressed to a session that has exited reach whatever process now
// holds that pid (and whatever now listens on that path). The registry states the process start
// time, so it is checked before a socket path is handed on.
//
// The direction of failure is the whole point of these cases. `procStart` is an undocumented
// string whose timezone and format are not a contract, so nothing about it may remove a session
// from the world: an entry that fails this check is still discovered, still shows its transcript,
// and still offers the terminal button. It just loses its socket path and stops being messageable.
describe('readRegistry: procStart decides the socket path only, never the session', () => {
  const START = 'Wed Sep  2 18:04:50 2026';

  async function dirWith(entry: Record<string, unknown>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'reg-'));
    await writeFile(join(dir, `${entry.pid}.json`), JSON.stringify(entry));
    return dir;
  }

  const base = { pid: 100, sessionId: 'a', cwd: '/p/a', startedAt: 1, procStart: START, messagingSocketPath: '/tmp/agent-world-test-socks/100.sock' };

  it('keeps the socket path when the observed start time is the stated one', async () => {
    const dir = await dirWith(base);
    const out = await readRegistry(dir, () => true, async () => new Map([[100, START]]));
    expect(out).toHaveLength(1);
    expect(out[0].procStart).toBe(START);
    expect(out[0].messagingSocketPath).toBe('/tmp/agent-world-test-socks/100.sock');
  });

  it('keeps the session and drops only the socket path when the observed start time differs', async () => {
    const dir = await dirWith({ ...base, sessionId: 'mismatch-1' });
    const out = await readRegistry(dir, () => true, async () => new Map([[100, 'Thu Sep  3 09:12:00 2027']]));
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('mismatch-1');
    expect(out[0].messagingSocketPath).toBeUndefined();
  });

  it('keeps the session and drops only the socket path when no start time can be observed', async () => {
    const dir = await dirWith({ ...base, sessionId: 'unobservable-1' });
    const out = await readRegistry(dir, () => true, async () => new Map<number, string>());
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('unobservable-1');
    expect(out[0].messagingSocketPath).toBeUndefined();
  });

  it('keeps the session and drops only the socket path when the registry states no procStart', async () => {
    const dir = await dirWith({ pid: 100, sessionId: 'absent-1', cwd: '/p/a', startedAt: 1, messagingSocketPath: '/tmp/agent-world-test-socks/100.sock' });
    const out = await readRegistry(dir, () => true, async () => new Map([[100, START]]));
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('absent-1');
    expect(out[0].procStart).toBeUndefined();
    expect(out[0].messagingSocketPath).toBeUndefined();
  });

  it('keeps the session and drops only the socket path when the stated procStart cannot be parsed', async () => {
    const dir = await dirWith({ ...base, sessionId: 'garbage-1', procStart: 'not a time at all' });
    const out = await readRegistry(dir, () => true, async () => new Map([[100, START]]));
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('garbage-1');
    expect(out[0].messagingSocketPath).toBeUndefined();
  });

  it('keeps a session that states no socket path at all, and asks nothing of ps for it', async () => {
    const dir = await dirWith({ pid: 100, sessionId: 'nosock-1', cwd: '/p/a', startedAt: 1 });
    const asked: number[][] = [];
    const out = await readRegistry(dir, () => true, async (pids) => { asked.push(pids); return new Map(); });
    expect(out).toHaveLength(1);
    expect(asked).toEqual([]);
  });

  // Silent degradation is how an owner ends up staring at a world where nothing is messageable
  // with nothing to look at. Once per session id, not once per poll: this runs every second.
  it('says so once per session id, not once per poll', async () => {
    const dir = await dirWith({ ...base, sessionId: 'warn-once-1' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const stale = async () => new Map([[100, 'Thu Sep  3 09:12:00 2027']]);
      await readRegistry(dir, () => true, stale);
      await readRegistry(dir, () => true, stale);
      await readRegistry(dir, () => true, stale);
      const mine = warn.mock.calls.filter((c) => String(c[0]).includes('warn-once-1'));
      expect(mine).toHaveLength(1);
      expect(String(mine[0][0])).toMatch(/not messageable/i);
    } finally {
      warn.mockRestore();
    }
  });
});

// Every way a socket path can be dropped has to be visible somewhere, or an owner staring at a
// world where nothing is messageable has nothing to look at. The path validation used to be the
// silent half: only the start-time check reported anything, because the reporting ran over entries
// that still had a path.
describe('readRegistry: a dropped socket path is always reported once', () => {
  const START = 'Wed Sep  2 18:04:50 2026';
  const observed = async (pids: number[]) => new Map(pids.map((p) => [p, START]));

  async function dirWith(entry: Record<string, unknown>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'reg-'));
    await writeFile(join(dir, `${entry.pid}.json`), JSON.stringify(entry));
    return dir;
  }

  const base = { pid: 100, cwd: '/p/a', startedAt: 1, procStart: START };

  const cases: Array<[string, string, RegExp]> = [
    ['a relative path', 'agent-world-test-socks/100.sock', /not an absolute path/i],
    ['a path that is not normalized', '/tmp/agent-world-test-socks/../100.sock', /not.*normal/i],
    ['a basename that names another pid', '/tmp/agent-world-test-socks/999.sock', /100\.sock/],
  ];

  for (const [label, path, expected] of cases) {
    it(`reports ${label}`, async () => {
      const sessionId = `report-${label.replace(/\W+/g, '-')}`;
      const dir = await dirWith({ ...base, sessionId, messagingSocketPath: path });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const out = await readRegistry(dir, () => true, observed);
        await readRegistry(dir, () => true, observed);
        expect(out).toHaveLength(1);
        expect(out[0].messagingSocketPath).toBeUndefined();
        const mine = warn.mock.calls.filter((c) => String(c[0]).includes(sessionId));
        expect(mine).toHaveLength(1);
        expect(String(mine[0][0])).toMatch(expected);
        expect(String(mine[0][0])).toMatch(/not messageable/i);
      } finally {
        warn.mockRestore();
      }
    });
  }

  it('says nothing at all about a session that states no socket path', async () => {
    const dir = await dirWith({ ...base, sessionId: 'quiet-1' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await readRegistry(dir, () => true, observed);
      expect(out).toHaveLength(1);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('quiet-1'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});
