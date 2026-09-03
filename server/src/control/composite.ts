import type { AgentController, LaunchRequest } from './types.js';

/** What the socket side needs to offer. Matches what SocketAdapter actually implements: it can
 *  send into a session it did not launch, and report whether it currently could, and nothing
 *  else, since launching, stopping, and permission handling over a socket are not possible. */
export interface ExternalController {
  send(agentId: string, text: string): Promise<void>;
  canMessage(agentId: string): boolean;
}

/**
 * Combines the controller this server launched agents through (`owned`, the SDK adapter) with
 * one that only reaches agents over their inbox socket (`external`, the socket adapter), behind
 * the single `AgentController` surface the rest of the server talks to.
 *
 * The dependency runs one way: this class depends on both controllers through their narrow
 * interfaces, and neither controller knows this class or the other one exists.
 *
 * `send` and `canMessage` are the only methods that ever consult `external`. Every other method
 * (`launch`, `respondToPermission`, `ownedIds`, `stop`, `stopAll`) goes to `owned` unchanged:
 * launching a session over a socket is not possible, an external session was never launched by
 * this process so there is nothing here to stop or to await a permission decision for, and
 * `ownedIds` by definition only ever lists what `owned` owns.
 */
export class CompositeController implements AgentController {
  constructor(
    private readonly owned: AgentController,
    private readonly external: ExternalController,
  ) {}

  launch(req: LaunchRequest): Promise<{ sessionId: string }> {
    return this.owned.launch(req);
  }

  /**
   * Routed on the same predicate the client's message box is gated on, so a box that is shown can
   * never be a box whose every send is routed somewhere that cannot take it. Routing on ownership
   * instead let the two disagree: an agent whose SDK stream has ended but which has not been
   * stopped is still in `ownedIds` while its `canMessage` is already false, so `canMessage` could
   * answer true off the socket side while `send` went to the dead owned one.
   *
   * When neither side can take it, an owned id still goes to the owned controller: its rejection
   * names the real problem (an ended stream), where the socket side would only report that it
   * knows no socket path for an id that was never supposed to have one.
   */
  send(agentId: string, text: string): Promise<void> {
    if (this.owned.canMessage(agentId)) return this.owned.send(agentId, text);
    if (this.external.canMessage(agentId)) return this.external.send(agentId, text);
    if (this.owned.ownedIds().includes(agentId)) return this.owned.send(agentId, text);
    return this.external.send(agentId, text);
  }

  respondToPermission(agentId: string, requestId: string, decision: 'allow' | 'deny'): void {
    this.owned.respondToPermission(agentId, requestId, decision);
  }

  canMessage(agentId: string): boolean {
    return this.owned.canMessage(agentId) || this.external.canMessage(agentId);
  }

  ownedIds(): string[] {
    return this.owned.ownedIds();
  }

  stop(agentId: string): Promise<void> {
    return this.owned.stop(agentId);
  }

  stopAll(): Promise<void> {
    return this.owned.stopAll();
  }
}
