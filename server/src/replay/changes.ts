import type { ActivityKind, ReplayChange } from '@agent-world/shared';
import { parseEntry } from '../claude/entry.js';
import { activityFrom } from '../claude/activity.js';

/** What a fold is currently sitting on: the effective kind, and the note when it is a library
 *  visit. Compared as a pair, because two different notes are two visits even though both are
 *  library, which is the same rule sameTarget applies live in client/src/game/AgentLayer.ts. */
interface Target { kind: ActivityKind | null; noteId?: string }

const same = (a: Target, b: Target) => a.kind === b.kind && a.noteId === b.noteId;

/**
 * The moments an agent's activity changed, from its raw transcript lines.
 *
 * Only changes, never tool calls. A run of forty Reads of the same target is one entry because it is
 * one visit, which is already what Activity.since means live, and it is the compression that lets a
 * whole day arrive in one message.
 *
 * `noteIdFor` is not a convenience. activityFrom NEVER returns library: it says files for a Read,
 * and the live world only becomes a trip to the shelves inside Layout.resolveActivity. Folding on
 * activityFrom's kind alone would therefore treat a repo file and a vault note as the same thing and
 * erase every library visit from the replay, which is the one destination worth crossing the map
 * for. Resolving here, before comparing, is what keeps replay honest about where an agent went.
 *
 * The fold runs over the WHOLE transcript and CLAMPS to the window at the end, rather than skipping
 * lines outside the window as it goes, and rather than a plain filter over the finished list. That
 * distinction matters: an agent that started a Bash before the window opened is still at the
 * terminal when it opens, and a filter would drop that entry because it happened before `from`, even
 * though it is exactly the state the window needs to open on. Clamping keeps it, moved to `from`.
 */
export function foldChanges(
  agentId: string,
  lines: Iterable<string>,
  noteIdFor: (path: string) => string | undefined,
  from: number,
  to: number,
): ReplayChange[] {
  const all: ReplayChange[] = [];
  let current: Target = { kind: null };
  for (const line of lines) {
    let entry;
    // parseEntry throws on a fragment, and a transcript is read in pieces. A line that will not
    // parse is skipped and NOT counted: counting it would report a failure for every healthy file.
    try { entry = parseEntry(line); } catch { continue; }
    // The title variant carries no `at`, so it can never place a change on the timeline.
    if (!entry || entry.kind === 'title') continue;
    const raw = activityFrom(entry);
    const noteId = raw?.kind === 'files' && raw.path ? noteIdFor(raw.path) : undefined;
    const next: Target = noteId ? { kind: 'library', noteId } : { kind: raw?.kind ?? null };
    if (same(next, current)) continue;
    current = next;
    const change: ReplayChange = { agentId, at: entry.at, kind: next.kind };
    if (next.noteId) change.noteId = next.noteId;
    all.push(change);
  }

  // Everything the fold produced strictly before the window opens, and everything from `from`
  // through `to` unchanged. Anything after `to` is simply dropped: the window does not need to know
  // the future.
  const before = all.filter((c) => c.at < from);
  const within = all.filter((c) => c.at >= from && c.at <= to);
  const last = before[before.length - 1];

  // No activity landed before the window at all, so there is nothing to clamp in. What fell inside
  // the window, if anything, is the whole answer.
  if (!last) return within;

  // A clamped entry whose kind is null would say "the agent was doing nothing when the window
  // opened." That is already the fold's implicit starting condition: `current` begins as
  // `{ kind: null }` above and is never itself emitted, only the first REAL kind that follows it is.
  // Emitting a null clamp here would break that symmetry for no gain, since a replay client with no
  // change at all for an agent already has to treat it as idle by default. So it is dropped, not kept.
  if (last.kind === null) return within;

  // Otherwise the last pre-window change is still the agent's true state as the window opens: it
  // gets carried in as the leading entry, its `at` moved to `from` so it reads as "here, now" rather
  // than a moment the window never actually covers.
  return [{ ...last, at: from }, ...within];
}
