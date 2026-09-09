import { describe, it, expect, vi } from 'vitest';
import { SdkAdapter } from '../../src/control/sdkAdapter.js';

// A fake query() that records what it was called with and lets the test drive the stream.
function makeFakeQuery() {
  const calls: any[] = [];
  let push: (m: any) => void = () => {};
  let end: () => void = () => {};
  const queryFn = (args: any) => {
    calls.push(args);
    const queue: any[] = [];
    let done = false;
    let wake: (() => void) | null = null;
    push = (m) => { queue.push(m); wake?.(); wake = null; };
    end = () => { done = true; wake?.(); wake = null; };
    const gen = (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift();
        if (done) return;
        await new Promise<void>((r) => { wake = r; });
      }
    })();
    (gen as any).close = () => end();
    return gen;
  };
  return { queryFn, calls, push: (m: any) => push(m), end: () => end() };
}

const baseOpts = (queryFn: any, over: Partial<any> = {}) => ({
  claudeHome: '/home/.claude-personal',
  permissionTimeoutMs: 1000,
  queryFn,
  onPermission: vi.fn(),
  onPermissionResolved: vi.fn(),
  onSessionId: vi.fn(),
  onError: vi.fn(),
  ...over,
});

const req = { cwd: '/w/demo', prompt: 'do a thing', model: 'claude-opus-5', permissionMode: 'default' as const };

