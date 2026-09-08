import { describe, it, expect } from 'vitest';
import { activityFrom } from '../src/claude/activity.js';
import type { Entry } from '../src/claude/entry.js';

// The only Entry shape that can carry a tool. `at` and `blocks` are all activityFrom reads.
const assistant = (toolName: string, toolInput: unknown): Entry =>
  ({ kind: 'assistant', at: 1, blocks: [{ type: 'tool_use', toolName, toolInput }] });

describe('activityFrom', () => {
  it('sends Bash to the terminal', () => {
    expect(activityFrom(assistant('Bash', { command: 'npm test' }))).toEqual({ kind: 'terminal' });
  });

  it('sends Read, Edit and Write to the files, carrying the path', () => {
    for (const tool of ['Read', 'Edit', 'Write', 'NotebookEdit']) {
      expect(activityFrom(assistant(tool, { file_path: '/w/demo/a.ts' })))
        .toEqual({ kind: 'files', path: '/w/demo/a.ts' });
    }
  });

  it('sends Grep and Glob to the search', () => {
    expect(activityFrom(assistant('Grep', { pattern: 'foo' }))).toEqual({ kind: 'search' });
    expect(activityFrom(assistant('Glob', { pattern: '*.ts' }))).toEqual({ kind: 'search' });
  });

  // The path is what the layout later matches against a vault, so a file tool with no usable
  // input still belongs at the filing cabinet: the agent IS touching files, we just cannot say
  // which. Returning undefined here would send it back to its seat mid-edit.
  it('keeps a file tool with no usable path, without a path', () => {
    expect(activityFrom(assistant('Read', {}))).toEqual({ kind: 'files' });
    expect(activityFrom(assistant('Read', { file_path: 42 }))).toEqual({ kind: 'files' });
  });

  it('has no opinion about other tools, or about no tool at all', () => {
    expect(activityFrom(assistant('WebFetch', { url: 'https://x' }))).toBeUndefined();
    expect(activityFrom({ kind: 'assistant', at: 1, blocks: [{ type: 'text', text: 'hi' }] })).toBeUndefined();
    expect(activityFrom({ kind: 'user', at: 1, isToolResult: true })).toBeUndefined();
    expect(activityFrom({ kind: 'title', title: 't' })).toBeUndefined();
    expect(activityFrom(null)).toBeUndefined();
  });

  // KIND_BY_TOOL is indexed by a tool name straight out of the transcript, so it must not be
  // readable as a plain object's prototype. A tool named `constructor` or `toString` would
  // otherwise resolve to an inherited function instead of undefined, silently breaking the
  // "no destination" contract this same describe block asserts above.
  it('has no opinion about a tool named after an Object.prototype member', () => {
    expect(activityFrom(assistant('constructor', {}))).toBeUndefined();
    expect(activityFrom(assistant('toString', {}))).toBeUndefined();
  });

  // Matches deriveStatus, which takes the FIRST tool_use block in the entry. The two read the same
  // block on purpose: an agent cannot be at the terminal for its status and at the shelves for its
  // sprite in the same instant.
  it('reads the same block deriveStatus does, the first one', () => {
    const entry: Entry = { kind: 'assistant', at: 1, blocks: [
      { type: 'tool_use', toolName: 'Bash', toolInput: { command: 'ls' } },
      { type: 'tool_use', toolName: 'Read', toolInput: { file_path: '/w/a.ts' } },
    ] };
    expect(activityFrom(entry)).toEqual({ kind: 'terminal' });
  });
});
