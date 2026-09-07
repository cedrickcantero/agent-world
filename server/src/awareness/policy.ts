import type { WorldEvent } from '@agent-world/shared';

/** What the server knows about whoever might be watching right now. */
export interface Presence {
  /** How many websocket clients are connected. */
  clients: number;
  /** Whether any connected client currently has focus. */
  focused: boolean;
  /** Whether any connected client can actually raise a browser notification. */
  canNotify: boolean;
}

export interface Decision {
  /** Whether to broadcast this event to clients for the queue and the marker. False only for a
   *  duplicate, which must not appear in the queue twice. */
  inApp: boolean;
  /**
   * Whether the clients should play the attention cue for this event.
   *
   * Separate from inApp because the queue and the cue answer different questions. Every event the
   * clients have not already seen belongs in the queue, whoever it is about; the cue is noise, so
   * it follows the same scoping and rate limiting as the desktop interrupt. Without this flag the
   * client had no way to tell the two apart and chimed on every broadcast, which meant an external
   * session running in your own terminal chimed at the end of every turn.
   */
  sound: boolean;
  /** Which desktop channel, if any, should interrupt the person. */
  interrupt: 'none' | 'osascript' | 'client';
  /** The one line a notification shows. */
  text: string;
}

/**
 * How many event ids de-duplication remembers. The set only exists to stop a re-sent pending
 * permission prompt from notifying twice across a reconnect, which is a question about the last
 * few minutes, not about the whole life of the process. Unbounded it grew for as long as the
 * server ran. Evicting the oldest is safe because every other event id embeds its own timestamp
 * and can therefore never recur.
 */
const SEEN_MAX = 500;

export interface InterruptPolicyOptions {
  now?: () => number;
  /** Shortest gap between two desktop interrupts about the same agent. */
  perAgentMs?: number;
  /** Window over which separate agents' interrupts are counted for coalescing. */
  coalesceWindowMs?: number;
  /** How many agents inside that window before interrupts collapse into one summary. */
  coalesceThreshold?: number;
  /** Set false to disable the osascript channel entirely (the NOTIFY config value). */
  osascript?: boolean;
}

const WORDING: Record<WorldEvent['kind'], (name: string) => string> = {
  'permission:requested': (n) => `${n} needs approval`,
  'turn:ended': (n) => `${n} is waiting for you`,
  'session:ended': (n) => `${n} finished`,
  'agent:stalled': (n) => `${n} stalled with work left`,
};

/**
 * Every noise rule in one place: who is allowed to interrupt, which channel does it, and how often.
 * A class only because it must remember what it has already delivered. It performs no IO and takes
 * its clock by injection, so the whole of it is unit testable without timers.
 */
export class InterruptPolicy {
  private readonly now: () => number;
  private readonly perAgentMs: number;
  private readonly coalesceWindowMs: number;
  private readonly coalesceThreshold: number;
  private readonly osascriptEnabled: boolean;
  private readonly seen = new Set<string>();
  private readonly lastByAgent = new Map<string, number>();
  // The cue's own per-agent clock. See decide() for why this is not the same map as lastByAgent.
  private readonly lastSoundByAgent = new Map<string, number>();
  private recent: number[] = [];
  // Whether the burst currently in the window has already had its one summary notification.
  private summarised = false;

  constructor(opts: InterruptPolicyOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.perAgentMs = opts.perAgentMs ?? 30_000;
    this.coalesceWindowMs = opts.coalesceWindowMs ?? 10_000;
    this.coalesceThreshold = opts.coalesceThreshold ?? 3;
    this.osascriptEnabled = opts.osascript ?? true;
  }

