import matter from 'gray-matter';
import { basename, dirname } from 'node:path';
import type { Note } from '@agent-world/shared';

export interface ParsedNote { note: Omit<Note, 'position'>; links: string[]; body: string }

const WIKILINK = /!?\[\[([^\]\|#]+)(?:#[^\]\|]*)?(?:\|[^\]]*)?\]\]/g;

export function extractWikilinks(markdown: string): string[] {
  const out: string[] = [];
  for (const m of markdown.matchAll(WIKILINK)) {
    const t = m[1].trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export function stripMd(relPath: string): string { return relPath.replace(/\.md$/i, ''); }

export function parseNote(vaultId: string, relPath: string, raw: string): ParsedNote {
  let frontmatter: Record<string, unknown> = {};
  let body = raw;
  try {
    const parsed = matter(raw);
    frontmatter = (parsed.data ?? {}) as Record<string, unknown>;
    body = parsed.content.replace(/^\n/, '');
  } catch {
    frontmatter = {};
    body = raw;
  }
  const noExt = stripMd(relPath);
  const folder = dirname(relPath) === '.' ? '' : dirname(relPath);
  const fmTitle = typeof frontmatter.title === 'string' ? frontmatter.title : undefined;
  return {
    note: { id: `${vaultId}/${noExt}`, vaultId, title: fmTitle || basename(noExt), folder, relPath, frontmatter },
    links: extractWikilinks(body),
    body,
  };
}

export function resolveLink(target: string, vaultId: string, notesInVault: Map<string, Note>): string | null {
  const t = stripMd(target).toLowerCase();
  const exact = `${vaultId}/${t}`;
  for (const [id] of notesInVault) if (id.toLowerCase() === exact) return id;
  const base = t.split('/').pop()!;
  const hits: string[] = [];
  for (const [id, n] of notesInVault) {
    if (n.vaultId !== vaultId) continue;
    if (basename(stripMd(n.relPath)).toLowerCase() === base) hits.push(id);
  }
  return hits.length === 1 ? hits[0] : null;
}
