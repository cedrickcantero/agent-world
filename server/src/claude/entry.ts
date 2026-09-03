import type { TailLine } from '@agent-world/shared';

export type Block = { type: 'text' | 'thinking' | 'tool_use'; text?: string; toolName?: string; toolInput?: unknown };

export type Entry =
  | { kind: 'assistant'; at: number; cwd?: string; model?: string; gitBranch?: string; stopReason?: string; blocks: Block[] }
  | { kind: 'user'; at: number; cwd?: string; gitBranch?: string; isToolResult: boolean }
  | { kind: 'title'; title: string };

const TEXT_MAX = 200;
const SUMMARY_MAX = 120;

export function parseEntry(line: string): Entry | null {
  const raw = JSON.parse(line) as Record<string, any>;
  const at = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : Date.now();
  if (raw.type === 'custom-title' && typeof raw.customTitle === 'string') {
    return { kind: 'title', title: raw.customTitle };
  }
  if (raw.type === 'assistant') {
    const msg = raw.message ?? {};
    const content: any[] = Array.isArray(msg.content) ? msg.content : [];
    const blocks: Block[] = [];
    for (const b of content) {
      if (b?.type === 'text') blocks.push({ type: 'text', text: String(b.text ?? '') });
      else if (b?.type === 'thinking') blocks.push({ type: 'thinking' });
      else if (b?.type === 'tool_use') blocks.push({ type: 'tool_use', toolName: String(b.name ?? 'tool'), toolInput: b.input });
    }
    return {
      kind: 'assistant', at,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined,
      model: typeof msg.model === 'string' ? msg.model : undefined,
      gitBranch: typeof raw.gitBranch === 'string' ? raw.gitBranch : undefined,
      stopReason: typeof msg.stop_reason === 'string' ? msg.stop_reason : undefined,
      blocks,
    };
  }
  if (raw.type === 'user') {
    const content = raw.message?.content;
    const isToolResult = Array.isArray(content) && content.some((b: any) => b?.type === 'tool_result');
    return { kind: 'user', at, cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined, gitBranch: typeof raw.gitBranch === 'string' ? raw.gitBranch : undefined, isToolResult };
  }
  return null;
}

export function summarizeToolUse(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  let s: string;
  if (name === 'Bash' && typeof i.command === 'string') s = i.command;
  else if ((name === 'Read' || name === 'Edit' || name === 'Write') && typeof i.file_path === 'string') s = i.file_path;
  else if (name === 'Grep' && typeof i.pattern === 'string') s = i.pattern;
  else if (name === 'Glob' && typeof i.pattern === 'string') s = i.pattern;
  else if (name === 'Agent' && typeof i.description === 'string') s = i.description;
  else s = JSON.stringify(i);
  s = s.replace(/\s+/g, ' ');
  return s.length > SUMMARY_MAX ? s.slice(0, SUMMARY_MAX) : s;
}

export function toTailLines(entry: Entry): TailLine[] {
  if (entry.kind !== 'assistant') return [];
  const out: TailLine[] = [];
  for (const b of entry.blocks) {
    if (b.type === 'text') {
      const t = (b.text ?? '').replace(/\s+/g, ' ').trim();
      if (t) out.push({ kind: 'text', text: t.length > TEXT_MAX ? t.slice(0, TEXT_MAX) : t, at: entry.at });
    } else if (b.type === 'thinking') {
      out.push({ kind: 'thinking', text: 'thinking', at: entry.at });
    } else if (b.type === 'tool_use') {
      out.push({ kind: 'tool', text: `${b.toolName}  ${summarizeToolUse(b.toolName ?? '', b.toolInput)}`, at: entry.at });
    }
  }
  return out;
}
