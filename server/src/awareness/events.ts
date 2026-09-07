import type { AgentStatus, Task, WorldEvent, WorldEventKind } from '@agent-world/shared';

/**
 * The slice of an Agent that deriving events actually needs. Narrower than Agent on purpose: this
 * module is pure and has no business seeing positions, transcripts or sockets, and a narrow input
 * is what lets a test describe a case in one line.
 */
export interface AgentSnapshot {
  id: string;
  name: string;
  project: string;
  owned: boolean;
  kind: 'session' | 'subagent';
  status: AgentStatus;
  tasks: readonly Pick<Task, 'status'>[];
}

const unfinished = (tasks: readonly Pick<Task, 'status'>[]): boolean =>
  tasks.some((t) => t.status === 'pending' || t.status === 'in_progress');

function build(next: AgentSnapshot, kind: WorldEventKind, at: number): WorldEvent {
  return {
    id: `${next.id}:${kind}:${at}`,
    kind, at,
    agentId: next.id, agentName: next.name, project: next.project, owned: next.owned,
  };
}

/**
 * The events implied by one agent moving from `prev` to `next`. Pure: no clock of its own (the
 * caller passes `at`), no IO, no knowledge of who gets notified.
 *
 * A `prev` of undefined means this agent has just been discovered, and produces nothing. A newly
 * found session is frequently mid-turn or already quiet, and announcing its current state as if it
 * had just happened would fire a burst of events every time the server restarts.
 *
 * permission:requested is deliberately not derived here. It is not a status transition: the SDK
 * hands it to us directly through the controller's onPermission callback (see server/src/index.ts),
 * and it is built there with the real requestId as its event id.
 */
export function deriveEvents(prev: AgentSnapshot | undefined, next: AgentSnapshot, at: number): WorldEvent[] {
  if (!prev || prev.status === next.status) return [];
  const events: WorldEvent[] = [];
  if (next.status === 'waiting') events.push(build(next, 'turn:ended', at));
  if (next.status === 'offline') events.push(build(next, 'session:ended', at));
  if (next.kind === 'subagent' && next.status === 'finished') events.push(build(next, 'session:ended', at));
  if (next.status === 'idle' && unfinished(next.tasks)) events.push(build(next, 'agent:stalled', at));
  return events;
}
