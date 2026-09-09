import type { ActivityKind, ReplayChange } from '@agent-world/shared';
import { parseEntry } from '../claude/entry.js';
import { activityFrom } from '../claude/activity.js';

/** What a fold is currently sitting on: the effective kind, and the note when it is a library
 *  visit. Compared as a pair, because two different notes are two visits even though both are
 *  library, which is the same rule sameTarget applies live in client/src/game/AgentLayer.ts. */
interface Target { kind: ActivityKind | null; noteId?: string }

const same = (a: Target, b: Target) => a.kind === b.kind && a.noteId === b.noteId;

/** One change, plus the timestamp of the LAST record that still supported it.
 *
 *  The two differ, and only the second can answer "was the agent still there?". A change's `at` is
 *  the moment an activity STARTED; `lastAt` is the moment the transcript last said anything
 *  consistent with it still running, which for a long tool call is its tool_result and for a run of
 *  repeated calls is the final one. `lastAt` never reaches the client; it exists only so `finish`
 *  can decide whether a pre-window change is still true when the window opens. See STALE_MS. */
interface Folded { change: ReplayChange; lastAt: number }

/**
 * How far the last evidence for an activity may sit before a window opens and still seat a ghost at
 * that prop when it does.
 *
 * Mirrors RETURN_MS in client/src/game/core/props.ts, which is the live world's own answer to the
 * same question: an agent lingers at a prop for four seconds after the last sighting of its
 * activity and then walks back to its seat. Not imported, because the server does not depend on the
 * client; kept equal on purpose, so a replayed agent is seated by the same rule a live one is.
 *
 * WHY A BOUND AT ALL. The clamp carries the last pre-window change in at `from`, and without a
 * bound it does so however old that change is. Real session spans in this corpus reach 36 days, so
 * a Bash from a fortnight earlier could seat a ghost at the terminal for an entire replayed day.
 * That was invisible while the fold emitted a null after every tool call (see push), because a null
 * clamp is dropped; the moment the fold stopped doing that, the clamp started firing for real.
 *
 * WHY FOUR SECONDS IS NOT TOO TIGHT. The bound is measured from `lastAt`, not from the change's own
 * `at`, and `lastAt` is allowed to fall INSIDE the window. A `npm test` that starts at 23:59:30 and
 * returns at 00:04:30 has its tool_result inside the window, so its `lastAt` is later than `from`
 * and it clamps in correctly. What the bound actually rejects is a session that went quiet before
 * the window and said nothing more until well inside it, which is precisely the case where the live
 * world would already have walked the agent home.
 *
 * WHAT THE EXACT VALUE COSTS. A re-review of the corpus found this comment's earlier claim false:
 * the population of rejected gaps is not bimodal. One rejected gap sits at 17.0 seconds stale
 * (session 2302716b, 2026-08-27), well inside the range an earlier version of this comment claimed
 * was empty, so there is no clean gap in the data for four seconds to be measuring. The value is
 * kept anyway, not because the corpus draws a boundary there but because it is RETURN_MS, the live
 * world's own answer to how long an agent lingers before walking back to its seat. That makes four
 * seconds a deliberate judgement inherited from the live world, not a number this comment can derive
 * from measurement, so no specific count is restated here: the corpus is live, and any count written
 * down will drift. See changes.test.ts for a test that pins this exact value: evidence just past
 * four seconds stale must not seat a ghost, so widening the bound has to be a deliberate choice too.
 */
