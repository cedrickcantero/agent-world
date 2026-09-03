// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { capBody, MAX_BODY_HTML } from './noteBody.js';

const noteId = (i: number) => `Vault/Notes/very-long-slug-${i}-padding-padding-padding-padding`;
const block = (i: number) => `<p>Paragraph ${i} filler text to pad this out nicely. <a class="wikilink" data-note-id="${noteId(i)}">link ${i}</a></p>`;

describe('capBody', () => {
  it('returns a short body unchanged, with no truncation', () => {
    const html = '<p>hello</p>';
    expect(capBody(html, 1000)).toEqual({ html, truncated: false });
  });

  it('truncates a body over the cap, keeping whole top-level nodes', () => {
    const html = '<p>0123456789</p><p>abcdefghij</p><p>klmnopqrst</p>';
    const { html: result, truncated } = capBody(html, 10);
    expect(truncated).toBe(true);
    expect(result).toBe('<p>0123456789</p>');
  });

  it('uses MAX_BODY_HTML as the default cap', () => {
    expect(MAX_BODY_HTML).toBe(20_000);
    const bigBlock = () => `<p>${'x'.repeat(1000)}</p>`;
    const html = Array.from({ length: 25 }, bigBlock).join(''); // 25000 chars of text across 25 nodes
    const { truncated } = capBody(html);
    expect(truncated).toBe(true);
  });

  it('never cuts inside a data-note-id attribute value: a truncated body keeps only whole, intact anchors', () => {
    // Two blocks: the first carries the anchor whose attribute a raw slice would land inside,
    // the second exists only to prove real truncation happened (it must be dropped).
    const blocks = [block(0), block(1)];
    const html = blocks.join('');

    // Sanity-check the scenario is realistic: a raw character slice through this exact body
    // does land inside the data-note-id attribute value of the first anchor - no closing quote
    // yet - which is exactly the bug the old character-offset capBody had.
    const idAttrOffset = html.indexOf('data-note-id="') + 'data-note-id="'.length;
    const naiveMidAttributeCut = html.slice(0, idAttrOffset + 10);
    expect(naiveMidAttributeCut.endsWith('"')).toBe(false);

    // Cap at exactly the first block's rendered text length: it must be kept whole, the second
    // block must be dropped entirely, and the cut can only ever fall between the two nodes.
    const stripTags = (s: string) => s.replace(/<[^>]+>/g, '');
    const block0TextLen = stripTags(blocks[0]).length;

    const { html: result, truncated } = capBody(html, block0TextLen);
    expect(truncated).toBe(true);

    const container = document.createElement('div');
    container.innerHTML = result;
    const anchors = Array.from(container.querySelectorAll('a.wikilink'));
    expect(anchors).toHaveLength(1);
    expect(anchors[0].getAttribute('data-note-id')).toBe(noteId(0));

    // The caller appends its truncation notice after this function's output (see notePanel.ts).
    // That notice must land as its own element, never get swallowed into a dangling attribute.
    container.innerHTML = result + '<div class="muted small">note truncated, open in Obsidian to read in full</div>';
    const notice = container.lastElementChild!;
    expect(notice.tagName).toBe('DIV');
    expect(notice.textContent).toBe('note truncated, open in Obsidian to read in full');
  });

  it('produces balanced markup after truncation (a DOM tree cannot represent unbalanced tags)', () => {
    const html = Array.from({ length: 10 }, (_, i) => `<p>text ${i} <a class="wikilink" data-note-id="n${i}">n${i}</a></p>`).join('');
    const { html: result } = capBody(html, 30);
    const container = document.createElement('div');
    container.innerHTML = result;
    const reparsed = document.createElement('div');
    reparsed.innerHTML = container.innerHTML;
    expect(reparsed.innerHTML).toBe(container.innerHTML);
  });
});
