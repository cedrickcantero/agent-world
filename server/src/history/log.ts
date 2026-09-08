import type { WorldEvent } from '@agent-world/shared';

/**
 * The high water mark: how many lines the log may reach before it is rewritten from its folded
 * state. Paired with LOG_TARGET_LINES below, and the pair is the point.
 */
export const LOG_MAX_LINES = 10000;

/**
 * The low water mark: how many lines a rewrite is allowed to produce.
 *
 * READ THIS BEFORE COLLAPSING THE TWO CONSTANTS BACK INTO ONE. This design has been got wrong
 * twice, in the same way each time: a rewrite that fills the file right up to the threshold that
 * triggered it re-triggers on the very next append, so every subsequent append pays for a full
 * file rewrite instead of a one line append (measured: 20 rewrites over 20 appends). The first
 * attempt capped the events at the threshold, the second subtracted the read markers from that
 * same cap, and both landed exactly on the trigger again. The gap between the two marks is the
 * only thing that fixes it: five thousand lines of headroom means a rewrite happens at most once
 * per five thousand writes, whatever the mix of events and markers.
 */
export const LOG_TARGET_LINES = 5000;
/** How far back the log keeps events. Thirty days, because "what happened while I was away" is a
 *  question about days, not months, and the transcripts are the record for anything older. */
export const LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** A read marker. Written as its own line rather than mutating the event, because the log is append
 *  only: rewriting an earlier line would mean holding and rewriting the whole file on every read. */
export interface ReadMarker {
  read: string;
  at: number;
}

export type LogLine = WorldEvent | ReadMarker;

export interface LogState {
  events: WorldEvent[];
  read: Set<string>;
}

/** Plain booleans rather than type predicates: ReadMarker and WorldEvent are interfaces without an
 *  index signature, so asserting them over Record<string, unknown> does not type check. The caller
 *  casts once at the point of use, where the check has just been made. */
function isMarker(value: Record<string, unknown>): boolean {
  return typeof value.read === 'string';
}

/**
 * `at` is checked along with the other three because this function IS the validation boundary and
 * everything downstream trusts what it lets through. compact() computes `now - e.at`, which is NaN
 * for a non-numeric `at`, and NaN fails the retention comparison, so an event that had already been
 * broadcast to every client with `at: undefined` was silently dropped at the next rewrite. Finite
 * as well as numeric: NaN and Infinity are both typeof 'number' and both break the same comparison.
 */
function isEvent(value: Record<string, unknown>): boolean {
  return typeof value.id === 'string'
    && typeof value.kind === 'string'
    && typeof value.agentId === 'string'
    && typeof value.at === 'number'
    && Number.isFinite(value.at);
}

/**
 * Turns the log's lines into the state they describe. Never throws: a process killed mid append
 * leaves a half written final line, and losing that one line is correct while refusing to read the
 * log because of it would lose everything written before it.
 */
export function foldLog(lines: Iterable<string>): LogState {
  const events: WorldEvent[] = [];
  const seen = new Set<string>();
  const read = new Set<string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const value = parsed as Record<string, unknown>;
    if (isMarker(value)) { read.add(value.read as string); continue; }
    // Deduped on the way in: a doubled id would disagree with the client's own dedupe and its count.
    if (isEvent(value) && !seen.has(value.id as string)) {
      seen.add(value.id as string);
      events.push(value as unknown as WorldEvent);
    }
  }
  return { events, read };
}

/** Whether the log has grown past the point where rewriting it is worth the write. */
export function shouldCompact(lineCount: number, max = LOG_MAX_LINES): boolean {
  return lineCount > max;
}

/**
 * The state a compacted log should hold: events inside the retention window, and read markers only
 * for the events that survived. Dropping the orphaned markers is the point, since the read set is
 * the one structure here that would otherwise grow forever.
 */
export function compact(state: LogState, now: number, maxAgeMs = LOG_MAX_AGE_MS): LogState {
  const events = state.events.filter((e) => now - e.at <= maxAgeMs);
  const alive = new Set(events.map((e) => e.id));
  const read = new Set([...state.read].filter((id) => alive.has(id)));
  return { events, read };
}

/**
 * The newest slice of a state that fits in `target` lines, with the read markers that belong to it.
 *
 * Counted from the newest event backwards, charging one line for the event and one more for its
 * read marker if it has one, stopping as soon as the next event would not fit. Two properties come
 * out of that, and both were violated by the previous two attempts at this:
 *
 * - A read marker is only ever charged ALONGSIDE the event it belongs to. The attempt before this
 *   one reserved the whole read set up front (`cap = LOG_MAX_LINES - read.size`) which let markers
 *   evict events they had nothing to do with, and, because the in-memory read set was never pruned
 *   back, destroyed history in proportion to how much of it had been read: 5,101 events all marked
 *   read recovered 1,006 of them across a restart, and once the read set passed the cap the log was
 *   written out as an empty file with no warning at all.
 * - The result is at or under `target`, never merely at or under the trigger, so the caller's next
 *   append is an ordinary append rather than another rewrite.
 *
 * Events keep their oldest-first order, which is the order the file is written and folded in.
 */
export function fitToBudget(state: LogState, target = LOG_TARGET_LINES): LogState {
  const events: WorldEvent[] = [];
  const read = new Set<string>();
  let lines = 0;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i];
    const isRead = state.read.has(event.id);
    const cost = isRead ? 2 : 1;
    if (lines + cost > target) break;
    lines += cost;
    events.push(event);
    if (isRead) read.add(event.id);
  }
  events.reverse();
  return { events, read };
}
