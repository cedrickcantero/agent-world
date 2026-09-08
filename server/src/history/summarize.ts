import { basename } from 'node:path';
import type { SessionSummary } from '@agent-world/shared';
import type { TranscriptFacts } from './facts.js';

/** The parts of a file's stat this needs. Narrowed so a test can describe one in a line, and so
 *  nothing here is tempted to reach for the filesystem itself. */
export interface FileFacts {
  mtimeMs: number;
  size: number;
}

/**
 * Builds one past session's summary from the facts folded out of each end of its transcript.
 *
 * Pure: the caller does the reading and the folding, this only decides what a summary says. That
 * split is what lets the interesting rules (which end wins for each field, and what happens when
 * neither answers) be tested without a filesystem.
 *
 * `head` is the fold of the file's first 64KB with the FIRST value winning per field; `tail` is the
 * fold of its last 64KB, whose `at` is the LAST timestamp in the chunk rather than the first (see
 * the indexer, which folds the tail in both directions to get that). Neither is a parsed Entry:
 * summaries are built from raw records because the records that carry cwd, gitBranch and timestamp
 * early in a real transcript are `attachment` records, which parseEntry drops. See facts.ts.
 */
export function summarize(
  sessionId: string,
  head: TranscriptFacts,
  tail: TranscriptFacts,
  file: FileFacts,
): SessionSummary {
  // A 64KB tail can miss a complete final line on a transcript whose last record is enormous. The
  // file's mtime is correct to within its last write, which is close enough for a list.
  //
  // Floored, because a stat's mtimeMs is FRACTIONAL on macOS (1787801917958.0017) while every
  // timestamp a transcript states is a whole millisecond. Two real sessions on this machine ended
  // up with a startedAt that was 0.0017ms after their endedAt purely from that, which is a start
  // after the end for anything that shows both.
  const mtime = Math.floor(file.mtimeMs);
  const endedAt = tail.at ?? mtime;
  // The head wins for when it started, where it ran and what it is called: those are properties of
  // the session's opening, and the tail's `at` is deliberately the end of the file.
  //
  // Clamped to endedAt rather than trusted, for the same reason durationMs is clamped at zero just
  // below: a fractional mtime, a clock change mid session, or a transcript whose head and tail
  // disagree can all put the start after the end, and a panel showing both fields would show it.
  // One clamp at the boundary beats every reader having to know.
  const startedAt = Math.min(head.at ?? mtime, endedAt);
  // Everything except the two timestamps falls back to the tail when the head never said, because
  // a session states these facts all through its file and which 64KB happens to contain them is an
  // accident of how the transcript was written. Measured over 110 real transcripts, the fallback is
  // the difference between 105 and 110 summaries with a cwd, between 3 and 110 with a branch, and
  // between 5 and 77 with a title: a custom-title record is written when the session is NAMED,
  // which is usually long after its first 64KB. The head still wins wherever it answers.
  const cwd = head.cwd ?? tail.cwd ?? '';
  const title = head.title ?? tail.title;
  const model = head.model ?? tail.model;
  const gitBranch = head.gitBranch ?? tail.gitBranch;

  const summary: SessionSummary = {
    sessionId,
    cwd,
    // basename, never a decode of the encoded directory name: that encoding maps every / to - and
    // cannot be reversed, which has produced paths that do not exist.
    project: cwd ? basename(cwd) : '',
    startedAt,
    endedAt,
    // Clamped at zero rather than trusted: a transcript's own timestamps can run backwards across a
    // clock change, and a negative duration in a list is worse than none.
    durationMs: Math.max(0, endedAt - startedAt),
    bytes: file.size,
  };
  if (title) summary.title = title;
  if (model) summary.model = model;
  if (gitBranch) summary.gitBranch = gitBranch;
  return summary;
}
