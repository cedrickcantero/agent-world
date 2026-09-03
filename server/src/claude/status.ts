import type { AgentStatus } from '@agent-world/shared';
import type { Entry } from './entry.js';

export interface StatusInput {
  last: Entry | null;
  firstPromptSeen: boolean;
  quietMs: number;
  alive: boolean;
  idleAfterMs: number;
}

export function deriveStatus(input: StatusInput): { status: AgentStatus; currentTool?: string } {
  if (!input.alive) return { status: 'offline' };
  if (input.quietMs > input.idleAfterMs) return { status: 'idle' };
  const last = input.last;
  if (!last || last.kind === 'title') return { status: 'starting' };
  if (last.kind === 'user') {
    if (last.isToolResult) return { status: 'working' };
    return { status: input.firstPromptSeen ? 'working' : 'starting' };
  }
  const tool = last.blocks.find((b) => b.type === 'tool_use');
  if (tool) return { status: 'working', currentTool: tool.toolName };
  if (last.blocks.some((b) => b.type === 'thinking')) return { status: 'working' };
  if (last.stopReason === 'end_turn') return { status: 'waiting' };
  return { status: 'working' };
}
