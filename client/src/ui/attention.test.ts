// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { WorldEvent } from '@agent-world/shared';
import { EventStore } from '../state/eventStore.js';
import { AttentionPanel, describeEvent } from './attention.js';

const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'sess1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: 0, ...over,
});

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

function harness() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const events = new EventStore();
  const onGoTo = vi.fn();
  const panel = new AttentionPanel(root, events, onGoTo);
  return { root, events, onGoTo, panel };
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

describe('AttentionPanel', () => {
  it('renders a row per event, newest first', () => {
    const { root, events, panel } = harness();
    events.add(event({ id: 'a', agentName: 'one' }));
    events.add(event({ id: 'b', agentName: 'two' }));
    panel.toggle();
    const names = [...root.querySelectorAll('.attention-row .agent')].map((e) => e.textContent);
    expect(names).toEqual(['two', 'one']);
  });

  it('travels to the agent and marks the row read when a row is clicked', () => {
    const { root, events, onGoTo, panel } = harness();
    events.add(event({ id: 'a', agentId: 'sess9' }));
    panel.toggle();
    (root.querySelector('.attention-row') as HTMLElement).click();
    expect(onGoTo).toHaveBeenCalledWith('sess9');
    expect(events.unread()).toBe(0);
  });

  it('shows an empty state rather than an empty box', () => {
    const { root, panel } = harness();
    panel.toggle();
    expect(root.textContent).toContain('Nothing needs you');
  });

  it('closes when toggled twice', () => {
    const { root, panel } = harness();
    panel.toggle();
    panel.toggle();
    expect(root.querySelector('.attention-panel')).toBeNull();
  });
});
