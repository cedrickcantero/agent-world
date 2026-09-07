import { basename } from 'node:path';
import type { SessionSummary } from '@agent-world/shared';
import type { Entry } from '../claude/entry.js';

/** The parts of a file's stat this needs. Narrowed so a test can describe one in a line, and so
 *  nothing here is tempted to reach for the filesystem itself. */
export interface FileFacts {
  mtimeMs: number;
  size: number;
}

/**
 * Builds one past session's summary from what was read out of its transcript.
 *
 * Pure: the caller does the reading and the parsing, this only decides what a summary says. That
 * split is what lets the interesting rules (which entry wins for each field, and what happens when
 * none of them do) be tested without a filesystem.
 *
 * `head` is every entry parsed from the file's first 64KB, in order, and it is SCANNED rather than
 * indexed: real transcripts open with queue-operation records and hook attachments that parseEntry
 * returns null for, so the first useful entry is rarely the first line.
 */
export function summarize(
  sessionId: string,
  head: readonly Entry[],
  last: Entry | null,
  file: FileFacts,
): SessionSummary {
  const withAt = head.find((e) => e.kind !== 'title');
  const withCwd = head.find((e) => e.kind !== 'title' && e.cwd) as Extract<Entry, { cwd?: string }> | undefined;
  const titled = head.find((e) => e.kind === 'title');
  // Per field, not per entry: the first assistant entry in a head does not always carry both, and
  // taking whatever that one entry happens to have would silently drop a model or a branch that the
  // next entry states plainly.
  const assistants = head.filter((e) => e.kind === 'assistant') as Extract<Entry, { kind: 'assistant' }>[];
  const model = assistants.find((e) => e.model)?.model;
  const gitBranch = assistants.find((e) => e.gitBranch)?.gitBranch;

  const startedAt = withAt ? withAt.at : file.mtimeMs;
  const endedAt = last && last.kind !== 'title' ? last.at : file.mtimeMs;
  const cwd = withCwd?.cwd ?? '';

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
  if (titled && titled.kind === 'title') summary.title = titled.title;
  if (model) summary.model = model;
  if (gitBranch) summary.gitBranch = gitBranch;
  return summary;
}
