import { describe, it, expect } from 'vitest';
import type { WorldEvent } from '@agent-world/shared';
import { InterruptPolicy, type Presence } from '../../src/awareness/policy.js';

const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'sess1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: 0, ...over,
});

const away: Presence = { clients: 0, focused: false, canNotify: false };
const background: Presence = { clients: 1, focused: false, canNotify: true };
const watching: Presence = { clients: 1, focused: true, canNotify: true };
const deaf: Presence = { clients: 1, focused: false, canNotify: false };

/** A policy whose clock the test drives by hand. */
function policyAt(start = 0) {
  let now = start;
  const policy = new InterruptPolicy({ now: () => now });
  return { policy, advance: (ms: number) => { now += ms; } };
}

describe('InterruptPolicy scoping', () => {
  it('always reports the event in app, even when it will not interrupt', () => {
    const { policy } = policyAt();
    const d = policy.decide(event({ owned: false }), away, false);
    expect(d.inApp).toBe(true);
    expect(d.interrupt).toBe('none');
  });

  it('interrupts for an agent this server launched', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ owned: true }), away, false).interrupt).toBe('osascript');
  });

  it('stays silent for an external session by default', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ owned: false }), away, false).interrupt).toBe('none');
  });

  it('interrupts for an external session that is explicitly watched', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ owned: false }), away, true).interrupt).toBe('osascript');
  });
});

describe('InterruptPolicy channel', () => {
  it('uses osascript when no client is connected', () => {
    const { policy } = policyAt();
    expect(policy.decide(event(), away, false).interrupt).toBe('osascript');
  });

  it('uses the client when one is connected but not focused', () => {
    const { policy } = policyAt();
    expect(policy.decide(event(), background, false).interrupt).toBe('client');
  });

  it('does not interrupt at all when a client is focused', () => {
    const { policy } = policyAt();
    const d = policy.decide(event(), watching, false);
    expect(d.interrupt).toBe('none');
    expect(d.inApp).toBe(true);
  });

  // The gap that would otherwise swallow the notification: a background tab that cannot raise one.
  it('falls back to osascript when the connected client cannot notify', () => {
    const { policy } = policyAt();
    expect(policy.decide(event(), deaf, false).interrupt).toBe('osascript');
  });
});

describe('InterruptPolicy de-duplication and rate limiting', () => {
  it('drops an event id it has already seen', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ id: 'dup' }), away, false).inApp).toBe(true);
    const second = policy.decide(event({ id: 'dup' }), away, false);
    expect(second.inApp).toBe(false);
    expect(second.interrupt).toBe('none');
  });

  it('suppresses a second interrupt for the same agent inside the window', () => {
    const { policy, advance } = policyAt();
    expect(policy.decide(event({ id: 'a' }), away, false).interrupt).toBe('osascript');
    advance(29_000);
    const soon = policy.decide(event({ id: 'b' }), away, false);
    expect(soon.interrupt).toBe('none');
    // Still recorded in app: throttling delays an interrupt, it never loses information.
    expect(soon.inApp).toBe(true);
  });

  it('interrupts again for the same agent once the window has passed', () => {
    const { policy, advance } = policyAt();
    policy.decide(event({ id: 'a' }), away, false);
    advance(30_001);
    expect(policy.decide(event({ id: 'b' }), away, false).interrupt).toBe('osascript');
  });

  it('rate limits per agent, not globally', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ id: 'a', agentId: 'one' }), away, false).interrupt).toBe('osascript');
    expect(policy.decide(event({ id: 'b', agentId: 'two' }), away, false).interrupt).toBe('osascript');
  });
});

