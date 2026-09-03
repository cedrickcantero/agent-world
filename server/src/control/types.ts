export interface LaunchRequest {
  cwd: string;
  prompt: string;
  model: string;
  permissionMode: 'default' | 'acceptEdits' | 'plan';
}

import type { PermissionContext } from '@agent-world/shared';

export interface PendingPermission {
  agentId: string;
  requestId: string;
  tool: string;
  input: unknown;
  /** What the SDK itself said about this request, when it said anything. */
  context?: PermissionContext;
}

export interface AgentController {
  launch(req: LaunchRequest): Promise<{ sessionId: string }>;
  send(agentId: string, text: string): Promise<void>;
  respondToPermission(agentId: string, requestId: string, decision: 'allow' | 'deny'): void;
  canMessage(agentId: string): boolean;
  ownedIds(): string[];
  stop(agentId: string): Promise<void>;
  stopAll(): Promise<void>;
}


/**
 * A send that could not be made, carrying a reason fit to show a person: no errno, no socket path,
 * no agent id. The full `message` still names the agent, because that is what a server log wants,
 * while `reason` is what the client turns into a sentence naming the agent itself.
 *
 * Declared here rather than beside the adapter that throws it, so the websocket layer can tell a
 * reasoned failure from any other thrown error without importing a concrete controller.
 */
export class SendFailure extends Error {
  constructor(agentId: string, readonly reason: string, options?: ErrorOptions) {
    // The underlying error is kept as `cause` rather than folded into the text: the errno is worth
    // having in a server log and has no business in a sentence shown to a person.
    super(`cannot message agent ${agentId}: ${reason}`, options);
    this.name = 'SendFailure';
  }
}
