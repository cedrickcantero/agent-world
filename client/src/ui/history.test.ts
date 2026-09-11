// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ClientMessage, SessionSummary, WorldEvent } from '@agent-world/shared';
import { Store } from '../state/store.js';
import { HistoryPanel } from './history.js';
import { isTextEntryFocused } from './textEntry.js';
import { whenLabel } from './core/historyData.js';
import { EVENT_MAX } from '../state/eventStore.js';

const DAY = 24 * 60 * 60 * 1000;
// A fixed "now" so the day chart has a stable window and the ago labels do not drift with the clock.
const NOW = new Date('2026-09-08T12:00:00').getTime();

const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: 's1abcdef', cwd: '/w/demo', project: 'demo',
  startedAt: NOW - DAY, endedAt: NOW - DAY + 45_000, durationMs: 45_000, bytes: 10, ...over,
});

const event = (over: Partial<WorldEvent> = {}): WorldEvent => ({
  id: 'e1', kind: 'turn:ended', agentId: 'a1', agentName: 'demo-ab12',
  project: 'demo', owned: true, at: NOW - 5000, ...over,
});

const made: HTMLElement[] = [];
afterEach(() => { for (const el of made) el.remove(); made.length = 0; });

// A real Store, not a stub: the panel asks it for the index on open, reads the list back off it,
// and re-renders on its listener list as well as on the event store's, and only a real Store does
// all three the way the running app does.
function harness(sessions: SessionSummary[] = [], unreadable = 0) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  made.push(root);
  const sent: ClientMessage[] = [];
  const store = new Store({ send: (m) => sent.push(m) });
  if (sessions.length || unreadable) store.apply({ type: 'history:sessions', sessions, unreadable });
  const onOpenSession = vi.fn();
  const onReplayDay = vi.fn();
  const panel = new HistoryPanel(root, store, onOpenSession, onReplayDay, () => NOW);
  return { root, store, events: store.events, sent, onOpenSession, onReplayDay, panel };
}

const tab = (root: HTMLElement, name: string) => (root.querySelector(`[data-tab="${name}"]`) as HTMLElement).click();

