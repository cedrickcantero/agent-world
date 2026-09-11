// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Agent, ClientMessage, ReplayTimeline } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { ReplayBar, type Frames } from './replayBar.js';

// A fixed window, not "now": the bar labels itself from `from` and every advance below is measured
// against `to`, so both have to be values that do not move while the suite runs. One hour, which is
// small enough that a couple of fake frames at 60x can run off the end of it on purpose.
const FROM = new Date('2026-09-08T09:00:00').getTime();
const TO = FROM + 3_600_000;

const ghost = (id: string): Agent => ({
  id, kind: 'session', name: id, project: 'demo', cwd: '/w/demo', startedAt: FROM, lastActivityAt: TO,
  status: 'working', tail: [], tasks: [], messageable: false, owned: false, spriteIndex: 0,
  position: { x: 10, y: 10 },
});

const timeline = (over: Partial<ReplayTimeline> = {}): ReplayTimeline =>
  ({ from: FROM, to: TO, agents: [ghost('g1')], changes: [], unreadable: 0, ...over });

/**
 * A scheduler whose frames only happen when this test says so, and at exactly the timestamp it
 * names. Waiting on real animation frames would make every assertion below a race against the
 * runner's own frame rate, and there is no frame rate at which "1000ms of real time at 10x" is a
 * thing a test can assert; the bar takes its elapsed time from the timestamp it is handed, which is
 * the whole reason Frames is injectable.
 */
function fakeFrames() {
  const pending = new Map<number, (at: number) => void>();
  let next = 1;
  const frames: Frames = {
    request(cb) { const handle = next++; pending.set(handle, cb); return handle; },
    cancel(handle) { pending.delete(handle); },
  };
  return {
    frames,
    /** Fires every frame currently scheduled, as though the browser had reached timestamp `at`. */
    advance(at: number) {
      const due = [...pending.values()];
      pending.clear();
      for (const cb of due) cb(at);
    },
    get scheduled() { return pending.size; },
  };
}

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

// A real Store, not a stub: the bar drives it through requestReplay/setCursor/setPlaying/exitReplay
// and re-renders off its 'replay' event, and only a real Store does the clamping, the emitting and
// the timeline matching the way the running app does.
function harness() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const sent: ClientMessage[] = [];
  const store = new Store({ send: (m) => sent.push(m) });
  const clock = fakeFrames();
  const bar = new ReplayBar(root, store, clock.frames);
  return { root, store, sent, bar, clock };
}

/** Opens a day and lets the timeline land, which is the state every playback test starts from. */
function playing(over: Partial<ReplayTimeline> = {}) {
  const h = harness();
  h.bar.openDay(FROM, TO);
  h.store.apply({ type: 'replay:timeline', timeline: timeline(over) });
  return h;
}

