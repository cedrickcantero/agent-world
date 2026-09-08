const MOTION_KEY = 'agent-world:motion';

/**
 * Whether agents walk to what they are touching, remembered across reloads.
 *
 * Stored as '0' for off and nothing at all for on, so a first visit and a browser that cannot
 * store anything both land on enabled: the motion is the feature, and an absent value must not
 * read as a deliberate no.
 */
export class MotionPref {
  private flag: boolean;

  constructor() { this.flag = read(); }

  get enabled(): boolean { return this.flag; }

  setEnabled(v: boolean): void {
    this.flag = v;
    // localStorage throws outright in some privacy modes, and where the agents stand is a
    // convenience, never a reason to break the page. Same posture as the mute preference.
    try { localStorage.setItem(MOTION_KEY, v ? '1' : '0'); } catch { /* not persisted */ }
  }
}

function read(): boolean {
  try { return localStorage.getItem(MOTION_KEY) !== '0'; } catch { return true; }
}
