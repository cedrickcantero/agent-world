// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { resolveProjectFilter, TopBar } from './topbar.js';
import { PermissionStore } from './permissions.js';
import { Store } from '../state/store.js';
import type { Desk, WorldState } from '@agent-world/shared';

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

// A pending approval only ever rendered inside that agent's panel, so with the panel closed (or
// showing another agent) the user was never told a request was waiting, and it auto denied after
// ten minutes having never been seen.
describe('TopBar: pending approvals', () => {
  const state = (agents: any[] = []): WorldState =>
    ({ agents, notes: [], vaults: [], desks: [], cubicles: [], links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 } });

  function setup() {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const store = new Store();
    const permissions = new PermissionStore();
    const onOpenApproval = vi.fn();
    const bar = new TopBar(root, store, () => {}, undefined, { approvals: permissions, onOpenApproval });
    return { root, store, permissions, onOpenApproval, bar, cleanup: () => { bar.destroy(); root.remove(); } };
  }

  it('shows nothing while nothing is waiting', () => {
    const { root, store, cleanup } = setup();
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-approvals]')).toBeNull();
    cleanup();
  });

  it('shows the count of outstanding approvals and hides it again at zero', () => {
    const { root, store, permissions, cleanup } = setup();
    permissions.add({ agentId: 'a1', requestId: 'r1', tool: 'Bash', input: {} });
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-approvals]')!.textContent).toContain('1 approval');

    permissions.add({ agentId: 'a2', requestId: 'r2', tool: 'Bash', input: {} });
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-approvals]')!.textContent).toContain('2 approvals');

    permissions.resolve('a1', 'r1');
    permissions.resolve('a2', 'r2');
    store.apply({ type: 'snapshot', state: state() });
    expect(root.querySelector('[data-approvals]')).toBeNull();
    cleanup();
  });

  it('opens the panel of the agent with the oldest waiting request when clicked', () => {
    const { root, store, permissions, onOpenApproval, cleanup } = setup();
    permissions.add({ agentId: 'older', requestId: 'r1', tool: 'Bash', input: {} });
    permissions.add({ agentId: 'newer', requestId: 'r2', tool: 'Bash', input: {} });
    store.apply({ type: 'snapshot', state: state() });
    (root.querySelector('[data-approvals]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onOpenApproval).toHaveBeenCalledWith('older');
    cleanup();
  });
});
