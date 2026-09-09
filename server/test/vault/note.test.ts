import { describe, it, expect } from 'vitest';
import type { Note } from '@agent-world/shared';
import { parseNote, extractWikilinks, resolveLink } from '../../src/vault/note.js';

describe('extractWikilinks', () => {
  it('handles plain, alias, heading, folder, and embed forms', () => {
    const md = 'See [[Factory55]] and [[wellspring|Well]] plus [[overview#Goals]] and [[wiki/entities/the-beard]] and ![[img]]';
    expect(extractWikilinks(md)).toEqual(['Factory55', 'wellspring', 'overview', 'wiki/entities/the-beard', 'img']);
  });
  it('dedupes', () => {
    expect(extractWikilinks('[[a]] [[a]]')).toEqual(['a']);
  });
});

describe('parseNote', () => {
  it('builds id, folder, title from frontmatter or filename, and strips frontmatter from body', () => {
    const raw = '---\ntitle: Well Spring\ntags: [client]\n---\n# Heading\nBody [[Factory55]]\n';
    const p = parseNote('Notes', 'wiki/entities/wellspring.md', raw);
    expect(p.note).toEqual({ id: 'Notes/wiki/entities/wellspring', vaultId: 'Notes', title: 'Well Spring', folder: 'wiki/entities', relPath: 'wiki/entities/wellspring.md', frontmatter: { title: 'Well Spring', tags: ['client'] } });
    expect(p.links).toEqual(['Factory55']);
    expect(p.body).toBe('# Heading\nBody [[Factory55]]\n');
  });
  it('falls back to the filename for title and empty folder for root notes', () => {
    const p = parseNote('Notes', 'friction.md', 'text');
    expect(p.note).toMatchObject({ id: 'Notes/friction', title: 'friction', folder: '', frontmatter: {} });
  });
  it('treats bad frontmatter as body text', () => {
    const p = parseNote('Notes', 'x.md', '---\n: : bad\n---\nbody');
    expect(p.note.frontmatter).toEqual({});
    expect(p.body).toContain('bad');
  });
});

describe('resolveLink', () => {
  const n = (id: string, relPath: string): Note => ({ id, vaultId: 'Notes', title: '', folder: '', relPath, frontmatter: {}, position: { x: 0, y: 0 } });
  const notes = new Map<string, Note>([
    ['Notes/wiki/entities/wellspring', n('Notes/wiki/entities/wellspring', 'wiki/entities/wellspring.md')],
    ['Notes/overview', n('Notes/overview', 'overview.md')],
    ['Notes/a/dup', n('Notes/a/dup', 'a/dup.md')],
    ['Notes/b/dup', n('Notes/b/dup', 'b/dup.md')],
  ]);
  it('resolves by full path, then unique basename, case-insensitively', () => {
    expect(resolveLink('wiki/entities/wellspring', 'Notes', notes)).toBe('Notes/wiki/entities/wellspring');
    expect(resolveLink('WellSpring', 'Notes', notes)).toBe('Notes/wiki/entities/wellspring');
    expect(resolveLink('overview', 'Notes', notes)).toBe('Notes/overview');
  });
  it('returns null for ambiguous or missing targets', () => {
    expect(resolveLink('dup', 'Notes', notes)).toBeNull();
    expect(resolveLink('nope', 'Notes', notes)).toBeNull();
  });
});
