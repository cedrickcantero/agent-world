import { describe, it, expect, vi } from 'vitest';
import { chooseInteractionTarget } from './interaction.js';

describe('chooseInteractionTarget', () => {
  it('prefers the nearest agent when both an agent and a shelf are in range', () => {
    const agent = { kind: 'agent' };
    const shelf = { kind: 'shelf' };
    expect(chooseInteractionTarget(agent, () => shelf)).toBe(agent);
  });

  it('falls back to the shelf when no agent is in range', () => {
    const shelf = { kind: 'shelf' };
    expect(chooseInteractionTarget(null, () => shelf)).toBe(shelf);
  });

  it('returns null when neither is in range', () => {
    expect(chooseInteractionTarget(null, () => null)).toBeNull();
  });

  it('never evaluates the shelf lookup when an agent is already in range', () => {
    // The shelf lookup scans every shelf in the library (246 in the real vault); it must be
    // skipped whenever an agent already answers the question, the way a plain `??` would.
    const agent = { kind: 'agent' };
    const shelfLookup = vi.fn(() => ({ kind: 'shelf' }));
    chooseInteractionTarget(agent, shelfLookup);
    expect(shelfLookup).not.toHaveBeenCalled();
  });
});