  /**
   * The rule order below is load bearing and has been wrong twice. Read it as a funnel, and do not
   * reorder it to tidy it up:
   *
   *   1. duplicate      -> nothing at all, not even the queue
   *   2. not yours      -> queue and marker only, never a sound and never an interrupt
   *   3. cue rate limit -> decides `sound`, and nothing else
   *   4. focused        -> no desktop interrupt; you are already looking at the map
   *   5. per-agent gap  -> at most one desktop interrupt per agent per perAgentMs
   *   6. coalescing     -> a burst becomes ONE summary, not a burst plus summaries
   *   7. channel        -> a connected tab that can notify beats osascript
   */
  decide(event: WorldEvent, presence: Presence, watched: boolean): Decision {
    const text = WORDING[event.kind](event.agentName);
    // A duplicate is not news on any channel. Pending permission prompts are re-sent on every
    // reconnect, so without this a page refresh would re-notify for everything outstanding.
    if (this.seen.has(event.id)) return { inApp: false, sound: false, interrupt: 'none', text };
    this.remember(event.id);

    // Not launched here and not watched: it goes in the queue and marks the character, because the
    // record must be complete, but it makes no noise of any kind.
    if (!event.owned && !watched) return { inApp: true, sound: false, interrupt: 'none', text };

    const now = this.now();

    // The cue obeys a per-agent rate limit of the same length as the desktop one, because a burst
    // of agents finishing at once would otherwise be a burst of chimes.
    //
    // It is a SEPARATE clock from lastByAgent on purpose. lastByAgent is only ever reached after
    // the focus check below, so it deliberately records nothing while you are watching the map;
    // folding the two together would start stamping it for interrupts that never happened, and the
    // first real interrupt after you tabbed away would be silently swallowed.
    const lastSound = this.lastSoundByAgent.get(event.agentId);
    const sound = lastSound === undefined || now - lastSound > this.perAgentMs;
    if (sound) this.lastSoundByAgent.set(event.agentId, now);

    const quiet: Decision = { inApp: true, sound, interrupt: 'none', text };
    // Someone is looking at the map. The queue, the marker and the sound carry it from here.
    if (presence.clients > 0 && presence.focused) return quiet;

    // This is only the GATE: it reads lastByAgent but does not write it. The write happens below,
    // and only on a path that actually returns an interrupt. Every event that reaches this line has
    // passed the gate, but it can still be coalesce-suppressed a few lines down; stamping here (as
    // this used to) charged the agent for an interrupt it never received, so a burst-suppressed
    // event silently ate that agent's next real chance to interrupt instead of merely delaying it.
    const last = this.lastByAgent.get(event.agentId);
    if (last !== undefined && now - last <= this.perAgentMs) return quiet;

    this.recent = this.recent.filter((t) => now - t < this.coalesceWindowMs);
    // If the burst is already summarised and the window still holds enough events to justify that,
    // this event is coalesce-suppressed: it must not join `recent` (see the comment below) and must
    // not stamp lastByAgent (see the comment above). It is still in the queue, with full detail,
    // which is what makes this silence safe.
    if (this.summarised && this.recent.length >= this.coalesceThreshold) return quiet;

    this.recent.push(now);
    let line = text;
    if (this.recent.length > this.coalesceThreshold) {
      // The point of coalescing is ONE notification instead of several. Adding a summary on top of
      // the individual ones (which is what happened while this only rewrote the text) makes a busy
      // moment noisier than no coalescing at all: five agents produced five notifications, the last
      // two of them summaries. So the first crossing of the threshold emits the summary and every
      // further event in the same burst is silent on the desktop (handled by the early return above).
      this.summarised = true;
      line = `${this.recent.length} agents need you`;
    } else {
      // Back under the threshold, so the burst is over as far as the desktop is concerned and the
      // next one gets a summary of its own. Reset here rather than only when the window empties: a
      // steady trickle of events that all actually interrupt would otherwise keep `recent` non-empty
      // forever and stay muted for good. Suppressed events no longer push into `recent` at all (see
      // above), so a steady trickle above the threshold still drains back out once the burst that
      // crossed it has aged out of the window, instead of staying stuck above threshold forever.
      this.summarised = false;
    }

    // A connected background tab can deep link back to the agent, which osascript cannot, so it is
    // preferred whenever it is actually able to raise a notification.
    const viaClient = presence.clients > 0 && presence.canNotify;
    // The stamp happens on these two returns, and nowhere else, because these are the only paths
    // that actually reach the person: the per-agent budget must track real interrupts, not
    // candidates that passed the gate above and were then swallowed by coalescing.
    if (viaClient) { this.lastByAgent.set(event.agentId, now); return { inApp: true, sound, interrupt: 'client', text: line }; }
    if (this.osascriptEnabled) { this.lastByAgent.set(event.agentId, now); return { inApp: true, sound, interrupt: 'osascript', text: line }; }
    // No channel was available at all (osascript disabled and no client), so nothing reached the
    // person either. Do not stamp: charging the budget for a no-op interrupt would be the same bug
    // as the coalesce case above, just from a different cause.
    return { inApp: true, sound, interrupt: 'none', text: line };
  }

  /** Records an id as seen, dropping the oldest once the set is full. A Set iterates in insertion
   *  order, so the first key it yields is the oldest id it holds. */
  private remember(id: string): void {
    this.seen.add(id);
    if (this.seen.size <= SEEN_MAX) return;
    const oldest = this.seen.values().next().value;
    if (oldest !== undefined) this.seen.delete(oldest);
  }
}
