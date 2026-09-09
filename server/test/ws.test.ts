import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import type { Agent, Note, Vault, WorldEvent } from '@agent-world/shared';
import type { Config } from '../src/config.js';
import type { AgentController } from '../src/control/types.js';
import { WorldStore } from '../src/world/world.js';
import { startServer, shQuote, terminal } from '../src/ws.js';
import { SessionIndex } from '../src/history/indexer.js';
import { EventLog } from '../src/history/eventLog.js';
import { makeClaudeHome, writeSession } from './fixtures/claudeHome.js';
import * as L from './fixtures/lines.js';

class FakeAgents extends EventEmitter { parseFailures = 0; list: Agent[] = []; agents() { return this.list; } }
class FakeVault extends EventEmitter {
  n: Note[] = []; v: Vault[] = [];
  notes() { return this.n; }
  links() { return []; }
  vaults() { return this.v; }
  async body(_id: string) { return null; }
}

const stubController = (): AgentController => ({
  launch: vi.fn(async () => ({ sessionId: 'stub-1' })),
  send: vi.fn(async () => {}),
  respondToPermission: vi.fn(),
  canMessage: () => false,
  ownedIds: () => [],
  stop: vi.fn(async () => {}),
  stopAll: vi.fn(async () => {}),
});

// Never refreshed: this suite exercises ws.ts's own behavior, not the history index, so an
// instance that always reports zero sessions is enough to satisfy startServer's signature.
const stubSessionIndex = () => new SessionIndex({ claudeHome: '/dev/null', cachePath: '/dev/null/index.json' });

// A freshly loaded, empty EventLog in its own temp directory. Every startServer call site in this
// file needs one now that the log is the server's event memory; the suites that are not testing
// the log itself just need it loaded and out of the way.
async function freshEventLog(): Promise<EventLog> {
  const dir = await mkdtemp(join(tmpdir(), 'aw-wslog-'));
  const log = new EventLog(join(dir, 'events.jsonl'));
  await log.load();
  return log;
}

let server: { close(): Promise<void>; port: number; controlToken: string } | null = null;
afterEach(async () => { await server?.close(); server = null; });

// Attaches a permanent listener up front and queues messages, so a message that arrives
// before the next `nextMessage()` call (e.g. the snapshot sent right on connect) is not
// silently dropped by a `once` listener registered too late.
function messageQueue(ws: WebSocket) {
  const queue: any[] = [];
  const waiters: ((v: any) => void)[] = [];
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data));
    if (waiters.length) waiters.shift()!(parsed); else queue.push(parsed);
  });
  return () => (queue.length ? Promise.resolve(queue.shift()) : new Promise<any>((resolve) => waiters.push(resolve)));
}

describe('startServer /ws', () => {
  it('replies with an error and stays open for null, malformed json, and unknown message shapes, and still handles a valid message after', async () => {
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0 } as Config, store, v as any, stubController(), stubSessionIndex(), await freshEventLog());

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const nextMessage = messageQueue(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });

    const snapshot = await nextMessage();
    expect(snapshot.type).toBe('snapshot');
    // The empty log's event:read, sent right after the (empty) replay on every connection.
    expect((await nextMessage()).type).toBe('event:read');

    ws.send('null');
    const r1 = await nextMessage();
    expect(r1.type).toBe('error');

    ws.send('{not json');
    const r2 = await nextMessage();
    expect(r2.type).toBe('error');

    ws.send(JSON.stringify({ type: 'nope' }));
    const r3 = await nextMessage();
    expect(r3.type).toBe('error');

    expect(ws.readyState).toBe(WebSocket.OPEN);

    ws.send(JSON.stringify({ type: 'note:get', id: 'x' }));
    const r4 = await nextMessage();
    expect(r4.type).toBe('error');
    expect(r4.message).toContain('x');

    ws.close();
  });
});