describe('HistoryPanel sessions tab', () => {
  it('lists a session by its label, its project and its duration', () => {
    const { root, panel } = harness([summary({ title: 'the big refactor', project: 'demo', durationMs: 45_000 })]);
    panel.toggle();
    const row = root.querySelector('.history-row.session') as HTMLElement;
    expect(row.textContent).toContain('the big refactor');
    expect(row.textContent).toContain('demo');
    expect(row.textContent).toContain('45s');
  });

  // An untitled transcript is displayed by sessionLabel's project-plus-short-id fallback, which is
  // the same name the live world gives that session, so it does not get renamed by finishing.
  it('falls back to the project and short id when the transcript has no title', () => {
    const { root, panel } = harness([summary({ sessionId: 'abcd1234', project: 'world' })]);
    panel.toggle();
    expect(root.textContent).toContain('world-abcd');
  });

  it('lists the newest session first', () => {
    const { root, panel } = harness([
      summary({ sessionId: 'old', title: 'older one', startedAt: NOW - 5 * DAY }),
      summary({ sessionId: 'new', title: 'newer one', startedAt: NOW - DAY }),
    ]);
    panel.toggle();
    const rows = [...root.querySelectorAll('.history-row.session')];
    expect(rows[0].textContent).toContain('newer one');
  });

  it('narrows the list as the filter is typed', () => {
    const { root, panel } = harness([
      summary({ sessionId: 'a', title: 'pickle work' }),
      summary({ sessionId: 'b', title: 'something else' }),
    ]);
    panel.toggle();
    const input = root.querySelector('.history-filter') as HTMLInputElement;
    input.value = 'pickle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelectorAll('.history-row.session')).toHaveLength(1);
  });

  it('says so rather than rendering an empty box when nothing matches', () => {
    const { root, panel } = harness([summary()]);
    panel.toggle();
    const input = root.querySelector('.history-filter') as HTMLInputElement;
    input.value = 'zzz';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelectorAll('.history-row')).toHaveLength(0);
    expect(root.textContent).toContain('No session matches');
  });

  it('says so when there are no sessions at all', () => {
    const { root, panel } = harness([]);
    panel.toggle();
    expect(root.textContent).toContain('No sessions yet');
  });

  // The bug the roster already paid for: rebuilding the input on every render destroyed its focus,
  // so you got one character in and the field went dead. Two keystrokes is the smallest case that
  // shows it, and a one-shot value assignment does not.
  it('keeps focus and the typed value across keystrokes', () => {
    const { root, panel } = harness([summary({ title: 'pickle work' }), summary({ sessionId: 'b', title: 'other' })]);
    panel.toggle();
    const input = root.querySelector('.history-filter') as HTMLInputElement;
    input.focus();
    for (const value of ['p', 'pi']) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(value);
    }
    expect(root.querySelectorAll('.history-row.session')).toHaveLength(1);
  });

  it('reopens a clicked session by its id and its directory', () => {
    const { root, onOpenSession, panel } = harness([summary({ sessionId: 'sess-9', cwd: '/w/demo' })]);
    panel.toggle();
    (root.querySelector('.history-row.session') as HTMLElement).click();
    expect(onOpenSession).toHaveBeenCalledWith('sess-9', '/w/demo');
  });

  // The click handler reads data-session-id and data-cwd off the row via closest('.history-row.session'),
  // not off ev.target directly, because a click almost always lands on one of the spans inside the
  // row rather than the row element itself.
  it('reopens the right session when the click lands on a child span, not the row itself', () => {
    const { root, onOpenSession, panel } = harness([summary({ sessionId: 'sess-9', cwd: '/w/demo', title: 'the big refactor' })]);
    panel.toggle();
    const nameSpan = root.querySelector('.history-row.session .name') as HTMLElement;
    expect(nameSpan.textContent).toContain('the big refactor');
    nameSpan.click();
    expect(onOpenSession).toHaveBeenCalledWith('sess-9', '/w/demo');
  });

  // The index is read off disk when it is asked for, not pushed, so a panel that never asked would
  // show whatever the last open happened to leave behind.
  it('asks the server for a fresh index every time it opens', () => {
    const { sent, panel } = harness([summary()]);
    panel.toggle();
    expect(sent).toContainEqual({ type: 'history:sessions' });
    panel.close();
    panel.toggle();
    expect(sent.filter((m) => m.type === 'history:sessions')).toHaveLength(2);
  });

  it('renders the index that arrives behind an already open panel', () => {
    const { root, store, panel } = harness([]);
    panel.toggle();
    expect(root.textContent).toContain('No sessions yet');
    store.apply({ type: 'history:sessions', sessions: [summary({ title: 'arrived late' })], unreadable: 0 });
    expect(root.textContent).toContain('arrived late');
  });

  // The server counts what it could not read rather than logging it, so the only place a person can
  // learn the list is incomplete is here.
  it('reports transcripts the server could not read', () => {
    const { root, panel } = harness([summary()], 3);
    panel.toggle();
    expect(root.textContent).toContain('3 unreadable');
  });

  // The design document asks a row for "the project, the title, when it ran and for how long", and
  // it was missing the third. With a hundred-odd undated rows the only signal of when anything
  // happened was list position, which only answers "before or after" and only for the rows on
  // screen.
  it('says when a session ran as well as how long it took', () => {
    const { root, panel } = harness([summary({ title: 'the big refactor', endedAt: NOW - 3 * DAY, durationMs: 45_000 })]);
    panel.toggle();
    const row = root.querySelector('.history-row.session') as HTMLElement;
    expect(row.querySelector('.when')!.textContent).toBe(whenLabel(NOW - 3 * DAY, NOW));
    expect(row.querySelector('.dur')!.textContent).toBe('45s');
  });

  // About 110 sessions on a real machine today, growing with the transcript directory forever and
  // nothing anywhere that removes one. perProject caps at ten and format.ts has capLinks for the
  // same reason; this list had no cap at all.
  it('caps how many rows it draws and says how many it left off', () => {
    const many = Array.from({ length: 60 }, (_, i) => summary({ sessionId: `s${i}`, title: `session ${i}`, startedAt: NOW - i * 1000 }));
    const { root, panel } = harness(many);
    panel.toggle();
    expect(root.querySelectorAll('.history-row.session')).toHaveLength(50);
    expect(root.textContent).toContain('10 older sessions not shown');
  });

  // The cap is a drawing limit, not a search limit. Filtering only the visible page would make the
  // filter useless for exactly the sessions the cap hid, which are the ones you cannot scroll to.
  it('filters the whole list, not only the rows the cap left visible', () => {
    const many = Array.from({ length: 60 }, (_, i) => summary({ sessionId: `s${i}`, title: `session ${i}`, startedAt: NOW - i * 1000 }));
    const { root, panel } = harness(many);
    panel.toggle();
    const input = root.querySelector('.history-filter') as HTMLInputElement;
    // The 59th newest, well past the 50 row cap.
    input.value = 'session 58';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const rows = [...root.querySelectorAll('.history-row.session')];
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('session 58');
    expect(root.textContent).not.toContain('not shown');
  });
});

