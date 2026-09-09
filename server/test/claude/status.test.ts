import { describe, it, expect } from 'vitest';
import { deriveStatus } from '../../src/claude/status.js';
import { parseEntry } from '../../src/claude/entry.js';
import * as L from '../fixtures/lines.js';

const base = { firstPromptSeen: true, quietMs: 0, alive: true, idleAfterMs: 120000 };

describe('deriveStatus', () => {
  it('assistant tool_use is working with the tool name', () => {
    expect(deriveStatus({ ...base, last: parseEntry(L.assistantToolUse) })).toEqual({ status: 'working', currentTool: 'Bash' });
  });
  it('assistant thinking is working without a tool', () => {
    expect(deriveStatus({ ...base, last: parseEntry(L.assistantThinking) })).toEqual({ status: 'working' });
  });
  it('assistant text with end_turn is waiting', () => {
    expect(deriveStatus({ ...base, last: parseEntry(L.assistantText) })).toEqual({ status: 'waiting' });
  });
  it('tool_result is working', () => {
    expect(deriveStatus({ ...base, last: parseEntry(L.userToolResult) })).toEqual({ status: 'working' });
  });
  it('first prompt is starting, later prompts are working', () => {
    expect(deriveStatus({ ...base, firstPromptSeen: false, last: parseEntry(L.userPrompt) })).toEqual({ status: 'starting' });
    expect(deriveStatus({ ...base, firstPromptSeen: true, last: parseEntry(L.userPrompt) })).toEqual({ status: 'working' });
  });
  it('quiet longer than idleAfter is idle even when waiting', () => {
    expect(deriveStatus({ ...base, quietMs: 120001, last: parseEntry(L.assistantText) })).toEqual({ status: 'idle' });
  });
  it('dead process is offline regardless', () => {
    expect(deriveStatus({ ...base, alive: false, last: parseEntry(L.assistantToolUse) })).toEqual({ status: 'offline' });
  });
  it('no entries yet is starting', () => {
    expect(deriveStatus({ ...base, last: null })).toEqual({ status: 'starting' });
  });
});
