import { randomUUID } from 'node:crypto';
import type { PermissionContext } from '@agent-world/shared';
import type { AgentController, LaunchRequest, PendingPermission } from './types.js';

/** The third argument the SDK passes to canUseTool. Only the fields this adapter reads are
 *  declared, so nothing here depends on the SDK's own types (see QueryFn's note). */
interface CanUseToolOptions {
  signal?: AbortSignal;
  title?: unknown;
  description?: unknown;
  displayName?: unknown;
  blockedPath?: unknown;
  decisionReason?: unknown;
}

/** Picks the string fields worth showing out of the SDK's permission context, and returns
 *  undefined when it offered none, so the client can fall back to its own summary. Only strings
 *  survive: anything else would land in the prompt as "[object Object]" or "undefined". */
function permissionContextFrom(opts: CanUseToolOptions | undefined): PermissionContext | undefined {
  if (!opts) return undefined;
  const out: PermissionContext = {};
  for (const key of ['title', 'description', 'displayName', 'blockedPath', 'decisionReason'] as const) {
    const v = opts[key];
    if (typeof v === 'string' && v) out[key] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export type QueryFn = (args: {
  prompt: AsyncIterable<unknown>;
  options: Record<string, unknown>;
}) => AsyncGenerator<any> & { close?: () => void };

export interface SdkAdapterOptions {
  claudeHome: string;
  permissionTimeoutMs: number;
  queryFn: QueryFn;
  onPermission: (req: PendingPermission) => void;
  onPermissionResolved: (agentId: string, requestId: string) => void;
  onSessionId: (agentId: string) => void;
  onError: (message: string) => void;
}

/** A pushable queue of SDK user messages, handed to queryFn as its `prompt` async iterable. */
interface PushQueue {
  iterable: AsyncIterable<unknown>;
  push: (text: string) => void;
  end: () => void;
}

function makePushQueue(): PushQueue {
  const queue: unknown[] = [];
  let done = false;
  let wake: (() => void) | null = null;

  const push = (text: string) => {
    queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' });
    wake?.();
    wake = null;
  };
  const end = () => {
    done = true;
    wake?.();
    wake = null;
  };

  const iterable: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      return (async function* () {
        for (;;) {
          while (queue.length) yield queue.shift();
          if (done) return;
          await new Promise<void>((r) => { wake = r; });
        }
      })();
    },
  };

  return { iterable, push, end };
}

interface Owned {
  sessionId: string;
  queue: PushQueue;
  gen: AsyncGenerator<any> & { close?: () => void };
  live: boolean;
  /** The launch's per-launch identity ref, kept so stop() can fail only this agent's own
   *  pending permissions by object identity (matching flushPendingFor/failPendingFor). */
  agentIdRef: { current: string };
}

interface PendingPerm {
  agentIdRef: { current: string };
  resolve: (v: { behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }) => void;
  timer: ReturnType<typeof setTimeout>;
  input: unknown;
  tool: string;
  context?: PermissionContext;
  /** True once onPermission has actually been emitted for this request (may lag its creation
   *  when the request arrives before the agent's session id is known). */
  emitted: boolean;
}

export class SdkAdapter implements AgentController {
  private readonly opts: SdkAdapterOptions;
  private readonly agents = new Map<string, Owned>();
  private readonly pending = new Map<string, PendingPerm>();

  constructor(opts: SdkAdapterOptions) {
    this.opts = opts;
  }