const STALE_MS = 4000;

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
  // whether the NEXT line is a continuation (skip it) or a genuine change (emit it). Each entry
  // carries its evidence timestamp alongside the change itself (see Folded); that half is internal
  // and is stripped by finish before anything leaves this function.
  const all: Folded[] = [];
  let current: Target = { kind: null };

  /** This record supports the change the fold is already sitting on rather than replacing it, so it
   *  emits nothing and only moves the evidence line forward. */
  function touch(at: number): void {
    const held = all[all.length - 1];
    if (held) held.lastAt = at;
  }

  function push(line: string): void {
    let entry;
    // parseEntry throws on a fragment, and a transcript is read in pieces. A line that will not
    // parse is skipped and NOT counted: counting it would report a failure for every healthy file.
    try { entry = parseEntry(line); } catch { return; }
    // The title variant carries no `at`, so it can never place a change on the timeline.
    if (!entry || entry.kind === 'title') return;

    // A TOOL RESULT IS NOT THE AGENT COMING BACK. This is the line the whole collapsing promise
    // turns on, and getting it wrong made that promise false on every real transcript.
    //
    // activityFrom only ever answers for an assistant entry carrying a tool_use; handed anything
    // else it returns undefined, which the target below turns into `{ kind: null }` and emits as a
    // change. But a real transcript does not alternate assistant/assistant: every tool call is
    // followed by a `user` record carrying the tool_result, so a run of Bash calls reaches this
    // function as assistant, assistant, user, user, assistant. Treating each of those `user`
    // records as "the activity ended" bracketed every single tool run with a return to the seat.
    // Measured on this machine's own corpus, that turned one busy day into 3657 changes of which
    // 1828 were nulls, 1493 of them repeating the target their own agent was already on, with a
    // real sample sending an agent home for four milliseconds between two Bash calls.
    //
    // The record itself already carries the distinction, and deriveStatus in
    // server/src/claude/status.ts has always read it: a `user` entry with isToolResult is the
    // OUTPUT of the tool that is still running, and it reports `working`, not idle. So it changes
    // no target here either. It is still evidence, and the best evidence there is that the tool ran
    // until this moment, which is why it touches rather than simply returning.
    //
    // A `user` entry WITHOUT isToolResult is a person typing, and an assistant entry with no
    // tool_use is the agent talking rather than working. Both genuinely end an activity, and both
    // fall through to the null target below, which is what walks a replayed agent back to its seat.
    if (entry.kind === 'user' && entry.isToolResult) { touch(entry.at); return; }

    const raw = activityFrom(entry);
    const noteId = raw?.kind === 'files' && raw.path ? noteIdFor(raw.path) : undefined;
    const next: Target = noteId ? { kind: 'library', noteId } : { kind: raw?.kind ?? null };
    // Same target as the one already held: one visit reported in pieces, so no change, but the
    // agent has demonstrably not left, so the evidence line moves.
    if (same(next, current)) { touch(entry.at); return; }
    current = next;
    const change: ReplayChange = { agentId, at: entry.at, kind: next.kind };
    if (next.noteId) change.noteId = next.noteId;
    all.push({ change, lastAt: entry.at });
  }

  // Everything pushed so far, clamped to one window. Callable once every line has been pushed; the
  // clamping logic itself is unchanged from foldChanges, just moved here so it runs over `all`
  // instead of a value computed fresh from a lines array in the same call.
  function finish(from: number, to: number): ReplayChange[] {
    // Everything the fold produced strictly before the window opens, and everything from `from`
    // through `to` unchanged. Anything after `to` is simply dropped: the window does not need to
    // know the future.
    const before = all.filter((f) => f.change.at < from);
    const within = all.filter((f) => f.change.at >= from && f.change.at <= to).map((f) => f.change);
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
    if (last.change.kind === null) return within;

    // Old evidence is not evidence. `lastAt` is the last record that still said this activity was
    // running, and it may fall on either side of `from`: a tool that started before the window and
    // returned inside it has a `lastAt` later than `from`, so the subtraction goes negative and the
    // clamp fires, which is exactly right. What this rejects is a session whose last word on the
    // matter came long before the window and that said nothing at all until well inside it. See
    // STALE_MS for the bound and why it is the live world's own.
    if (from - last.lastAt > STALE_MS) return within;

    // Otherwise the last pre-window change is still the agent's true state as the window opens: it
    // gets carried in as the leading entry, its `at` moved to `from` so it reads as "here, now"
    // rather than a moment the window never actually covers.
    return [{ ...last.change, at: from }, ...within];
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
