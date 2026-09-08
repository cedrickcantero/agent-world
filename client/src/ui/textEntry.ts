// Phaser keeps its key state up to date whatever the browser focus is, so every keystroke typed
// into the launch form or an agent's message box also reaches the game: the avatar walked while
// the user typed a prompt, and `e` opened a panel mid-word. Every place that reads game input
// asks this first, so the world holds still while the user is typing.
//
// The name is narrower than what this now answers, which is "should the world ignore input right
// now". Focused text entry is one reason; an open overlay panel is the other (see below). The name
// stayed because every call site imports it from client/src/game, which is outside the remit of
// the change that added the second reason.
//
// document.activeElement is the whole question for the first half: an input, textarea or select is
// text entry by definition, and so is anything the page has made editable. isContentEditable is
// not implemented in jsdom (and is false for a detached node in some engines), so the attribute is
// the fallback: contenteditable with no value, or any value other than "false", means editable.
const TEXT_ENTRY_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

// The overlay panels that open, are read, and are dismissed: the roster and the history panel.
// They exist in the DOM only while open, so their presence IS their open state.
//
// Deliberately not #panel or #launch-panel. The agent panel is a dock that lives alongside the
// world rather than in front of it, and you are meant to keep walking around with it up. The
// launch modal already holds focus in one of its own fields whenever it matters, and treating its
// mere presence as suppression would break the check that proves `/` is bound at all (see
// roster.spec.ts: type into the launch form, blur the field, press `/`, expect the roster).
const OVERLAY_PANELS = '.roster-panel, .history-panel';

/**
 * Whether an overlay panel is on screen.
 *
 * This is a suppression condition in its own right, not a proxy for focus. The history panel's
 * three tabs are the first focusable non-text controls any overlay in this app has put on screen,
 * and clicking one -- the only way to reach two of the three tabs -- leaves focus on a <button>.
 * The tag check above says false for a button, so every world key came back to life underneath an
 * open panel: WASD walked the avatar around behind it, Space re-centred the camera, and Escape hit
 * both the panel's own handler and WorldScene's `this.panel?.close()`, so one Escape closed two
 * different things depending on which tab you were looking at.
 *
 * stopPropagation on the panel would not have helped: WorldScene polls Phaser's key state on its
 * own frame loop rather than listening for DOM events, so there is no event of ours to stop.
 */
export function isOverlayPanelOpen(doc: Document = document): boolean {
  return doc.querySelector(OVERLAY_PANELS) !== null;
}

export function isTextEntryFocused(doc: Document = document): boolean {
  if (isOverlayPanelOpen(doc)) return true;
  const el = doc.activeElement as HTMLElement | null;
  if (!el || el === doc.body) return false;
  if (TEXT_ENTRY_TAGS.has(el.tagName)) return true;
  if (el.isContentEditable) return true;
  const attr = el.getAttribute?.('contenteditable');
  return attr !== null && attr !== undefined && attr.toLowerCase() !== 'false';
}
