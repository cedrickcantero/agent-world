import type { WorldEvent } from '@agent-world/shared';

/** How many lines the log may reach before it is rewritten from its folded state. */
export const LOG_MAX_LINES = 5000;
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

function isEvent(value: Record<string, unknown>): boolean {
  return typeof value.id === 'string' && typeof value.kind === 'string' && typeof value.agentId === 'string';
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
