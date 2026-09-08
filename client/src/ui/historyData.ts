import type { SessionSummary } from '@agent-world/shared';

export interface DayCount { label: string; count: number }
export interface ProjectCount { project: string; count: number }

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What a past session is called. The transcript's own title when it has one, and otherwise the same
 * project-plus-short-id fallback agentTracker uses for a live session, so a session is not called
 * one thing while it runs and something else once it is history.
 */
export function sessionLabel(s: SessionSummary): string {
  if (s.title) return s.title;
  const short = s.sessionId.slice(0, 4);
  return s.project ? `${s.project}-${short}` : short;
}

/** Coarse on purpose, matching the queue's agoLabel: a list answers "roughly how long", and a
 *  precise figure in a scanned column is noise. Empty for zero, since "0s" reads as a measurement
 *  when it actually means the transcript never said. */
export function durationLabel(ms: number): string {
  if (ms <= 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

/** Substring, case insensitive, over what a person can actually see or would think to type. The
 *  label is included because an untitled session is displayed by its fallback, and matching only the
 *  raw fields would leave a visible row unfindable. */
export function matchesQuery(s: SessionSummary, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return [sessionLabel(s), s.project, s.cwd].some((f) => f.toLowerCase().includes(q));
}

/** Sessions per calendar day over the last `days`, oldest first so a bar chart reads left to right.
 *  Empty days are included: a chart that omits them lies about the shape of a week. */
export function perDay(sessions: readonly SessionSummary[], now: number, days = 30): DayCount[] {
  const key = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const counts = new Map<string, number>();
  for (const s of sessions) counts.set(key(s.endedAt), (counts.get(key(s.endedAt)) ?? 0) + 1);
  const out: DayCount[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const k = key(now - i * DAY_MS);
    out.push({ label: k.slice(5), count: counts.get(k) ?? 0 });
  }
  return out;
}

/** Sessions per project, busiest first, capped so a machine with forty projects does not render a
 *  wall of one-session bars. A session with no project is grouped rather than dropped: it happened,
 *  and hiding it would make the totals disagree with the sessions tab. */
export function perProject(sessions: readonly SessionSummary[], limit = 10): ProjectCount[] {
  const counts = new Map<string, number>();
  for (const s of sessions) {
    const p = s.project || 'unknown';
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([project, count]) => ({ project, count }))
    .sort((a, b) => b.count - a.count || a.project.localeCompare(b.project))
    .slice(0, limit);
}