const scrub = (root: HTMLElement) => root.querySelector('.replay-scrub') as HTMLInputElement;
const speed = (root: HTMLElement) => root.querySelector('.replay-speed') as HTMLSelectElement;
const click = (root: HTMLElement, selector: string) =>
  (root.querySelector(selector) as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
const setSpeed = (root: HTMLElement, value: number) => {
  speed(root).value = String(value);
  speed(root).dispatchEvent(new Event('input', { bubbles: true }));
};

describe('ReplayBar opening', () => {
  it('asks the server for the window and puts the bar on screen', () => {
    const { root, store, sent, bar } = harness();
    bar.openDay(FROM, TO);
    expect(bar.open).toBe(true);
    expect(root.querySelector('.replay-bar')).not.toBeNull();
    expect(sent).toContainEqual({ type: 'replay:timeline', from: FROM, to: TO });
    expect(store.replay).toMatchObject({ from: FROM, to: TO, cursor: FROM, playing: false });
  });

  it('names the day being replayed', () => {
    const { root, bar } = playing();
    expect(bar.open).toBe(true);
    expect((root.querySelector('.replay-when') as HTMLElement).textContent).toContain('2026-09-08');
  });
});

describe('ReplayBar states', () => {
  // A timeline that has not arrived and a timeline that arrived empty both draw an empty world, so
  // the bar is the only thing on screen that can tell them apart. The spec is explicit that a
  // window with nothing in it has to SAY so rather than leaving an unexplained empty office.
  it('reads as loading while the timeline is still in flight, with no scrubber to drag', () => {
    const { root, bar } = harness();
    bar.openDay(FROM, TO);
    const note = root.querySelector('.replay-note') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('reading');
    expect((root.querySelector('.replay-controls') as HTMLElement).hidden).toBe(true);
  });

  it('says the day was quiet when the timeline arrives with nobody in it', () => {
    const { root } = playing({ agents: [] });
    const note = root.querySelector('.replay-note') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('nothing ran');
    // And no longer the loading wording: the two states are different answers, not one message.
    expect(note.textContent).not.toContain('reading');
    expect((root.querySelector('.replay-controls') as HTMLElement).hidden).toBe(true);
  });

  it('shows the scrubber and hides the message once a day with agents in it arrives', () => {
    const { root } = playing();
    expect((root.querySelector('.replay-controls') as HTMLElement).hidden).toBe(false);
    expect((root.querySelector('.replay-note') as HTMLElement).hidden).toBe(true);
    expect(scrub(root).min).toBe(String(FROM));
    expect(scrub(root).max).toBe(String(TO));
  });

  // The same admission the history panel makes about its own index: a day drawn from a partial read
  // with nothing saying so reads as a complete day that was quieter than it was.
  it('reports transcripts the window could not read', () => {
    const { root } = playing({ unreadable: 2 });
    expect((root.querySelector('.replay-unreadable') as HTMLElement).textContent).toContain('2 unreadable');
  });

  it('says nothing about unreadable transcripts when there were none', () => {
    const { root } = playing();
    expect((root.querySelector('.replay-unreadable') as HTMLElement).textContent).toBe('');
  });
});

describe('ReplayBar scrubbing', () => {
  it('moves the cursor to the dragged position', () => {
    const { root, store } = playing();
    scrub(root).value = String(FROM + 600_000);
    scrub(root).dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.replay?.cursor).toBe(FROM + 600_000);
  });

  // Taking hold of the playhead is taking it off the clock: otherwise playback keeps setting the
  // cursor from the frame timer several times a second while the pointer sets it from the drag, and
  // the two fight over the same value.
  it('pauses playback when the playhead is dragged', () => {
    const { root, store, clock } = playing();
    click(root, '[data-replay-play]');
    expect(store.replay?.playing).toBe(true);
    scrub(root).value = String(FROM + 60_000);
    scrub(root).dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.replay?.playing).toBe(false);
    expect(clock.scheduled).toBe(0);
  });
});

describe('ReplayBar playback', () => {
  it('advances the cursor by the real time between frames', () => {
    const { root, store, clock } = playing();
    setSpeed(root, 1);
    click(root, '[data-replay-play]');
    expect(store.replay?.playing).toBe(true);
    // The first frame only establishes the baseline: there is no previous frame to measure from,
    // and treating the gap since the click as elapsed replay time would pay back however long the
    // browser took to schedule it.
    clock.advance(1000);
    expect(store.replay?.cursor).toBe(FROM);
    clock.advance(3000);
    expect(store.replay?.cursor).toBe(FROM + 2000);
  });

  it('multiplies the advance by the chosen speed', () => {
    const { root, store, clock } = playing();
    setSpeed(root, 60);
    click(root, '[data-replay-play]');
    clock.advance(1000);
    clock.advance(2000);
    expect(store.replay?.cursor).toBe(FROM + 60_000);
  });

  it('stops advancing when paused, and leaves the cursor where it was', () => {
    const { root, store, clock } = playing();
    setSpeed(root, 1);
    click(root, '[data-replay-play]');
    clock.advance(1000);
    clock.advance(2000);
    const at = store.replay!.cursor;
    expect(at).toBe(FROM + 1000);

    click(root, '[data-replay-play]');
    expect(store.replay?.playing).toBe(false);
    // Nothing is left scheduled, so the loop really has stopped rather than running invisibly.
    expect(clock.scheduled).toBe(0);
    clock.advance(9000);
    expect(store.replay?.cursor).toBe(at);
  });

  // Without the stop, the loop runs forever against a cursor Store.setCursor keeps clamping to `to`:
  // the world is correct and nothing looks wrong, but the button still says pause, the playhead is
  // pinned, and the page burns a frame's work every frame for a playhead that cannot move. Both
  // halves are asserted, the state and the loop, because only the second one costs anything.
  it('stops playback on its own when the playhead reaches the end of the window', () => {
    const { root, store, clock } = playing();
    setSpeed(root, 60);
    click(root, '[data-replay-play]');
    clock.advance(0);
    // 61 seconds of real time at 60x is 61 minutes of replayed time, past the end of this one hour
    // window.
    clock.advance(61_000);
    expect(store.replay?.cursor).toBe(TO);
    expect(store.replay?.playing).toBe(false);
    expect(clock.scheduled).toBe(0);
    expect((root.querySelector('[data-replay-play]') as HTMLElement).textContent).toBe('play');
  });

  // A play button at the end of a finished thing is expected to play it again. Without this the
  // only way back is dragging the scrubber the whole way left.
  it('starts again from the beginning when play is pressed at the end', () => {
    const { root, store } = playing();
    scrub(root).value = String(TO);
    scrub(root).dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.replay?.cursor).toBe(TO);
    click(root, '[data-replay-play]');
    expect(store.replay?.cursor).toBe(FROM);
    expect(store.replay?.playing).toBe(true);
  });
});

