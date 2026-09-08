export const assistantThinking = JSON.stringify({
  type: 'assistant', timestamp: '2026-09-02T01:32:37.813Z', gitBranch: 'staging', sessionId: 's1',
  message: { model: 'claude-fable-5-1', role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'thinking', thinking: 'redacted' }] },
});
export const assistantToolUse = JSON.stringify({
  type: 'assistant', timestamp: '2026-09-02T01:32:44.809Z', gitBranch: 'staging', sessionId: 's1', cwd: '/Users/me/Workspace/warehouse-tools',
  message: { model: 'claude-fable-5-1', role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } }] },
});
export const assistantText = JSON.stringify({
  type: 'assistant', timestamp: '2026-09-02T01:33:00.000Z', gitBranch: 'staging', sessionId: 's1',
  message: { model: 'claude-fable-5-1', role: 'assistant', stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'All 48 specs passed. '.repeat(20) }] },
});
export const userPrompt = JSON.stringify({
  type: 'user', timestamp: '2026-09-02T01:30:00.000Z', gitBranch: 'staging', sessionId: 's1',
  message: { role: 'user', content: 'run the tests' },
});
export const userToolResult = JSON.stringify({
  type: 'user', timestamp: '2026-09-02T01:32:50.000Z', gitBranch: 'staging', sessionId: 's1',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
});
export const customTitle = JSON.stringify({ type: 'custom-title', customTitle: 'Host console rebuild', sessionId: 's1' });
export const attachment = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_non_blocking_error' }, timestamp: '2026-09-02T01:32:32.716Z' });
// Shaped like the attachment records that actually dominate the head of a real transcript (521 of
// them across the corpus, against 140 user and 5 assistant records): they state cwd, gitBranch and
// a timestamp at top level. parseEntry drops them, which is why the history index reads raw records
// instead. Kept separate from `attachment` above so entry.test's "ignores attachments" keeps its
// original subject.
export const attachmentCwd = JSON.stringify({
  type: 'attachment', timestamp: '2026-09-02T01:29:00.000Z', cwd: '/Users/me/Workspace/warehouse-tools',
  gitBranch: 'staging', sessionId: 's1', attachment: { type: 'new_directory', path: '/Users/me/Workspace/warehouse-tools' },
});
export const queueOp = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-02T01:21:11.653Z' });