describe('InterruptPolicy sound', () => {
  // The cue is an in-app channel, so it plays in all three presence states, including the one where
  // no desktop notification fires at all.
  it('plays while a client is focused, when no desktop channel is used', () => {
    const { policy } = policyAt();
    const d = policy.decide(event(), watching, false);
    expect(d.interrupt).toBe('none');
    expect(d.sound).toBe(true);
  });

  it('plays on both desktop channels too', () => {
    expect(policyAt().policy.decide(event(), away, false).sound).toBe(true);
    expect(policyAt().policy.decide(event(), background, false).sound).toBe(true);
  });

  // The bug this exists for: inApp was the only signal the client had, and inApp is true for every
  // event, so a session running in your own terminal (owned false, unwatched) chimed at the end of
  // every single turn.
  it('stays silent for an external session nobody asked to watch', () => {
    const { policy } = policyAt();
    const d = policy.decide(event({ owned: false }), away, false);
    expect(d.inApp).toBe(true);
    expect(d.sound).toBe(false);
  });

  it('plays for an external session that is explicitly watched', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ owned: false }), away, true).sound).toBe(true);
  });

  it('never plays for a duplicate', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ id: 'dup' }), away, false).sound).toBe(true);
    expect(policy.decide(event({ id: 'dup' }), away, false).sound).toBe(false);
  });

  // The spec asks for the cue to obey the same per-agent rate limit as the desktop interrupt, or a
  // burst of agents finishing at once is a burst of chimes.
  it('obeys the same per-agent rate limit as the desktop interrupt', () => {
    const { policy, advance } = policyAt();
    expect(policy.decide(event({ id: 'a' }), away, false).sound).toBe(true);
    advance(29_000);
    expect(policy.decide(event({ id: 'b' }), away, false).sound).toBe(false);
    advance(1_002);
    expect(policy.decide(event({ id: 'c' }), away, false).sound).toBe(true);
  });

  it('rate limits the cue per agent, not globally', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ id: 'a', agentId: 'one' }), away, false).sound).toBe(true);
    expect(policy.decide(event({ id: 'b', agentId: 'two' }), away, false).sound).toBe(true);
  });

  // The cue's clock is deliberately separate from the desktop one, because the desktop limiter is
  // only reached after the focus check. Watching the map must not consume the desktop allowance for
  // an agent and swallow the first real interrupt after you tab away.
  it('does not let a chime while you are focused suppress the next desktop interrupt', () => {
    const { policy, advance } = policyAt();
    expect(policy.decide(event({ id: 'a' }), watching, false).sound).toBe(true);
    advance(1_000);
    const afterBlur = policy.decide(event({ id: 'b' }), away, false);
    expect(afterBlur.interrupt).toBe('osascript');
    // The cue itself is still inside its own window, so only the desktop fires.
    expect(afterBlur.sound).toBe(false);
  });
});

describe('InterruptPolicy de-duplication memory', () => {
  // Unbounded, `seen` grew for the whole life of the server. Eviction is safe because every event
  // id but a permission requestId embeds its own timestamp and can never recur.
  it('forgets the oldest ids once it is full, and still de-duplicates recent ones', () => {
    const { policy } = policyAt();
    expect(policy.decide(event({ id: 'first' }), away, false).inApp).toBe(true);
    for (let i = 0; i < 600; i++) policy.decide(event({ id: `filler-${i}`, agentId: `a${i}` }), away, false);
    // The oldest id has been evicted, so it reads as new again. That is the accepted cost.
    expect(policy.decide(event({ id: 'first' }), away, false).inApp).toBe(true);
    // The most recent one is still remembered, which is what de-duplication is actually for.
    expect(policy.decide(event({ id: 'filler-599', agentId: 'a599' }), away, false).inApp).toBe(false);
  });
});

describe('InterruptPolicy coalescing', () => {
  it('summarises once more than three agents interrupt inside the window', () => {
    const { policy } = policyAt();
    for (const id of ['one', 'two', 'three']) {
      const d = policy.decide(event({ id: `e-${id}`, agentId: id, agentName: id }), away, false);
      expect(d.text).toContain(id);
    }
    const fourth = policy.decide(event({ id: 'e-four', agentId: 'four', agentName: 'four' }), away, false);
    expect(fourth.interrupt).toBe('osascript');
    expect(fourth.text).toBe('4 agents need you');
  });

  // The point of coalescing is ONE notification instead of several. Rewriting the text without
  // suppressing anything made a busy moment noisier than no coalescing at all: five agents produced
  // five notifications, the last two of them summaries.
  it('emits exactly one desktop notification for a burst, not one per agent plus summaries', () => {
    const { policy } = policyAt();
    const interrupts: string[] = [];
    for (const id of ['one', 'two', 'three', 'four', 'five', 'six']) {
      const d = policy.decide(event({ id: `e-${id}`, agentId: id, agentName: id }), away, false);
      // Every one of them is still recorded in full detail, which is what makes the silence safe.
      expect(d.inApp).toBe(true);
      if (d.interrupt !== 'none') interrupts.push(d.text);
    }
    expect(interrupts).toEqual([
      'one is waiting for you',
      'two is waiting for you',
      'three is waiting for you',
      '4 agents need you',
    ]);
  });

  it('stops summarising once the window has passed', () => {
    const { policy, advance } = policyAt();
    for (const id of ['one', 'two', 'three', 'four']) {
      policy.decide(event({ id: `e-${id}`, agentId: id, agentName: id }), away, false);
    }
    advance(10_001);
    const later = policy.decide(event({ id: 'e-five', agentId: 'five', agentName: 'five' }), away, false);
    expect(later.text).toContain('five');
  });
});

