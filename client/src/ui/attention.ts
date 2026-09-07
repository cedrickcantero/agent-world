import type { WorldEvent } from '@agent-world/shared';
import type { EventStore } from '../state/eventStore.js';
import { esc } from './format.js';

/** What a row says after the agent's name. Pure, so the wording is testable without the DOM, and
 *  deliberately not the event kind: 'turn:ended' is a protocol token, not something a person reads. */
export function describeEvent(e: WorldEvent): string {
  switch (e.kind) {
    case 'permission:requested': return e.tool ? `needs approval for ${e.tool}` : 'needs approval';
    case 'turn:ended': return 'is waiting for you';
    case 'session:ended': return 'finished';
    case 'agent:stalled': return 'stalled with work left';
  }
}

/** Coarse on purpose. The queue answers "what happened and roughly when", and a ticking clock in a
 *  panel that re-renders on every event would be motion with no information in it. */
export function agoLabel(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

/**
 * The queue behind the attention pill. Opens and closes rather than living on screen, because it is
 * for acting on a backlog, and the character marker plus the pill count already carry the ambient
 * "something is waiting" signal.
 */
export class AttentionPanel {
  private el: HTMLDivElement | null = null;
  private off: (() => void) | null = null;

  constructor(
    private root: HTMLElement,
    private events: EventStore,
    private onGoTo: (agentId: string) => void,
    private now: () => number = Date.now,
  ) {}

  get open(): boolean { return this.el !== null; }

  toggle(): void { if (this.el) this.close(); else this.openPanel(); }

  close(): void {
    this.off?.();
    this.off = null;
    this.el?.remove();
    this.el = null;
  }

  private openPanel(): void {
    this.el = document.createElement('div');
    this.el.className = 'attention-panel';
    this.root.appendChild(this.el);
    // Re-rendered on every store change while open, so a row arriving behind an open panel shows
    // up rather than waiting for the next open.
    this.off = this.events.on(() => this.render());
    this.el.addEventListener('click', (ev) => {
      const row = (ev.target as HTMLElement).closest('[data-event-id]') as HTMLElement | null;
      if (!row) return;
      const id = row.dataset.eventId!;
      const event = this.events.all().find((e) => e.id === id);
      if (!event) return;
      this.onGoTo(event.agentId);
      this.events.markRead(event.id);
    });
    this.render();
  }

  private render(): void {
    if (!this.el) return;
    const all = this.events.all();
    if (all.length === 0) {
      this.el.innerHTML = '<div class="attention-empty">Nothing needs you</div>';
      return;
    }
    const now = this.now();
    this.el.innerHTML = all.map((e) => `
      <div class="attention-row ${this.events.isRead(e.id) ? 'read' : ''}" data-event-id="${esc(e.id)}">
        <span class="agent">${esc(e.agentName)}</span>
        <span class="what">${esc(describeEvent(e))}</span>
        <span class="when">${esc(agoLabel(e.at, now))}</span>
      </div>`).join('');
  }
}