describe('ReplayBar closing', () => {
  it('leaves replay, takes the bar off screen and stops the clock', () => {
    const { root, store, bar, clock } = playing();
    const exitReplay = vi.spyOn(store, 'exitReplay');
    click(root, '[data-replay-play]');
    click(root, '[data-replay-close]');
    expect(exitReplay).toHaveBeenCalledTimes(1);
    expect(store.replay).toBeNull();
    expect(bar.open).toBe(false);
    expect(root.querySelector('.replay-bar')).toBeNull();
    expect(clock.scheduled).toBe(0);
  });

  // close() is the ClosablePanel contract, which exclusiveOpen calls on panels that may well be
  // shut already.
  it('is a no-op when the bar was never open', () => {
    const { store, bar } = harness();
    const exitReplay = vi.spyOn(store, 'exitReplay');
    expect(() => bar.close()).not.toThrow();
    expect(exitReplay).not.toHaveBeenCalled();
  });

  // The store drops every listener the bar registered, so a page that opens and closes replay all
  // afternoon does not accumulate one dead subscription per visit, each re-rendering a removed
  // element on every cursor change of every LATER replay.
  it('releases its store subscriptions', () => {
    const { root, store, bar } = playing();
    bar.close();
    expect(() => store.setConnected(true)).not.toThrow();
    expect(root.querySelector('.replay-bar')).toBeNull();
  });
});

describe('ReplayBar across a dropped connection', () => {
  // requestReplay is deliberately not remembered and re-sent by the Store the way requestSessions
  // is, and wsClient drops anything sent while the socket is down, so a request made in a
  // reconnect gap is simply lost and the bar would read "reading this day" for as long as it was
  // left open.
  it('asks again for a timeline that never arrived, once the socket is back', () => {
    const { store, sent, bar } = harness();
    bar.openDay(FROM, TO);
    sent.length = 0;
    store.setConnected(false);
    store.setConnected(true);
    expect(sent).toContainEqual({ type: 'replay:timeline', from: FROM, to: TO });
  });

  // Once the day is in hand it is a static thing being watched locally: re-reading 150MB of
  // transcript because a socket blinked would be the most expensive possible no-op.
  it('does not ask again for a timeline it already has', () => {
    const { store, sent } = playing();
    sent.length = 0;
    store.setConnected(false);
    store.setConnected(true);
    expect(sent.filter((m) => m.type === 'replay:timeline')).toEqual([]);
  });
});

