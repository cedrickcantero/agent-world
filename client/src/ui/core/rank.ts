import type { Agent, WorldEvent } from '@agent-world/shared';

/**
 * One row of the roster's "needs you" section. `agent` is absent when the event names an agent
 * that is no longer in the world: the server replays recent events on reconnect, and one of them
 * can outlive the session it describes. Task 4 renders those dimmed rather than dropping them,
 * because the event still counts toward the attention pill and something has to be able to clear it.
 */
export interface NeedyRow {
  event: WorldEvent;
  agent?: Agent;
}

export interface Roster {
  needy: NeedyRow[];
  others: Agent[];
}

/** Substring, case insensitive, over the fields a person would actually type. */
function matches(query: string, ...fields: (string | undefined)[]): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return fields.some((f) => f !== undefined && f.toLowerCase().includes(q));
}

/**
 * Splits the world into the two sections the roster shows, and applies the filter to both.
 *
 * Pure on purpose, like blocked.ts and cameraPan.ts: the ordering and matching rules are the whole
 * of this feature's behaviour, and they are worth testing without a DOM or a store in the way.
 *
 * `events` arrives in the order EventStore holds it, newest first, and that order is preserved
 * rather than re-sorted here: the queue reads top down and the thing that just happened is the one
 * you are most likely to act on. An agent named by any UNREAD event is kept out of `others`
 * entirely, so no agent can appear twice.
 *
 * `isRead` is the whole reason this function is not simply "every held event". The pill, the
 * character marker and the minimap dot have always keyed off unread state (EventStore.unreadFor),
 * and a roster that pinned read events too drifted away from all three: an agent you had already
 * dealt with stayed at the top saying it was waiting for you, AND was held out of `others`, so it
 * never showed its real project and status again. Over the fifty events EventStore holds, the top
 * section became a permanent log above the live agents. The promise is "an agent you have dealt
 * with does not disappear, it stops being PINNED", and demoting it into `others` is what keeps it.
 * Do not simplify this back to reading `events` directly.
 */
export function rankAgents(
  agents: readonly Agent[],
  events: readonly WorldEvent[],
  query: string,
  isRead: (eventId: string) => boolean,
): Roster {
  const byId = new Map(agents.map((a) => [a.id, a]));
  // Deliberately required rather than defaulted to "nothing is read": a caller that forgot to pass
  // it would silently get the stale-log behaviour above back, and the type checker catching that at
  // every call site is worth more than the convenience.
  const unread = events.filter((e) => !isRead(e.id));
  const needyIds = new Set(unread.map((e) => e.agentId));

  const needy: NeedyRow[] = [];
  for (const event of unread) {
    const agent = byId.get(event.agentId);
    // A live row is matched on its agent, which knows the cwd; a dead one can only be matched on
    // what the event itself carries.
    const hit = agent
      ? matches(query, agent.name, agent.project, agent.cwd)
      : matches(query, event.agentName, event.project);
    if (hit) needy.push(agent ? { event, agent } : { event });
  }

  const others = agents.filter((a) => !needyIds.has(a.id) && matches(query, a.name, a.project, a.cwd));
  return { needy, others };
}