describe('SdkAdapter.launch', () => {
  it('passes cwd, model, permissionMode and CLAUDE_CONFIG_DIR to the sdk, and resolves with the session id', async () => {
    const f = makeFakeQuery();
    const a = new SdkAdapter(baseOpts(f.queryFn) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    expect(await p).toEqual({ sessionId: 'sess-1' });
    const opts = f.calls[0].options;
    expect(opts.cwd).toBe('/w/demo');
    expect(opts.model).toBe('claude-opus-5');
    expect(opts.permissionMode).toBe('default');
    expect(opts.env.CLAUDE_CONFIG_DIR).toBe('/home/.claude-personal');
    expect(typeof opts.canUseTool).toBe('function');
    // Omitting settingSources makes the SDK load every settings source, including
    // .claude/settings.json in whatever directory was typed into the launch form. A permissions
    // .allow rule there means canUseTool is never called and the GUI's "ask me each time" is a
    // lie. Empty means the GUI's permission mode is the whole policy.
    expect(opts.settingSources).toEqual([]);
  });

  it('sends the initial prompt as the first streamed user message', async () => {
    const f = makeFakeQuery();
    const a = new SdkAdapter(baseOpts(f.queryFn) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    const it = f.calls[0].prompt[Symbol.asyncIterator]();
    const first: any = await it.next();
    expect(JSON.stringify(first.value)).toContain('do a thing');
  });

  // A failed launch used to be reported twice: once through onError (broadcast to every client as
  // a toast) and once through the rejection ws.ts turns into a second toast. The rejection is the
  // one the launching client needs, so a launch that never got off the ground reports only that.
  it('marks the agent unmessageable when the stream throws, and reports the failure once, through the rejection', async () => {
    const onError = vi.fn();
    const queryFn = () => (async function* () { throw new Error('sdk exploded'); })();
    const a = new SdkAdapter(baseOpts(queryFn, { onError }) as any);
    await expect(a.launch(req)).rejects.toThrow('sdk exploded');
    expect(onError).not.toHaveBeenCalled();
    expect(a.canMessage('anything')).toBe(false);
  });

  it('still reports a stream failure through onError once the launch has already succeeded', async () => {
    const onError = vi.fn();
    const f = makeFakeQuery();
    const queryFn = (args: any) => {
      const gen = f.queryFn(args);
      const wrapped = (async function* () {
        for await (const m of gen as any) {
          yield m;
          if ((m as any).boom) throw new Error('stream died mid-session');
        }
      })();
      return wrapped as any;
    };
    const a = new SdkAdapter(baseOpts(queryFn, { onError }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    f.push({ type: 'system', session_id: 'sess-1', boom: true });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('stream died mid-session'));
  });

  it('rejects instead of hanging when the stream ends cleanly without ever reporting a session id, and clears any permission requested in the meantime', async () => {
    const onError = vi.fn();
    const onPermission = vi.fn();
    const onPermissionResolved = vi.fn();
    let canUseTool: any;
    // Yields nothing and returns: the realistic case of a subprocess exiting, or auth failing,
    // before the SDK ever emits its system/init message.
    const queryFn = (args: any) => {
      canUseTool = args.options.canUseTool;
      return (async function* () {})();
    };
    const a = new SdkAdapter(baseOpts(queryFn, { onError, onPermission, onPermissionResolved }) as any);
    const launchPromise = a.launch(req);
    // Raise a permission request in the same window, before the (never-arriving) session id.
    const decision = canUseTool('Bash', { command: 'ls' });

    await expect(launchPromise).rejects.toThrow('agent stream ended before reporting a session id');
    // Reported once, through the rejection, not also through onError (see above).
    expect(onError).not.toHaveBeenCalled();
    expect(a.canMessage('anything')).toBe(false);

    // The dangling permission must have been denied and reported resolved, not left hanging.
    expect(await decision).toEqual({ behavior: 'deny', message: 'denied from Agent World' });
    expect(onPermissionResolved).toHaveBeenCalled();
  }, 2000);
});

describe('SdkAdapter.send', () => {
  it('pushes a follow-up user message into the live stream', async () => {
    const f = makeFakeQuery();
    const a = new SdkAdapter(baseOpts(f.queryFn) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    const it = f.calls[0].prompt[Symbol.asyncIterator]();
    await it.next();
    await a.send('sess-1', 'second message');
    const second: any = await it.next();
    expect(JSON.stringify(second.value)).toContain('second message');
    expect(a.canMessage('sess-1')).toBe(true);
  });

  it('rejects for an unknown agent', async () => {
    const f = makeFakeQuery();
    const a = new SdkAdapter(baseOpts(f.queryFn) as any);
    await expect(a.send('nope', 'x')).rejects.toThrow();
    expect(a.canMessage('nope')).toBe(false);
  });
});

describe('SdkAdapter permissions', () => {
  it('surfaces a request, resolves allow with the original input, and reports resolution', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const onPermissionResolved = vi.fn();
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission, onPermissionResolved }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    const canUseTool = f.calls[0].options.canUseTool;
    const decision = canUseTool('Bash', { command: 'ls' });
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalled());
    const { requestId, agentId, tool } = onPermission.mock.calls[0][0];
    expect(agentId).toBe('sess-1');
    expect(tool).toBe('Bash');
    a.respondToPermission('sess-1', requestId, 'allow');
    expect(await decision).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect(onPermissionResolved).toHaveBeenCalledWith('sess-1', requestId);
  });

  it('denies on the deny decision', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    const decision = f.calls[0].options.canUseTool('Bash', { command: 'rm -rf /' });
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalled());
    a.respondToPermission('sess-1', onPermission.mock.calls[0][0].requestId, 'deny');
    expect((await decision).behavior).toBe('deny');
  });

  it('denies automatically after the timeout and reports resolution', async () => {
    vi.useFakeTimers();
    try {
      const f = makeFakeQuery();
      const onPermission = vi.fn();
      const onPermissionResolved = vi.fn();
      const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission, onPermissionResolved, permissionTimeoutMs: 500 }) as any);
      const p = a.launch(req);
      f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
      await vi.advanceTimersByTimeAsync(0);
      await p;
      const decision = f.calls[0].options.canUseTool('Bash', { command: 'ls' });
      await vi.advanceTimersByTimeAsync(0);
      expect(onPermission).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600);
      expect((await decision).behavior).toBe('deny');
      expect(onPermissionResolved).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds onPermission back until the session id is known, then emits it with the real agent id', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission }) as any);
    const p = a.launch(req);
    const canUseTool = f.calls[0].options.canUseTool;

    // Fire the request before the session id has arrived.
    const decision = canUseTool('Bash', { command: 'ls' });
    expect(onPermission).not.toHaveBeenCalled();

    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;

    expect(onPermission).toHaveBeenCalledTimes(1);
    const { agentId, requestId } = onPermission.mock.calls[0][0];
    expect(agentId).toBe('sess-1');
    expect(agentId).not.toBe('');

    a.respondToPermission('sess-1', requestId, 'allow');
    expect(await decision).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
  });

  it('ignores a response for an unknown request id', async () => {
    const f = makeFakeQuery();
    const a = new SdkAdapter(baseOpts(f.queryFn) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    expect(() => a.respondToPermission('sess-1', 'bogus', 'allow')).not.toThrow();
  });
});

