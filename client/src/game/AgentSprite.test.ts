import { describe, it, expect } from 'vitest';
import type { Agent } from '@agent-world/shared';
import { bubbleFor } from './AgentSprite.js';

const agent = (overrides: Partial<Agent> = {}): Agent => ({
  id: 'a',
  kind: 'session',
  name: 'a',
  project: 'p',
  cwd: '/p',
  startedAt: 0,
  lastActivityAt: 0,
  status: 'working',
  tail: [],
  tasks: [],
  messageable: false,
  owned: false,
  spriteIndex: 0,
  position: { x: 1, y: 1 },
  ...overrides,
});

describe('bubbleFor', () => {
  it('starting reads "starting up"', () => {
    expect(bubbleFor(agent({ status: 'starting' }))).toBe('starting up');
  });
  it('working with no tool reads "working"', () => {
    expect(bubbleFor(agent({ status: 'working', currentTool: undefined }))).toBe('working');
  });
  it('waiting reads "waiting for you"', () => {
    expect(bubbleFor(agent({ status: 'waiting' }))).toBe('waiting for you');
  });
  it('idle reads "idle"', () => {
    expect(bubbleFor(agent({ status: 'idle' }))).toBe('idle');
  });
  it('finished reads "done"', () => {
    expect(bubbleFor(agent({ status: 'finished' }))).toBe('done');
  });
  it('offline reads "offline"', () => {
    expect(bubbleFor(agent({ status: 'offline' }))).toBe('offline');
  });
  it('working with a plain tool name is unchanged', () => {
    expect(bubbleFor(agent({ status: 'working', currentTool: 'Read' }))).toBe('Read');
  });
  it('working with an mcp__server__tool name is shortened to just the tool part', () => {
    expect(bubbleFor(agent({ status: 'working', currentTool: 'mcp__Claude_Browser__javascript_tool' }))).toBe('javascript_tool');
  });
  it('working with an over-long tool name is capped with an ellipsis around 18 characters', () => {
    const longTool = 'x'.repeat(25);
    const result = bubbleFor(agent({ status: 'working', currentTool: longTool }));
    expect(result).toBe(`${'x'.repeat(17)}…`);
    expect(result.length).toBe(18);
  });
});
