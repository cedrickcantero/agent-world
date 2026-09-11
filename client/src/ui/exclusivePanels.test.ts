// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Store } from '../state/store.js';
import { RosterPanel } from './roster.js';
import { HistoryPanel } from './history.js';
import { Panel } from './panel.js';
import { alwaysExclusive, exclusiveOpen, type ClosablePanel } from './exclusivePanels.js';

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
  const history = new HistoryPanel(root, store, vi.fn(), vi.fn());
  // The agent panel joins the group as well, and the wiring here mirrors main.ts's line for line:
  // Panel's own `open` is the method that opens a target, so ClosablePanel's readonly boolean is
  // adapted onto `isOpen`, and the reverse direction goes through Panel.overlays rather than a
  // wrapper, because most of Panel's call sites are inside WorldScene where main.ts cannot reach.
  const panel = new Panel(root, store, { send: vi.fn() }, vi.fn());
  const agentPanel: ClosablePanel = { get open() { return panel.isOpen; }, close: () => panel.close() };
  const openRoster = exclusiveOpen(roster, [history, agentPanel], (opts?: { needyOnly?: boolean }) => roster.toggle(opts));
  const openHistory = exclusiveOpen(history, [roster, agentPanel], () => history.toggle());
  panel.overlays = [roster, history];
  return { root, roster, history, panel, openRoster, openHistory };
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

// The history panel is 340px wide at right: 10px with z-index 5; #panel is 320px at right: 0 with
// no z-index at all. An open history panel therefore covered all but 10px of the agent panel from
// y=40 down, permissions block included, and every path that opens an agent panel without going
// through the roster (a launch from the top bar, a desktop notification click, `N`, `E`) opened it
// underneath. Allow and Deny buttons behind last month's session list.
describe('the agent panel in the exclusive group', () => {
  it('closes an open history panel when an agent panel opens', () => {
    const { root, history, panel, openHistory } = harness();
    openHistory();
    panel.open({ kind: 'agent', id: 'a1' });
    expect(history.open).toBe(false);
    expect(root.querySelector('.history-panel')).toBeNull();
    expect(panel.isOpen).toBe(true);
  });

  it('closes an open roster when an agent panel opens', () => {
    const { root, roster, panel, openRoster } = harness();
    openRoster();
    panel.open({ kind: 'agent', id: 'a1' });
    expect(roster.open).toBe(false);
    expect(root.querySelector('.roster-panel')).toBeNull();
  });

  it('closes an open agent panel when the history panel opens over it', () => {
    const { panel, history, openHistory } = harness();
    panel.open({ kind: 'agent', id: 'a1' });
    openHistory();
    expect(history.open).toBe(true);
    expect(panel.isOpen).toBe(false);
  });

  it('closes an open agent panel when the roster opens over it', () => {
    const { panel, openRoster } = harness();
    panel.open({ kind: 'agent', id: 'a1' });
    openRoster();
    expect(panel.isOpen).toBe(false);
  });

  // panelAction's 'refetch' reopens the panel's own current target to re-request a note body that
  // was edited underneath it. That is a redraw, not the user opening something, and it must not
  // reach out and close a panel they had just opened.
  // Both of these open the history panel through its own toggle rather than through the group, on
  // purpose: the group is what makes the two never overlap, so going through it would close the
  // agent panel first and neither path below would be reached at all.
  it('leaves an overlay alone when the agent panel reopens the target it already shows', () => {
    const { panel, history } = harness();
    panel.open({ kind: 'note', id: 'Notes/a' });
    history.toggle();
    panel.open({ kind: 'note', id: 'Notes/a' });
    expect(history.open).toBe(true);
  });

  // close() routes through open(null), and a close that closed everything else in the group would
  // mean dismissing the agent panel also dismissed a panel the user had open in front of it.
  it('closes nothing else when the agent panel itself closes', () => {
    const { panel, history } = harness();
    panel.open({ kind: 'agent', id: 'a1' });
    history.toggle();
    panel.close();
    expect(history.open).toBe(true);
  });
});

describe('alwaysExclusive', () => {
  // exclusiveOpen's guard skips the closing when the panel is already open, which is right for a
  // toggle and wrong for replay: clicking a day bar always opens that day, and clicking a second
  // one while the bar is already up is an ordinary thing to do. Under the toggling guard that
  // second click closed nothing, so the history panel the day was clicked in stayed sitting over
  // the world it had just been asked to show.
  it('closes the others every time, not only on the first call', () => {
    const { history, openHistory } = harness();
    const opened: number[] = [];
    const openReplay = alwaysExclusive([history], (day: number) => { opened.push(day); });

    openHistory();
    expect(history.open).toBe(true);
    openReplay(1);
    expect(history.open).toBe(false);

    // The replay bar is up now. Reopen the panel and pick a second day: this is the exact sequence
    // that used to leave it covering the world.
    openHistory();
    expect(history.open).toBe(true);
    openReplay(2);
    expect(history.open).toBe(false);
    expect(opened).toEqual([1, 2]);
  });
});