describe('SdkAdapter permission isolation across agents', () => {
  it('failing one still-anonymous agent does not deny another still-anonymous agent\'s pending permission', async () => {
    // Two independent fakes, dispatched by cwd, so each launch can be driven separately while
    // both agents are in the window before either has reported a session id (both have the same
    // empty '' agentId at that point).
    const fA = makeFakeQuery();
    const fB = makeFakeQuery();
    const queryFn = (args: any) => (args.options.cwd === '/w/a' ? fA.queryFn(args) : fB.queryFn(args));
    const onPermission = vi.fn();
    const onPermissionResolved = vi.fn();
    const a = new SdkAdapter(baseOpts(queryFn, { onPermission, onPermissionResolved }) as any);

    const reqA = { ...req, cwd: '/w/a' };
    const reqB = { ...req, cwd: '/w/b' };

    const pA = a.launch(reqA);
    const canUseToolA = fA.calls[0].options.canUseTool;
    const pB = a.launch(reqB);
    const canUseToolB = fB.calls[0].options.canUseTool;

    // Both agents raise a permission request before either has a session id.
    const decisionA = canUseToolA('Bash', { command: 'ls' });
    const decisionB = canUseToolB('Bash', { command: 'ls' });
    let bSettled = false;
    decisionB.then(() => { bSettled = true; });

    // End A's stream without ever giving it a session id.
    fA.end();
    await expect(pA).rejects.toThrow('agent stream ended before reporting a session id');
    expect(await decisionA).toEqual({ behavior: 'deny', message: 'denied from Agent World' });

    // Let any stray microtasks/timers from A's cleanup settle, then confirm B was untouched:
    // still pending, not resolved, and only A's resolution has been reported.
    await new Promise((r) => setTimeout(r, 0));
    expect(bSettled).toBe(false);
    expect(onPermissionResolved).toHaveBeenCalledTimes(1);

    // B can still proceed normally: its session id arrives, its held-back onPermission event
    // fires with the real id, and respondToPermission still answers it.
    fB.push({ type: 'system', subtype: 'init', session_id: 'sess-b' });
    await pB;
    const bCall = onPermission.mock.calls.find(([evt]) => evt.agentId === 'sess-b');
    if (!bCall) throw new Error('expected onPermission to have fired for sess-b');
    const bRequestId = bCall[0].requestId;
    a.respondToPermission('sess-b', bRequestId, 'allow');
    expect(await decisionB).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect(onPermissionResolved).toHaveBeenCalledWith('sess-b', bRequestId);
  });
});

