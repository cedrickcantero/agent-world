// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { resolveProjectFilter, TopBar } from './topbar.js';
import { Store } from '../state/store.js';
import type { Desk, WorldEvent, WorldState } from '@agent-world/shared';

describe('resolveProjectFilter', () => {
  it('keeps the selected project when it still has agents', () => {
    expect(resolveProjectFilter('alpha', ['alpha', 'beta'])).toBe('alpha');
  });

  it('resets to null when the selected project has no more agents (its last agent exited)', () => {
    expect(resolveProjectFilter('alpha', ['beta'])).toBeNull();
  });

  it('stays null when nothing was selected', () => {
    expect(resolveProjectFilter(null, ['alpha'])).toBeNull();
  });

  it('resets to null when there are no projects at all', () => {
    expect(resolveProjectFilter('alpha', [])).toBeNull();
  });
});

describe('TopBar', () => {
  const state = (): WorldState => ({ agents: [], notes: [], vaults: [{ id: 'V', name: 'V', path: '/v', noteCount: 1 }], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

  // parseFailures is how transcript format drift gets noticed instead of agents silently freezing.
  // A session that starts clean and drifts later must move the counter without a page reload, so
  // the counter has to ride on a live message and not only on the first snapshot.
  it('updates the parse-failure and vault counters from a map message with no reload', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const bar = new TopBar(root, store, () => {});
    store.apply({ type: 'snapshot', state: state() });
    expect(root.textContent).not.toContain('parse failures');
    expect(root.textContent).toContain('V 1');

    store.apply({
      type: 'map',
      map: { width: 51, height: 22, dividerX: 23 },
      agents: [], notes: [], desks: [], cubicles: [],
      links: [],
      vaults: [{ id: 'V', name: 'V', path: '/v', noteCount: 2 }],
      parseFailures: 3,
    });
    expect(root.textContent).toContain('3 parse failures');
    expect(root.textContent).toContain('V 2');
    bar.destroy();
    root.remove();
  });

  // The desk count sits beside the vault note counts, so a project floor (PROJECT_DIRS set) reads
  // as a map of projects the same way the vault pills read as a map of notes.
  it('shows a count of projects beside the vault counts, and updates it from a map message', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const bar = new TopBar(root, store, () => {});
    const desk = (path: string): Desk => ({ id: path, name: path.split('/').pop()!, path, position: { x: 0, y: 0 } });

    store.apply({ type: 'snapshot', state: { ...state(), desks: [desk('/w/p1'), desk('/w/p2')] } });
    expect(root.textContent).toContain('2 projects');

    store.apply({
      type: 'map',
      map: { width: 51, height: 22, dividerX: 23 },
      agents: [], notes: [], desks: [desk('/w/p1')], cubicles: [],
      links: [], vaults: [], parseFailures: 0,
    });
    expect(root.textContent).toContain('1 project');
    bar.destroy();
    root.remove();
  });

  it('shows no project pill when there are no desks', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const bar = new TopBar(root, store, () => {});
    store.apply({ type: 'snapshot', state: state() });
    // The "all projects" filter option also says "projects", so check the pills specifically
    // rather than the whole bar's text.
    const pills = [...root.querySelectorAll('.pill')].map((el) => el.textContent);
    expect(pills.some((t) => t?.includes('project'))).toBe(false);
    bar.destroy();
    root.remove();
  });
});

