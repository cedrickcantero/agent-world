import type { Agent, WorldEvent } from '@agent-world/shared';
import type { Store } from '../state/store.js';
import { rankAgents } from './core/rank.js';
import { esc } from './core/format.js';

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
  // Each branch checks its OWN rounded value, not the raw seconds. Guarding on seconds while
  // displaying separately rounded minutes is what produced "60m" for anything from 59m30s up, which
  // reads as an hour without saying so.
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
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
  // The rows live in a div of their own, separate from the filter input above them. render() only
  // ever touches this element's innerHTML, so the input above it is never torn down and rebuilt.
  private list: HTMLDivElement | null = null;
  // Both subscriptions, dropped together on close. There have to be two, and forgetting the second
  // one is the bug this comment exists to prevent: the agent list comes from Store.state.agents,
  // which changes through Store's own listeners (snapshot, agent:upsert, agent:remove), while the
  // rows' unread state comes from EventStore's separate list. A roster wired only to EventStore
  // kept rendering rows for agents that had already exited (clicking one found no sprite and did
  // nothing at all, which reads as a dead UI) and never showed an agent that had just launched.
  // TopBar holds the same pair for the same reason.
  private offs: Array<() => void> = [];
  private query = '';
  private needyOnly = false;
  // The last row markup written, so an unchanged render is skipped. It matters now that this panel
  // listens to the Store as well: agent:tail fires on every streamed line of every transcript, and
  // rewriting the list's innerHTML on each of those would drop the row under the pointer out from
  // under it mid-hover for rows that had not changed at all. Same guard, same reason, as TopBar's.
  private lastHtml = '';
  // On document rather than on the panel, so it fires while the filter input has focus. That is the
  // normal state: `/` opens the panel and focuses the filter, at which point isTextEntryFocused()
  // is true and WorldScene.update deliberately suppresses every world key including Escape. Without
  // this handler the panel had no keyboard dismissal at all, and no close button either.
  private onKeydown = (ev: KeyboardEvent) => { if (ev.key === 'Escape' && this.el) this.close(); };

  constructor(
    private root: HTMLElement,
    private store: Store,
    private onTravel: (agentId: string) => void,
    private now: () => number = Date.now,
  ) {}

  private get events() { return this.store.events; }

  get open(): boolean { return this.el !== null; }
  get filter(): HTMLInputElement | null { return this.el?.querySelector('.roster-filter') ?? null; }

  toggle(opts: { needyOnly?: boolean } = {}): void {
    if (this.el) { this.close(); return; }
    this.needyOnly = opts.needyOnly ?? false;
    this.openPanel();
  }

  close(): void {
    for (const off of this.offs) off();
    this.offs = [];
    document.removeEventListener('keydown', this.onKeydown);
    this.el?.remove();
    this.el = null;
    this.list = null;
    this.query = '';
    this.lastHtml = '';
  }

  private openPanel(): void {
    this.el = document.createElement('div');
    this.el.className = 'roster-panel';
    // Built once here and never touched by render(): a version of this class used to rebuild the
    // input from a template string on every keystroke, which replaced the live element and threw
    // away focus after the first character. Creating it once and only ever writing to the sibling
    // list div below keeps the same <input> alive for the life of the panel, so the browser's own
    // focus and caret state just stay put. Do not fold this back into the innerHTML template.
    const input = document.createElement('input');
    input.className = 'roster-filter';
    input.type = 'text';
    input.placeholder = 'filter agents';
    this.el.appendChild(input);
    this.list = document.createElement('div');
    this.list.className = 'roster-list';
    this.el.appendChild(this.list);
    this.root.appendChild(this.el);
    // Re-rendered on every change to either store while open, so a row arriving behind an open
    // panel shows up, and a row for an agent that has just exited goes away, rather than either
    // waiting for the next open. See the `offs` field for why both are needed.
    this.offs.push(this.events.on(() => this.render()));
    this.offs.push(this.store.on(() => this.render()));
    document.addEventListener('keydown', this.onKeydown);
    this.el.addEventListener('input', (ev) => {
      const target = ev.target as HTMLInputElement;
      if (!target.classList.contains('roster-filter')) return;
      this.query = target.value;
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
    // A dead row deliberately leaves the panel open: clearing stuck counts is a batch action, and
    // after a reconnect replay there can be several to clear in a row.
    if (row.classList.contains('dead')) return;
    const agentId = row.dataset.agentId;
    if (!agentId) return;
    this.onTravel(agentId);
    // Travelling opens that agent's panel on arrival, and this panel is fixed over the top of it
    // (right: 10px, z-index 5, against #panel's right: 0 with no z-index at all), so leaving it up
    // would hide the header, status and the top of the transcript of the very thing the click asked
    // for. Getting out of the way is part of acting on a row.
    this.close();
  }

  private render(): void {
    if (!this.el || !this.list) return;
    const roster = rankAgents(this.store.state.agents, this.events.all(), this.query, (id) => this.events.isRead(id));
    const others = this.needyOnly ? [] : roster.others;
    const now = this.now();

    const body = roster.needy.length === 0 && others.length === 0
      ? `<div class="roster-empty">${this.query ? 'No agent matches that' : 'Nobody here'}</div>`
      : roster.needy.map((row) => this.needyRow(row.event, !!row.agent, now)).join('')
        + others.map((a) => this.agentRow(a)).join('');

    // Only the rows go through innerHTML here. The filter input lives outside this element (see
    // openPanel), so a render never destroys it, and there is nothing left to save or restore a
    // caret position for.
    if (body === this.lastHtml) return;
    this.list.innerHTML = body;
    this.lastHtml = body;
  }

  private needyRow(e: WorldEvent, live: boolean, now: number): string {
    // No `read` class here any more: rankAgents only returns unread events, so a row that has been
    // read is gone from this section rather than sitting in it greyed out (see rank.ts).
    const classes = ['roster-row', 'needy', live ? '' : 'dead'];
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
