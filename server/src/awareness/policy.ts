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
  /** Whether to broadcast this event to clients for the queue, the marker and the sound. False
   *  only for a duplicate, which must not appear in the queue twice. */
  inApp: boolean;
  /** Which desktop channel, if any, should interrupt the person. */
  interrupt: 'none' | 'osascript' | 'client';
  /** The one line a notification shows. */
  text: string;
}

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
  private recent: number[] = [];

  constructor(opts: InterruptPolicyOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.perAgentMs = opts.perAgentMs ?? 30_000;
    this.coalesceWindowMs = opts.coalesceWindowMs ?? 10_000;
    this.coalesceThreshold = opts.coalesceThreshold ?? 3;
    this.osascriptEnabled = opts.osascript ?? true;
  }

  decide(event: WorldEvent, presence: Presence, watched: boolean): Decision {
    const text = WORDING[event.kind](event.agentName);
    // A duplicate is not news on any channel. Pending permission prompts are re-sent on every
    // reconnect, so without this a page refresh would re-notify for everything outstanding.
    if (this.seen.has(event.id)) return { inApp: false, interrupt: 'none', text };
    this.seen.add(event.id);

    const quiet: Decision = { inApp: true, interrupt: 'none', text };
    if (!event.owned && !watched) return quiet;
    // Someone is looking at the map. The queue, the marker and the sound carry it from here.
    if (presence.clients > 0 && presence.focused) return quiet;

    const now = this.now();
    const last = this.lastByAgent.get(event.agentId);
    if (last !== undefined && now - last <= this.perAgentMs) return quiet;
    this.lastByAgent.set(event.agentId, now);

    this.recent = this.recent.filter((t) => now - t < this.coalesceWindowMs);
    this.recent.push(now);
    const line = this.recent.length > this.coalesceThreshold ? `${this.recent.length} agents need you` : text;

    // A connected background tab can deep link back to the agent, which osascript cannot, so it is
    // preferred whenever it is actually able to raise a notification.
    const viaClient = presence.clients > 0 && presence.canNotify;
    if (viaClient) return { inApp: true, interrupt: 'client', text: line };
    if (this.osascriptEnabled) return { inApp: true, interrupt: 'osascript', text: line };
    return { inApp: true, interrupt: 'none', text: line };
  }
}