describe('HistoryPanel events tab', () => {
  it('describes an event in the roster\'s own words', () => {
    const { root, events, panel } = harness();
    events.add(event({ kind: 'permission:requested', tool: 'Bash', agentName: 'demo-ab12' }));
    panel.toggle();
    tab(root, 'events');
    const row = root.querySelector('.history-row.event') as HTMLElement;
    expect(row.textContent).toContain('demo-ab12');
    expect(row.textContent).toContain('needs approval for Bash');
    expect(row.textContent).toContain('5s');
  });

  it('lists the newest event first and dims one that has been read', () => {
    const { root, events, panel } = harness();
    events.add(event({ id: 'older', at: NOW - 60_000, agentName: 'first' }));
    events.add(event({ id: 'newer', at: NOW - 1000, agentName: 'second' }));
    events.markRead('older');
    panel.toggle();
    tab(root, 'events');
    const rows = [...root.querySelectorAll('.history-row.event')];
    expect(rows[0].textContent).toContain('second');
    expect(rows[0].classList.contains('read')).toBe(false);
    expect(rows[1].classList.contains('read')).toBe(true);
  });

  it('says so when nothing has happened yet', () => {
    const { root, panel } = harness();
    panel.toggle();
    tab(root, 'events');
    expect(root.textContent).toContain('Nothing has happened yet');
  });

  // The filter is about sessions. Leaving it on the events tab would offer a control that silently
  // does nothing, which reads as a broken box rather than an absent one.
  it('hides the filter on the events tab and brings it back with the typed query intact', () => {
    const { root, panel } = harness([summary({ title: 'pickle work' })]);
    panel.toggle();
    const input = root.querySelector('.history-filter') as HTMLInputElement;
    input.value = 'pickle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    tab(root, 'events');
    expect(input.hidden).toBe(true);
    tab(root, 'sessions');
    expect(input.hidden).toBe(false);
    expect(input.value).toBe('pickle');
    expect(root.querySelectorAll('.history-row.session')).toHaveLength(1);
  });

  it('re-renders while open when an event arrives behind it', () => {
    const { root, events, panel } = harness();
    panel.toggle();
    tab(root, 'events');
    events.add(event({ agentName: 'late-arrival' }));
    expect(root.textContent).toContain('late-arrival');
  });

  // This tab shows a window on the stream, not the stream: EventStore keeps EVENT_MAX and the
  // server replays that many on connect, while the log behind them keeps up to ten thousand lines
  // over thirty days. At the cap the tab is complete-looking and wrong, with nothing to say the
  // older events exist, which is the gap the sessions tab's unreadable line already fills for the
  // other list.
  it('says the list is a window once it is at its cap', () => {
    const { root, events, panel } = harness();
    for (let i = 0; i < EVENT_MAX; i++) events.add(event({ id: `e${i}`, at: NOW - i * 1000 }));
    panel.toggle();
    tab(root, 'events');
    expect(root.querySelectorAll('.history-row.event')).toHaveLength(EVENT_MAX);
    expect(root.textContent).toContain(`the last ${EVENT_MAX} events`);
  });

  it('says nothing of the sort while the list is short of the cap', () => {
    const { root, events, panel } = harness();
    for (let i = 0; i < EVENT_MAX - 1; i++) events.add(event({ id: `e${i}`, at: NOW - i * 1000 }));
    panel.toggle();
    tab(root, 'events');
    expect(root.textContent).not.toContain('older ones are in');
  });
});

