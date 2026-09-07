import type { WorldEvent } from '@agent-world/shared';
import type { Decision, Presence } from './policy.js';

/** Everything dispatch needs, named by role rather than by the object it comes from, so the seam
 *  can be driven by a test without a socket and without the macOS sink. */
export interface DispatchDeps {
  /** Normally an InterruptPolicy. Only decide() is ever called. */
  policy: { decide(event: WorldEvent, presence: Presence, watched: boolean): Decision };
  presence: () => Presence;
  isWatched: (agentId: string) => boolean;
  deliver: (event: WorldEvent, opts: { interrupt?: string; sound?: boolean }) => void;
  /** The osascript sink. Takes the line, never the event: the desktop knows nothing about agents. */
  notifyDesktop: (text: string) => void;
}

/**
 * The join between "an event happened" and "somebody is told about it": ask the policy, then route
 * what it decided to the channels that can carry it.
 *
 * A named function in its own module rather than a closure inside main(), because this is the seam
 * that broke twice on this branch and nothing could reach it to test it. Every interesting mistake
 * lives here rather than in the policy: forgetting to pass `sound` through, handing the interrupt
 * line to deliver() when the policy chose osascript, or broadcasting a duplicate the policy had
 * already refused. None of those are visible from a policy unit test.
 */
export function makeDispatch(deps: DispatchDeps): (events: WorldEvent[]) => void {
  return (events: WorldEvent[]) => {
    for (const event of events) {
      const decision = deps.policy.decide(event, deps.presence(), deps.isWatched(event.agentId));
      // inApp false means a duplicate, which must not reach the queue a second time.
      if (!decision.inApp) continue;
      // The interrupt line is passed only for the client channel. On the osascript channel the
      // server raises the notification itself, and handing the same line to a browser tab as well
      // would notify twice about one event.
      deps.deliver(event, {
        interrupt: decision.interrupt === 'client' ? decision.text : undefined,
        sound: decision.sound,
      });
      if (decision.interrupt === 'osascript') deps.notifyDesktop(decision.text);
    }
  };
}
