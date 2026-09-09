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
 * The fold runs over the WHOLE transcript and filters at the end rather than skipping lines outside
 * the window as it goes. That matters: an agent that started a Bash before the window opened is
 * still at the terminal when it opens, and a fold that ignored the earlier line would lose that.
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
  return all.filter((c) => c.at >= from && c.at <= to);
}
