// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { isTextEntryFocused } from './textEntry.js';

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
