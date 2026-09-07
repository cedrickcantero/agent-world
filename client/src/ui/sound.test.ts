// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Chime } from './sound.js';

function fakeAudio() {
  const gain = { gain: { value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
  const osc = { frequency: { value: 0 }, type: '', connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
  const ctx: any = { currentTime: 0, destination: {}, createGain: () => gain, createOscillator: () => osc, state: 'running', resume: vi.fn() };
  return { ctx, osc, gain };
}

beforeEach(() => { localStorage.clear(); });

describe('Chime', () => {
  it('plays a tone', () => {
    const { ctx, osc } = fakeAudio();
    new Chime(() => ctx).play();
    expect(osc.start).toHaveBeenCalled();
  });

  it('plays nothing while muted', () => {
    const { ctx, osc } = fakeAudio();
    const chime = new Chime(() => ctx);
    chime.setMuted(true);
    chime.play();
    expect(osc.start).not.toHaveBeenCalled();
  });

  it('remembers the mute across reloads', () => {
    const { ctx } = fakeAudio();
    new Chime(() => ctx).setMuted(true);
    expect(new Chime(() => ctx).muted).toBe(true);
  });

  // A page that has never been clicked cannot start audio, and the throw must not reach the caller
  // or one blocked cue would break whatever was rendering the event.
  it('survives an audio context that refuses to start', () => {
    const chime = new Chime(() => { throw new Error('not allowed'); });
    expect(() => chime.play()).not.toThrow();
  });
});
