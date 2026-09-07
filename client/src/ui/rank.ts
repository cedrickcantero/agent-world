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
 * you are most likely to act on. An agent named by any event is kept out of `others` entirely, so
 * no agent can appear twice.
 */
export function rankAgents(
  agents: readonly Agent[],
  events: readonly WorldEvent[],
  query: string,
): Roster {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const needyIds = new Set(events.map((e) => e.agentId));

  const needy: NeedyRow[] = [];
  for (const event of events) {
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
