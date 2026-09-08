import type { ActivityKind } from '@agent-world/shared';
import type { Entry } from './entry.js';

/** What the tracker produces, before the layout resolves a path into a note. */
export interface RawActivity { kind: ActivityKind; path?: string }

// Which prop a tool sends an agent to. Deliberately a small table rather than a clever rule: the
// point of the feature is that a glance at the office tells you what kind of work is happening,
// and that only works if the mapping is one a person can hold in their head. A tool that is not
// here has no destination and leaves the agent seated, which is the honest answer for most of
// them: there is no scenery for fetching a URL.
//
// Object.create(null) rather than a plain `{}` literal: the key is a tool name straight out of a
// transcript, chosen by the model or an MCP server, so nothing stops it from being `constructor`
// or `toString`. A plain object answers those lookups from Object.prototype instead of its own
// (empty) data, handing back a function where the caller expects `undefined | ActivityKind`. That
// is not a hypothetical, it is what a plain literal here actually does, so do not "simplify" this
// back to `{}`.
const KIND_BY_TOOL: Record<string, ActivityKind> = Object.assign(Object.create(null), {
  Bash: 'terminal',
  Read: 'files', Edit: 'files', Write: 'files', NotebookEdit: 'files',
  Grep: 'search', Glob: 'search',
});

/**
 * What the agent is touching, from the same entry deriveStatus reads.
 *
 * Separate from deriveStatus rather than folded into it: that function's contract is status, it is
 * called from paths that have no interest in scenery, and widening it is how one small function
 * quietly becomes two wearing one name. Both are called side by side in the tracker, from the same
 * `last` entry, so they can never disagree about which tool is running.
 */
export function activityFrom(last: Entry | null): RawActivity | undefined {
  if (!last || last.kind !== 'assistant') return undefined;
  const tool = last.blocks.find((b) => b.type === 'tool_use');
  if (!tool?.toolName) return undefined;
  const kind = KIND_BY_TOOL[tool.toolName];
  if (!kind) return undefined;
  // Only a string is a path. A tool input is whatever the model sent, so the key can be missing,
  // or a number, and the layout is about to compare this against real vault paths.
  //
  // Two keys, because the file tools do not agree on one: Read, Edit and Write send `file_path`,
  // and NotebookEdit sends `notebook_path`. Reading only `file_path` meant NotebookEdit could
  // never produce the `library` walk the README promises for it -- it landed at the filing cabinet
  // with no path attached, whatever notebook it was editing. The tool's own name is deliberately
  // not switched on here: the pair is checked for every `files` tool, so a tool added to
  // KIND_BY_TOOL later gets whichever of the two it happens to send with no second edit needed.
  const input = (tool.toolInput ?? {}) as Record<string, unknown>;
  // The first of the two that is actually a string, rather than the first that is merely present:
  // a `file_path` of 42 must not shadow a usable `notebook_path` sitting beside it.
  const path = kind === 'files'
    ? ([input.file_path, input.notebook_path].find((v) => typeof v === 'string') as string | undefined)
    : undefined;
  return path ? { kind, path } : { kind };
}