describe('HistoryPanel stats tab', () => {
  it('renders one bar per day and one per project', () => {
    const { root, panel } = harness([
      summary({ sessionId: 'a', project: 'demo' }),
      summary({ sessionId: 'b', project: 'demo' }),
      summary({ sessionId: 'c', project: 'world' }),
    ]);
    panel.toggle();
    tab(root, 'stats');
    // 30 days is perDay's window, empty days included: a chart that omitted them would lie about
    // the shape of a month. Two rects per day: the drawn bar, plus a full height transparent one
    // carrying the click (see daysChart for why a zero-height bar cannot take it).
    expect(root.querySelectorAll('[data-chart="days"] rect:not(.history-day-hit)')).toHaveLength(30);
    expect(root.querySelectorAll('[data-chart="days"] rect.history-day-hit')).toHaveLength(30);
    expect(root.querySelectorAll('[data-chart="projects"] rect')).toHaveLength(2);
  });

  it('names each bar in a title child, so hovering explains it with no tooltip machinery', () => {
    const { root, panel } = harness([summary({ project: 'demo' })]);
    panel.toggle();
    tab(root, 'stats');
    const bar = root.querySelector('[data-chart="projects"] rect') as SVGElement;
    expect(bar.querySelector('title')?.textContent).toContain('demo');
    expect(bar.querySelector('title')?.textContent).toContain('1');
  });

  it('draws the busiest project full width and the rest as a fraction of it', () => {
    const { root, panel } = harness([
      summary({ sessionId: 'a', project: 'demo' }),
      summary({ sessionId: 'b', project: 'demo' }),
      summary({ sessionId: 'c', project: 'world' }),
    ]);
    panel.toggle();
    tab(root, 'stats');
    const bars = [...root.querySelectorAll('[data-chart="projects"] rect')];
    const width = (el: Element) => Number(el.getAttribute('width'));
    expect(width(bars[1])).toBeCloseTo(width(bars[0]) / 2, 5);
  });

  it('renders no chart at all rather than a flat one when there is nothing to count', () => {
    const { root, panel } = harness([]);
    panel.toggle();
    tab(root, 'stats');
    expect(root.querySelectorAll('svg')).toHaveLength(0);
    expect(root.textContent).toContain('No sessions yet');
  });

  // The name used to live only inside the bar's <title>, reachable by hover alone: fine for a
  // screen reader but not for the question this tab exists to answer at a glance, and not reachable
  // at all on a touch device or from the keyboard. It has to be real text in the SVG.
  it('draws each project name as text on the chart, not only inside the title', () => {
    const { root, panel } = harness([summary({ project: 'demo' })]);
    panel.toggle();
    tab(root, 'stats');
    const text = root.querySelector('[data-chart="projects"] text');
    expect(text?.textContent).toBe('demo');
  });

  it('escapes a project name that contains markup on the chart', () => {
    const { root, panel } = harness([summary({ project: '<b>hax</b>' })]);
    panel.toggle();
    tab(root, 'stats');
    const text = root.querySelector('[data-chart="projects"] text');
    expect(text?.querySelector('b')).toBeNull();
    expect(text?.textContent).toBe('<b>hax</b>');
  });

  // perDay's window is the last 30 days; a session that ended further back than that leaves every
  // bar in the days chart at zero, and daysChart already refuses to draw a chart claiming to say
  // something it does not. The heading above it must go quiet along with it, or a title with no
  // chart under it reads as a broken panel. The projects chart is unaffected: perProject counts
  // every indexed session regardless of when it ran.
  // The way into replay. The bar carries the local midnight it covers (perDay's `start`), because
  // the label it displays has no year in it to parse a date back out of.
  it('clicking a day bar with sessions in it asks to replay that day', () => {
    const { root, panel, onReplayDay } = harness([summary({ endedAt: NOW - DAY })]);
    panel.toggle();
    tab(root, 'stats');
    // Selected by its OWN timestamp rather than by taking the first rect carrying the attribute.
    // Every bar carries it now (see the test below for why), so "the first one" is the oldest bar
    // in the window, not the day this test is about.
    const yesterday = new Date(NOW - DAY).setHours(0, 0, 0, 0);
    const bar = root.querySelector(`[data-chart="days"] rect[data-day-start="${yesterday}"]`) as SVGElement;
    bar.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onReplayDay).toHaveBeenCalledTimes(1);
    // Yesterday's local midnight: NOW is midday, and the session ended a day before it.
    expect(onReplayDay).toHaveBeenCalledWith(yesterday);
  });

  // A bar's count is perDay's, which buckets a session on the day it ENDED. The replay timeline
  // selects by OVERLAP instead, so a zero-count bar is not an empty day: on the real corpus on this
  // machine 40 of 121 sessions cross a local midnight, and ten of the last thirty days have a count
  // of zero while 2 to 9 sessions were running inside them (2026-08-19 answers with 8 ghosts and
  // 374 changes). Refusing to open one hid a third of the real days behind a bar the chart drew as
  // empty, which is the very error the spec names for the server side and part 1 fixed there.
  //
  // The zero day is picked by POSITION rather than by the absence of the attribute (the oldest bar
  // in a 30 day window holding one session from yesterday), so this asserts the day the OLD rule
  // refused, not merely some day that happens to carry the attribute.
  it('clicking a day bar with no sessions in it still starts a replay, because the count is by end date and replay is by overlap', () => {
    const { root, panel, onReplayDay } = harness([summary({ endedAt: NOW - DAY })]);
    panel.toggle();
    tab(root, 'stats');
    const bars = [...root.querySelectorAll('[data-chart="days"] rect.history-day-hit')];
    expect(bars).toHaveLength(30);
    expect(bars[0].querySelector('title')?.textContent).toContain(': 0');
    bars[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onReplayDay).toHaveBeenCalledTimes(1);
    // The oldest bar of a 30 day window ending today: 29 days before today's local midnight.
    const oldest = new Date(NOW);
    oldest.setHours(0, 0, 0, 0);
    oldest.setDate(oldest.getDate() - 29);
    expect(onReplayDay).toHaveBeenCalledWith(oldest.getTime());
  });

  // The same claim from the markup's side rather than the click's, so a future edit that drops the
  // attribute back onto only the busy days fails here even if the click handler is left alone. Real
  // reason, again: ten of this machine's last thirty days are drawn at zero while sessions were
  // running through them, and every one of those bars has to be a way in.
  it('gives every day a full height hit target, including the days drawn at zero', () => {
    // The attribute alone was not enough and shipping it that way was the bug: a zero-count day
    // draws at height 0, and an SVG rect with no area cannot be clicked in a real browser. So this
    // asserts the GEOMETRY, not just the attribute, since a MouseEvent dispatched straight at an
    // element skips hit testing and would pass either way.
    const { root, panel } = harness([summary({ endedAt: NOW - DAY })]);
    panel.toggle();
    tab(root, 'stats');
    const hits = [...root.querySelectorAll('[data-chart="days"] rect.history-day-hit')];
    expect(hits).toHaveLength(30);
    expect(hits.every((b) => (b as HTMLElement).dataset.dayStart)).toBe(true);
    expect(hits.every((b) => Number(b.getAttribute('height')) > 0)).toBe(true);
    expect(hits.every((b) => Number(b.getAttribute('width')) > 0)).toBe(true);

    // And the drawn bars are untouched: the chart still says exactly what it said before, including
    // the zero-height bar that keeps bar i aligned with day i.
    const drawn = [...root.querySelectorAll('[data-chart="days"] rect:not(.history-day-hit)')];
    expect(drawn.filter((b) => Number(b.getAttribute('height')) === 0).length).toBe(29);
  });

  // The bars are drawn by the same private helper the projects chart uses, which grew an attribute
  // hook for this. The projects chart must not have picked one up along the way: a project bar is
  // not a day and carries no instant.
  it('leaves the projects chart bars without a day start', () => {
    const { root, panel } = harness([summary({ endedAt: NOW - DAY })]);
    panel.toggle();
    tab(root, 'stats');
    expect(root.querySelectorAll('[data-chart="projects"] rect[data-day-start]')).toHaveLength(0);
  });

  it('omits the sessions-per-day heading, but keeps the projects chart, when every session is over 30 days old', () => {
    const { root, panel } = harness([summary({ sessionId: 'old', project: 'demo', startedAt: NOW - 40 * DAY, endedAt: NOW - 40 * DAY + 1000 })]);
    panel.toggle();
    tab(root, 'stats');
    expect(root.textContent).not.toContain('sessions per day');
    expect(root.querySelectorAll('[data-chart="days"] rect')).toHaveLength(0);
    expect(root.textContent).toContain('by project');
    expect(root.querySelectorAll('[data-chart="projects"] rect')).toHaveLength(1);
  });
});

