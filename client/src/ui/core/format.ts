export function uptime(startedAt: number, now = Date.now()): string {
  if (!startedAt) return '';
  const s = Math.max(0, Math.floor((now - startedAt) / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

export function shortModel(model?: string): string {
  return model ? model.replace(/^claude-/, '') : '';
}

// Matches the server's escaper in server/src/vault/render.ts. This string is used inside HTML
// attribute values (data-note-id="...", data-parent-id="...", the topbar's option value="...")
// as well as text content. A note or agent id can come from a filename, which may legitimately
// contain a quote character, so both quote characters need escaping too, not just the three
// markup metacharacters, or a crafted filename can break out of the attribute.
export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// capBody (the note-body length cap) lives in noteBody.ts: truncating rendered HTML safely needs
// a real DOM (parse first, then cut between whole nodes, never mid-tag), which this file stays
// free of so its own tests keep running under plain node.

// Same idea for the link list: a heavily-linked note (168 outgoing/incoming links observed) turns
// into that many buttons in a narrow panel. Cap the count shown; the caller reports how many were
// left out (an "and N more" line).
export const MAX_LINKS_SHOWN = 40;

export function capLinks<T>(items: readonly T[], max = MAX_LINKS_SHOWN): { shown: T[]; more: number } {
  return items.length > max ? { shown: items.slice(0, max), more: items.length - max } : { shown: [...items], more: 0 };
}