describe('SdkAdapter.stop', () => {
  it('ends the stream and stops reporting the agent as messageable', async () => {
    const f = makeFakeQuery();
    const a = new SdkAdapter(baseOpts(f.queryFn) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    expect(a.ownedIds()).toEqual(['sess-1']);
    await a.stop('sess-1');
    expect(a.canMessage('sess-1')).toBe(false);
  });
});

// The SDK hands canUseTool a third argument carrying the prompt it rendered and why the request
// fired. Its own docs say to prefer that over reconstructing a summary from the tool name and
// input, and for a blocked path the reason is the whole content of the decision.
describe('SdkAdapter permission context', () => {
  it('carries the sdk\'s own title, description, blockedPath and decisionReason through to onPermission', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    f.calls[0].options.canUseTool('Bash', { command: 'cat /etc/hosts' }, {
      signal: new AbortController().signal,
      title: 'Claude wants to run cat /etc/hosts',
      description: 'Reads a file outside the working directory',
      displayName: 'Run command',
      blockedPath: '/etc/hosts',
      decisionReason: 'path outside the allowed directories',
      toolUseID: 'tu-1',
      requestId: 'rq-1',
    });
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalled());
    expect(onPermission.mock.calls[0][0].context).toEqual({
      title: 'Claude wants to run cat /etc/hosts',
      description: 'Reads a file outside the working directory',
      displayName: 'Run command',
      blockedPath: '/etc/hosts',
      decisionReason: 'path outside the allowed directories',
    });
  });

  it('omits the context entirely when the sdk passes none, and ignores non-string fields', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    f.calls[0].options.canUseTool('Bash', { command: 'ls' });
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalled());
    expect(onPermission.mock.calls[0][0].context).toBeUndefined();

    f.calls[0].options.canUseTool('Bash', { command: 'ls' }, { title: 42, blockedPath: null });
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalledTimes(2));
    expect(onPermission.mock.calls[1][0].context).toBeUndefined();
  });

  it('carries the context through a request that arrived before the session id was known', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission }) as any);
    const p = a.launch(req);
    f.calls[0].options.canUseTool('Bash', { command: 'ls' }, { title: 'Claude wants to run ls' });
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    expect(onPermission.mock.calls[0][0].context).toEqual({ title: 'Claude wants to run ls' });
  });
});

describe('SdkAdapter permission bookkeeping', () => {
  // The resolution used to be broadcast with whatever agent id the client sent, so a client that
  // answered with the wrong id had that wrong id echoed to everyone.
  it('ignores a decision whose agent id does not match the pending request, and reports the entry\'s own id', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const onPermissionResolved = vi.fn();
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission, onPermissionResolved }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    const decision = f.calls[0].options.canUseTool('Bash', { command: 'ls' });
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalled());
    const { requestId } = onPermission.mock.calls[0][0];

    a.respondToPermission('some-other-agent', requestId, 'allow');
    expect(onPermissionResolved).not.toHaveBeenCalled();

    a.respondToPermission('sess-1', requestId, 'allow');
    expect(await decision).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect(onPermissionResolved).toHaveBeenCalledWith('sess-1', requestId);
  });

  // The SDK aborts a permission request whose tool call it has given up on. Ignoring the signal
  // left a live, clickable prompt on screen for the rest of the ten minute timeout.
  it('denies and reports a pending request as soon as the sdk aborts it', async () => {
    const f = makeFakeQuery();
    const onPermission = vi.fn();
    const onPermissionResolved = vi.fn();
    // A long timeout, so nothing here can pass by way of the automatic timeout denial instead of
    // the abort.
    const a = new SdkAdapter(baseOpts(f.queryFn, { onPermission, onPermissionResolved, permissionTimeoutMs: 60000 }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    const ac = new AbortController();
    const decision = f.calls[0].options.canUseTool('Bash', { command: 'ls' }, { signal: ac.signal });
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalled());
    const { requestId } = onPermission.mock.calls[0][0];

    ac.abort();
    expect(await decision).toEqual({ behavior: 'deny', message: 'denied from Agent World' });
    expect(onPermissionResolved).toHaveBeenCalledWith('sess-1', requestId);
    // The request is gone, so a decision arriving late is a no-op rather than a second resolution.
    a.respondToPermission('sess-1', requestId, 'allow');
    expect(onPermissionResolved).toHaveBeenCalledTimes(1);
  });

  it('denies immediately when the signal is already aborted', async () => {
    const f = makeFakeQuery();
    const a = new SdkAdapter(baseOpts(f.queryFn, { permissionTimeoutMs: 60000 }) as any);
    const p = a.launch(req);
    f.push({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await p;
    const decision = f.calls[0].options.canUseTool('Bash', { command: 'ls' }, { signal: AbortSignal.abort() });
    expect(await decision).toEqual({ behavior: 'deny', message: 'denied from Agent World' });
  });
});
