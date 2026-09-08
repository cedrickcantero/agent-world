// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Store } from '../state/store.js';
import { RosterPanel } from './roster.js';
import { HistoryPanel } from './history.js';
import { exclusiveOpen } from './exclusivePanels.js';

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

// Real panels over a real Store, the same wiring main.ts builds: exclusiveOpen only earns its
// keep if it actually closes the other panel's DOM, not a stub that already knows the answer.
function harness() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const store = new Store();
  const roster = new RosterPanel(root, store, vi.fn());
  const history = new HistoryPanel(root, store, vi.fn());
  const openRoster = exclusiveOpen(roster, [history], (opts?: { needyOnly?: boolean }) => roster.toggle(opts));
  const openHistory = exclusiveOpen(history, [roster], () => history.toggle());
  return { root, roster, history, openRoster, openHistory };
}

describe('exclusiveOpen', () => {
  it('closes an open roster when the history panel opens', () => {
    const { root, roster, history, openRoster, openHistory } = harness();
    openRoster();
    expect(roster.open).toBe(true);
    openHistory();
    expect(history.open).toBe(true);
    expect(roster.open).toBe(false);
    expect(root.querySelector('.roster-panel')).toBeNull();
  });

  it('closes an open history panel when the roster opens', () => {
    const { root, roster, history, openRoster, openHistory } = harness();
    openHistory();
    expect(history.open).toBe(true);
    openRoster();
    expect(roster.open).toBe(true);
    expect(history.open).toBe(false);
    expect(root.querySelector('.history-panel')).toBeNull();
  });

  // Calling the wrapped open on an already-open panel is that panel's own toggle-to-close, not a
  // fresh open: it must not reach out and close a sibling the user never touched.
  it('does not touch the other panel when toggling the same one closed', () => {
    const { roster, history, openRoster, openHistory } = harness();
    openHistory();
    openRoster();
    expect(roster.open).toBe(true);
    expect(history.open).toBe(false);
    openRoster();
    expect(roster.open).toBe(false);
    expect(history.open).toBe(false);
  });
});
