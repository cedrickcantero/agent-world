// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Agent, WorldEvent } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { RosterPanel, describeEvent, agoLabel } from './roster.js';

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', kind: 'session', name: 'demo-ab12', project: 'demo', cwd: '/w/demo',
  startedAt: 0, lastActivityAt: 0, status: 'working', tail: [], tasks: [],
  messageable: false, owned: false, spriteIndex: 0, position: { x: 0, y: 0 }, ...over,
});

const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: 0, ...over,
});

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

// A real Store, not a stub: the roster reads its agent list from one and has to re-render on the
// store's own listener list as well as on the event store's, and only a real Store emits both the
// way the running app does.
function harness(agents: Agent[] = []) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const store = new Store();
  store.state.agents = [...agents];
  const onTravel = vi.fn();
  const panel = new RosterPanel(root, store, onTravel);
  return { root, store, events: store.events, onTravel, panel };
}

describe('describeEvent', () => {
  it('says what happened in words a person reads, not the event kind', () => {
    expect(describeEvent(event({ kind: 'permission:requested', tool: 'Bash' }))).toBe('needs approval for Bash');
    expect(describeEvent(event({ kind: 'turn:ended' }))).toBe('is waiting for you');
    expect(describeEvent(event({ kind: 'session:ended' }))).toBe('finished');
    expect(describeEvent(event({ kind: 'agent:stalled' }))).toBe('stalled with work left');
  });

  it('names no tool when a permission event carries none', () => {
    expect(describeEvent(event({ kind: 'permission:requested' }))).toBe('needs approval');
  });
});

describe('agoLabel', () => {
  it('is coarse on purpose', () => {
    expect(agoLabel(0, 5000)).toBe('5s');
    expect(agoLabel(0, 120000)).toBe('2m');
    expect(agoLabel(0, 7200000)).toBe('2h');
  });

  // Guarding on raw seconds while displaying separately rounded minutes produced "60m", which reads
  // as an hour without saying so.
  it('never renders sixty of a smaller unit', () => {
    expect(agoLabel(0, 3_599_000)).toBe('1h');
    expect(agoLabel(0, 59_600)).toBe('1m');
  });
});

