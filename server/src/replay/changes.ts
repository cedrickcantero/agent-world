import type { ActivityKind, ReplayChange } from '@agent-world/shared';
import { parseEntry } from '../claude/entry.js';
import { activityFrom } from '../claude/activity.js';

/** What a fold is currently sitting on: the effective kind, and the note when it is a library
 *  visit. Compared as a pair, because two different notes are two visits even though both are
 *  library, which is the same rule sameTarget applies live in client/src/game/AgentLayer.ts. */
interface Target { kind: ActivityKind | null; noteId?: string }

const same = (a: Target, b: Target) => a.kind === b.kind && a.noteId === b.noteId;

/**
 * A push-style fold: everything foldChanges does, split into "hand me one more line" and "give me
 * the answer for this window," so the caller never has to hold a whole transcript in memory to get
 * one.
 *
 * WHY THIS EXISTS: foldChanges takes a synchronous Iterable<string>, which means a caller reading a
 * transcript off disk has no way to hand it lines one at a time. It has to collect every line into
 * an array FIRST and only then call foldChanges, because a synchronous for-of cannot be paused to
 * wait on the next chunk from an async stream. Measured on the real corpus, that collection step is
 * what turned a 57.6 MB transcript (the largest one measured) into roughly 4x that in live UTF-16
 * strings plus array overhead, and it is what drove a single busy-day request to 227 MB of peak heap
 * and 449 MB of peak RSS. Streaming the READ never fixed that, because the FOLD downstream of it
 * still demanded the whole thing at once. changeFolder is the fold rewritten to not demand that: a
 * caller can `push` each line as it arrives from readline and let it go, so at most one line (plus
 * the already-collapsed change list, which is tiny by construction) is ever alive at a time.
 *
 * This function holds the ENTIRE rule set. foldChanges below is a thin wrapper over it that exists
 * only so its eleven-plus tests keep working unchanged and so a caller with a plain in-memory array
 * (a test, mostly) does not need to learn the push/finish shape. There must be exactly one place
 * these collapsing and clamping rules are written, because two copies of a rule this subtle drifting
 * apart would be a worse bug than the memory this rewrite fixes.
 */
export function changeFolder(
  agentId: string,
  noteIdFor: (path: string) => string | undefined,
): { push(line: string): void; finish(from: number, to: number): ReplayChange[] } {
  // Every change the fold has produced SO FAR, in order. This is the only state carried between
  // pushes, and it is small on purpose: a whole 57.6 MB transcript folds down to under a thousand
  // entries (916, measured), so keeping the change list in memory is nothing like keeping the lines
  // it came from. `current` is the target the fold is presently sitting on, used only to decide
  // whether the NEXT line is a continuation (skip it) or a genuine change (emit it).
  const all: ReplayChange[] = [];
  let current: Target = { kind: null };

  function push(line: string): void {
    let entry;
    // parseEntry throws on a fragment, and a transcript is read in pieces. A line that will not
    // parse is skipped and NOT counted: counting it would report a failure for every healthy file.
    try { entry = parseEntry(line); } catch { return; }
    // The title variant carries no `at`, so it can never place a change on the timeline.
    if (!entry || entry.kind === 'title') return;
    const raw = activityFrom(entry);
    const noteId = raw?.kind === 'files' && raw.path ? noteIdFor(raw.path) : undefined;
    const next: Target = noteId ? { kind: 'library', noteId } : { kind: raw?.kind ?? null };
    if (same(next, current)) return;
    current = next;
    const change: ReplayChange = { agentId, at: entry.at, kind: next.kind };
    if (next.noteId) change.noteId = next.noteId;
    all.push(change);
  }

  // Everything pushed so far, clamped to one window. Callable once every line has been pushed; the
  // clamping logic itself is unchanged from foldChanges, just moved here so it runs over `all`
  // instead of a value computed fresh from a lines array in the same call.
  function finish(from: number, to: number): ReplayChange[] {
    // Everything the fold produced strictly before the window opens, and everything from `from`
    // through `to` unchanged. Anything after `to` is simply dropped: the window does not need to
    // know the future.
    const before = all.filter((c) => c.at < from);
    const within = all.filter((c) => c.at >= from && c.at <= to);
    const last = before[before.length - 1];

    // No activity landed before the window at all, so there is nothing to clamp in. What fell inside
    // the window, if anything, is the whole answer.
    if (!last) return within;

    // A clamped entry whose kind is null would say "the agent was doing nothing when the window
    // opened." That is already the fold's implicit starting condition: `current` begins as
    // `{ kind: null }` above and is never itself emitted, only the first REAL kind that follows it
    // is. Emitting a null clamp here would break that symmetry for no gain, since a replay client
    // with no change at all for an agent already has to treat it as idle by default. So it is
    // dropped, not kept.
    if (last.kind === null) return within;

    // Otherwise the last pre-window change is still the agent's true state as the window opens: it
    // gets carried in as the leading entry, its `at` moved to `from` so it reads as "here, now"
    // rather than a moment the window never actually covers.
    return [{ ...last, at: from }, ...within];
  }

  return { push, finish };
}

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
 *
 * A thin wrapper over changeFolder: this function exists so every caller that already has a whole
 * `lines` array in hand (every test in this file, plus anywhere a transcript is small enough not to
 * matter) keeps working exactly as before. It pushes every line and then finishes once, which is
 * BY DEFINITION identical to what changeFolder does when driven the same way, because it IS the
 * same code; see the comment on changeFolder for why the push/finish split exists at all.
 */
export function foldChanges(
  agentId: string,
  lines: Iterable<string>,
  noteIdFor: (path: string) => string | undefined,
  from: number,
  to: number,
): ReplayChange[] {
  const folder = changeFolder(agentId, noteIdFor);
  for (const line of lines) folder.push(line);
  return folder.finish(from, to);
}
