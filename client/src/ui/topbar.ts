import type { Store } from '../state/store.js';
import { esc } from './core/format.js';

// Pure decision behind the stale-filter reset, extracted so it is testable without the DOM: when
// the selected project disappears from the agent list (its last agent exited), the dropdown must
// fall back to "all projects" and the caller must be told to clear the filter, or the world stays
// dimmed with no dropdown option left that points back at it.
export function resolveProjectFilter(selected: string | null, projects: readonly string[]): string | null {
  return selected && projects.includes(selected) ? selected : null;
}

// The top bar's optional hooks. It used to also take a PendingApprovals and an onOpenApproval,
// left over from when the pill counted permission prompts; the pill has counted EventStore.unread()
// since the attention queue landed, nothing read either field, and no [data-approvals] element
// exists to click. Permission prompts are still answered in the agent panel exactly as before.
export interface TopBarApprovals {
  // Wired to RosterPanel.toggle() by the caller that owns one. Optional, and a no-op when
  // absent, so a TopBar built without a queue (as in most of the tests above) never crashes.
  onToggleAttention?: () => void;
  // Read on every render rather than captured once, because the Chime's mute flag can change
  // from outside this render (a click on the toggle itself, or main.ts's own wiring), and a
  // captured boolean would leave the button showing stale state.
  isMuted?: () => boolean;
  // Wired to Chime.setMuted by the caller that owns one, and also where main.ts asks for
  // notification permission: that request needs a real user gesture, and this click is it.
  onToggleMute?: () => void;
  // Wired to HistoryPanel.toggle() by the caller that owns one. Optional like the rest, and the
  // button is only rendered when it is present, so a TopBar built without a history panel (as in
  // most of the tests) does not offer a control that goes nowhere.
  onToggleHistory?: () => void;
  // Read on every render rather than captured once, for the same reason isMuted is: the flag can
  // change from outside this render and a captured boolean would leave a stale label.
  isMotionEnabled?: () => boolean;
  onToggleMotion?: () => void;
}

export class TopBar {
  private el: HTMLElement;
  private off: () => void;
  private offEvents: () => void;
  private selectedProject: string | null = null;
  private lastHtml = '';

