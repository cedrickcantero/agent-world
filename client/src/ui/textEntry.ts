// Phaser keeps its key state up to date whatever the browser focus is, so every keystroke typed
// into the launch form or an agent's message box also reaches the game: the avatar walked while
// the user typed a prompt, and `e` opened a panel mid-word. Every place that reads game input
// asks this first, so the world holds still while the user is typing.
//
// document.activeElement is the whole question: an input, textarea or select is text entry by
// definition, and so is anything the page has made editable. isContentEditable is not implemented
// in jsdom (and is false for a detached node in some engines), so the attribute is the fallback:
// contenteditable with no value, or any value other than "false", means editable.
const TEXT_ENTRY_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export function isTextEntryFocused(doc: Document = document): boolean {
  const el = doc.activeElement as HTMLElement | null;
  if (!el || el === doc.body) return false;
  if (TEXT_ENTRY_TAGS.has(el.tagName)) return true;
  if (el.isContentEditable) return true;
  const attr = el.getAttribute?.('contenteditable');
  return attr !== null && attr !== undefined && attr.toLowerCase() !== 'false';
}
