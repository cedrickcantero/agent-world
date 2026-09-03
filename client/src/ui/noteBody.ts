// A note body rendered through the server's markdown pipeline can be enormous - a real personal
// wiki log observed at 171747 characters - and injecting all of it into a 320px panel is slow and
// produces an absurdly tall scroll column. Cap it at a sensible length; the caller is expected to
// add a short "truncated" notice, since the Obsidian footer link remains the way to read it whole.
export const MAX_BODY_HTML = 20_000;

// Truncating rendered markdown by a raw character-offset slice is unsafe: real note bodies are
// dense with `<a class="wikilink" data-note-id="...">` anchors, so a blind cut can land inside a
// quoted attribute value. That leaves an unterminated attribute, and the HTML parser then folds
// whatever follows - including the caller's own truncation notice - into that dangling attribute
// value, producing a garbled anchor whose data-note-id is nonsense and swallowing real content.
//
// Parse the full body into a detached container instead (an element never inserted into the
// document; setting innerHTML still runs the browser's HTML parser, which balances the markup
// before anything is removed). Then keep only whole top-level nodes, accumulating their text
// length until the cap is reached, and read the container back out. The cut can only ever land
// between nodes, never inside one, so the result is always well-formed.
//
// This needs a real DOM, which is why it lives here rather than in format.ts (kept environment
// free so its tests run under plain node); this module's own tests opt into a jsdom environment.
export function capBody(html: string, max = MAX_BODY_HTML): { html: string; truncated: boolean } {
  // A body's total text length can never exceed its raw HTML length (markup only adds
  // characters beyond the text), so this is a safe, cheap short-circuit for the common
  // under-cap case that avoids parsing every note body that does not need truncating.
  if (html.length <= max) return { html, truncated: false };

  const container = document.createElement('div');
  container.innerHTML = html;
  const children = Array.from(container.childNodes);

  let total = 0;
  let cutFrom = -1;
  for (let i = 0; i < children.length; i++) {
    if (total >= max) { cutFrom = i; break; }
    total += children[i].textContent?.length ?? 0;
  }
  if (cutFrom === -1) return { html, truncated: false }; // raw HTML was long, but rendered text never reached the cap

  for (let i = children.length - 1; i >= cutFrom; i--) container.removeChild(children[i]);
  return { html: container.innerHTML, truncated: true };
}
