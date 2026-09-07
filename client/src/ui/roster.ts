import type { Agent, WorldEvent } from '@agent-world/shared';
import type { EventStore } from '../state/eventStore.js';
import { rankAgents } from './rank.js';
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
 * The roster behind the attention pill and the slash key. Two sections: agents that need you,
 * pinned at the top, then every other live agent.
 *
 * Keeping the quiet agents in the list is what fixes the queue's worst property. A row used to
 * vanish the moment you clicked it or the permission resolved, and that agent is often exactly the
 * one you want back a minute later, with nothing listing it and a name too cryptic to pick off the
 * map. Now it stops being pinned instead of disappearing.
 *
 * Opens and closes rather than living on screen: the pill's count and the character marker already
 * carry the ambient signal, and this is for acting on a backlog or hunting a specific session.
 */
export class RosterPanel {
  private el: HTMLDivElement | null = null;
  private off: (() => void) | null = null;
  private query = '';
  private needyOnly = false;

  constructor(
    private root: HTMLElement,
    private events: EventStore,
    private getAgents: () => readonly Agent[],
    private onTravel: (agentId: string) => void,
    private now: () => number = Date.now,
  ) {}

  get open(): boolean { return this.el !== null; }
  get filter(): HTMLInputElement | null { return this.el?.querySelector('.roster-filter') ?? null; }

  toggle(opts: { needyOnly?: boolean } = {}): void {
    if (this.el) { this.close(); return; }
    this.needyOnly = opts.needyOnly ?? false;
    this.openPanel();
  }

  close(): void {
    this.off?.();
    this.off = null;
    this.el?.remove();
    this.el = null;
    this.query = '';
  }

  private openPanel(): void {
    this.el = document.createElement('div');
    this.el.className = 'roster-panel';
    this.root.appendChild(this.el);
    // Re-rendered on every store change while open, so a row arriving behind an open panel shows
    // up rather than waiting for the next open.
    this.off = this.events.on(() => this.render());
    this.el.addEventListener('input', (ev) => {
      const input = ev.target as HTMLInputElement;
      if (!input.classList.contains('roster-filter')) return;
      this.query = input.value;
      this.render();
    });
    this.el.addEventListener('click', (ev) => this.onClick(ev));
    this.render();
  }

  private onClick(ev: Event): void {
    const row = (ev.target as HTMLElement).closest('.roster-row') as HTMLElement | null;
    if (!row) return;
    const eventId = row.dataset.eventId;
    // Reading the event is what clears the pill, and it has to happen even for a dead row: the
    // event is genuinely unread, and travel is otherwise the only thing that reads one, so a dead
    // row would leave the count stuck above zero forever.
    if (eventId) this.events.markRead(eventId);
    if (row.classList.contains('dead')) return;
    const agentId = row.dataset.agentId;
    if (agentId) this.onTravel(agentId);
  }

  private render(): void {
    if (!this.el) return;
    const roster = rankAgents(this.getAgents(), this.events.all(), this.query);
    const others = this.needyOnly ? [] : roster.others;
    const now = this.now();

    const body = roster.needy.length === 0 && others.length === 0
      ? `<div class="roster-empty">${this.query ? 'No agent matches that' : 'Nobody here'}</div>`
      : roster.needy.map((row) => this.needyRow(row.event, !!row.agent, now)).join('')
        + others.map((a) => this.agentRow(a)).join('');

    // The filter input is rebuilt with the rest, then its value and caret are restored below:
    // keeping a live element across renders would mean diffing, and this list is at most a few
    // dozen rows redrawn on a keystroke.
    const caret = this.filter?.selectionStart ?? null;
    this.el.innerHTML = `<input class="roster-filter" type="text" placeholder="filter agents" value="${esc(this.query)}">${body}`;
    const input = this.filter;
    if (input && caret !== null) input.setSelectionRange(caret, caret);
  }

  private needyRow(e: WorldEvent, live: boolean, now: number): string {
    const classes = ['roster-row', 'needy', live ? '' : 'dead', this.events.isRead(e.id) ? 'read' : ''];
    return `
      <div class="${classes.filter(Boolean).join(' ')}" data-event-id="${esc(e.id)}" data-agent-id="${esc(e.agentId)}">
        <span class="agent">${esc(e.agentName)}</span>
        <span class="what">${esc(live ? describeEvent(e) : 'has left')}</span>
        <span class="when">${esc(agoLabel(e.at, now))}</span>
      </div>`;
  }

  private agentRow(a: Agent): string {
    return `
      <div class="roster-row other" data-agent-id="${esc(a.id)}">
        <span class="agent">${esc(a.name)}</span>
        <span class="what">${esc(a.project)}</span>
        <span class="when">${esc(a.status)}</span>
      </div>`;
  }
}
