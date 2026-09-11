import type { ActivityKind, Agent, ReplayChange, ReplayTimeline } from '@agent-world/shared';
import { RETURN_MS, SETTLE_MS } from './props.js';

/** A change that says the agent STARTED something, as opposed to a null one saying it stopped.
 *  A guard rather than a bare `kind !== null` test so the narrowing survives into the variable the
 *  loop below carries it in, which a plain comparison inside a loop does not give the checker. */
const started = (c: ReplayChange): c is ReplayChange & { kind: ActivityKind } => c.kind !== null;

/** What the agent is actually standing at: the target, the stamp destinationFor measures its settle
 *  window from, and the last moment the transcript still said it was running. */
interface Held { kind: ActivityKind; noteId?: string; since: number; lastAt: number }

const sameTarget = (a: Held, b: ReplayChange) => a.kind === b.kind && a.noteId === b.noteId;

/**
 * The world as it stood at one instant of a replayed day, built from the timeline the server sent
 * for the whole window.
 *
 * Returns `Agent[]` rather than the spec's `{ agents, activities }` pair. `Agent.activity` is
 * already where the live world carries this, so putting it there instead of a second map means
 * AgentLayer needs no second source and the whole motion system is reused rather than rewired,
 * which is the point of this part of the plan. A separate map would just be a second place for an
 * agent's activity to live, and the two could disagree.
 *
 * THIS IS A REPLAY OF AgentLayer.effectiveActivity, not an approximation of it. That function runs
 * once per frame over a live socket and keeps its answer in a per-sprite cache; this one runs over
 * a whole day that is already in hand and has no frames to remember, so the same three placement
 * rules are folded over the change list instead. Read the two side by side before changing either.
 * The rules are:
 *
 *   1. An activity holds the agent for RETURN_MS after the last SIGHTING of it, so a short gap
 *      between two tool calls does not send the agent home and back.
 *   2. The same target seen again inside that window is one visit reported in pieces, and keeps its
 *      ORIGINAL stamp, so its settle window is served once per visit rather than once per report.
 *   3. A DIFFERENT target arriving inside that window does not move the agent until it has settled.
 *      The seat is the one wrong place to wait: the agent is not in it, so serving the window from
 *      there is a walk home followed immediately by a walk back out.
 *
 * All three hang on knowing when an activity was last SEEN, which is `lastAt` on the wire and
 * `seenAt` in the live cache. An earlier version of this file had to guess it from the start of
 * whatever came next, which is a different moment, and the two paths measurably disagreed.
 *
 * Called once per rendered frame while replay is playing, so this stays a plain scan rather than
 * building an index: `changes` arrives sorted by `at` already, and plan 1 measured about 2,100
 * changes for a busy day, which a scan eats without the per-frame allocation an index would cost.
 * If that ever stops being true the fix belongs where the timeline is stored, not here.
 */
export function worldAt(timeline: ReplayTimeline, t: number): Agent[] {
  const present = timeline.agents.filter((a) => a.startedAt <= t && a.lastActivityAt >= t);

  return present.map((agent) => {
    let held: Held | undefined;
    // A newcomer that arrived while `held` was still lingering and has not taken over yet, plus the
    // moment it would. Rule 3 is the only rule whose outcome depends on a time LATER than the change
    // that triggered it, so it is the only one that needs remembering rather than deciding on the
    // spot: whether the agent walks over depends on what happens between the two.
    let pending: { change: ReplayChange & { kind: ActivityKind }; at: number } | undefined;

    const take = (c: ReplayChange & { kind: ActivityKind }): Held =>
      ({ kind: c.kind, since: c.at, lastAt: c.lastAt, ...(c.noteId !== undefined ? { noteId: c.noteId } : {}) });

    /** Let a waiting newcomer take over if its moment has arrived by `upTo`. */
    const settle = (upTo: number): void => {
      if (pending && upTo >= pending.at) { held = take(pending.change); pending = undefined; }
    };

    for (const change of timeline.changes) {
      if (change.agentId !== agent.id || change.at > t) continue;
      // Anything waiting that took over BEFORE this change did so, and this change is then judged
      // against the world it left behind.
      settle(change.at);

      // A null change says the wire went quiet. It is deliberately NOT what ends the linger, which
      // rule 1 measures from the last sighting of the ACTIVITY itself: reading the linger off the
      // null was the guess this file had to make before lastAt was on the wire. What it does mean is
      // that a newcomer still waiting at the old prop never gets to take over, because there is now
      // nothing on the wire for the agent to walk to. The live world spells that as a.activity being
      // undefined, which sends it down the branch that simply holds the old prop until it expires.
      if (!started(change)) { pending = undefined; continue; }

      const lingering = held !== undefined && change.at - held.lastAt < RETURN_MS;

      if (held !== undefined && lingering && sameTarget(held, change)) {
        // Rule 2. Keeps `since`, moves the evidence line forward.
        held = { ...held, lastAt: change.lastAt };
        pending = undefined;
        continue;
      }

      if (held !== undefined && lingering) {
        // Rule 3. The newcomer waits at the prop the agent is already standing at, and takes over at
        // whichever of these comes first: the moment it has settled and is worth the walk, or the
        // moment the old activity's own linger runs out and there is nothing left to wait at. The
        // second is easy to miss and the live world does it simply by re-deciding every frame, where
        // an expired linger stops holding anything back.
        pending = { change, at: Math.min(change.at + SETTLE_MS, held.lastAt + RETURN_MS) };
        continue;
      }

      // A genuinely new visit: nothing holding it back, so it earns its walk from its own stamp.
      held = take(change);
      pending = undefined;
    }
    settle(t);

    // Rule 1's expiry. Negative while the activity is still being reported, which is why this reads
    // as "long enough since the last sighting" rather than "after it stopped".
    if (!held || t - held.lastAt >= RETURN_MS) return { ...agent, activity: undefined };

    // `since` is in REPLAY time, which is what AgentLayer.update is handed as its `now` while
    // replay is open (WorldScene.replayNow). A wall clock stamp here would make every ghost look
    // like its activity started years ago, and nothing would ever settle or linger.
    return {
      ...agent,
      activity: { kind: held.kind, ...(held.noteId !== undefined ? { noteId: held.noteId } : {}), since: held.since },
    };
  });
}
