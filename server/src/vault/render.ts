import { marked } from 'marked';

function esc(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Schemes a note may link to. Everything else (javascript:, data:, vbscript:, file: and friends)
// renders as plain text, because the rendered body is injected with innerHTML and an anchor the
// user clicks would run in the app's own origin.
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// URLs are compared after stripping the C0 control characters and spaces browsers ignore when they
// parse a URL, so "java\tscript:..." cannot slip past a plain prefix test.
function normalize(href: string): string {
  return href.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
}

export function isSafeHref(href: string): boolean {
  const h = normalize(href);
  const m = SCHEME.exec(h);
  if (!m) return !h.startsWith('//');  // vault-relative or in-page target, same origin by definition
  return SAFE_SCHEMES.has(m[0]);
}

// An image is fetched with no click, so a remote src beacons (IP, user agent, "this note was
// opened at this time") the moment the panel renders. Only vault-relative paths survive.
export function isLocalImageSrc(src: string): boolean {
  const s = normalize(src);
  return !SCHEME.test(s) && !s.startsWith('//');
}

// Vault content is fed by a web-ingest workflow and is not fully trusted: raw HTML written (or
// pasted) into a note must not execute as live markup once the client injects the rendered body
// with innerHTML. Override marked's HTML token renderer globally so any raw HTML embedded in a
// note shows up as visible escaped text instead of being emitted verbatim. This module is the
// only marked consumer in the server, so registering the override once here at import time is
// safe and applies everywhere marked is used.
marked.use({
  renderer: {
    html({ text }) {
      return esc(text);
    },
    // marked builds anchors and images out of markdown syntax itself, so they are never html
    // tokens and the override above never sees them. Both need their own guard.
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      if (!isSafeHref(href)) return text;
      return `<a href="${esc(href)}"${title ? ` title="${esc(title)}"` : ''}>${text}</a>`;
    },
    image({ href, title, text }) {
      if (!isLocalImageSrc(href)) return `<span class="image-blocked">${esc(text)}</span>`;
      return `<img src="${esc(href)}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ''}>`;
    },
  },
});

const WIKILINK = /(!?)\[\[([^\]\|#]+)(#[^\]\|]*)?(?:\|([^\]]*))?\]\]/g;

// Delimiter for the wikilink placeholders below. NUL is not whitespace, so CommonMark's
// leading/trailing-space trim at paragraph boundaries cannot strip it (plain spaces would not
// survive a wikilink that is the entire content of a paragraph), and a run of digits between NUL
// bytes cannot be mistaken for an HTML tag, so marked's html tokenizer never touches it. They are
// written as \0 escapes, not literal NUL bytes: a literal NUL makes git treat this whole module as
// binary, and a security sensitive file that shows up as "Binary files differ" is never reviewed.
const PLACEHOLDER = (i: number) => `\0WLINK${i}\0`;
const PLACEHOLDER_RE = /\0WLINK(\d+)\0/g;

export function renderBody(markdown: string, resolve: (target: string) => string | null): string {
  // The wikilink anchors below are HTML this function generates itself, not note content, so they
  // must keep working through the escaping override above. Substitute each wikilink for an opaque
  // placeholder before marked ever sees it, then restore the real anchor markup after marked has
  // rendered everything else.
  const placeholders: string[] = [];
  const pre = markdown.replace(WIKILINK, (_m, _embed, target: string, _heading: string | undefined, alias: string | undefined) => {
    const t = target.trim();
    const label = esc((alias ?? t).trim());
    const id = resolve(t);
    const html = id
      ? `<a class="wikilink" data-note-id="${esc(id)}">${label}</a>`
      : `<span class="wikilink unresolved">${label}</span>`;
    const i = placeholders.push(html) - 1;
    return PLACEHOLDER(i);
  });
  const rendered = marked.parse(pre, { async: false }) as string;
  return rendered.replace(PLACEHOLDER_RE, (_m, i: string) => placeholders[Number(i)]);
}