describe('RosterPanel', () => {
  it('renders needy rows above the rest', () => {
    const { root, events, panel } = harness([agent({ id: 'a1' }), agent({ id: 'a2', name: 'quiet-one' })]);
    events.add(event({ agentId: 'a1' }));
    panel.toggle();
    expect(root.querySelectorAll('.roster-row.needy')).toHaveLength(1);
    expect(root.querySelectorAll('.roster-row.other')).toHaveLength(1);
    const rows = [...root.querySelectorAll('.roster-row')];
    expect(rows[0].classList.contains('needy')).toBe(true);
  });

  it('travels and marks the row read when a needy row is clicked', () => {
    const { root, events, onTravel, panel } = harness([agent({ id: 'a9' })]);
    events.add(event({ id: 'e9', agentId: 'a9' }));
    panel.toggle();
    (root.querySelector('.roster-row.needy') as HTMLElement).click();
    expect(onTravel).toHaveBeenCalledWith('a9');
    expect(events.unread()).toBe(0);
  });

  it('travels when a plain agent row is clicked', () => {
    const { root, onTravel, panel } = harness([agent({ id: 'a2' })]);
    panel.toggle();
    (root.querySelector('.roster-row.other') as HTMLElement).click();
    expect(onTravel).toHaveBeenCalledWith('a2');
  });

  // The server replays recent events on reconnect, so a row can name an agent that has left. It
  // still counts toward the pill, so clicking it has to clear it, but travelling to it is
  // meaningless and used to open an empty panel.
  it('marks a dead row read without travelling', () => {
    const { root, events, onTravel, panel } = harness([]);
    events.add(event({ id: 'e-ghost', agentId: 'ghost' }));
    panel.toggle();
    const row = root.querySelector('.roster-row.needy') as HTMLElement;
    expect(row.classList.contains('dead')).toBe(true);
    row.click();
    expect(onTravel).not.toHaveBeenCalled();
    expect(events.unread()).toBe(0);
  });

  it('narrows the list as the filter is typed', () => {
    const { root, panel } = harness([agent({ id: 'a1', name: 'pickle-99' }), agent({ id: 'a2', name: 'world-11' })]);
    panel.toggle();
    const input = root.querySelector('.roster-filter') as HTMLInputElement;
    input.value = 'pickle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelectorAll('.roster-row')).toHaveLength(1);
  });

  it('says so rather than rendering an empty box when nothing matches', () => {
    const { root, panel } = harness([agent()]);
    panel.toggle();
    const input = root.querySelector('.roster-filter') as HTMLInputElement;
    input.value = 'zzz';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.textContent).toContain('No agent matches');
  });

  it('says so when there is nobody at all', () => {
    const { root, panel } = harness([]);
    panel.toggle();
    expect(root.textContent).toContain('Nobody here');
  });

  // The attention pill's job has not changed: it is about the backlog, not the roster.
  it('shows only the needy section when opened needy-only', () => {
    const { root, events, panel } = harness([agent({ id: 'a1' }), agent({ id: 'a2' })]);
    events.add(event({ agentId: 'a1' }));
    panel.toggle({ needyOnly: true });
    expect(root.querySelectorAll('.roster-row.other')).toHaveLength(0);
    expect(root.querySelectorAll('.roster-row.needy')).toHaveLength(1);
  });

  it('closes when toggled twice', () => {
    const { root, panel } = harness();
    panel.toggle();
    panel.toggle();
    expect(root.querySelector('.roster-panel')).toBeNull();
  });

  it('re-renders while open when an event arrives behind it', () => {
    const { root, events, panel } = harness([agent({ id: 'a1' })]);
    panel.toggle();
    expect(root.querySelectorAll('.roster-row.needy')).toHaveLength(0);
    events.add(event({ agentId: 'a1' }));
    expect(root.querySelectorAll('.roster-row.needy')).toHaveLength(1);
  });

  // The bug this guards: rebuilding the input on every render destroyed its focus, so you got one
  // character in and then the field went dead. Two sequential keystrokes is the smallest case that
  // shows it, and a one-shot value assignment does not.
  it('keeps focus and the typed value across keystrokes', () => {
    const { root, panel } = harness([agent({ id: 'a1', name: 'pickle-99' })]);
    panel.toggle();
    const input = root.querySelector('.roster-filter') as HTMLInputElement;
    input.focus();
    for (const value of ['p', 'pi']) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(value);
    }
    expect(root.querySelectorAll('.roster-row')).toHaveLength(1);
  });
  // The roster's rows come from store.state.agents, which changes on the Store's own listener list
  // and not on the event store's. Wired to only one of the two, an open roster went stale: a row
  // for an agent that had exited stayed there looking live, and clicking it called travel for a
  // sprite that no longer existed, so nothing happened at all.
  it('drops a row while open when its agent leaves the world', () => {
    const { root, store, panel } = harness([agent({ id: 'a1' }), agent({ id: 'a2', name: 'quiet-one' })]);
    panel.toggle();
    expect(root.querySelectorAll('.roster-row')).toHaveLength(2);
    store.apply({ type: 'agent:remove', id: 'a2' });
    expect(root.querySelectorAll('.roster-row')).toHaveLength(1);
    expect(root.textContent).not.toContain('quiet-one');
  });

  it('shows a row while open for an agent that has just launched', () => {
    const { root, store, panel } = harness([agent({ id: 'a1' })]);
    panel.toggle();
    store.apply({ type: 'agent:upsert', agent: agent({ id: 'a2', name: 'brand-new' }) });
    expect(root.querySelectorAll('.roster-row')).toHaveLength(2);
    expect(root.textContent).toContain('brand-new');
  });

  // The roster is fixed over the top of #panel with a near opaque background, so leaving it up hid
  // the header, name, status and the top of the transcript of the agent the click just asked for.
  it('closes itself when a row travels, so it stops covering the panel it opened', () => {
    const { root, panel } = harness([agent({ id: 'a2' })]);
    panel.toggle();
    (root.querySelector('.roster-row.other') as HTMLElement).click();
    expect(root.querySelector('.roster-panel')).toBeNull();
    expect(panel.open).toBe(false);
  });

  // Clearing stuck counts is a batch action: after a reconnect replay there can be several dead
  // rows, and closing on the first one would make the user reopen the panel for each.
  it('stays open when a dead row is cleared', () => {
    const { root, events, panel } = harness([]);
    events.add(event({ id: 'e-ghost', agentId: 'ghost' }));
    events.add(event({ id: 'e-ghost2', agentId: 'ghost2' }));
    panel.toggle();
    (root.querySelector('.roster-row.dead') as HTMLElement).click();
    expect(panel.open).toBe(true);
    expect(root.querySelectorAll('.roster-row.dead')).toHaveLength(1);
  });

  // `/` opens the panel and focuses the filter, at which point isTextEntryFocused() is true and the
  // scene suppresses every world key, Escape included. Without a handler of its own the panel could
  // only be dismissed by clicking the canvas, which also walks the avatar somewhere unintended.
  it('closes on Escape while the filter has focus', () => {
    const { root, panel } = harness([agent({ id: 'a1' })]);
    panel.toggle();
    panel.filter?.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(root.querySelector('.roster-panel')).toBeNull();
  });

  it('stops listening for Escape once closed, so a later one cannot reach it', () => {
    const { root, panel } = harness([agent({ id: 'a1' })]);
    panel.toggle();
    panel.close();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    panel.toggle();
    expect(root.querySelector('.roster-panel')).not.toBeNull();
  });

  // Now that the panel listens to the Store too, agent:tail fires at it on every streamed line of
  // every transcript. Rewriting the rows for that would pull the row under the pointer out from
  // under it while the user is reaching for it.
  it('leaves the rows alone when a store event changes nothing it shows', () => {
    const { root, store, panel } = harness([agent({ id: 'a1' })]);
    panel.toggle();
    const row = root.querySelector('.roster-row');
    store.apply({ type: 'agent:tail', id: 'a1', lines: [] });
    expect(root.querySelector('.roster-row')).toBe(row);
  });

  // Reading an event is what the pill, the character marker and the minimap dot already key off.
  // The roster used to disagree with all three: the row stayed pinned, still saying the agent was
  // waiting for you, and the same agent was held out of the lower section as well.
  it('demotes an agent out of the pinned section once its event is read', () => {
    const { root, events, panel } = harness([agent({ id: 'a1', project: 'demo' })]);
    events.add(event({ id: 'e1', agentId: 'a1' }));
    panel.toggle();
    expect(root.querySelectorAll('.roster-row.needy')).toHaveLength(1);
    events.markRead('e1');
    expect(root.querySelectorAll('.roster-row.needy')).toHaveLength(0);
    const row = root.querySelector('.roster-row.other') as HTMLElement;
    expect(row.textContent).toContain('demo');
  });
});