  async launch(req: LaunchRequest): Promise<{ sessionId: string }> {
    const queue = makePushQueue();
    // Session id is not known until the first message arrives, so pending permissions raised
    // before then are bookkept against this shared mutable ref and filled in once it resolves.
    const agentIdRef = { current: '' };

    const canUseTool = (toolName: string, input: unknown, opts?: CanUseToolOptions) =>
      this.handleCanUseTool(agentIdRef, toolName, input, opts);

    const options: Record<string, unknown> = {
      cwd: req.cwd,
      model: req.model,
      permissionMode: req.permissionMode,
      env: { ...process.env, CLAUDE_CONFIG_DIR: this.opts.claudeHome },
      // Empty on purpose. With settingSources omitted the SDK loads every source, including
      // .claude/settings.json and .claude/settings.local.json in whatever directory was typed
      // into the launch form: a single permissions.allow rule there means canUseTool is never
      // called for that tool and the approval prompt the GUI promises never appears. Empty makes
      // the permission mode chosen in the GUI the entire policy, which is what the GUI says.
      settingSources: [],
      canUseTool,
    };

    const gen = this.opts.queryFn({ prompt: queue.iterable, options });

    queue.push(req.prompt);

    return new Promise<{ sessionId: string }>((resolve, reject) => {
      let settled = false;

      // Shared by both exit paths so the stream ending without ever reporting a session id is
      // treated identically to the stream throwing: cleanup runs, onError fires, and launch()
      // rejects exactly once instead of hanging forever.
      // Reported exactly once. Before the launch settles, the rejection is the report: ws.ts turns
      // it into an error for the launching client, and also calling onError would broadcast a
      // second, identical toast. After it has settled there is no longer anyone to reject to, so a
      // stream that dies mid-session is reported through onError.
      const failLaunchIfUnsettled = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
          return;
        }
        this.opts.onError(err.message);
      };

      (async () => {
        try {
          for (;;) {
            const { value, done } = await gen.next();
            if (done) break;
            const msg = value as any;
            if (!settled && msg && typeof msg.session_id === 'string' && msg.session_id) {
              settled = true;
              const sessionId = msg.session_id as string;
              agentIdRef.current = sessionId;
              const owned: Owned = { sessionId, queue, gen, live: true, agentIdRef };
              this.agents.set(sessionId, owned);
              this.opts.onSessionId(sessionId);
              this.flushPendingFor(agentIdRef, sessionId);
              resolve({ sessionId });
            }
          }
          // Stream ended normally.
          const id = agentIdRef.current;
          const owned = id ? this.agents.get(id) : undefined;
          if (owned) owned.live = false;
          // Runs even before a session id has arrived, so a permission request racing the very
          // first message can never outlive the stream that would have answered it. Matched by
          // agentIdRef identity, not the (possibly still-empty and shared-with-other-launches)
          // id string, so this can only ever fail this launch's own requests.
          this.failPendingFor(agentIdRef, 'agent stream ended');
          if (!settled) {
            failLaunchIfUnsettled(new Error('agent stream ended before reporting a session id'));
          }
        } catch (err) {
          const id = agentIdRef.current;
          const owned = id ? this.agents.get(id) : undefined;
          if (owned) owned.live = false;
          this.failPendingFor(agentIdRef, 'agent stream failed');
          failLaunchIfUnsettled(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  async send(agentId: string, text: string): Promise<void> {
    const owned = this.agents.get(agentId);
    if (!owned || !owned.live) {
      throw new Error(`unknown or ended agent: ${agentId}`);
    }
    owned.queue.push(text);
  }

  canMessage(agentId: string): boolean {
    const owned = this.agents.get(agentId);
    return !!owned && owned.live;
  }

  ownedIds(): string[] {
    return [...this.agents.keys()];
  }

  respondToPermission(agentId: string, requestId: string, decision: 'allow' | 'deny'): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    // The pair has to agree: a request id belongs to exactly one agent, so a decision naming a
    // different agent is not an answer to this request and is ignored rather than applied. The
    // resolution is then broadcast with the entry's own id, never the client-supplied one.
    const realAgentId = p.agentIdRef.current;
    if (agentId !== realAgentId) return;
    clearTimeout(p.timer);
    this.pending.delete(requestId);
    if (decision === 'allow') {
      p.resolve({ behavior: 'allow', updatedInput: p.input });
    } else {
      p.resolve({ behavior: 'deny', message: 'denied from Agent World' });
    }
    this.opts.onPermissionResolved(realAgentId, requestId);
  }

  async stop(agentId: string): Promise<void> {
    const owned = this.agents.get(agentId);
    if (!owned) return;
    owned.live = false;
    this.failPendingFor(owned.agentIdRef, 'agent stopped');
    owned.gen.close?.();
    owned.queue.end();
    // Drop the entry so a long-running server doesn't accumulate dead agents forever.
    this.agents.delete(agentId);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.agents.keys()].map((id) => this.stop(id)));
  }

  private handleCanUseTool(
    agentIdRef: { current: string },
    toolName: string,
    input: unknown,
    sdkOpts?: CanUseToolOptions,
  ): Promise<{ behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }> {
    const requestId = randomUUID();
    const context = permissionContextFrom(sdkOpts);
    return new Promise((resolve) => {
      // The timeout always starts from when the request arrived, whether or not the session id
      // (and therefore the outward onPermission event) is known yet.
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ behavior: 'deny', message: 'denied from Agent World' });
        this.opts.onPermissionResolved(agentIdRef.current, requestId);
      }, this.opts.permissionTimeoutMs);

      const entry: PendingPerm = { agentIdRef, resolve, timer, input, tool: toolName, context, emitted: false };
      this.pending.set(requestId, entry);

      // The SDK aborts a request whose tool call it has given up on. Without this the prompt stays
      // live and clickable on screen for the rest of the ten minute timeout, for a call that can
      // no longer happen. failPending is the same path the timeout uses, so the promise is denied
      // and the GUI is told to take the prompt down.
      const signal = sdkOpts?.signal;
      if (signal) {
        if (signal.aborted) this.failPending(requestId);
        else signal.addEventListener('abort', () => this.failPending(requestId), { once: true });
      }

      // Never report an unknown agent id to the GUI: if the session id has not arrived yet, hold
      // the notification back. flushPendingFor emits it once the id is known, and the timeout
      // above still protects this request in the meantime.
      // failPending may already have run (an aborted signal), in which case the entry is gone and
      // there is nothing to announce.
      if (agentIdRef.current && this.pending.has(requestId)) {
        entry.emitted = true;
        this.opts.onPermission({
          agentId: agentIdRef.current,
          requestId,
          tool: toolName,
          input,
          context,
        });
      }
    });
  }

  /** Emits the deferred onPermission event for every request that arrived before this launch's
   *  session id was known, now that it is. */
  private flushPendingFor(agentIdRef: { current: string }, sessionId: string): void {
    for (const [requestId, p] of this.pending.entries()) {
      if (p.agentIdRef !== agentIdRef || p.emitted) continue;
      p.emitted = true;
      this.opts.onPermission({ agentId: sessionId, requestId, tool: p.tool, input: p.input, context: p.context });
    }
  }

  /** Denies every pending permission belonging to one agent, so a dead stream never leaves a
   *  promise hanging. Matched by the launch's agentIdRef object identity (the same identity
   *  flushPendingFor uses), never by the id string alone: two agents can both still have an
   *  empty, equal '' id while their session id is still unknown, and matching on the string
   *  would let one launch's failure deny another still-live launch's pending permissions. */
  private failPendingFor(agentIdRef: { current: string }, _reason: string): void {
    for (const [requestId, p] of [...this.pending.entries()]) {
      if (p.agentIdRef !== agentIdRef) continue;
      this.failPending(requestId);
    }
  }

  /** Denies one pending request and reports it resolved. The single path out for every request
   *  that is cancelled rather than answered: a dead stream and an SDK abort both land here (the
   *  timeout resolves inline, where its own timer handle is), so a request is never denied without
   *  the GUI being told to take its prompt down. A request
   *  that is already gone is a no-op, so a late abort cannot resolve anything twice. */
  private failPending(requestId: string): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(requestId);
    p.resolve({ behavior: 'deny', message: 'denied from Agent World' });
    this.opts.onPermissionResolved(p.agentIdRef.current, requestId);
  }
}