describe('HistoryPanel lifecycle', () => {
  // The panel always opens on the Sessions tab, the only tab the filter means anything on, so it
  // should be usable the instant the panel is open rather than needing an extra click into the box
  // first: the same reason the roster focuses its own filter when '/' opens it.
  it('focuses the filter input on open', () => {
    const { root, panel } = harness([summary()]);
    panel.toggle();
    expect(document.activeElement).toBe(root.querySelector('.history-filter'));
  });

  it('closes when toggled twice', () => {
    const { root, panel } = harness();
    panel.toggle();
    panel.toggle();
    expect(root.querySelector('.history-panel')).toBeNull();
    expect(panel.open).toBe(false);
  });

  // The panel's filter takes focus, at which point isTextEntryFocused() is true and WorldScene
  // suppresses every world key including Escape, so the panel needs its own handler on document or
  // it has no keyboard dismissal at all.
  it('closes on Escape while the filter has focus', () => {
    const { root, panel } = harness([summary()]);
    panel.toggle();
    (root.querySelector('.history-filter') as HTMLInputElement).focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(root.querySelector('.history-panel')).toBeNull();
  });

  // Clicking a tab is the only way to reach the events and stats tabs, and it moves focus off the
  // filter and onto a <button>, which is not text entry. That un-suppressed WorldScene's whole key
  // block behind the open panel: the avatar walked on WASD, Space re-centred the camera, and
  // Escape reached both this panel's handler AND WorldScene's `this.panel?.close()`, so one Escape
  // from the sessions tab closed one thing and one from events or stats closed two. The panel
  // being open is now a suppression condition of its own, whatever holds focus.
  it('keeps the world suppressed when a tab button holds focus rather than the filter', () => {
    const { root, panel } = harness([summary()]);
    panel.toggle();
    const button = root.querySelector('.history-tab[data-tab="events"]') as HTMLButtonElement;
    button.click();
    // jsdom's own .click() does not move focus the way a real browser does, so the focus a real
    // tab click leaves behind is set here by hand. history.spec.ts proves the browser does it.
    button.focus();
    expect(document.activeElement).toBe(button);
    expect(isTextEntryFocused()).toBe(true);
    panel.close();
    expect(isTextEntryFocused()).toBe(false);
  });

  it('stops listening for Escape once closed, so a later one cannot reach it', () => {
    const { root, panel } = harness();
    panel.toggle();
    panel.close();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    panel.toggle();
    expect(root.querySelector('.history-panel')).not.toBeNull();
  });

  // A subscription left behind would keep rendering into a detached element for the life of the
  // page, once per store change, and there is one per open. Two subscriptions, not one: the
  // sessions and stats tabs re-render off Store's own listeners, and the events tab re-renders off
  // EventStore's separate list (see the `offs` field comment), so a leak in the second one would
  // pass a test that only checked the first.
  it('drops its store subscription on close', () => {
    const { store, panel } = harness();
    const count = () => (store as unknown as { listeners: Set<unknown> }).listeners.size;
    // Store's own constructor already holds one EventStore subscription of its own (to report what
    // has been read), so the panel's baseline is whatever that leaves behind, not zero.
    const eventsCount = () => (store.events as unknown as { listeners: unknown[] }).listeners.length;
    const baseEvents = eventsCount();
    expect(count()).toBe(0);
    panel.toggle();
    expect(count()).toBe(1);
    expect(eventsCount()).toBe(baseEvents + 1);
    panel.close();
    expect(count()).toBe(0);
    expect(eventsCount()).toBe(baseEvents);
  });

  // agent:tail fires on every streamed line of every transcript, and rewriting the list for one
  // would pull the row under the pointer out from under it mid-reach.
  it('leaves the rows alone when a store change alters nothing it shows', () => {
    const { root, store, panel } = harness([summary()]);
    panel.toggle();
    const row = root.querySelector('.history-row.session');
    store.apply({ type: 'agent:tail', id: 'a1', lines: [] });
    expect(root.querySelector('.history-row.session')).toBe(row);
  });

  // Session titles and cwds come out of transcripts this app did not author, so they are markup
  // until proven otherwise.
  it('escapes a session title that contains markup', () => {
    const { root, panel } = harness([summary({ title: '<img src=x onerror=alert(1)>' })]);
    panel.toggle();
    expect(root.querySelector('.history-row.session img')).toBeNull();
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('reopens a session whose directory contains a quote, without breaking out of the attribute', () => {
    const { root, onOpenSession, panel } = harness([summary({ sessionId: 's"1', cwd: '/w/a"b' })]);
    panel.toggle();
    (root.querySelector('.history-row.session') as HTMLElement).click();
    expect(onOpenSession).toHaveBeenCalledWith('s"1', '/w/a"b');
  });
});
