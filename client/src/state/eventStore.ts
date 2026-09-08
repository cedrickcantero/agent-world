import type { WorldEvent } from '@agent-world/shared';

/** Same discipline as the transcript tail's TAIL_MAX: the page holds a window, not a history. The
 *  full record is sub-project 3's problem, and deliberately not this one's. */
export const EVENT_MAX = 50;

/** Recent events and which of them you have looked at. Newest first, because the queue reads
 *  top down and the thing that just happened is the thing you are most likely to act on. */
export class EventStore {
  private events: WorldEvent[] = [];
  private read = new Set<string>();
  private listeners: Array<() => void> = [];

  on(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter((l) => l !== listener); };
  }

  /**
   * Adds an event, and reports whether it was actually new.
   *
   * The return value matters: the server replays recent events on every reconnect, so a duplicate
   * is routine, not exceptional. A caller that treats every add() as news plays the cue and fires a
   * browser notification for something that happened before the page reloaded.
   */
  add(event: WorldEvent): boolean {
    if (this.events.some((e) => e.id === event.id)) return false;
    this.events.unshift(event);
    if (this.events.length > EVENT_MAX) {
      const dropped = this.events.splice(EVENT_MAX);
      for (const d of dropped) this.read.delete(d.id);
    }
    this.emit();
    return true;
  }

  all(): WorldEvent[] { return [...this.events]; }
  isRead(id: string): boolean { return this.read.has(id); }
  unread(): number { return this.events.filter((e) => !this.read.has(e.id)).length; }
  unreadFor(agentId: string): boolean {
    return this.events.some((e) => e.agentId === agentId && !this.read.has(e.id));
  }
  // Only emits on a real change, the same rule markReadWhere follows below. The server sends one
  // event:read per connect carrying the WHOLE read-id set, and Store replays it through here id by
  // id: without the guard that is one notification per already-read id, so the top bar, the roster
  // and the history panel all re-render dozens of times for a message that changed nothing.
  markRead(id: string): void {
    if (this.read.has(id)) return;
    this.read.add(id);
    this.emit();
  }
  markAllRead(): void { for (const e of this.events) this.read.add(e.id); this.emit(); }

  /**
   * Marks every held event matching `match` as read.
   *
   * This exists because clicking a row in the queue was the only thing that could ever clear an
   * event. Approving the permission the event was about, or the session it was about exiting, left
   * the pill, the character marker and the minimap dot lit with nothing left to act on, and the
   * only way to clear them was to go and click a row for something you had already dealt with.
   * Store.apply calls this when the server says the thing is done (see store.ts).
   */
  markReadWhere(match: (e: WorldEvent) => boolean): void {
    let changed = false;
    for (const e of this.events) {
      if (match(e) && !this.read.has(e.id)) { this.read.add(e.id); changed = true; }
    }
    // Only emit on a real change: this runs on every permission resolution and every agent removal,
    // and a no-op re-render of the top bar and the queue on each of those is pure noise.
    if (changed) this.emit();
  }

  private emit(): void { for (const l of this.listeners) l(); }
}
