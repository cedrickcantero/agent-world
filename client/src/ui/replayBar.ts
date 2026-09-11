import type { Store } from '../state/store.js';
import { isTextEntryFocused } from './textEntry.js';
import { dayKey } from './core/historyData.js';

/**
 * The animation frame source, injected so a test can drive the clock instead of waiting on real
 * frames. `request` hands back a handle `cancel` takes, exactly like the browser's own pair.
 *
 * A callback receives the frame's own timestamp, which is where every millisecond of advance below
 * comes from. Nothing here reads Date.now(): the elapsed time between two frames is the only
 * quantity playback needs, and taking it from the timestamps the scheduler already provides means
 * the same code runs unchanged against a fake scheduler that never sleeps.
 */
export interface Frames {
  request(cb: (at: number) => void): number;
  cancel(handle: number): void;
}

const browserFrames: Frames = {
  request: (cb) => requestAnimationFrame(cb),
  cancel: (handle) => cancelAnimationFrame(handle),
};

/** How fast replayed time runs against real time. 60x puts a whole working day inside a few
 *  minutes, 1x is the pace it actually happened at, and 10x is the one you leave it on. */
const SPEEDS = [1, 10, 60] as const;

/** The cursor as a local wall clock time. Seconds are left off: this is a day being replayed, and
 *  a ticking seconds field is motion in the corner of the eye that says nothing. */
