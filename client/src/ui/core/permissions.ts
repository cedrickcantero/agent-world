// Client-only state: a launched agent's outstanding tool-approval requests. This never lives in
// WorldState (the server never persists it either) - it exists only for as long as a request is
// unanswered, and the panel that renders it owns the only instance.
import type { PermissionContext } from '@agent-world/shared';

export interface PendingPrompt {
  agentId: string;
  requestId: string;
  tool: string;
  input: unknown;
  /** What the SDK said about this request, when it said anything. Preferred over the
   *  reconstructed summary on the approval surface. */
  context?: PermissionContext;
  // True once the user has clicked Allow or Deny for this request and the decision has been sent.
  // Deliberately not tracked in the DOM (a disabled attribute set directly on a button node): the
  // panel rewrites its innerHTML on the next unrelated re-render for the same agent (an agent:tail
  // line, a second agent:permission) - realistic exactly while a prompt is showing, because the
  // agent is actively working - which would silently rebuild a fresh, live, non-disabled button.
  // Decided state has to live here, in the data the render reads from, to survive that rewrite.
  decided?: boolean;
}

export class PermissionStore {
  private prompts: PendingPrompt[] = [];

  // A replayed or duplicate agent:permission message (same agentId + requestId) must not render
  // the same prompt twice, so a repeat add is a no-op rather than a second entry.
  add(p: PendingPrompt): void {
    if (this.prompts.some((x) => x.agentId === p.agentId && x.requestId === p.requestId)) return;
    this.prompts.push(p);
  }

  // Marks a prompt as decided (Allow or Deny clicked, decision sent) so a later re-render for the
  // same agent renders it disabled instead of live, and so a second click on it can be rejected by
  // consulting this store rather than a DOM node's disabled property, which does not survive a
  // rewrite. A no-op if the request is not currently pending (already resolved or removed).
  markDecided(agentId: string, requestId: string): void {
    const p = this.prompts.find((x) => x.agentId === agentId && x.requestId === requestId);
    if (p) p.decided = true;
  }

  isDecided(agentId: string, requestId: string): boolean {
    return this.prompts.some((x) => x.agentId === agentId && x.requestId === requestId && x.decided === true);
  }

  // A resolve for a request that already timed out, was answered twice, or was never seen (a
  // stale message racing a reconnect) is a no-op rather than an error: the request is gone either
  // way.
  resolve(agentId: string, requestId: string): void {
    this.prompts = this.prompts.filter((p) => !(p.agentId === agentId && p.requestId === requestId));
  }

  /** How many requests are outstanding across every agent, for the top bar's counter. */
  count(): number {
    return this.prompts.length;
  }

  /** The longest-waiting request. Prompts are appended in arrival order and removed by identity,
   *  so the head of the list is the oldest, which is the one closest to timing out and therefore
   *  the one the top bar's counter jumps to. */
  oldest(): PendingPrompt | undefined {
    return this.prompts[0];
  }

  forAgent(agentId: string): PendingPrompt[] {
    return this.prompts.filter((p) => p.agentId === agentId);
  }

  clearAgent(agentId: string): void {
    this.prompts = this.prompts.filter((p) => p.agentId !== agentId);
  }

  // Every prompt only makes sense for the live connection that raised it: the server denies an
  // unanswered request after its own timeout, and a client that was disconnected never sees the
  // agent:permission:resolved broadcast for that. Called on a lost connection and on a fresh
  // snapshot so a prompt never outlives the connection that offered it.
  clearAll(): void {
    this.prompts = [];
  }
}

// Matches the server's tool-summary cap (server/src/claude/entry.ts SUMMARY_MAX) so a permission
// prompt reads the same length as the same tool call would in the transcript tail.
const SUMMARY_MAX = 120;

// Mirrors summarizeToolUse's per-tool field picks server-side, without importing server code into
// the client bundle: same known tools, same JSON fallback for anything else. No length cap here -
// callers decide whether they want the capped, marked-as-cut version (summarizePermission) or the
// complete line (summarizePermissionFull, for a title/tooltip).
function extractSummary(tool: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  let s: string;
  if (tool === 'Bash' && typeof i.command === 'string') s = i.command;
  else if ((tool === 'Read' || tool === 'Edit' || tool === 'Write') && typeof i.file_path === 'string') s = i.file_path;
  else if (tool === 'Grep' && typeof i.pattern === 'string') s = i.pattern;
  else if (tool === 'Glob' && typeof i.pattern === 'string') s = i.pattern;
  else if (tool === 'Agent' && typeof i.description === 'string') s = i.description;
  else {
    try {
      s = JSON.stringify(i);
    } catch {
      s = String(i);
    }
  }
  return s.replace(/\s+/g, ' ');
}

// The user approves exactly what they can read: a command like `ls && curl ... | sh` must not
// render identically to its benign visible prefix once cut. Cutting one character short of the
// cap and appending an ellipsis (same convention as AgentSprite.ts's truncate) keeps the result at
// or under SUMMARY_MAX while always visibly marking a cut summary as incomplete.
export function summarizePermission(tool: string, input: unknown): string {
  const s = extractSummary(tool, input);
  return s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX - 1)}…` : s;
}

// The complete, uncapped line for the same tool/input - meant for a title attribute so hovering a
// truncated summary reveals what was cut off, never rendered as the visible summary itself.
export function summarizePermissionFull(tool: string, input: unknown): string {
  return extractSummary(tool, input);
}
