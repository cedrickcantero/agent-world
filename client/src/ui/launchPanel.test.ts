// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { LaunchPanel, validateLaunch } from './launchPanel.js';

describe('validateLaunch', () => {
  it('requires a directory and a prompt', () => {
    expect(validateLaunch({ cwd: '', prompt: 'x' })).toMatch(/director/i);
    expect(validateLaunch({ cwd: '/w', prompt: '   ' })).toMatch(/prompt/i);
    expect(validateLaunch({ cwd: '/w', prompt: 'do it' })).toBeNull();
  });
});

describe('LaunchPanel', () => {
  it('opens, sends a well formed agent:launch, and closes', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const send = vi.fn();
    const p = new LaunchPanel(root, { send } as any);
    p.open({ cwd: '/w/demo' });
    expect(p.isOpen).toBe(true);
    (root.querySelector('[name=cwd]') as HTMLInputElement).value = '/w/demo';
    (root.querySelector('[name=prompt]') as HTMLTextAreaElement).value = 'run the tests';
    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'agent:launch', cwd: '/w/demo', prompt: 'run the tests', permissionMode: 'default',
    }));
    expect(p.isOpen).toBe(false);
  });

  it('does not send and shows a reason when the prompt is empty', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const send = vi.fn();
    const p = new LaunchPanel(root, { send } as any);
    p.open({ cwd: '/w/demo' });
    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(send).not.toHaveBeenCalled();
    expect(root.textContent).toMatch(/prompt/i);
    expect(p.isOpen).toBe(true);
  });

  // On a first run the directory is empty and not yet remembered, so submitting with a prompt
  // already typed is the likely first experience of the feature: re-rendering with defaults threw
  // away everything the user had just written.
  it('keeps the prompt, model and permission mode when validation fails', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const send = vi.fn();
    const p = new LaunchPanel(root, { send } as any);
    p.open();
    (root.querySelector('[name=cwd]') as HTMLInputElement).value = '';
    (root.querySelector('[name=prompt]') as HTMLTextAreaElement).value = 'the prompt I spent a while on';
    (root.querySelector('[name=model]') as HTMLSelectElement).value = 'claude-opus-5';
    (root.querySelector('[name=permissionMode]') as HTMLSelectElement).value = 'plan';
    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    expect(send).not.toHaveBeenCalled();
    expect(root.textContent).toMatch(/director/i);
    expect((root.querySelector('[name=prompt]') as HTMLTextAreaElement).value).toBe('the prompt I spent a while on');
    expect((root.querySelector('[name=model]') as HTMLSelectElement).value).toBe('claude-opus-5');
    expect((root.querySelector('[name=permissionMode]') as HTMLSelectElement).value).toBe('plan');
    p.destroy();
    root.remove();
  });

  it('keeps a typed directory when the prompt is the missing one', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const p = new LaunchPanel(root, { send: vi.fn() } as any);
    p.open();
    (root.querySelector('[name=cwd]') as HTMLInputElement).value = '/w/typed-by-hand';
    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect((root.querySelector('[name=cwd]') as HTMLInputElement).value).toBe('/w/typed-by-hand');
    p.destroy();
    root.remove();
  });

  it('never offers bypassPermissions', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const p = new LaunchPanel(root, { send: vi.fn() } as any);
    p.open();
    const values = [...root.querySelectorAll('[name=permissionMode] option')].map((o) => (o as HTMLOptionElement).value);
    expect(values).toEqual(['default', 'acceptEdits', 'plan']);
  });
});