function clockLabel(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The bar that sits over the world while a past day is being replayed: which day it is, where in
 * it you are, and the way out.
 *
 * Built when a day is opened and torn down on close, like the other panels, rather than living
 * hidden on screen. Unlike them it is not in the exclusive group as a member: it is docked along
 * the bottom of the window, away from the corner the roster, the history panel and the agent panel
 * share, so nothing it does to them has to be undone when one of them opens. It is only ever the
 * OPENER in that group (see main.ts), because entering replay does take the world over and a panel
 * covering the world you have just gone to watch is the thing to get out of the way.
 *
 * It holds no copy of the timeline or the cursor. Both live in the Store, which the world's layers
 * read for themselves, so a bar that kept its own would be a second answer to "what instant is on
 * screen" and the two would drift the moment either changed without the other.
 */
export class ReplayBar {
  private el: HTMLDivElement | null = null;
  private when: HTMLSpanElement | null = null;
  private controls: HTMLDivElement | null = null;
  private scrub: HTMLInputElement | null = null;
  private playButton: HTMLButtonElement | null = null;
  private clock: HTMLSpanElement | null = null;
  private note: HTMLDivElement | null = null;
  private unreadable: HTMLSpanElement | null = null;
  private offs: Array<() => void> = [];
  // The pending frame, or null when nothing is scheduled. Held so pause and close can cancel it:
  // a frame left in flight after the bar is gone would call setCursor on a store that has already
  // left replay, and the guard in setCursor would hide that rather than fix it.
  private handle: number | null = null;
  // The timestamp of the previous playback frame, or null when playback has just started and there
  // is no previous frame to measure from. The first frame after pressing play therefore advances
  // nothing and only establishes the baseline, which is what keeps a long pause (or a background
  // tab, where frames stop arriving entirely) from being paid back as one enormous jump the moment
  // the next frame lands.
  private lastFrameAt: number | null = null;
  private speed: number = SPEEDS[1];

  /**
   * Whether something in front of the bar should take Escape instead.
   *
   * Escape means "dismiss the thing I am looking at", and the roster, the history panel and the
   * agent panel all sit over the world with their own Escape handlers. They listen on the document
   * independently, so without this a single press would close the panel AND throw away the replay
   * underneath it, which is a slow thing to get back: it is a fresh request and a re-read of the
   * day's transcripts. Wired in main.ts, where those panels are; defaults to nothing in front.
   */
  escapeBlocked: () => boolean = () => false;

  constructor(private root: HTMLElement, private store: Store, private frames: Frames = browserFrames) {}

  // On the document rather than on the bar, because the bar never holds focus: the world does, and
  // WorldScene.update deliberately suppresses every world key including Escape while a text field
  // has focus. Same shape as the roster's and the history panel's own handlers.
  private onKeydown = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape' || !this.el) return;
    // Typing, so Escape belongs to whatever is being typed into.
    if (isTextEntryFocused()) return;
    if (this.escapeBlocked()) return;
    this.close();
  };

  get open(): boolean { return this.el !== null; }

  /**
   * Enters replay for one window and puts the bar on screen.
   *
   * Takes the window rather than the day, because deciding what a day bar's `start` means as an
   * interval is dayWindow's job (see historyData.ts) and main.ts is where the two meet. This is
   * also what lets a future entry point ask for something that is not a whole calendar day without
   * this class changing at all.
   */
  openDay(from: number, to: number): void {
    if (!this.el) this.build();
    // After the DOM exists, so the 'replay' this emits (before the request even goes out, see
    // Store.requestReplay) lands on a bar that can render the loading state it describes.
    this.store.requestReplay(from, to);
    this.render();
  }

  close(): void {
    if (!this.el) return;
    document.removeEventListener('keydown', this.onKeydown);
    for (const off of this.offs) off();
    this.offs = [];
    this.cancelFrame();
    this.el.remove();
    this.el = null;
    this.when = null;
    this.controls = null;
    this.scrub = null;
    this.playButton = null;
    this.clock = null;
    this.note = null;
    this.unreadable = null;
    this.lastFrameAt = null;
    // Last, and after the listeners are gone: this emits 'replay', and a listener still attached
    // would re-enter render() against the DOM just removed.
    if (this.store.replay) this.store.exitReplay();
  }

  /**
   * Every element built once here and only ever updated in place afterwards, never rewritten from
   * a template string. The range input is the reason: render() runs on every cursor change, which
   * during playback is every frame, and replacing the element under a drag in progress would end
   * the drag. The history panel's filter input is the same lesson from the same mistake.
   */
  private build(): void {
    document.addEventListener('keydown', this.onKeydown);
    this.el = document.createElement('div');
    this.el.className = 'replay-bar';

    this.when = document.createElement('span');
    this.when.className = 'replay-when';
    this.el.appendChild(this.when);

    this.controls = document.createElement('div');
    this.controls.className = 'replay-controls';
    this.playButton = document.createElement('button');
    this.playButton.type = 'button';
    this.playButton.dataset.replayPlay = '';
    this.controls.appendChild(this.playButton);

    this.scrub = document.createElement('input');
    this.scrub.type = 'range';
    this.scrub.className = 'replay-scrub';
    // One second of replayed time per step. The alternative, the default step of 1, makes a whole
    // day 86 million positions wide, which buys nothing a person can aim at.
    this.scrub.step = '1000';
    this.controls.appendChild(this.scrub);

    this.clock = document.createElement('span');
    this.clock.className = 'replay-clock';
    this.controls.appendChild(this.clock);

    const speed = document.createElement('select');
    speed.className = 'replay-speed';
    speed.dataset.replaySpeed = '';
    // Built as elements rather than from a template string, like everything else here. Nothing in
    // this bar is ever written as markup: the only text it displays that did not come from this
    // file is a count, and textContent cannot be broken out of the way an interpolated attribute
    // can, so there is no innerHTML anywhere for esc() to have to guard.
    for (const s of SPEEDS) {
      const option = document.createElement('option');
      option.value = String(s);
      option.textContent = `${s}x`;
      option.selected = s === this.speed;
      speed.appendChild(option);
    }
    this.controls.appendChild(speed);
    this.el.appendChild(this.controls);

    // The message that stands in for the scrubber when there is nothing to scrub through. The spec
    // is explicit that a window with no sessions in it must SAY so: an empty world under a bar that
    // says nothing reads as a broken replay rather than a quiet Sunday.
    this.note = document.createElement('div');
    this.note.className = 'replay-note';
    this.el.appendChild(this.note);

    // Transcripts this window overlapped that could not be read just now. Reported for the same
    // reason the history panel reports the index's own unreadable count: this line is the only
    // place a person can learn the day they are watching is incomplete.
    this.unreadable = document.createElement('span');
    this.unreadable.className = 'replay-unreadable';
    this.el.appendChild(this.unreadable);

    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.dataset.replayClose = '';
    closeButton.textContent = 'leave replay';
    this.el.appendChild(closeButton);

    this.root.appendChild(this.el);

    this.el.addEventListener('click', (ev) => this.onClick(ev));
    this.el.addEventListener('input', (ev) => this.onInput(ev));
    this.offs.push(this.store.on((e) => {
      // A replay whose request went out while the socket was down never gets an answer: send()
      // drops a message on a closed socket, and requestReplay is deliberately not remembered and
      // re-sent the way requestSessions is. The bar would then say "reading the transcripts"
      // forever. Only re-asked while the timeline has not arrived: once it has, the whole day is
      // in hand and a dropped socket changes nothing about what is being watched.
      if (e.type === 'connection' && e.connected && this.store.replay && !this.store.replay.timeline) {
        this.store.requestReplay(this.store.replay.from, this.store.replay.to);
        return;
      }
      if (e.type !== 'replay') return;
      this.render();
      // The one place the frame loop is started or stopped, and it is driven by the store rather
      // than by the button that was clicked, so `playing` and whether a frame is pending cannot
      // disagree: the playhead reaching the end of the window turns playing off from inside a
      // frame, and this has to notice that exactly as it notices the button.
      this.syncClock();
    }));
  }

  private onClick(ev: Event): void {
    const target = ev.target as HTMLElement;
    if (target.closest('[data-replay-close]')) { this.close(); return; }
    if (target.closest('[data-replay-play]')) {
      const replay = this.store.replay;
      if (!replay) return;
      // Pressing play at the very end restarts from the beginning rather than doing nothing, which
      // is what a play button at the end of a finished thing is expected to do; without it the
      // only way back is dragging the scrubber all the way left.
      if (!replay.playing && replay.cursor >= replay.to) this.store.setCursor(replay.from);
      this.store.setPlaying(!replay.playing);
    }
  }

  private onInput(ev: Event): void {
    const target = ev.target as HTMLElement;
    if (target.classList.contains('replay-scrub')) {
      // Read BEFORE anything is told to the store. Every store call below emits 'replay', which
      // re-enters render() synchronously, which writes the cursor back into this very input:
      // reading afterwards reads what render just put there, which is the cursor the drag was
      // meant to replace, so the playhead snapped straight back and the scrubber did nothing at
      // all.
      const at = Number((target as HTMLInputElement).value);
      // Dragging the playhead is taking hold of it: playback keeps running under a drag otherwise
      // and fights the pointer for the cursor, one setting it from the frame clock and the other
      // from the pointer, several times a second.
      this.store.setPlaying(false);
      this.store.setCursor(at);
      return;
    }
    if (target.classList.contains('replay-speed')) {
      this.speed = Number((target as HTMLSelectElement).value);
      // The baseline is dropped along with the old speed, so the real time that has passed since
      // the last frame is not paid out at the new one.
      this.lastFrameAt = null;
    }
  }

  /** Starts or stops the frame loop to match `playing`. Idempotent in both directions: it runs on
   *  every replay event, most of which are the cursor moving under a loop that is already going. */
  private syncClock(): void {
    if (this.store.replay?.playing) { this.schedule(); return; }
    this.cancelFrame();
    this.lastFrameAt = null;
  }

  private schedule(): void {
    if (this.handle !== null) return;
    this.handle = this.frames.request(this.tick);
  }

  private cancelFrame(): void {
    if (this.handle === null) return;
    this.frames.cancel(this.handle);
    this.handle = null;
  }

  /**
   * One frame of playback: advance the cursor by the real milliseconds since the previous frame,
   * times the speed.
   *
   * requestAnimationFrame rather than setInterval, deliberately. A background tab throttles an
   * interval to once a second or stops it altogether while still firing it eventually, so the
   * cursor would advance in lumps that have nothing to do with the time that actually passed, and
   * it is the same cursor the world is drawing from (WorldScene hands AgentLayer replayNow()). The
   * frame clock is the clock the world is already being drawn on.
   */
  private tick = (at: number): void => {
    this.handle = null;
    const replay = this.store.replay;
    if (!replay?.playing) return;
    const elapsed = this.lastFrameAt === null ? 0 : at - this.lastFrameAt;
    this.lastFrameAt = at;
    const next = replay.cursor + elapsed * this.speed;
    if (next >= replay.to) {
      // Parked exactly on the end of the window and stopped. Without the stop the frame loop runs
      // forever against a cursor setCursor keeps clamping to `to`: the world is right, the play
      // button still says pause, and the page burns a frame's work every frame for a playhead that
      // cannot move.
      this.store.setCursor(replay.to);
      this.store.setPlaying(false);
      return;
    }
    this.store.setCursor(next);
    this.schedule();
  };

  private render(): void {
    const replay = this.store.replay;
    if (!this.el || !replay) return;
    // The window's start, not its cursor: the cursor crosses midnight only if a window ever spans
    // two days, and what this line answers is which day you are watching.
    if (this.when) this.when.textContent = `replaying ${dayKey(new Date(replay.from))}`;

    // Three states, and the difference between the first two is the whole point of splitting them:
    // a timeline that has not arrived is a wait, a timeline that arrived with nobody in it is an
    // answer. Both draw an empty world, so the bar is the only thing that can tell them apart.
    const loading = replay.timeline === null;
    const quiet = !loading && replay.timeline!.agents.length === 0;
    const scrubbable = !loading && !quiet;
    if (this.controls) this.controls.hidden = !scrubbable;
    if (this.note) {
      this.note.hidden = scrubbable;
      this.note.textContent = loading ? 'reading this day from the transcripts' : 'nothing ran on this day';
    }
    if (this.unreadable) {
      const n = replay.timeline?.unreadable ?? 0;
      this.unreadable.textContent = n ? `${n} unreadable ${n === 1 ? 'transcript' : 'transcripts'}` : '';
    }
    if (!scrubbable) return;

    if (this.scrub) {
      this.scrub.min = String(replay.from);
      this.scrub.max = String(replay.to);
      // Written only when it actually differs. A drag reaches here through setCursor, by which
      // point the input already holds this value, and assigning to a range input under the pointer
      // is what makes the thumb jump out from under it.
      const at = String(Math.round(replay.cursor));
      if (this.scrub.value !== at) this.scrub.value = at;
    }
    if (this.playButton) this.playButton.textContent = replay.playing ? 'pause' : 'play';
    if (this.clock) this.clock.textContent = clockLabel(replay.cursor);
  }
}
