import { describe, it, expect, vi } from 'vitest';
import { notifyMacOS } from '../../src/awareness/osascript.js';

describe('notifyMacOS', () => {
  it('asks osascript to display the notification', async () => {
    const run = vi.fn(async () => {});
    await notifyMacOS('demo-ab12 needs approval', { run });
    expect(run).toHaveBeenCalledTimes(1);
    const [args] = (run.mock.calls[0] as unknown as [string[]]);
    expect(args[0]).toBe('-e');
    expect(args[1]).toContain('display notification');
    expect(args[1]).toContain('demo-ab12 needs approval');
    expect(args[1]).toContain('Agent World');
  });

  // The text is an agent name the server did not choose, so it reaches AppleScript as data. A
  // quote in a name must not be able to close the string and run something else.
  it('escapes quotes and backslashes in the text', async () => {
    const run = vi.fn(async () => {});
    await notifyMacOS('a "quoted" \\ name', { run });
    const [args] = (run.mock.calls[0] as unknown as [string[]]);
    expect(args[1]).toContain('a \\"quoted\\" \\\\ name');
  });

  // A failing notifier must never take the server down with it, and must not shout once per event.
  it('warns once and resolves when osascript fails', async () => {
    const run = vi.fn(async () => { throw new Error('not found'); });
    const warn = vi.fn();
    await notifyMacOS('one', { run, warn });
    await notifyMacOS('two', { run, warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('not found');
  });
});
