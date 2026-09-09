import { describe, it, expect } from 'vitest';
import { parseEntry, summarizeToolUse, toTailLines } from '../../src/claude/entry.js';
import * as L from '../fixtures/lines.js';

describe('parseEntry', () => {
  it('parses an assistant tool_use line', () => {
    const e = parseEntry(L.assistantToolUse);
    expect(e).toMatchObject({ kind: 'assistant', model: 'claude-fable-5-1', gitBranch: 'staging', stopReason: 'tool_use', cwd: '/Users/me/Workspace/warehouse-tools' });
    expect(e && e.kind === 'assistant' && e.blocks[0]).toMatchObject({ type: 'tool_use', toolName: 'Bash' });
    expect(e && e.kind === 'assistant' && e.at).toBe(Date.parse('2026-09-02T01:32:44.809Z'));
  });
  it('parses a user prompt as not a tool result', () => {
    expect(parseEntry(L.userPrompt)).toMatchObject({ kind: 'user', isToolResult: false });
  });
  it('parses a tool_result user line', () => {
    expect(parseEntry(L.userToolResult)).toMatchObject({ kind: 'user', isToolResult: true });
  });
  it('parses custom-title', () => {
    expect(parseEntry(L.customTitle)).toEqual({ kind: 'title', title: 'Host console rebuild' });
  });
  it('ignores attachments and queue operations', () => {
    expect(parseEntry(L.attachment)).toBeNull();
    expect(parseEntry(L.queueOp)).toBeNull();
  });
  it('throws on malformed json', () => {
    expect(() => parseEntry('{not json')).toThrow();
  });
});

describe('summarizeToolUse', () => {
  it('uses command for Bash, path for Read/Edit, pattern for Grep', () => {
    expect(summarizeToolUse('Bash', { command: 'npm test' })).toBe('npm test');
    expect(summarizeToolUse('Read', { file_path: '/a/b.ts' })).toBe('/a/b.ts');
    expect(summarizeToolUse('Edit', { file_path: '/a/b.ts' })).toBe('/a/b.ts');
    expect(summarizeToolUse('Grep', { pattern: 'foo' })).toBe('foo');
  });
  it('falls back to a short json for unknown tools', () => {
    expect(summarizeToolUse('Weird', { a: 1 })).toBe('{"a":1}');
  });
  it('cuts at 120 chars', () => {
    expect(summarizeToolUse('Bash', { command: 'x'.repeat(300) })).toHaveLength(120);
  });
});

describe('toTailLines', () => {
  it('maps text to a 200 char text line', () => {
    const lines = toTailLines(parseEntry(L.assistantText)!);
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe('text');
    expect(lines[0].text.length).toBeLessThanOrEqual(200);
  });
  it('maps tool_use to "Name  summary"', () => {
    expect(toTailLines(parseEntry(L.assistantToolUse)!)[0]).toMatchObject({ kind: 'tool', text: 'Bash  npm test' });
  });
  it('maps thinking to a single thinking line and users to nothing', () => {
    expect(toTailLines(parseEntry(L.assistantThinking)!)).toEqual([{ kind: 'thinking', text: 'thinking', at: Date.parse('2026-09-02T01:32:37.813Z') }]);
    expect(toTailLines(parseEntry(L.userPrompt)!)).toEqual([]);
  });
});
