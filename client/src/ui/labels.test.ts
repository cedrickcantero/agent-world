import { describe, it, expect } from 'vitest';
import { shortFolderLabel } from './labels.js';

// Beta's real folder list, 176 notes across 17 groups, 12 of which begin with `projects/`. This is
// the fixture that reproduces the bug this file exists to fix: with plain middle truncation, all
// twelve `projects/...` groups render indistinguishably as `projects…` plus four characters.
const ATM_FOLDERS = [
  'projects/meridian/concepts',
  'projects/meridian/sources',
  'projects/meridian/sources/done',
  'projects/meridian/entities',
  'projects/meridian/demo',
  'projects/meridian',
  'projects/skyline/sources',
  'projects/skyline/concepts',
  'projects/skyline/entities',
  'projects/skyline/sources/done',
  'projects/skyline',
  'wiki/concepts',
  'wiki/entities',
  'wiki/meta',
  'wiki',
  'prompts',
  '',
];

describe('shortFolderLabel', () => {
  it('labels the root folder with the vault name', () => {
    expect(shortFolderLabel('', ATM_FOLDERS, 'Beta')).toBe('Beta');
  });

  it('keeps the last two segments for a folder nested under a shared top segment', () => {
    expect(shortFolderLabel('projects/meridian/concepts', ATM_FOLDERS, 'Beta')).toBe('meridian/concepts');
  });

  it('keeps a two-segment folder as is when nothing collides', () => {
    expect(shortFolderLabel('wiki/entities', ATM_FOLDERS, 'Beta')).toBe('wiki/entities');
  });

  it('returns a single-segment folder unchanged', () => {
    expect(shortFolderLabel('prompts', ATM_FOLDERS, 'Beta')).toBe('prompts');
    expect(shortFolderLabel('wiki', ATM_FOLDERS, 'Beta')).toBe('wiki');
  });

  it('walks back one more segment when two folders collide after trimming to two segments', () => {
    const siblings = ['a/shared/leaf', 'b/shared/leaf'];
    const labelA = shortFolderLabel('a/shared/leaf', siblings, 'V');
    const labelB = shortFolderLabel('b/shared/leaf', siblings, 'V');
    expect(labelA).not.toBe(labelB);
    expect(labelA).toBe('a/shared/leaf');
    expect(labelB).toBe('b/shared/leaf');
  });

  it('resolves the real collision in Beta: both sources/done groups walk back to differ', () => {
    const meridianDone = shortFolderLabel('projects/meridian/sources/done', ATM_FOLDERS, 'Beta');
    const skylineDone = shortFolderLabel('projects/skyline/sources/done', ATM_FOLDERS, 'Beta');
    expect(meridianDone).not.toBe(skylineDone);
    expect(meridianDone).toBe('meridian/sources/done');
    expect(skylineDone).toBe('skyline/sources/done');
  });

  it('produces a unique label for every folder in Beta\'s real folder list', () => {
    const labels = ATM_FOLDERS.map((f) => shortFolderLabel(f, ATM_FOLDERS, 'Beta'));
    expect(new Set(labels).size).toBe(labels.length);
  });
});
