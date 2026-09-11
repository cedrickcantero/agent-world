import type { ActivityKind, Agent, ReplayChange, ReplayTimeline } from '@agent-world/shared';
import { RETURN_MS, SETTLE_MS } from './props.js';

/** A change that says the agent STARTED something, as opposed to a null one saying it stopped.
 *  A guard rather than a bare `kind !== null` test so the narrowing survives into the variable the
 *  loop below carries it in, which a plain comparison inside a loop does not give the checker. */
const started = (c: ReplayChange): c is ReplayChange & { kind: ActivityKind } => c.kind !== null;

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
 * Called once per rendered frame while replay is playing, so this has to stay a plain scan rather
 * than building an index: `changes` arrives sorted by `at` already, and plan 1 measured about 2,100
 * changes for a busy day, which a scan eats without the per-frame allocation an index would cost.
 * If that ever stops being true the fix belongs where the timeline is stored, not here.
 */
export function worldAt(timeline: ReplayTimeline, t: number): Agent[] {
  const present = timeline.agents.filter((a) => a.startedAt <= t && a.lastActivityAt >= t);

  return present.map((agent) => {
    // The state in force for THIS agent at t. Changes are sorted by `at` across every agent, not
    // per agent, so this has to filter by id before it can take "last".
    //
    // Two things are tracked, not one, and the second is what makes a scrubbed instant render the
    // same as a played-through one. AgentLayer holds a sprite at its prop for RETURN_MS after an
    // activity stops, so a short gap between two tool calls does not send the agent home and back.
    // Live, it does that from a per-sprite cache of what it saw on earlier frames. Replay has no
    // earlier frames when you drag the scrubber straight to an instant, so a cold jump into a
    // lingering gap would show the agent at its seat while playing through the same instant showed
    // it at the prop. Deriving the linger here instead makes the answer a pure function of the
    // timeline and the cursor, which is what the rest of this file already promises.
    let inForce: (ReplayChange & { kind: ActivityKind }) | undefined;
    let stoppedAt: number | undefined;
    // The activity a NEWCOMER displaced while its linger still held, and when it stopped. Kept for
    // the third rule at the bottom, which is the last of AgentLayer's three placement rules this
    // file has to reproduce.
    let held: (ReplayChange & { kind: ActivityKind }) | undefined;
    let heldStoppedAt: number | undefined;
    for (const change of timeline.changes) {
      if (change.agentId !== agent.id || change.at > t) continue;
      if (started(change)) {
        // A resumption of the SAME target inside the linger keeps the ORIGINAL stamp, because
        // `since` is only ever read as "how long has this held" and the agent never left. Without
        // this the settle window restarts on every resumption, and an agent standing at the
        // terminal between two Bash calls is sent home for two seconds and walked straight back.
        // This mirrors AgentLayer's own resumption rule for the live world, deliberately, so that
        // the same session animates the same way in both. Plan 1 measured that roughly half of all
        // recorded changes are exactly this shape, an assistant thinking between tool calls, so it
        // is the common case rather than a corner. See the note at the bottom of this function for
        // the two shapes where the two paths provably cannot agree.
        const resumed = inForce !== undefined
          && stoppedAt !== undefined
          && change.at - stoppedAt < RETURN_MS
          && inForce.kind === change.kind
          && inForce.noteId === change.noteId
          ? inForce
          : undefined;
        // A DIFFERENT target arriving while the old one's linger still holds is the third case.
        // Remember what it displaced, so the bottom of this function can keep the agent standing
        // where it already is until the newcomer has settled. Only the most recent displacement
        // matters, so this is overwritten (or cleared) on every change.
        const displaced = !resumed && inForce !== undefined && stoppedAt !== undefined && change.at - stoppedAt < RETURN_MS;
        held = displaced ? inForce : undefined;
        heldStoppedAt = displaced ? stoppedAt : undefined;
        inForce = resumed ? { ...change, at: resumed.at } : change;
        stoppedAt = undefined;
        continue;
      }
      // The FIRST null of a run, not the last. The linger measures from the moment the activity
      // stopped, and a second null saying it is still stopped must not extend it.
      if (stoppedAt === undefined) stoppedAt = change.at;
    }

    // Stopped long enough ago that even the linger has expired: back at the seat, which the live
    // world spells as no activity at all.
    let last = stoppedAt !== undefined && t - stoppedAt >= RETURN_MS ? undefined : inForce;

    // The third placement rule, mirroring AgentLayer.effectiveActivity's third branch. A newcomer
    // that has not settled yet has to wait its settle window out SOMEWHERE, and the seat is the one
    // wrong place: the agent is not in it, so serving the window from there is a walk home followed
    // immediately by a walk back out, the exact flicker the settle rule exists to stop. Wait it out
    // at the prop the agent is already standing at, and let the newcomer take over the moment it
    // has held long enough to be worth the walk.
    //
    // The displaced entry keeps its OWN expiry, measured from when it stopped rather than from now,
    // so a newcomer that never settles cannot pin the agent to the old prop indefinitely. This is
    // the rule replay was missing: measured on a real day it changed where a ghost stood at about
    // one instant in a thousand, roughly twenty times per agent per day, each one a visible walk
    // home and straight back.
    //
    // WHAT THIS STILL DOES NOT MIRROR, because it cannot on today's wire format. `held` is only set
    // when a null change separates the two activities, so two shapes fall outside it, both measured
    // on the real corpus at about 47 divergent moments per 2,500 changes:
    //
    //   1. A direct kind to kind change with no null between (the fold emits one whenever a tool_use
    //      follows a tool_result with nothing in between). Live holds the old prop; here there is no
    //      stop to measure from, so the newcomer is returned unsettled and the agent walks home.
    //   2. A newcomer that stops before it settles. Live never leaves the old prop at all, because
    //      the third branch deliberately does not touch its cache; here the newcomer is already in
    //      force and lingers at a prop the agent never settled at.
    //
    // The root cause is structural rather than an oversight: the live rules measure from when an
    // activity left the WIRE, and the server's own `lastAt` is deliberately not sent (see the
    // server's replay/changes.ts). Closing these would mean putting it on the wire. Recorded here
    // rather than papered over, because a comment claiming parity this code does not have is worse
    // than the gap itself.
    if (last !== undefined && stoppedAt === undefined && held !== undefined && heldStoppedAt !== undefined
      && t - last.at < SETTLE_MS && t - heldStoppedAt < RETURN_MS) {
      last = held;
    }

    // `since` is the change's own time, in replay time: AgentLayer decides
    // whether to walk by comparing it against whatever `now` it is given, and Task 3 feeds it the
    // replay cursor rather than Date.now(), so a wall-clock `since` here would make every ghost look
    // like its activity started years ago and never move.
    if (!last) return { ...agent, activity: undefined };

    return {
      ...agent,
      activity: { kind: last.kind, ...(last.noteId !== undefined ? { noteId: last.noteId } : {}), since: last.at },
    };
  });
}