describe('InterruptPolicy coalesce-suppressed budget', () => {
  // A coalesce-suppressed event never reaches the desktop. If it still stamps lastByAgent, the
  // agent it belongs to is charged for an interrupt that never happened, and its next real event
  // gets silently dropped instead of merely delayed. That is worse than no coalescing at all: it
  // is exactly the failure the feature exists to prevent (a permission prompt nobody is told about).
  it('lets an agent whose event was coalesce-suppressed still raise a desktop interrupt once its own window has passed', () => {
    const { policy, advance } = policyAt();
    // Five agents interrupt inside the same coalesce window. The fourth crosses the threshold and
    // becomes the one summary; the fifth arrives while the burst is already summarised, so it is
    // coalesce-suppressed and never actually reaches the desktop.
    for (const id of ['one', 'two', 'three', 'four', 'five']) {
      policy.decide(event({ id: `e-${id}`, agentId: id, agentName: id }), away, false);
    }
    // Well past the burst. If the suppressed event above had wrongly stamped lastByAgent, agent
    // five would still be inside its (bogus) 30 second per-agent window here and would be dropped
    // outright, not delayed. Agent five never got a real interrupt, so it must still be free to
    // raise one now.
    advance(15_000);
    const later = policy.decide(event({ id: 'e-five-2', agentId: 'five', agentName: 'five' }), away, false);
    expect(later.interrupt).toBe('osascript');
  });

  // The other half of the same bug: a coalesce-suppressed event also must not feed `recent`, or the
  // counter that decides whether the burst is still ongoing never drops back under the threshold.
  it('does not go permanently silent under sustained load above the coalesce threshold', () => {
    const { policy, advance } = policyAt();
    const interrupts: number[] = [];
    // Roughly twenty busy agents at the default per-agent pace (30s), staggered evenly, produce a
    // steady trickle of one candidate event every 1501ms forever: comfortably more than the
    // coalesce threshold (3) inside every 10 second window, and exactly the "steady trickle" case
    // called out in the comment above the coalescing reset in policy.ts.
    const STEP = 1_501;
    let t = 0;
    for (let i = 0; i < 200; i++) {
      const agentId = `busy-${i % 20}`;
      const d = policy.decide(event({ id: `sustained-${i}`, agentId, agentName: agentId }), away, false);
      if (d.interrupt !== 'none') interrupts.push(t);
      advance(STEP);
      t += STEP;
    }
    // The run covers roughly five minutes of sustained load. A healthy policy keeps producing
    // occasional interrupts throughout, not just the initial burst and its one summary: once
    // `recent` is allowed to drain below the threshold again, the next candidate event is free to
    // interrupt (individually, or as the start of a new summary).
    expect(interrupts.some((time) => time > 100_000)).toBe(true);
  });
});

describe('InterruptPolicy wording', () => {
  it('names the agent and what happened', () => {
    const { policy } = policyAt();
    const cases: Array<[WorldEvent['kind'], string]> = [
      ['permission:requested', 'demo-ab12 needs approval'],
      ['turn:ended', 'demo-ab12 is waiting for you'],
      ['session:ended', 'demo-ab12 finished'],
      ['agent:stalled', 'demo-ab12 stalled with work left'],
    ];
    for (const [kind, expected] of cases) {
      const { policy: fresh } = policyAt();
      expect(fresh.decide(event({ kind }), away, false).text).toBe(expected);
    }
    expect(policy.decide(event(), away, false).text).toBe('demo-ab12 is waiting for you');
  });
});
