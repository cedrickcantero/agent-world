import type { SessionSummary } from '@agent-world/shared';
import { agoLabel } from '../roster.js';

export interface DayCount { label: string; count: number }
export interface ProjectCount { project: string; count: number }

const DAY_MS = 24 * 60 * 60 * 1000;

/** A LOCAL calendar day as YYYY-MM-DD, never UTC. toISOString would bucket and label by UTC, so
 *  for anyone east or west of Greenwich a session near local midnight lands on the wrong day and
 *  "today" is wrong for a window as wide as their offset. At UTC+8 that is every session before
 *  8am local. One copy, shared by the chart's buckets and by a row's own date, because two
 *  formatters for the same idea is how one of them ends up saying something different. */
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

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
  // Each branch checks its OWN rounded value, not the raw seconds. Guarding on seconds while
  // displaying separately rounded minutes is what produced "60m" for anything from 59m30s up, which
  // reads as an hour without saying so.
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.round(s / 3600)}h`;
}

/**
 * When a past session ran, for a row in a list of them.
 *
 * agoLabel alone is the wrong answer for most of this list. It stops at hours, deliberately, since
 * the queue it was written for only ever holds recent events, and a transcript from last month
 * renders as "720h", which is a number nobody converts. So the ago form is kept for the first day,
 * where "20m" and "6h" are exactly what you want to read, and anything older gets its local
 * calendar date instead, in the same MM-DD shape the day chart labels its bars with.
 *
 * Empty for a missing timestamp rather than the epoch's own date, on the same reasoning
 * durationLabel is empty for zero: a rendered value reads as a measurement, and this one would be
 * saying January 1970 happened.
 */
export function whenLabel(endedAt: number, now: number): string {
  if (!endedAt) return '';
  if (now - endedAt < DAY_MS) return agoLabel(endedAt, now);
  return dayKey(new Date(endedAt)).slice(5);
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
  const counts = new Map<string, number>();
  for (const s of sessions) {
    const k = dayKey(new Date(s.endedAt));
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const out: DayCount[] = [];
  // Stepped with setDate rather than by subtracting 24 hours, so a daylight saving change cannot
  // skip or repeat a bar.
  const cursor = new Date(now);
  cursor.setHours(0, 0, 0, 0);
  cursor.setDate(cursor.getDate() - (days - 1));
  for (let i = 0; i < days; i++) {
    const k = dayKey(cursor);
    out.push({ label: k.slice(5), count: counts.get(k) ?? 0 });
    cursor.setDate(cursor.getDate() + 1);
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
