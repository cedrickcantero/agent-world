import type { Store } from '../state/store.js';
import { esc } from './format.js';

// Pure decision behind the stale-filter reset, extracted so it is testable without the DOM: when
// the selected project disappears from the agent list (its last agent exited), the dropdown must
// fall back to "all projects" and the caller must be told to clear the filter, or the world stays
// dimmed with no dropdown option left that points back at it.
export function resolveProjectFilter(selected: string | null, projects: readonly string[]): string | null {
  return selected && projects.includes(selected) ? selected : null;
}

// Just enough of PermissionStore for the counter, so the top bar does not need the whole class
// (and a test can pass a plain object). PermissionStore satisfies it as it stands.
export interface PendingApprovals {
  count(): number;
  oldest(): { agentId: string } | undefined;
}

export interface TopBarApprovals {
  approvals?: PendingApprovals;
  onOpenApproval?: (agentId: string) => void;
}

export class TopBar {
  private el: HTMLElement;
  private off: () => void;
  private selectedProject: string | null = null;
  private lastHtml = '';

  constructor(root: HTMLElement, private store: Store, private onFilter: (project: string | null) => void, private onLaunch?: () => void, private pending: TopBarApprovals = {}) {
    this.el = document.createElement('header');
    this.el.id = 'topbar';
    root.appendChild(this.el);
    this.off = store.on(() => this.render());
    this.render();
    this.el.addEventListener('change', (ev) => {
      const sel = ev.target as HTMLSelectElement;
      if (sel.name === 'project') { this.selectedProject = sel.value || null; this.onFilter(this.selectedProject); }
    });
    this.el.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('[data-launch]')) this.onLaunch?.();
      if ((ev.target as HTMLElement).closest('[data-approvals]')) {
        const oldest = this.pending.approvals?.oldest();
        if (oldest) this.pending.onOpenApproval?.(oldest.agentId);
      }
    });
  }

  destroy() { this.off(); this.el.remove(); }

  private render() {
    const s = this.store.state;
    const count = (st: string) => s.agents.filter((a) => a.status === st).length;
    const projects = [...new Set(s.agents.map((a) => a.project))].sort();
    // The select's live value is no longer read back from the DOM (that would break the
    // skip-when-unchanged optimization below, and the field itself gets replaced on every real
    // change anyway): selectedProject is the single source of truth, kept in sync by the change
    // listener above and reconciled here against the current project list every render.
    const next = resolveProjectFilter(this.selectedProject, projects);
    if (next !== this.selectedProject) { this.selectedProject = next; this.onFilter(next); }
    const selected = this.selectedProject ?? '';
    // A pending approval renders only inside its own agent's panel, so with that panel closed the
    // user would otherwise never learn a request is waiting and it would auto deny unseen. The
    // counter is the always-visible surface, and clicking it jumps to the oldest one.
    const approvals = this.pending.approvals?.count() ?? 0;
    const html = `
      <span class="brand">AGENT WORLD</span>
      <span class="pill"><i class="dot working"></i>${count('working')} working</span>
      <span class="pill"><i class="dot waiting"></i>${count('waiting')} waiting</span>
      <span class="pill"><i class="dot idle"></i>${count('idle')} idle</span>
      ${s.desks.length ? `<span class="pill">${s.desks.length} ${s.desks.length === 1 ? 'project' : 'projects'}</span>` : ''}
      ${s.vaults.map((v) => `<span class="pill">${esc(v.name)} ${v.noteCount}</span>`).join('')}
      ${s.parseFailures ? `<span class="pill warn">${s.parseFailures} parse failures</span>` : ''}
      ${approvals ? `<button type="button" class="pill approvals" data-approvals>${approvals} ${approvals === 1 ? 'approval' : 'approvals'} waiting</button>` : ''}
      <span class="spacer"></span>
      <label>filter <select name="project"><option value="">all projects</option>${projects.map((p) => `<option value="${esc(p)}" ${p === selected ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></label>
      <button type="button" data-launch>+ launch agent</button>
      <span class="conn ${this.store.connected ? 'on' : 'off'}">${this.store.connected ? 'live' : 'reconnecting'}</span>`;
    // agent:tail fires on every streamed line and would otherwise replace the <select> (and close
    // any open dropdown) on every keystroke of output. Skip the write when nothing changed.
    if (html === this.lastHtml) return;
    this.el.innerHTML = html;
    this.lastHtml = html;
  }
}
