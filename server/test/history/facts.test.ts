import { describe, it, expect } from 'vitest';
import * as L from '../fixtures/lines.js';
import { factsFromLine, foldFacts } from '../../src/history/facts.js';

const CWD = '/Users/me/Workspace/warehouse-tools';

describe('factsFromLine', () => {
  // The finding this module exists for. parseEntry recognises user, assistant and custom-title
  // only, and an attachment record is where a real transcript states its cwd, branch and time.
  it('reads cwd, branch and timestamp from an attachment record', () => {
    const facts = factsFromLine(L.attachmentCwd);
    expect(facts).toMatchObject({
      cwd: CWD,
      gitBranch: 'staging',
      at: Date.parse('2026-09-02T01:29:00.000Z'),
    });
  });

  it('reads the model from an assistant record message', () => {
    expect(factsFromLine(L.assistantText)?.model).toBe('claude-fable-5-1');
  });

  it('reads the title from a custom-title record and nowhere else', () => {
    expect(factsFromLine(L.customTitle)?.title).toBe('Host console rebuild');
    expect(factsFromLine(L.userPrompt)?.title).toBeUndefined();
  });

  it('reads a branch from a user record too, since a user record states one', () => {
    expect(factsFromLine(L.userPrompt)?.gitBranch).toBe('staging');
  });

  // Chunks are byte slices, so both ends of every transcript over 64KB are fragments. This is the
  // normal case, not an error, and it must never throw.
  it('returns null for a line that is not JSON, rather than throwing', () => {
    expect(factsFromLine('{"type":"user","mess')).toBeNull();
    expect(factsFromLine('nonsense')).toBeNull();
    expect(factsFromLine('[1,2,3]')).toBeNull();
    expect(factsFromLine('"a string"')).toBeNull();
  });

  it('treats an unparseable timestamp as no timestamp rather than NaN', () => {
    expect(factsFromLine(JSON.stringify({ type: 'user', timestamp: 'soon' }))?.at).toBeUndefined();
  });

  it('treats empty strings as absent, so a later record can still answer', () => {
    const facts = factsFromLine(JSON.stringify({ type: 'attachment', cwd: '', gitBranch: '' }));
    expect(facts).toEqual({});
  });

  it('states nothing for a record carrying none of the fields', () => {
    expect(factsFromLine(L.queueOp)).toMatchObject({ at: Date.parse('2026-09-02T01:21:11.653Z') });
    expect(factsFromLine(JSON.stringify({ type: 'queue-operation' }))).toEqual({});
  });
});

describe('foldFacts', () => {
  it('takes the first value stated for each field', () => {
    const facts = foldFacts([L.queueOp, L.attachmentCwd, L.userPrompt]);
    expect(facts.at).toBe(Date.parse('2026-09-02T01:21:11.653Z'));
    expect(facts.cwd).toBe(CWD);
  });

  // Per field, not per record. No single record type states all five, and taking whatever the first
  // interesting record happens to carry drops a model or a branch the next line states plainly.
  it('fills each field from a different record when it has to', () => {
    const facts = foldFacts([L.customTitle, L.attachmentCwd, L.assistantText]);
    expect(facts.title).toBe('Host console rebuild');
    expect(facts.cwd).toBe(CWD);
    expect(facts.gitBranch).toBe('staging');
    expect(facts.model).toBe('claude-fable-5-1');
  });

  it('skips blank lines and fragments without losing what follows them', () => {
    const facts = foldFacts(['', '{"type":"user","mess', '   ', L.attachmentCwd]);
    expect(facts.cwd).toBe(CWD);
  });

  // How the indexer asks for the LAST timestamp in a chunk, which is what endedAt is.
  it('reversed, yields the last value rather than the first', () => {
    const lines = [L.userPrompt, L.assistantToolUse, L.assistantText];
    expect(foldFacts(lines).at).toBe(Date.parse('2026-09-02T01:30:00.000Z'));
    expect(foldFacts([...lines].reverse()).at).toBe(Date.parse('2026-09-02T01:33:00.000Z'));
  });

  it('keeps what it was seeded with', () => {
    const facts = foldFacts([L.attachmentCwd], { cwd: '/somewhere/else' });
    expect(facts.cwd).toBe('/somewhere/else');
    expect(facts.gitBranch).toBe('staging');
  });

  it('states nothing at all for a chunk of records that carry nothing', () => {
    expect(foldFacts(['{"type":"queue-operation"}', ''])).toEqual({});
  });
});
