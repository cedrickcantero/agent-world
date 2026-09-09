import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptTailer } from '../../src/claude/tailer.js';

async function tmpFile(content: string) {
  const dir = await mkdtemp(join(tmpdir(), 'tailer-'));
  const p = join(dir, 't.jsonl');
  await writeFile(p, content);
  return p;
}

describe('TranscriptTailer', () => {
  it('returns all complete lines on first read and nothing on the second', async () => {
    const p = await tmpFile('{"a":1}\n{"a":2}\n');
    const t = new TranscriptTailer(p);
    expect(await t.readNew()).toEqual(['{"a":1}', '{"a":2}']);
    expect(await t.readNew()).toEqual([]);
  });
  it('buffers a partial trailing line until the newline arrives', async () => {
    const p = await tmpFile('{"a":1}\n{"a":');
    const t = new TranscriptTailer(p);
    expect(await t.readNew()).toEqual(['{"a":1}']);
    await appendFile(p, '2}\n');
    expect(await t.readNew()).toEqual(['{"a":2}']);
  });
  it('only reads appended bytes', async () => {
    const p = await tmpFile('x\n');
    const t = new TranscriptTailer(p);
    await t.readNew();
    await appendFile(p, 'y\n');
    await t.readNew();
    expect(t.bytesRead).toBe(4);
  });
  it('restarts when the file shrinks', async () => {
    const p = await tmpFile('one\ntwo\n');
    const t = new TranscriptTailer(p);
    await t.readNew();
    await writeFile(p, 'z\n');
    expect(await t.readNew()).toEqual(['z']);
  });
  it('returns empty for a missing file', async () => {
    const t = new TranscriptTailer('/nonexistent/x.jsonl');
    expect(await t.readNew()).toEqual([]);
  });
  it('reassembles a multi-byte UTF-8 character split across reads', async () => {
    const emoji = Buffer.from('\u{1F3BE}', 'utf8'); // tennis ball, 4 UTF-8 bytes
    const dir = await mkdtemp(join(tmpdir(), 'tailer-'));
    const p = join(dir, 't.jsonl');
    await writeFile(p, emoji.subarray(0, 2));
    const t = new TranscriptTailer(p);
    expect(await t.readNew()).toEqual([]);
    await appendFile(p, Buffer.concat([emoji.subarray(2), Buffer.from('\n')]));
    expect(await t.readNew()).toEqual(['\u{1F3BE}']);
  });
});
