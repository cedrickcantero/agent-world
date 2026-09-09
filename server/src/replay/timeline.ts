import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import type { Agent, Note, ReplayChange, ReplayTimeline, SessionSummary, Vault } from '@agent-world/shared';
import { spriteIndexFor } from '../claude/agentTracker.js';
import { pathKey } from '../paths.js';
import { changeFolder } from './changes.js';

export interface BuildTimelineOptions {
  /** The window, inclusive at both ends. */
  from: number;
  to: number;
  /** Whatever the history index currently holds. Filtered here, never re-scanned. */
  sessions: SessionSummary[];
  /** The live vault, used only to resolve a touched path into a note id. */
  notes: Note[];
  vaults: Vault[];
  /** Where the ghosts are seated. WorldStore.layoutFor in practice, a callback here so this
   *  function can be driven without a server. */
  layout: (agents: Agent[]) => Agent[];
  claudeHome: string;
  /** How a transcript is read. Replaceable so a test can prove which files were opened, the same
   *  reason SessionIndex.readChunks is a property rather than a call. */
  readLines?: (path: string) => AsyncIterable<string>;
}

/**
 * One transcript's lines, streamed.
 *
 * NEVER readFile: the largest transcript on the development machine is 55MB and the corpus totals
 * 853MB, so holding one whole file as a single string is the one thing the history index was built
 * to avoid. Exported so a test can wrap it while still reading for real.
 */