// A pending event only ever rendered inside that agent's panel, so with the panel closed (or
// showing another agent) the user was never told something happened, and a permission prompt
// specifically auto denied after ten minutes having never been seen. The pill generalises from
// approvals alone (PermissionStore's count) to every kind of event (EventStore's unread count),
// so it now needs a WorldEvent through the store rather than a PermissionStore entry directly.
describe('TopBar: attention pill', () => {
  const state = (agents: any[] = []): WorldState =>
    ({ agents, notes: [], vaults: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

  const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
    id: 'e1', kind: 'turn:ended', agentId: 'sess1', agentName: 'demo', project: 'demo', owned: true, at: 0, ...over,
  });

  function setup() {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const onToggleAttention = vi.fn();
    const bar = new TopBar(root, store, () => {}, undefined, { onToggleAttention });
    return { root, store, onToggleAttention, bar, cleanup: () => { bar.destroy(); root.remove(); } };
  }

  it('shows nothing while nothing needs attention', () => {
    const { root, store, cleanup } = setup();
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-attention]')).toBeNull();
    cleanup();
  });

  it('shows the count of unread events and hides it again once they are all read', () => {
    const { root, store, cleanup } = setup();
    store.apply({ type: 'snapshot', state: state() });
    store.apply({ type: 'event', event: event({ id: 'a' }) });
    expect(root.querySelector('[data-attention]')!.textContent).toContain('1');

    store.apply({ type: 'event', event: event({ id: 'b' }) });
    expect(root.querySelector('[data-attention]')!.textContent).toContain('2');

    store.events.markAllRead();
    expect(root.querySelector('[data-attention]')).toBeNull();
    cleanup();
  });

  it('opens the attention queue when the pill is clicked, rather than jumping to one agent', () => {
    const { root, store, onToggleAttention, cleanup } = setup();
    store.apply({ type: 'snapshot', state: state() });
    store.apply({ type: 'event', event: event() });
    (root.querySelector('[data-attention]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onToggleAttention).toHaveBeenCalledTimes(1);
    cleanup();
  });
});

describe('TopBar: mute button', () => {
  const state = (agents: any[] = []): WorldState =>
    ({ agents, notes: [], vaults: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

  function setup() {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const onToggleMute = vi.fn();
    const isMuted = vi.fn(() => false);
    const bar = new TopBar(root, store, () => {}, undefined, { onToggleMute, isMuted });
    return { root, store, onToggleMute, isMuted, bar, cleanup: () => { bar.destroy(); root.remove(); } };
  }

  it('shows nothing while mute callbacks are not supplied', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const bar = new TopBar(root, store, () => {});
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-mute]')).toBeNull();
    bar.destroy();
    root.remove();
  });

  it('shows the mute button when onToggleMute is supplied', () => {
    const { root, store, cleanup } = setup();
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-mute]')).not.toBeNull();
    cleanup();
  });

  it('shows "mute" when isMuted() returns false', () => {
    const { root, store, isMuted, cleanup } = setup();
    isMuted.mockReturnValue(false);
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-mute]')!.textContent).toBe('mute');
    cleanup();
  });

  it('shows "unmute" when isMuted() returns true', () => {
    const { root, store, isMuted, cleanup } = setup();
    isMuted.mockReturnValue(true);
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-mute]')!.textContent).toBe('unmute');
    cleanup();
  });

  it('calls onToggleMute exactly once when the mute button is clicked', () => {
    const { root, store, onToggleMute, cleanup } = setup();
    store.apply({ type: 'snapshot', state: state() });
    (root.querySelector('[data-mute]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onToggleMute).toHaveBeenCalledTimes(1);
    cleanup();
  });
});

describe('TopBar: motion button', () => {
  const state = (agents: any[] = []): WorldState =>
    ({ agents, notes: [], vaults: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

  function setup() {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const onToggleMotion = vi.fn();
    const isMotionEnabled = vi.fn(() => true);
    const bar = new TopBar(root, store, () => {}, undefined, { onToggleMotion, isMotionEnabled });
    return { root, store, onToggleMotion, isMotionEnabled, bar, cleanup: () => { bar.destroy(); root.remove(); } };
  }

  it('has no motion button when nothing supplies the callback', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const bar = new TopBar(root, store, () => {});
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-motion]')).toBeNull();
    bar.destroy();
    root.remove();
  });

  it('shows "freeze" when isMotionEnabled() returns true', () => {
    const { root, store, isMotionEnabled, cleanup } = setup();
    isMotionEnabled.mockReturnValue(true);
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-motion]')!.textContent).toBe('freeze');
    cleanup();
  });

  it('shows "unfreeze" when isMotionEnabled() returns false', () => {
    const { root, store, isMotionEnabled, cleanup } = setup();
    isMotionEnabled.mockReturnValue(false);
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-motion]')!.textContent).toBe('unfreeze');
    cleanup();
  });

  it('calls onToggleMotion and flips its own label on the same click', () => {
    // The label flip is the half that a store-event-driven render would miss, and it is why the
    // mute button forces a render of its own. Assert the text, not just the callback.
    const { root, store, onToggleMotion, isMotionEnabled, cleanup } = setup();
    isMotionEnabled.mockReturnValue(true);
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-motion]')!.textContent).toBe('freeze');
    isMotionEnabled.mockReturnValue(false);
    (root.querySelector('[data-motion]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onToggleMotion).toHaveBeenCalledTimes(1);
    expect(root.querySelector('[data-motion]')!.textContent).toBe('unfreeze');
    cleanup();
  });
});

describe('TopBar: history button', () => {
  const state = (): WorldState =>
    ({ agents: [], notes: [], vaults: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

  // Rendered only when a caller owns a history panel to open, the same rule the mute button
  // follows: a top bar built without one must not offer a control that goes nowhere.
  it('shows nothing while onToggleHistory is not supplied', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const bar = new TopBar(root, store, () => {});
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-history]')).toBeNull();
    bar.destroy();
    root.remove();
  });

  it('opens the history panel when the button is clicked', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const onToggleHistory = vi.fn();
    const bar = new TopBar(root, store, () => {}, undefined, { onToggleHistory });
    store.apply({ type: 'snapshot', state: state() });
    (root.querySelector('[data-history]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onToggleHistory).toHaveBeenCalledTimes(1);
    bar.destroy();
    root.remove();
  });
});