  constructor(root: HTMLElement, private store: Store, private onFilter: (project: string | null) => void, private onLaunch?: () => void, private pending: TopBarApprovals = {}) {
    this.el = document.createElement('header');
    this.el.id = 'topbar';
    root.appendChild(this.el);
    this.off = store.on(() => this.render());
    // A row read in the queue (or a new event arriving while the queue is closed) changes the
    // pill's count without any WorldState field changing, so the top bar has to listen to the
    // event store directly rather than only to the store's own snapshot/delta events.
    this.offEvents = store.events.on(() => this.render());
    this.render();
    this.el.addEventListener('change', (ev) => {
      const sel = ev.target as HTMLSelectElement;
      if (sel.name === 'project') { this.selectedProject = sel.value || null; this.onFilter(this.selectedProject); }
    });
    this.el.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('[data-launch]')) this.onLaunch?.();
      if ((ev.target as HTMLElement).closest('[data-attention]')) this.pending.onToggleAttention?.();
      if ((ev.target as HTMLElement).closest('[data-history]')) this.pending.onToggleHistory?.();
      if ((ev.target as HTMLElement).closest('[data-mute]')) {
        this.pending.onToggleMute?.();
        // Not a store change, so the render() below (triggered by store/event listeners) would
        // never pick it up on its own: force one so the label flips on the same click.
        this.render();
      }
      if ((ev.target as HTMLElement).closest('[data-motion]')) {
        this.pending.onToggleMotion?.();
        // Same reasoning as the mute button above: the motion preference is not store state, so
        // nothing else would redraw the label on this click.
        this.render();
      }
    });
  }

  destroy() { this.off(); this.offEvents(); this.el.remove(); }

  private render() {
    const s = this.store.state;
    const replay = this.store.replay;
    // The agents the WORLD is drawing, which is the live set normally and the replayed day's ghosts
    // while replay is open. Same accessor AgentLayer, Minimap and DeskLayer read through, so the bar
    // cannot end up describing a different office from the one on screen.
    const shown = this.store.agentsForRender();
    const count = (st: string) => shown.filter((a) => a.status === st).length;
    const projects = [...new Set(shown.map((a) => a.project))].sort();
    // The select's live value is no longer read back from the DOM (that would break the
    // skip-when-unchanged optimization below, and the field itself gets replaced on every real
    // change anyway): selectedProject is the single source of truth, kept in sync by the change
    // listener above and reconciled here against the current project list every render.
    const next = resolveProjectFilter(this.selectedProject, projects);
    if (next !== this.selectedProject) { this.selectedProject = next; this.onFilter(next); }
    const selected = this.selectedProject ?? '';
    // A permission prompt, a turn ending, a session finishing or a stall all render only inside
    // their own agent's panel, so with that panel closed (or showing another agent) the user would
    // otherwise never learn one happened. The pill is the always-visible surface, and clicking it
    // opens the queue rather than jumping straight to any one agent, because the queue covers every
    // kind of event and not only permission prompts.
    const attention = this.store.events.unread();
    const html = `
      <span class="brand">AGENT WORLD</span>
      ${replay ? this.replayPills(shown.length, replay.timeline?.agents.length ?? 0) : `
      <span class="pill"><i class="dot working"></i>${count('working')} working</span>
      <span class="pill"><i class="dot waiting"></i>${count('waiting')} waiting</span>
      <span class="pill"><i class="dot idle"></i>${count('idle')} idle</span>`}
      ${s.desks.length ? `<span class="pill">${s.desks.length} ${s.desks.length === 1 ? 'project' : 'projects'}</span>` : ''}
      ${s.vaults.map((v) => `<span class="pill">${esc(v.name)} ${v.noteCount}</span>`).join('')}
      ${s.parseFailures ? `<span class="pill warn">${s.parseFailures} parse failures</span>` : ''}
      ${attention ? `<button type="button" class="pill attention" data-attention>${attention} ${attention === 1 ? 'needs' : 'need'} you</button>` : ''}
      ${this.pending.onToggleMute ? `<button type="button" class="pill mute" data-mute>${this.pending.isMuted?.() ? 'unmute' : 'mute'}</button>` : ''}
      ${this.pending.onToggleMotion ? `<button type="button" class="pill" data-motion>${this.pending.isMotionEnabled?.() ? 'freeze' : 'unfreeze'}</button>` : ''}
      <span class="spacer"></span>
      <label>filter <select name="project"><option value="">all projects</option>${projects.map((p) => `<option value="${esc(p)}" ${p === selected ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></label>
      ${this.pending.onToggleHistory ? '<button type="button" data-history>history</button>' : ''}
      <button type="button" data-launch>+ launch agent</button>
      <span class="conn ${this.store.connected ? 'on' : 'off'}">${this.store.connected ? 'live' : 'reconnecting'}</span>`;
    // agent:tail fires on every streamed line and would otherwise replace the <select> (and close
    // any open dropdown) on every keystroke of output. Skip the write when nothing changed.
    if (html === this.lastHtml) return;
    this.el.innerHTML = html;
    this.lastHtml = html;
  }

  /**
   * What the three status pills become while replay is open.
   *
   * NOT working/waiting/idle counted over the ghosts, which is the obvious change and the wrong
   * one. The server gives every ghost `status: 'idle'` on purpose, because a transcript does not
   * record a status and idle is the one value that does not make the sprite layer fade it (see
   * ghostFor in server/src/replay/timeline.ts). Counting by status would therefore report any past
   * day, however busy, as entirely idle: three pills, all confidently wrong.
   *
   * So the bar reports what replay actually knows: how many of that day's agents were present at
   * the instant on the playhead, out of how many ran across the whole day. `here` changes as the
   * playhead moves, which is the point, and it is 0 while the timeline is still loading.
   *
   * The attention pill is deliberately NOT swapped out and still counts today's unread events. It
   * is the only always-visible sign that a live session needs you, replay is something you watch
   * while real work carries on underneath, and unlike a ghost's needs-you badge it is not attached
   * to any figure in the replayed world, so it cannot be misread as describing that day.
   */
  private replayPills(here: number, thatDay: number): string {
    return `
      <span class="pill replaying">replaying</span>
      <span class="pill"><i class="dot idle"></i>${here} here</span>
      <span class="pill">${thatDay} that day</span>`;
  }
}
