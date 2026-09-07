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