describe('ReplayBar guards that only a write-watcher can see', () => {
  // jsdom does not model a pointer drag on a range input, so the bug this guards cannot be
  // reproduced by simulating one: assigning to .value under the pointer is what makes a real
  // browser's thumb jump out from under the finger. What CAN be observed is the write itself, so
  // this watches the setter and asserts that a render which changes nothing does not touch it.
  // The bug is not hypothetical, it already happened once in this file: setCursor emits 'replay',
  // which re-enters render() synchronously in the middle of the drag that caused it.
  const watchWrites = (el: HTMLInputElement) => {
    const writes: string[] = [];
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
    Object.defineProperty(el, 'value', {
      configurable: true,
      get() { return proto.get!.call(el); },
      set(v: string) { writes.push(v); proto.set!.call(el, v); },
    });
    return writes;
  };

  it('does not rewrite the scrubber when a render leaves the cursor where it already was', () => {
    const { root, store } = playing();
    const writes = watchWrites(scrub(root));

    // A render driven by something OTHER than the cursor. The value it would write is the one the
    // input already holds, so the guard should leave it alone entirely.
    store.setPlaying(true);
    store.setPlaying(false);
    expect(writes).toEqual([]);

    // And it still writes when the cursor really did move, so the guard is not just "never write".
    store.setCursor(FROM + 60_000);
    expect(writes).toEqual([String(FROM + 60_000)]);
  });

  it('does not pay out the time that passed before a speed change at the new speed', () => {
    // The baseline is dropped when the speed changes. Without that, the real milliseconds since the
    // last frame are multiplied by the NEW speed, so switching to 60x mid-playback jumps the
    // playhead by however long the previous frame happened to take, times sixty.
    const { root, store, clock } = playing();
    click(root, '[data-replay-play]');
    clock.advance(1_000);
    const before = store.replay!.cursor;

    setSpeed(root, 60);
    // The very next frame is 100ms after the speed change, but 5000ms after the last frame. Only
    // the 100ms may be paid out, and only from the frame that follows the change.
    clock.advance(6_000);
    clock.advance(6_100);
    expect(store.replay!.cursor - before).toBe(100 * 60);
  });
});

describe('ReplayBar: escape', () => {
  const esc = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  it('leaves replay when nothing is in front of it', () => {
    const { store, bar } = playing();
    expect(bar.open).toBe(true);
    esc();
    expect(bar.open).toBe(false);
    expect(store.replay).toBeNull();
  });

  // The case that makes this worth guarding. Escape means "dismiss what I am looking at", and the
  // roster, the history panel and the agent panel all have their own Escape handlers on the
  // document. One press closing the panel AND the replay underneath it throws away a fresh request
  // and a re-read of the day's transcripts.
  it('leaves the replay alone when a panel in front is taking the escape', () => {
    const { store, bar } = playing();
    bar.escapeBlocked = () => true;
    esc();
    expect(bar.open).toBe(true);
    expect(store.replay).not.toBeNull();

    // And once that panel has gone, the next press reaches the bar.
    bar.escapeBlocked = () => false;
    esc();
    expect(bar.open).toBe(false);
  });

  it('ignores escape while a text field has focus', () => {
    const { root, bar } = playing();
    const input = document.createElement('input');
    root.appendChild(input);
    input.focus();
    esc();
    expect(bar.open).toBe(true);
    input.remove();
  });

  it('takes its keydown listener off the document when it closes', () => {
    // Asserted by counting listeners rather than by pressing Escape, because pressing it proves
    // nothing: onKeydown returns immediately once the bar's element is gone, so a leaked listener
    // behaves exactly like a removed one. The failure is accumulation. Open and close a replay
    // twenty times over a session and the document carries twenty dead handlers, each one waking on
    // every keystroke anywhere in the app.
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const realAdd = document.addEventListener.bind(document);
    const realRemove = document.removeEventListener.bind(document);
    document.addEventListener = ((t: string, h: unknown, o?: unknown) => {
      if (t === 'keydown') added.push(h);
      return realAdd(t as never, h as never, o as never);
    }) as typeof document.addEventListener;
    document.removeEventListener = ((t: string, h: unknown, o?: unknown) => {
      if (t === 'keydown') removed.push(h);
      return realRemove(t as never, h as never, o as never);
    }) as typeof document.removeEventListener;
    try {
      const { bar } = playing();
      bar.close();
      expect(added).toHaveLength(1);
      // The very same function object, not merely a matching count: removing a different handler
      // would leave the real one attached and still satisfy a count.
      expect(removed).toEqual(added);
    } finally {
      document.addEventListener = realAdd as typeof document.addEventListener;
      document.removeEventListener = realRemove as typeof document.removeEventListener;
    }
  });
});
