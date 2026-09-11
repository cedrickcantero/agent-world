// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { showToast } from './toast.js';

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; vi.useRealTimers(); });

function ui() {
  const el = document.createElement('div');
  el.id = 'ui';
  document.body.appendChild(el);
  made.push(el);
  return el;
}

describe('showToast', () => {
  it('puts the message on screen and takes it away again', () => {
    vi.useFakeTimers();
    const host = ui();
    showToast('not while replay is open');
    expect(host.querySelector('.toast')?.textContent).toBe('not while replay is open');
    vi.advanceTimersByTime(4000);
    expect(host.querySelector('.toast')).toBeNull();
  });

  // A message can carry a server string or an agent's name, neither of which this app authored.
  it('renders markup in a message as text rather than as markup', () => {
    ui();
    showToast('<img src=x onerror=alert(1)>');
    const el = document.querySelector('.toast')!;
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('does nothing when there is no ui host to put it in', () => {
    expect(() => showToast('nowhere to go')).not.toThrow();
    expect(document.querySelector('.toast')).toBeNull();
  });
});
