import { describe, it, expect } from 'vitest';
import { isLocalImageSrc, isSafeHref, renderBody } from '../../src/vault/render.js';

describe('renderBody', () => {
  const resolve = (t: string) => (t === 'Factory55' ? 'Notes/wiki/entities/Factory55' : null);
  it('renders markdown and rewrites resolved wikilinks to anchors with data-note-id', () => {
    const html = renderBody('# Hi\nSee [[Factory55|the factory]].', resolve);
    expect(html).toContain('<h1>Hi</h1>');
    expect(html).toContain('<a class="wikilink" data-note-id="Notes/wiki/entities/Factory55">the factory</a>');
  });
  it('renders unresolved wikilinks as spans', () => {
    expect(renderBody('[[nope]]', resolve)).toContain('<span class="wikilink unresolved">nope</span>');
  });
  it('escapes html in link text', () => {
    expect(renderBody('[[Factory55|<b>x</b>]]', resolve)).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('escapes raw html embedded in the note body instead of passing it through live', () => {
    // Vaults are fed by a web-ingest workflow; a note can contain an untrusted <img onerror=...>
    // and the client injects this html via innerHTML, so raw HTML must never survive as markup.
    const html = renderBody('before <img src=x onerror="alert(1)"> after', resolve);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  });

  it('still renders a wikilink as a live anchor next to escaped raw html in the same note', () => {
    const html = renderBody('<img src=x onerror="alert(1)"> and [[Factory55|the factory]]', resolve);
    expect(html).not.toContain('<img');
    expect(html).toContain('<a class="wikilink" data-note-id="Notes/wiki/entities/Factory55">the factory</a>');
  });

  // Escaping raw HTML tokens is not enough: marked builds its own anchors and images from markdown
  // link syntax, and the client injects the result with innerHTML, so a javascript: link would run
  // script in the app's origin and a remote image would beacon the moment the panel opens.
  it('renders a javascript: link as inert text', () => {
    const html = renderBody('[click me](javascript:alert(1))', resolve);
    expect(html).not.toContain('<a href');
    expect(html.toLowerCase()).not.toContain('javascript:');
    expect(html).toContain('click me');
  });

  it('renders a javascript: link written with padding and mixed case as inert text', () => {
    const html = renderBody('[click me](\u0000\tJaVaScRiPt:alert(1))', resolve);
    expect(html).not.toContain('<a href');
    expect(html).toContain('click me');
  });

  it('renders an http link normally', () => {
    const html = renderBody('[docs](https://example.com/a?b=1)', resolve);
    expect(html).toContain('<a href="https://example.com/a?b=1">docs</a>');
  });

  it('renders a mailto link normally', () => {
    expect(renderBody('[mail](mailto:me@example.com)', resolve)).toContain('<a href="mailto:me@example.com">mail</a>');
  });

  it('does not emit a live img for a remote image source', () => {
    const html = renderBody('![tracker](http://evil.example/p.png)', resolve);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('tracker');
  });

  it('does not emit a live img for a protocol-relative image source', () => {
    const html = renderBody('![tracker](//evil.example/p.png)', resolve);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('evil.example');
  });

  it('keeps a vault-relative image as a local img with no remote source', () => {
    const html = renderBody('![diagram](assets/diagram.png)', resolve);
    expect(html).toContain('<img src="assets/diagram.png" alt="diagram">');
  });

  it('still renders a wikilink anchor alongside a blocked link and image', () => {
    const html = renderBody('[x](javascript:alert(1)) ![y](http://evil.example/p.png) [[Factory55]]', resolve);
    expect(html).toContain('<a class="wikilink" data-note-id="Notes/wiki/entities/Factory55">Factory55</a>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<a href');
  });
});

// Direct coverage of the two scheme guards, so the rules are pinned even where marked's own parser
// would have refused the link anyway.
describe('isSafeHref', () => {
  it('allows http, https, mailto and vault-relative targets', () => {
    expect(isSafeHref('https://example.com/a')).toBe(true);
    expect(isSafeHref('http://example.com/a')).toBe(true);
    expect(isSafeHref('mailto:me@example.com')).toBe(true);
    expect(isSafeHref('notes/other.md')).toBe(true);
    expect(isSafeHref('#heading')).toBe(true);
  });
  it('rejects a scheme hidden behind control characters, padding or mixed case', () => {
    expect(isSafeHref('javascript:alert(1)')).toBe(false);
    expect(isSafeHref('\u0000\tJaVaScRiPt:alert(1)')).toBe(false);
    expect(isSafeHref('java\nscript:alert(1)')).toBe(false);
    expect(isSafeHref('data:text/html,<script>x</script>')).toBe(false);
    expect(isSafeHref('file:///etc/passwd')).toBe(false);
    expect(isSafeHref('//evil.example/x')).toBe(false);
  });
});

describe('isLocalImageSrc', () => {
  it('accepts only vault-relative sources', () => {
    expect(isLocalImageSrc('assets/diagram.png')).toBe(true);
    expect(isLocalImageSrc('./a/b.png')).toBe(true);
    expect(isLocalImageSrc('http://evil.example/p.png')).toBe(false);
    expect(isLocalImageSrc('https://evil.example/p.png')).toBe(false);
    expect(isLocalImageSrc('//evil.example/p.png')).toBe(false);
    expect(isLocalImageSrc('data:image/png;base64,AAAA')).toBe(false);
  });
});