export async function* streamLines(path: string): AsyncIterable<string> {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * A whole replay window: which agents were about, and every moment one of them changed what it was
 * doing.
 *
 * Takes its inputs as arguments rather than reaching for the server's objects, so the expensive
 * half (reading a day of transcripts) can be exercised without opening a socket.
 */
export async function buildTimeline(opts: BuildTimelineOptions): Promise<ReplayTimeline> {
  const { from, to } = opts;
  const read = opts.readLines ?? streamLines;

  // Selection is by OVERLAP, and this is the line the whole reader turns on. Filtering on endedAt
  // the way the history panel's per-day buckets do would hide a session that began before midnight
  // and ran past it from the day it did most of its work on, which is exactly the session a replay
  // of that day most wants to show.
  const selected = opts.sessions.filter((s) => s.startedAt <= to && s.endedAt >= from);
  if (!selected.length) return { from, to, agents: opts.layout([]), changes: [], unreadable: 0 };

  // Built ONCE for the whole request, never per session. pathKey calls realpathSync (see paths.ts),
  // so a per-session resolver would repeat one filesystem call per note for every session in the
  // window, for a map that cannot change while the request runs.
  const noteIdFor = noteResolver(opts.notes, opts.vaults);
  const transcripts = await transcriptPaths(opts.claudeHome);

  const agents: Agent[] = [];
  const changes: ReplayChange[] = [];
  let unreadable = 0;

  // Sequential on purpose, though not for the memory reason this used to be. Since changeFolder is
  // pushed one line at a time (see below), a transcript's lines are never collected into an array at
  // all, so running sessions in parallel would not raise the per-transcript peak the way it used to.
  // What sequential still buys is a bounded number of open read streams: the window's files are
  // opened one at a time instead of a busy day's dozen-plus transcripts all being read at once.
  for (const s of selected) {
    // The ghost is pushed whatever happens next: the session ran inside the window, which is a fact
    // about the day, and a transcript we could not read costs its movements, not its existence. A
    // ghost with no changes is already an ordinary case anyway (a session whose every tool call was
    // one the world has no scenery for produces exactly that).
    agents.push(ghostFor(s));
    const path = transcripts.get(s.sessionId);
    if (!path) { unreadable++; continue; }
    // changeFolder is pushed one line at a time as readline hands them over, so the transcript is
    // NEVER collected into an array first: at most one line is alive at once, plus the already-
    // collapsed change list the folder is building, which is small by construction (a whole 57.6
    // MB transcript folds down to under a thousand entries). This is the fix for the memory spike
    // foldChanges' synchronous-Iterable signature used to force: see the comment on changeFolder
    // in changes.ts for the measured before/after.
    const folder = changeFolder(s.sessionId, noteIdFor);
    // The catch below has to mean exactly one thing: the transcript itself could not be read (gone
    // between the directory walk and here, a permission error, a stream failure). It must NOT also
    // catch a failure inside the fold or the clamp, because those are not "this file is unreadable",
    // they are a bug in this code, and reporting them as an unreadable transcript would hide that bug
    // behind a count nobody investigates. So only the iterator's own `next()` is wrapped: that is the
    // one call that actually touches the filesystem on each step. `folder.push` runs OUTSIDE the try,
    // so an error out of it propagates instead of being mis-attributed.
    const iterator = read(path)[Symbol.asyncIterator]();
    let readFailed = false;
    try {
      for (;;) {
        let step: IteratorResult<string>;
        try {
          step = await iterator.next();
        } catch {
          readFailed = true;
          break;
        }
        if (step.done) break;
        folder.push(step.value);
      }
    } finally {
      // JavaScript generators do NOT run their `finally` block on abandonment or garbage
      // collection, only on exhaustion (done: true) or an explicit `.return()`/`.throw()`. This
      // loop is driven through a manual iterator specifically so `folder.push` can throw (the
      // fold error the narrow catch above is deliberately letting propagate) without that being
      // mis-reported as an unreadable transcript. But if it throws while `iterator` is still
      // suspended inside streamLines's own `try`, leaving here without finalising it would skip
      // streamLines's `finally`, which is the one that calls `rl.close()` and `stream.destroy()`.
      // That leaks an open readline interface and a file descriptor for every such error.
      // Calling `iterator.return?.()` here finalises the generator on EVERY exit path, normal
      // exhaustion, a read error, or a throw from the fold, so do not simplify this away by
      // moving it into only one branch: a generator that already reached done: true or was
      // already finalised by a thrown `next()` simply no-ops on a second `.return()` call.
      await iterator.return?.();
    }
    if (readFailed) {
      // One unreadable transcript is a gap in a day, never a reason to abandon the rest: the same
      // posture the history index takes for the same files.
      unreadable++;
      continue;
    }
    // Every line was pushed, never a filtered subset: finish clamps to the window at the END, so
    // the last change from BEFORE `from` is what shows an agent already at the terminal as the
    // window opens. Pre-filtering by timestamp here would leave that clamp with nothing to carry
    // in. Not wrapped in the read try/catch above, and deliberately not wrapped in a try/catch of
    // its own either: a RangeError from spreading a very large change array, or any other failure
    // here, is this code's problem, not a bad transcript's, and should surface rather than be
    // folded into `unreadable`.
    changes.push(...folder.finish(from, to));
  }

  // Across every session, so the client can walk the list once and never has to interleave.
  changes.sort((a, b) => a.at - b.at);
  // Paired by agentId at the call sites that need it, never by position: layoutFor returns its
  // agents ordered by id rather than in the order they were passed (see WorldStore.layoutFor).
  return { from, to, agents: opts.layout(agents), changes, unreadable };
}

/**
 * The path-to-note lookup the fold resolves library visits through, built exactly as
 * Layout.noteIndex builds the live one so a vault reached through a symlink behaves the same way
 * in replay as it does in the world.
 *
 * The per-path memo is not decoration. The map itself costs one realpathSync per note, once; the
 * LOOKUP costs one more per resolved path, and it is called for every file-touching entry in every
 * transcript in the window. Real transcripts read the same handful of files hundreds of times, so
 * without the memo a day's replay turns into thousands of blocking realpathSync calls for a few
 * dozen distinct answers.
 */
function noteResolver(notes: Note[], vaults: Vault[]): (path: string) => string | undefined {
  const vaultPathById = new Map(vaults.map((v) => [v.id, v.path]));
  const noteIdByPath = new Map<string, string>();
  for (const n of notes) {
    const root = vaultPathById.get(n.vaultId);
    if (root) noteIdByPath.set(pathKey(join(root, n.relPath)), n.id);
  }
  const memo = new Map<string, string | undefined>();
  return (path: string) => {
    if (memo.has(path)) return memo.get(path);
    const id = noteIdByPath.get(pathKey(path));
    memo.set(path, id);
    return id;
  };
}

/**
 * Every transcript under $CLAUDE_HOME/projects, keyed by session id.
 *
 * A SessionSummary carries no path, and the encoded directory name a transcript sits in CANNOT be
 * rebuilt from the cwd: Claude Code replaces a dot with a dash as well as a slash, so
 * `/Users/me/.config/tool` lives in `-Users-me--config-tool` and any re-encoding of the cwd misses
 * it. The index refuses to decode those names for the same reason. So the directory is walked and
 * the file that actually exists is the answer.
 *
 * Two levels deep and no deeper, matching SessionIndex.transcripts: `<sessionId>/subagents/*.jsonl`
 * sits a level further down and is not a session anybody replayed a day of, and there are roughly
 * ten of those for every real session.
 */
async function transcriptPaths(claudeHome: string): Promise<Map<string, string>> {
  const root = join(claudeHome, 'projects');
  const out = new Map<string, string>();
  let dirs: string[] = [];
  try { dirs = await readdir(root); } catch { return out; }
  for (const dir of dirs) {
    let files: string[] = [];
    try { files = await readdir(join(root, dir)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const id = f.slice(0, -'.jsonl'.length);
      // First wins. A session id is a UUID, so a collision across two project directories is not a
      // real case; picking deterministically is only so that a repeated request cannot answer with
      // a different file than the one before it.
      if (!out.has(id)) out.set(id, join(root, dir, f));
    }
  }
  return out;
}

/**
 * One replayed agent, built from the summary alone.
 *
 * Labelled the way the history panel labels the same row (sessionLabel in
 * client/src/ui/core/historyData.ts, and the same rule AgentTracker.toAgent applies live), so a
 * ghost and the history entry a person clicked to reach it carry the same name.
 *
 * `status` is idle rather than offline or finished, both of which the sprite layer permanently
 * fades (AgentSprite.setDimmed). A ghost is not a dead agent, it is a past one being played back,
 * and its activity comes from the change list rather than from a status: it should look like an
 * agent between two pieces of work, which is exactly what idle means live.
 */
function ghostFor(s: SessionSummary): Agent {
  const agent: Agent = {
    id: s.sessionId,
    kind: 'session',
    name: s.title || (s.project ? `${s.project}-${s.sessionId.slice(0, 4)}` : s.sessionId.slice(0, 4)),
    project: s.project,
    cwd: s.cwd,
    startedAt: s.startedAt,
    lastActivityAt: s.endedAt,
    status: 'idle',
    tail: [],
    tasks: [],
    // Neither is true of a session that has already ended, and both are what the client gates its
    // message box and its ownership marking on.
    messageable: false,
    owned: false,
    spriteIndex: spriteIndexFor(s.sessionId),
    position: { x: 0, y: 0 },
  };
  if (s.model) agent.model = s.model;
  if (s.gitBranch) agent.gitBranch = s.gitBranch;
  return agent;
}
