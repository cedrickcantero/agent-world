// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Agent, WorldEvent } from '@agent-world/shared';
import { EventStore } from '../state/eventStore.js';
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

function harness(agents: Agent[] = []) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const events = new EventStore();
  const onTravel = vi.fn();
  const panel = new RosterPanel(root, events, () => agents, onTravel);
  return { root, events, onTravel, panel };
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
});