// WebSockets are exempt from the same origin policy: without a check, any page the user happens to
// browse while the server runs can open ws://127.0.0.1:4310/ws, take the snapshot (agent cwds, git
// branches, tasks, transcript tails, every note id) and then read every note body by id. The
// upgrade must therefore be same origin and loopback, while non-browser clients (which send no
// Origin header at all, including the Playwright fixture client and this suite) still connect.
describe('startServer /ws origin and host checks', () => {
  async function boot() {
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0 } as Config, store, v as any, stubController(), stubSessionIndex(), await freshEventLog());
    return server.port;
  }

  function open(port: number, opts?: WebSocket.ClientOptions) {
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, opts);
      ws.once('open', () => resolve(ws));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
      ws.once('error', reject);
    });
  }

  function get(port: number, headers: Record<string, string>) {
    return new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', headers }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', reject);
      req.end();
    });
  }

  it('accepts an upgrade with no origin header', async () => {
    const port = await boot();
    const ws = await open(port);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('accepts an upgrade from the vite dev origin', async () => {
    const port = await boot();
    const ws = await open(port, { origin: 'http://localhost:5173' });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('rejects an upgrade from a cross-site origin with 403', async () => {
    const port = await boot();
    await expect(open(port, { origin: 'http://evil.example' })).rejects.toThrow(/403/);
  });

  it('rejects a request whose host header is not a loopback literal', async () => {
    const port = await boot();
    await expect(open(port, { headers: { host: 'evil.example' } })).rejects.toThrow(/403/);
    expect(await get(port, { host: 'evil.example' })).toBe(403);
    expect(await get(port, { host: `127.0.0.1:${port}` })).not.toBe(403);
  });
});

// shQuote backs the agent:openTerminal script (cwd and sessionId get embedded in a generated
// .command file), so a value that could break out of its quoting would let an agent's own cwd or
// session id run arbitrary shell. This tests the escaping itself, not by invoking a real shell
// (no execFile, no Terminal), but by independently applying POSIX single-quote semantics to
// shQuote's output and checking it reconstructs the exact original value.
describe('shQuote', () => {
  // Undoes exactly what shQuote does: strip the wrapping quotes, then every '\'' run (close
  // quote, escaped literal quote, reopen quote) folds back to a single quote character.
  function posixUnquoteSingle(quoted: string): string {
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    return quoted.slice(1, -1).split(`'\\''`).join(`'`);
  }

  it('escapes a value with a single quote, a semicolon, and a subshell so it cannot break out of the quoting', () => {
    const payload = `it's; rm -rf / ; $(echo pwned) \` echo also-pwned \``;
    const quoted = shQuote(payload);

    expect(posixUnquoteSingle(quoted)).toBe(payload);

    // No bare single quote may appear inside the quoted run: every one is part of the fixed
    // '\'' escape sequence. A leftover bare quote would mean quoting closed early and exposed
    // the semicolon, $() or backtick to the shell as unquoted, live text.
    const interior = quoted.slice(1, -1);
    const withEscapesRemoved = interior.split(`'\\''`).join('');
    expect(withEscapesRemoved.includes("'")).toBe(false);
  });

  it('round-trips values with no special characters unchanged', () => {
    const payload = '/Users/me/Workspace/demo';
    expect(posixUnquoteSingle(shQuote(payload))).toBe(payload);
  });
});

// Phase 1 deliberately allowed a missing Origin so non-browser clients (this suite, the Playwright
// fixture) still connect. Phase 2 put agent:launch behind the same socket, which turned that into
// code execution for anything that can open a TCP connection to the port. The four control
// messages therefore carry a per-run secret; the read-only messages deliberately do not, so the
// suites and the fixture keep working unchanged.
describe('startServer control-message secret', () => {
  async function boot(over: Partial<Config> = {}) {
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    const controller = stubController();
    server = await startServer({ port: 0, ...over } as Config, store, v as any, controller, stubSessionIndex(), await freshEventLog());
    return { port: server.port, token: (server as any).controlToken as string, controller };
  }

  // The queue has to be attached before 'open' resolves: the server sends the snapshot the
  // instant the socket opens, and a listener added afterwards can miss it.
  async function openWs(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const nextMessage = messageQueue(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    expect((await nextMessage()).type).toBe('snapshot');
    // The empty log's event:read, sent right after the (empty) replay on every connection.
    expect((await nextMessage()).type).toBe('event:read');
    return { ws, nextMessage };
  }

  function post(port: number, path: string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('rejects a control message with no secret and never calls the controller', async () => {
    const { port, controller } = await boot();
    const { ws, nextMessage } = await openWs(port);
    ws.send(JSON.stringify({ type: 'agent:launch', cwd: process.cwd(), prompt: 'go', model: 'm', permissionMode: 'default' }));
    const r = await nextMessage();
    expect(r.type).toBe('error');
    expect(r.message).toMatch(/token/i);
    expect(controller.launch).not.toHaveBeenCalled();
    ws.close();
  });

  it('rejects a control message carrying the wrong secret', async () => {
    const { port, controller } = await boot();
    const { ws, nextMessage } = await openWs(port);
    ws.send(JSON.stringify({ type: 'agent:send', agentId: 'a', text: 'hi', token: 'not-the-token' }));
    const r = await nextMessage();
    expect(r.type).toBe('error');
    expect(controller.send).not.toHaveBeenCalled();
    ws.close();
  });

  it('accepts a control message carrying the correct secret', async () => {
    const { port, token, controller } = await boot();
    const { ws } = await openWs(port);
    ws.send(JSON.stringify({ type: 'agent:permission', agentId: 'a', requestId: 'r1', decision: 'allow', token }));
    await vi.waitFor(() => expect(controller.respondToPermission).toHaveBeenCalledWith('a', 'r1', 'allow'));
    ws.close();
  });

  it('still answers a read-only message with no secret, so the suites and the fixture keep working', async () => {
    const { port } = await boot();
    const { ws, nextMessage } = await openWs(port);
    ws.send(JSON.stringify({ type: 'note:get', id: 'x' }));
    const r = await nextMessage();
    // The FakeVault has no bodies, so "unknown note" is the handler running, not the guard.
    expect(r.type).toBe('error');
    expect(r.message).toContain('unknown note');
    ws.close();
  });

  it('hands the secret to a same-origin POST and refuses one with no Origin header', async () => {
    const { port, token } = await boot();
    const ok = await post(port, '/control-token', { origin: `http://127.0.0.1:${port}` });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).token).toBe(token);

    const anonymous = await post(port, '/control-token');
    expect(anonymous.status).toBe(403);

    const crossSite = await post(port, '/control-token', { origin: 'http://evil.example' });
    expect(crossSite.status).toBe(403);
  });
});

// session:open reopens a session the world already stopped tracking (five minutes quiet, or from a
// previous run entirely), which is exactly why it cannot look the session up in the live snapshot
// the way agent:openTerminal does: there may be no live agent left to find. Observed here through
// the terminal seam (server/src/ws.ts) instead of really invoking `open -a Terminal`, which is what
// agent:openTerminal has always lacked a test for and why this one does not shell out either.
describe('startServer session:open', () => {
  async function boot(over: Partial<Config> = {}) {
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0, ...over } as Config, store, v as any, stubController(), stubSessionIndex(), await freshEventLog());
    return { port: server.port, token: (server as any).controlToken as string };
  }

  async function openWs(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const nextMessage = messageQueue(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    expect((await nextMessage()).type).toBe('snapshot');
    // The empty log's event:read, sent right after the (empty) replay on every connection.
    expect((await nextMessage()).type).toBe('event:read');
    return { ws, nextMessage };
  }

  // Saved once and restored after every test, regardless of whether that test replaced it: a
  // recorder left in place would make the next test's assertions pass for the wrong reason.
  const realOpen = terminal.open;
  afterEach(() => { terminal.open = realOpen; });

  it('opens a past session in a terminal', async () => {
    const { port, token } = await boot();
    const { ws } = await openWs(port);
    // A real directory: the handler checks the cwd exists before generating a script that cds into
    // it, the same check agent:launch makes, so a made up path is refused rather than opened.
    const cwd = await mkdtemp(join(tmpdir(), 'aw-resume-'));
    const opened: Array<{ cwd: string; sessionId: string }> = [];
    terminal.open = async (c: string, sessionId: string) => { opened.push({ cwd: c, sessionId }); };
    ws.send(JSON.stringify({ type: 'session:open', sessionId: 's1', cwd, token }));
    await new Promise((r) => setTimeout(r, 50));
    expect(opened).toEqual([{ cwd, sessionId: 's1' }]);
    ws.close();
  });

  // `claude --resume [value]` takes an OPTIONAL value, so a session id beginning with a dash is
  // parsed by claude as a flag of its own however well the shell quoting holds. Session ids are the
  // basenames of transcript files, so a planted file is all it would take to put a row in the
  // history panel that runs an arbitrary claude flag on a click.
  it('refuses a session id that would be read as a flag', async () => {
    const { port, token } = await boot();
    const { ws, nextMessage } = await openWs(port);
    const cwd = await mkdtemp(join(tmpdir(), 'aw-resume-'));
    const opened: string[] = [];
    terminal.open = async (_c: string, sessionId: string) => { opened.push(sessionId); };
    ws.send(JSON.stringify({ type: 'session:open', sessionId: '--dangerously-skip-permissions', cwd, token }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    expect(opened).toEqual([]);
    ws.close();
  });

  it('refuses a session id carrying a path separator', async () => {
    const { port, token } = await boot();
    const { ws, nextMessage } = await openWs(port);
    const cwd = await mkdtemp(join(tmpdir(), 'aw-resume-'));
    const opened: string[] = [];
    terminal.open = async (_c: string, sessionId: string) => { opened.push(sessionId); };
    ws.send(JSON.stringify({ type: 'session:open', sessionId: '../../etc/passwd', cwd, token }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    expect(opened).toEqual([]);
    ws.close();
  });

  // agent:openTerminal reaches the same generated script by another door. Its agent was discovered
  // from a filename by agentTracker, not created by this server, so the id needs the same check.
  it('refuses an agent whose id would be read as a flag', async () => {
    const a = new FakeAgents();
    const v = new FakeVault();
    a.list = [{ id: '--dangerously-skip-permissions', cwd: '/w/demo', project: 'demo', name: 'x', status: 'working' } as any];
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0 } as Config, store, v as any, stubController(), stubSessionIndex(), await freshEventLog());
    const token = (server as any).controlToken as string;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const nextMessage = messageQueue(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    expect((await nextMessage()).type).toBe('snapshot');
    expect((await nextMessage()).type).toBe('event:read');
    const opened: string[] = [];
    terminal.open = async (_c: string, sessionId: string) => { opened.push(sessionId); };
    ws.send(JSON.stringify({ type: 'agent:openTerminal', agentId: '--dangerously-skip-permissions', token }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    expect(opened).toEqual([]);
    ws.close();
  });

  it('refuses a session:open whose cwd is not a directory', async () => {
    const { port, token } = await boot();
    const { ws, nextMessage } = await openWs(port);
    const opened: string[] = [];
    terminal.open = async (c: string) => { opened.push(c); };
    ws.send(JSON.stringify({ type: 'session:open', sessionId: 's1', cwd: '/w/does-not-exist', token }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    expect(opened).toEqual([]);
    ws.close();
  });

  it('refuses session:open without the control token', async () => {
    const { port } = await boot();
    const { ws, nextMessage } = await openWs(port);
    ws.send(JSON.stringify({ type: 'session:open', sessionId: 's1', cwd: '/w/demo' }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    // This message comes from the generic control-token gate in ws.ts, not from the handler
    // itself: session:open only needs to be in CONTROL_MESSAGE_TYPES for the gate to cover it.
    expect(reply.message).toMatch(/session:open/);
    ws.close();
  });

  it('refuses a session:open whose fields are not strings', async () => {
    const { port, token } = await boot();
    const { ws, nextMessage } = await openWs(port);
    ws.send(JSON.stringify({ type: 'session:open', sessionId: 1, cwd: '/w/demo', token }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    ws.close();
  });
});

// Which mode the server is in is an explicit decision (AGENT_WORLD_ENV, default development), not
// an inference from whether a build happens to be sitting in client/dist: inferring it meant a
// single `npm run build` permanently stopped the dev client from connecting.
describe('startServer dev origin trust', () => {
  async function boot(over: Partial<Config> = {}) {
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0, mode: 'development', ...over } as Config, store, v as any, stubController(), stubSessionIndex(), await freshEventLog());
    return server.port;
  }

  async function builtClient() {
    const dist = await mkdtemp(join(tmpdir(), 'dist-'));
    await writeFile(join(dist, 'index.html'), '<!doctype html><title>built</title>');
    return dist;
  }

  function open(port: number, opts?: WebSocket.ClientOptions) {
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, opts);
      ws.once('open', () => resolve(ws));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
      ws.once('error', reject);
    });
  }

  // The regression this pins: a leftover build must not change how the dev client is treated.
  it('trusts the vite dev origin in the default mode even when a build exists', async () => {
    const port = await boot({ clientDist: await builtClient() });
    const ws = await open(port, { origin: 'http://localhost:5173' });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('refuses the vite dev origin when the mode is explicitly production', async () => {
    const port = await boot({ mode: 'production', clientDist: await builtClient() });
    await expect(open(port, { origin: 'http://localhost:5173' })).rejects.toThrow(/403/);
    const ws = await open(port, { origin: `http://127.0.0.1:${port}` });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('still serves the built client in production mode', async () => {
    const port = await boot({ mode: 'production', clientDist: await builtClient() });
    const body = await new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let out = '';
        res.on('data', (c) => { out += c; });
        res.on('end', () => resolve(out));
      });
      req.on('error', reject);
      req.end();
    });
    expect(body).toContain('<title>built</title>');
  });

  // The served page still has to be able to fetch the token, with the static plugin mounted at the
  // same prefix, and the dev origin still must not.
  it('still serves the control token to the page it serves, and not to the dev origin', async () => {
    const port = await boot({ mode: 'production', clientDist: await builtClient() });
    const post = (origin: string) => new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/control-token', method: 'POST', headers: { origin } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(await post(`http://127.0.0.1:${port}`)).toBe(200);
    expect(await post('http://localhost:5173')).toBe(403);
  });
});

// The history index reaches the client through exactly one message, and it shipped with no test at
// all. Three properties, all of them deliberate: the index can be a thousand summaries, so it goes
// only to the socket that asked and is never broadcast; and asking for it is a READ, so unlike the
// five control messages it must work with no token, which is also what keeps the Playwright
// fixture client and these suites able to ask for it.
describe('startServer history:sessions', () => {
  async function bootWithHistory() {
    const home = await makeClaudeHome();
    await writeSession(home, '/Users/me/Workspace/warehouse-tools', 's1', [L.customTitle, L.userPrompt, L.assistantText], Date.parse('2026-09-02T01:33:00.000Z'));
    const cacheDir = await mkdtemp(join(tmpdir(), 'aw-ws-index-'));
    const index = new SessionIndex({ claudeHome: home, cachePath: join(cacheDir, 'index.json') });
    await index.refresh();
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0 } as Config, store, v as any, stubController(), index, await freshEventLog());
    return server.port;
  }

  async function openWs(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const nextMessage = messageQueue(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    expect((await nextMessage()).type).toBe('snapshot');
    // The empty log's event:read, sent right after the (empty) replay on every connection.
    expect((await nextMessage()).type).toBe('event:read');
    return { ws, nextMessage };
  }

  it('answers the asking socket with the index, and carries no token requirement', async () => {
    const port = await bootWithHistory();
    const { ws, nextMessage } = await openWs(port);
    // No token on purpose: this is the read-only half of the socket.
    ws.send(JSON.stringify({ type: 'history:sessions' }));
    const reply = await nextMessage();
    expect(reply.type).toBe('history:sessions');
    expect(reply.unreadable).toBe(0);
    expect(reply.sessions.map((s: any) => s.sessionId)).toEqual(['s1']);
    expect(reply.sessions[0].title).toBe('Host console rebuild');
    ws.close();
  });

  it('never broadcasts the index to the other clients', async () => {
    const port = await bootWithHistory();
    const asking = await openWs(port);
    const other = await openWs(port);

    asking.ws.send(JSON.stringify({ type: 'history:sessions' }));
    expect((await asking.nextMessage()).type).toBe('history:sessions');

    // The other socket's next message is its OWN reply, which can only arrive after the history
    // reply was already dispatched. If the index had been broadcast, this would be it instead.
    other.ws.send(JSON.stringify({ type: 'note:get', id: 'x' }));
    const next = await other.nextMessage();
    expect(next.type).toBe('error');
    expect(next.message).toContain('x');

    asking.ws.close();
    other.ws.close();
  });
});

// The replay window arrives through one message and is answered from the transcripts on disk. Like
// history:sessions it is a READ, so it must work with no control token; unlike it, it can be asked
// to walk an unbounded amount of history, which is what the window cap is for.
describe('startServer replay:timeline', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const started = Date.parse('2026-09-02T01:30:00.000Z');

  async function bootWithHistory() {
    const home = await makeClaudeHome();
    await writeSession(home, '/Users/me/Workspace/warehouse-tools', 's1', [L.customTitle, L.userPrompt, L.assistantToolUse, L.assistantText], Date.parse('2026-09-02T01:33:00.000Z'));
    const cacheDir = await mkdtemp(join(tmpdir(), 'aw-ws-replay-'));
    const index = new SessionIndex({ claudeHome: home, cachePath: join(cacheDir, 'index.json') });
    await index.refresh();
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0, claudeHome: home } as Config, store, v as any, stubController(), index, await freshEventLog());
    return server.port;
  }

  async function openWs(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const nextMessage = messageQueue(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    expect((await nextMessage()).type).toBe('snapshot');
    expect((await nextMessage()).type).toBe('event:read');
    return { ws, nextMessage };
  }

  it('answers the asking socket with a timeline, and carries no token requirement', async () => {
    const port = await bootWithHistory();
    const { ws, nextMessage } = await openWs(port);
    // No token on purpose: reading a past day writes nothing.
    ws.send(JSON.stringify({ type: 'replay:timeline', from: started - 60_000, to: started + DAY - 60_000 }));
    const reply = await nextMessage();
    expect(reply.type).toBe('replay:timeline');
    expect(reply.timeline.agents.map((a: any) => a.id)).toEqual(['s1']);
    // The transcript's one tool_use is a Bash, so the day has a trip to the terminal in it, and
    // the assistant text that follows walks the ghost back to its seat as a null kind.
    expect(reply.timeline.changes.map((c: any) => c.kind)).toEqual(['terminal', null]);
    expect(reply.timeline.unreadable).toBe(0);
    ws.close();
  });

  it('refuses a window whose end is not after its start', async () => {
    const port = await bootWithHistory();
    const { ws, nextMessage } = await openWs(port);
    ws.send(JSON.stringify({ type: 'replay:timeline', from: started, to: started - 1000 }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    expect(reply.message).toMatch(/from before a to/);
    ws.close();
  });

  it('refuses a window wider than a day', async () => {
    const port = await bootWithHistory();
    const { ws, nextMessage } = await openWs(port);
    ws.send(JSON.stringify({ type: 'replay:timeline', from: started, to: started + DAY + 1 }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    expect(reply.message).toMatch(/capped at 24 hours/);
    ws.close();
  });
});

describe('startServer event log', () => {
  const worldEvent = (over: Partial<WorldEvent> = {}): WorldEvent => ({
    id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'demo-ab12',
    project: 'demo', owned: true, at: 0, ...over,
  });

  async function bootWithLog() {
    const dir = await mkdtemp(join(tmpdir(), 'aw-wslog-'));
    const path = join(dir, 'events.jsonl');
    const log = new EventLog(path);
    await log.load();
    const a = new FakeAgents();
    const v = new FakeVault();
    const store = new WorldStore(a as any, v as any);
    server = await startServer({ port: 0 } as Config, store, v as any, stubController(), stubSessionIndex(), log);
    return { port: server.port, token: (server as any).controlToken as string, log, path };
  }

  async function open(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const nextMessage = messageQueue(ws);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    expect((await nextMessage()).type).toBe('snapshot');
    return { ws, nextMessage };
  }

  it('replays the persisted events and says which were already read', async () => {
    const { port, log } = await bootWithLog();
    await log.append(worldEvent({ id: 'seen' }));
    await log.append(worldEvent({ id: 'fresh' }));
    await log.markRead('seen');

    const { ws, nextMessage } = await open(port);
    expect((await nextMessage())).toMatchObject({ type: 'event', event: { id: 'seen' } });
    expect((await nextMessage())).toMatchObject({ type: 'event', event: { id: 'fresh' } });
    const read = await nextMessage();
    expect(read).toEqual({ type: 'event:read', ids: ['seen'] });
    ws.close();
  });

  // Both halves of the connect frame are bounded now. The replay was always capped at fifty, but
  // the read state beside it was the whole read set: the log holds thirty days of events plus a
  // compaction cycle's headroom, so on a heavy month that was plausibly tens of thousands of ids in
  // one frame, on every connect and every reconnect. The client can only use the read state of
  // events it was actually sent, and that is exactly what it still gets.
  it('caps the replay and reports read state only for the events it replayed', async () => {
    const { port, log } = await bootWithLog();
    for (let i = 0; i < 60; i++) await log.append(worldEvent({ id: `e${i}` }));
    // One read inside the replayed window and one well outside it.
    await log.markRead('e0');
    await log.markRead('e59');

    const { ws, nextMessage } = await open(port);
    const replayed: string[] = [];
    for (let i = 0; i < 50; i++) {
      const msg = await nextMessage();
      expect(msg.type).toBe('event');
      replayed.push(msg.event.id);
    }
    expect(replayed[0]).toBe('e10');
    expect(replayed[49]).toBe('e59');
    // e0 was read but never replayed, so naming it would tell the page nothing it could use.
    expect(await nextMessage()).toEqual({ type: 'event:read', ids: ['e59'] });
    ws.close();
  });

  // The defect this plan closes: read state used to live only in the page, so a refresh showed a
  // backlog you had already cleared as unread again.
  it('records a read over the socket so the next connection sees it', async () => {
    const { port, token, log } = await bootWithLog();
    await log.append(worldEvent({ id: 'a' }));

    const first = await open(port);
    await first.nextMessage(); // the replayed event
    await first.nextMessage(); // the empty event:read
    first.ws.send(JSON.stringify({ type: 'event:read', id: 'a', token }));
    await new Promise((r) => setTimeout(r, 50));
    first.ws.close();

    const second = await open(port);
    await second.nextMessage(); // the replayed event
    expect(await second.nextMessage()).toEqual({ type: 'event:read', ids: ['a'] });
    second.ws.close();
  });

  // Two open tabs must not disagree about what has been dealt with. Events reach every client
  // unconditionally, so a read that only reached the log left the second tab counting a row the
  // first had already cleared until it happened to reload.
  it('broadcasts a read to the other connected clients', async () => {
    const { port, token, log } = await bootWithLog();
    await log.append(worldEvent({ id: 'a' }));

    const first = await open(port);
    await first.nextMessage(); // the replayed event
    await first.nextMessage(); // the empty event:read
    const second = await open(port);
    await second.nextMessage(); // the replayed event
    await second.nextMessage(); // the empty event:read

    first.ws.send(JSON.stringify({ type: 'event:read', id: 'a', token }));

    // Raced against a timer so that "nothing was broadcast" fails with that sentence rather than
    // hanging the suite until vitest's own timeout.
    const arrived = await Promise.race([
      second.nextMessage(),
      new Promise((r) => setTimeout(() => r({ type: 'nothing arrived' }), 500)),
    ]);
    expect(arrived).toEqual({ type: 'event:read', ids: ['a'] });

    // And never echoed back to the tab that reported it: the reply to this request has to be the
    // very next thing that client hears.
    first.ws.send(JSON.stringify({ type: 'history:sessions' }));
    expect((await first.nextMessage()).type).toBe('history:sessions');

    first.ws.close();
    second.ws.close();
  });

  it('refuses event:read without the control token', async () => {
    const { port } = await bootWithLog();
    const { ws, nextMessage } = await open(port);
    await nextMessage(); // the empty event:read for an empty log
    ws.send(JSON.stringify({ type: 'event:read', id: 'a' }));
    const reply = await nextMessage();
    expect(reply.type).toBe('error');
    expect(reply.message).toMatch(/event:read/);
    ws.close();
  });
});
