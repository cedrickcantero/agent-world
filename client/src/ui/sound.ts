const MUTE_KEY = 'agent-world:muted';

/**
 * One short cue, synthesised rather than loaded: no binary enters the repo, nothing has to be
 * fetched before the first event can be heard, and there is no asset to go missing in a production
 * build. One cue for all four event kinds on purpose. Four different sounds would need learning,
 * and the queue already says which kind it was.
 */
export class Chime {
  private ctx: AudioContext | null = null;
  private mutedFlag: boolean;

  constructor(private make: () => AudioContext = () => new AudioContext()) {
    this.mutedFlag = readMuted();
  }

  get muted(): boolean { return this.mutedFlag; }

  setMuted(muted: boolean): void {
    this.mutedFlag = muted;
    // localStorage throws outright in some privacy modes, and a muted preference is a convenience,
    // never a reason to break the page.
    try { localStorage.setItem(MUTE_KEY, muted ? '1' : '0'); } catch { /* not persisted */ }
  }

  /**
   * Never throws. A page that has not been clicked yet cannot start an AudioContext, and a blocked
   * cue must not take down whatever was rendering the event that triggered it.
   */
  play(): void {
    if (this.mutedFlag) return;
    try {
      if (!this.ctx) this.ctx = this.make();
      const ctx = this.ctx;
      if (ctx.state === 'suspended') void ctx.resume();
      const t = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.12, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
      gain.connect(ctx.destination);
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 880;
      osc.connect(gain);
      osc.start(t);
      osc.stop(t + 0.3);
    } catch { /* audio is unavailable or blocked; the queue and the marker still carry the event */ }
  }
}

function readMuted(): boolean {
  try { return localStorage.getItem(MUTE_KEY) === '1'; } catch { return false; }
}
