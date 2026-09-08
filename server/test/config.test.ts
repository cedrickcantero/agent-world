import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { HISTORY_POLL_FLOOR_MS, loadConfig, type Config } from '../src/config.js';

// The mode is one explicit decision, defaulting to development, because this is a local tool the
// user starts by hand and the Vite dev server is how they run it. It used to be inferred from
// whether client/dist existed, so a single build (or a verification run that builds) silently
// turned every later run into a production one and the dev client could no longer connect.
describe('loadConfig mode', () => {
  const restore: string[] = [];
  afterEach(() => { for (const cwd of restore.splice(0).reverse()) process.chdir(cwd); });

  // loadConfig resolves the built client relative to the process cwd (the real server runs from
  // the server workspace). A throwaway workspace with a built client in it makes that decision
  // testable without depending on whether this repo happens to have been built.
  async function withBuiltClient(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'aw-ws-'));
    const serverDir = join(root, 'server');
    await mkdir(serverDir);
    await mkdir(join(root, 'client', 'dist'), { recursive: true });
    await writeFile(join(root, 'client', 'dist', 'index.html'), '<!doctype html><title>built</title>');
    restore.push(process.cwd());
    process.chdir(serverDir);
    // Read the expected path back through the cwd: macOS resolves the tmpdir symlink on chdir, and
    // the path loadConfig builds is the resolved one.
    return join(process.cwd(), '..', 'client', 'dist');
  }

  const load = (env: NodeJS.ProcessEnv): Config => loadConfig(env);

  it('defaults to development', () => {
    expect(load({}).mode).toBe('development');
    expect(load({ AGENT_WORLD_ENV: '' }).mode).toBe('development');
    expect(load({ AGENT_WORLD_ENV: 'anything-else' }).mode).toBe('development');
  });

  it('is production only when asked for explicitly', () => {
    expect(load({ AGENT_WORLD_ENV: 'production' }).mode).toBe('production');
  });

  it('never serves a built client in development, however many builds are lying around', async () => {
    await withBuiltClient();
    expect(load({}).clientDist).toBeUndefined();
  });

  it('serves the built client in production mode', async () => {
    const dist = await withBuiltClient();
    expect(load({ AGENT_WORLD_ENV: 'production' }).clientDist).toBe(dist);
  });

  it('serves nothing in production mode when there is no build', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aw-ws-'));
    await mkdir(join(root, 'server'));
    restore.push(process.cwd());
    process.chdir(join(root, 'server'));
    expect(load({ AGENT_WORLD_ENV: 'production' }).clientDist).toBeUndefined();
  });
});

// The half close delay is the documented mitigation for the one intermittent failure the phase 3
// spike found (a write lost on macOS when the connection is closed straight after it). An owner
// who hits lost writes reaches for this variable, so it has to actually reach the adapter.
describe('loadConfig SOCKET_HALF_CLOSE_MS', () => {
  it('defaults to 150ms', () => {
    expect(loadConfig({} as NodeJS.ProcessEnv).socketHalfCloseMs).toBe(150);
  });
  it('takes the value from the environment', () => {
    expect(loadConfig({ SOCKET_HALF_CLOSE_MS: '400' } as NodeJS.ProcessEnv).socketHalfCloseMs).toBe(400);
  });
  it('falls back to the default for a non-numeric value', () => {
    expect(loadConfig({ SOCKET_HALF_CLOSE_MS: 'soon' } as NodeJS.ProcessEnv).socketHalfCloseMs).toBe(150);
  });
});

// Deliberately not the agent poll interval. The index shared POLL_MS at 1000ms, which meant a
// readdir per project directory and a stat per transcript every second for as long as the server
// ran, for a directory that mostly does not change.
describe('loadConfig HISTORY_POLL_MS', () => {
  it('defaults to a minute, far longer than the agent poll', () => {
    const cfg = loadConfig({} as NodeJS.ProcessEnv);
    expect(cfg.historyPollMs).toBe(60000);
    expect(cfg.historyPollMs).toBeGreaterThan(cfg.pollMs);
  });

  it('takes the value from the environment', () => {
    expect(loadConfig({ HISTORY_POLL_MS: '5000' } as NodeJS.ProcessEnv).historyPollMs).toBe(5000);
  });

  it('falls back to the default for a non-numeric value', () => {
    expect(loadConfig({ HISTORY_POLL_MS: 'hourly' } as NodeJS.ProcessEnv).historyPollMs).toBe(60000);
  });

  // '0' is a perfectly good number, so it used to be taken at face value, and setInterval(fn, 0)
  // fires continuously: a readdir per project directory and a stat per transcript back to back for
  // as long as the server runs. The in-flight guard in refresh() means it degrades into one endless
  // scan rather than piling up, but a variable whose whole purpose is to keep this slow should not
  // be able to ask for that at all.
  it.each([['0'], ['1'], ['-5']])('floors an interval of %s at the poll floor', (value) => {
    expect(loadConfig({ HISTORY_POLL_MS: value } as NodeJS.ProcessEnv).historyPollMs).toBe(HISTORY_POLL_FLOOR_MS);
  });

  it('leaves a value above the floor alone', () => {
    expect(loadConfig({ HISTORY_POLL_MS: '2000' } as NodeJS.ProcessEnv).historyPollMs).toBe(2000);
  });
});

describe('DATA_DIR', () => {
  it('defaults to a directory of its own under home', () => {
    expect(loadConfig({}).dataDir).toBe(join(homedir(), '.agent-world'));
  });

  // Its own directory, never inside CLAUDE_HOME: that belongs to Claude Code, and this is the first
  // persistent state this server has ever written.
  it('is overridden by DATA_DIR', () => {
    expect(loadConfig({ DATA_DIR: '/tmp/aw' }).dataDir).toBe('/tmp/aw');
  });
});

describe('NOTIFY', () => {
  it('defaults to on', () => {
    expect(loadConfig({}).notify).toBe(true);
  });

  it('is switched off by NOTIFY=0', () => {
    expect(loadConfig({ NOTIFY: '0' }).notify).toBe(false);
  });

  // A server that puts things on your desktop has to be switchable off without editing code, and
  // anything other than an explicit 0 means on, so a typo fails safe toward the documented default.
  it('treats any other value as on', () => {
    expect(loadConfig({ NOTIFY: 'yes' }).notify).toBe(true);
  });
});
