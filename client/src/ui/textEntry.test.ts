// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { isOverlayPanelOpen, isTextEntryFocused } from './textEntry.js';

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; document.body.focus(); });

function mount<T extends HTMLElement>(el: T): T {
  document.body.appendChild(el);
  made.push(el);
  return el;
}

describe('isTextEntryFocused', () => {
  it('is true while an input is focused', () => {
    const el = mount(document.createElement('input'));
    el.focus();
    expect(isTextEntryFocused()).toBe(true);
  });

  it('is true while a textarea is focused', () => {
    const el = mount(document.createElement('textarea'));
    el.focus();
    expect(isTextEntryFocused()).toBe(true);
  });

  it('is true while a select is focused', () => {
    const el = mount(document.createElement('select'));
    el.focus();
    expect(isTextEntryFocused()).toBe(true);
  });

  it('is true while a contenteditable element is focused', () => {
    const el = mount(document.createElement('div'));
    el.setAttribute('contenteditable', 'true');
    el.tabIndex = 0;
    el.focus();
    expect(isTextEntryFocused()).toBe(true);
  });

  it('is false for contenteditable="false" and for a plain focusable element', () => {
    const off = mount(document.createElement('div'));
    off.setAttribute('contenteditable', 'false');
    off.tabIndex = 0;
    off.focus();
    expect(isTextEntryFocused()).toBe(false);

    const plain = mount(document.createElement('div'));
    plain.tabIndex = 0;
    plain.focus();
    expect(isTextEntryFocused()).toBe(false);
  });

  it('is false when nothing but the body has focus', () => {
    const el = mount(document.createElement('input'));
    el.focus();
    el.blur();
    expect(isTextEntryFocused()).toBe(false);
  });
});

// An overlay panel on screen suppresses the world whatever has focus. The history panel's tab
// buttons are the first focusable non-text controls any overlay in this app has put up, and
// clicking one (the only way to reach two of the three tabs) parks focus on a <button>, which the
// tag check above calls false: WASD, Space and Escape all came back to life behind an open panel,
// and Escape reached both the panel's own handler and WorldScene's, closing two things at once.
describe('isTextEntryFocused with an overlay panel open', () => {
  const overlay = (className: string) => {
    const el = mount(document.createElement('div'));
    el.className = className;
    return el;
  };

  it('is true while the history panel is open, whatever has focus', () => {
    const panel = overlay('history-panel');
    const button = document.createElement('button');
    panel.appendChild(button);
    button.focus();
    expect(document.activeElement).toBe(button);
    expect(isTextEntryFocused()).toBe(true);
  });

  it('is true while the roster is open with nothing focused at all', () => {
    overlay('roster-panel');
    expect(document.activeElement).toBe(document.body);
    expect(isTextEntryFocused()).toBe(true);
  });

  // The panels exist in the DOM only while open, so removing one has to hand the world back: a
  // suppression that outlived the panel would leave the map permanently unresponsive.
  it('is false again once the panel is removed', () => {
    const panel = overlay('history-panel');
    expect(isTextEntryFocused()).toBe(true);
    panel.remove();
    expect(isTextEntryFocused()).toBe(false);
  });

  // The agent panel is a dock you are meant to keep walking around with, and the launch modal
  // holds focus in one of its own fields whenever that matters. Neither is an overlay for this
  // purpose, and treating the launch modal as one would suppress the key that proves `/` is bound.
  it('ignores the agent panel and the launch modal', () => {
    const agent = mount(document.createElement('aside'));
    agent.id = 'panel';
    const launch = mount(document.createElement('div'));
    launch.id = 'launch-panel';
    expect(isOverlayPanelOpen()).toBe(false);
    expect(isTextEntryFocused()).toBe(false);
  });
});
