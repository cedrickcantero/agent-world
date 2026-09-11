import type { SessionSummary, WorldEvent } from '@agent-world/shared';
import type { Store } from '../state/store.js';
import { describeEvent, agoLabel } from './roster.js';
import { durationLabel, matchesQuery, perDay, perProject, sessionLabel, whenLabel, type DayCount } from './core/historyData.js';
import { capLinks, esc } from './core/format.js';
import { EVENT_MAX } from '../state/eventStore.js';

type Tab = 'sessions' | 'events' | 'stats';

// Chart geometry, in the SVGs' own user units rather than pixels: both charts are drawn at this
// size and stretched to the panel's width by CSS, so the numbers here never have to know how wide
// the panel is. The days chart stretches with preserveAspectRatio="none", scaling x and y by
// different factors to fill whatever width CSS gives it; the projects chart cannot do that any
// more now that it draws text (see projectsChart), so PROJECT_ROW_H is a little taller than a bare
// bar would need, to leave the label room at a size that is still legible after uniform scaling.
const CHART_W = 300;
const DAYS_H = 60;
const PROJECT_ROW_H = 16;
// How many session rows are drawn at once. The list is every transcript the index could summarize,
// which is already about 110 on a real machine and grows with the transcript directory forever,
// with nothing anywhere that ever removes one. perProject caps at ten for the same reason and
// format.ts has capLinks for the same reason again; this is the third instance of one pattern.
// Higher than those two because this is the tab you scroll, not a chart or a row of buttons, and
// because the filter searches the WHOLE list rather than the visible page, so what the cap costs
// is scrolling, not reach.
const MAX_SESSIONS_SHOWN = 50;
// Rounds an SVG coordinate to 2 decimal places, so the markup does not carry floating point noise
// like 133.33333333333334 for every bar and label. Shared by bar() and label() rather than each
// keeping its own copy: two copies of the same one-liner is the kind of drift that shows up as a
// bug only once someone changes one and not the other.
const round2 = (v: number) => Math.round(v * 100) / 100;

/**
 * The history panel: what has already happened, as opposed to the roster, which is what is
 * happening now.
 *
 * Three tabs over three different sources, deliberately in one panel. Sessions are transcripts on
 * disk, indexed by the server and asked for on every open; events are the same in-memory queue the
 * roster and the attention pill read, shown here newest first rather than ranked (the queue holds a
 * window, not the whole log, and this tab says so when it is at that window's edge); stats are the
 * sessions again, counted. Splitting them into three panels would mean three buttons in a top bar that is
 * already crowded, for three views of the same question.
 *
 * Opens and closes rather than living on screen, for the same reason the roster does: this is for
 * going and looking something up, not for ambient awareness, which the pill already carries.
 */
export class HistoryPanel {
  private el: HTMLDivElement | null = null;
  // The rows live in a div of their own, separate from the tab buttons and the filter input above
  // them. render() only ever touches this element's innerHTML, so nothing above it is ever torn
  // down and rebuilt. This is not a style preference: see openPanel.
  private list: HTMLDivElement | null = null;
  private input: HTMLInputElement | null = null;
  // Both subscriptions, dropped together on close, and there have to be two. The sessions and
  // stats tabs come from Store.sessions, which changes through the Store's own listeners when the
  // index answer lands; the events tab comes from EventStore's separate list, which changes with no
  // Store event at all when a row is read anywhere else in the UI. RosterPanel holds the same pair
  // for the same reason.
  private offs: Array<() => void> = [];
  private tab: Tab = 'sessions';
  private query = '';
  // The last markup written, so an unchanged render is skipped. agent:tail fires at every store
  // listener on every streamed line of every transcript, and rewriting the list for one of those
  // would drop the row under the pointer out from under it mid-reach, for rows that did not change
  // at all. Keyed by tab as well as body so two tabs that happen to render the same text (both
  // empty, say) cannot make a real switch look like a no-op.
  private lastHtml = '';
  // On document rather than on the panel, so it fires while the filter input has focus. That is the
  // normal state once you have started typing, at which point isTextEntryFocused() is true and
  // WorldScene.update deliberately suppresses every world key including Escape, so without this
  // handler the panel would have no keyboard dismissal at all.
  private onKeydown = (ev: KeyboardEvent) => { if (ev.key === 'Escape' && this.el) this.close(); };

  constructor(
    private root: HTMLElement,
    private store: Store,
    private onOpenSession: (sessionId: string, cwd: string) => void,
    // Handed the local midnight of the bar that was clicked, not the window: what a day bar knows
    // is which day it is, and turning that into a from/to pair is a decision about the replay
    // request (see dayWindow in historyData.ts), which main.ts owns along with the bar it opens.
    private onReplayDay: (start: number) => void,
    private now: () => number = Date.now,
  ) {}

  get open(): boolean { return this.el !== null; }

  toggle(): void {
    if (this.el) { this.close(); return; }
    this.openPanel();
  }

  close(): void {
    for (const off of this.offs) off();
    this.offs = [];
    document.removeEventListener('keydown', this.onKeydown);
    this.el?.remove();
    this.el = null;
    this.list = null;
    this.input = null;
    this.query = '';
    this.lastHtml = '';
    this.tab = 'sessions';
  }

  private openPanel(): void {
    this.el = document.createElement('div');
    this.el.className = 'history-panel';

    const tabs = document.createElement('div');
    tabs.className = 'history-tabs';
    tabs.innerHTML = (['sessions', 'events', 'stats'] as Tab[])
      .map((t) => `<button type="button" class="history-tab${t === this.tab ? ' active' : ''}" data-tab="${t}">${t}</button>`)
      .join('');
    this.el.appendChild(tabs);

    // Built once here and never touched by render(). The roster paid for this already: a version of
    // it rebuilt the input from a template string on every keystroke, which replaced the live
    // element and threw away focus after the first character. Creating it once and only ever
    // writing to the sibling list div below keeps the same <input> alive for the life of the panel,
    // so the browser's own focus and caret state just stay put, and switching tabs hides it rather
    // than removing it, which also keeps a typed query while you go and look at something else.
    // Do not fold this back into an innerHTML template.
    this.input = document.createElement('input');
    this.input.className = 'history-filter';
    this.input.type = 'text';
    this.input.placeholder = 'filter sessions';
    this.el.appendChild(this.input);

    this.list = document.createElement('div');
    this.list.className = 'history-list';
    this.el.appendChild(this.list);
    this.root.appendChild(this.el);

    // Every open, not just the first: the index is read off disk when asked for and never pushed,
    // so a panel that asked only once would show whatever the last open left behind, minus every
    // session that has finished since.
    this.store.requestSessions();

    // Re-rendered on every change to either source while open, so the index arriving behind an open
    // panel shows up rather than waiting for the next open, and an event landing while the events
    // tab is up appears there. See the `offs` field for why both are needed.
    this.offs.push(this.store.on(() => this.render()));
    this.offs.push(this.store.events.on(() => this.render()));
    document.addEventListener('keydown', this.onKeydown);

    this.el.addEventListener('input', (ev) => {
      const target = ev.target as HTMLInputElement;
      if (!target.classList.contains('history-filter')) return;
      this.query = target.value;
      this.render();
    });
    this.el.addEventListener('click', (ev) => this.onClick(ev));
    this.render();
    // Focused on open for the same reason the roster focuses its own filter on '/': so you can
    // start typing straight away instead of having to click into the box first. The panel always
    // opens on the Sessions tab (close() resets `tab`, and there is no other way in), which is the
    // only tab this input means anything on, so the check below is a guard against a future entry
    // point rather than a condition that can be false today.
    if (this.tab === 'sessions') this.input.focus();
  }

  private onClick(ev: Event): void {
    const target = ev.target as HTMLElement;
    const tab = target.closest('.history-tab') as HTMLElement | null;
    if (tab?.dataset.tab) { this.selectTab(tab.dataset.tab as Tab); return; }
    // BEFORE the session row lookup below, which returns early when nothing was hit: a day bar is
    // not a session row, so anything placed after that early return can never run for one.
    //
    // EVERY day bar carries the attribute, including the ones the chart draws at zero height. The
    // count on a bar comes from perDay, which buckets a session on the day it ENDED, while the
    // timeline the server builds selects by OVERLAP, and the two disagree constantly: measured on
    // the real corpus on this machine, 40 of 121 sessions span a local midnight and ten of the last
    // thirty days have a count of zero while 2 to 9 sessions were actually running in them. A bar
    // that refused to open because its count was zero was therefore hiding real days: 2026-08-19
    // answers with 8 ghosts and 374 changes behind a bar drawn as empty. This is the exact error
    // the spec names ("a session that runs past midnight is invisible on the day it did most of its
    // work if you select by end date") and that part 1 fixed on the server.
    //
    // A day that really does have nothing in it is answered by the replay bar's `quiet` branch,
    // which says so in words. That branch was unreachable until this changed, because a day that
    // ended a session necessarily overlaps its own window.
    const day = target.closest('[data-day-start]') as HTMLElement | null;
    if (day?.dataset.dayStart) {
      // Left open, like the session row below: main.ts wraps this callback in the same exclusive
      // group the other overlays use, so whether this panel gets out of the way is decided there,
      // once, rather than here and at every other entry point separately.
      this.onReplayDay(Number(day.dataset.dayStart));
      return;
    }
    const row = target.closest('.history-row.session') as HTMLElement | null;
    if (!row) return;
    const sessionId = row.dataset.sessionId;
    const cwd = row.dataset.cwd;
    if (!sessionId || !cwd) return;
    // Left open on purpose, unlike the roster's row click. That one closes because it travels the
    // camera and the panel it opens would sit underneath this one; this one hands the session to a
    // terminal outside the browser entirely, and reopening two or three in a row is a normal thing
    // to want.
    this.onOpenSession(sessionId, cwd);
  }

  private selectTab(tab: Tab): void {
    if (!this.el || tab === this.tab) return;
    this.tab = tab;
    for (const button of this.el.querySelectorAll('.history-tab')) {
      button.classList.toggle('active', (button as HTMLElement).dataset.tab === tab);
    }
    // Hidden rather than removed: the filter only means anything on the sessions tab, and leaving a
    // dead box on the other two reads as a broken control rather than an absent one. Hiding keeps
    // the element (and the query in it) alive across the round trip.
    if (this.input) this.input.hidden = tab !== 'sessions';
    this.render();
  }

  private render(): void {
    if (!this.el || !this.list) return;
    const body = this.tab === 'sessions' ? this.sessionsBody()
      : this.tab === 'events' ? this.eventsBody()
        : this.statsBody();
    const html = `${this.tab}\n${body}`;
    if (html === this.lastHtml) return;
    this.list.innerHTML = body;
    this.lastHtml = html;
  }

  private sessionsBody(): string {
    // Filtered before sorting, and sorted on the copy filter() just made: Store.sessions is a public
    // array that other readers share, and sorting it in place would reorder theirs too.
    const rows = this.store.sessions
      .filter((s) => matchesQuery(s, this.query))
      .sort((a, b) => b.startedAt - a.startedAt);
    // Capped AFTER filtering, never before: the filter is how you reach a session that is not on
    // the first page, so it has to search the whole list. Capping first would make it search the
    // page you can already see, which is the one search nobody needs.
    const { shown, more } = capLinks(rows, MAX_SESSIONS_SHOWN);
    const now = this.now();
    const body = rows.length === 0
      ? `<div class="history-empty">${this.query ? 'No session matches that' : 'No sessions yet'}</div>`
      : shown.map((s) => this.sessionRow(s, now)).join('');
    return body + this.moreNote(more) + this.unreadableNote();
  }

  private sessionRow(s: SessionSummary, now: number): string {
    // The cwd rides in a data attribute because session:open needs it: the server resolves nothing
    // for this message (the whole point is reaching a session the world stopped tracking), so the
    // directory has to travel with the id. Both go through esc: a title comes from a transcript
    // this app did not author, and a directory name can legitimately contain a quote.
    //
    // When it ran and for how long are two different questions and both are on the row. Without the
    // first, a hundred-odd undated rows offer nothing but list position to place a session in time,
    // and position only answers "before or after" for the rows still on screen.
    return `
      <div class="history-row session" data-session-id="${esc(s.sessionId)}" data-cwd="${esc(s.cwd)}" title="${esc(s.cwd)}">
        <span class="name">${esc(sessionLabel(s))}</span>
        <span class="what">${esc(s.project)}</span>
        <span class="when">${esc(whenLabel(s.endedAt, now))}</span>
        <span class="dur">${esc(durationLabel(s.durationMs))}</span>
      </div>`;
  }

  /** How many sessions the cap left off the end. Said in the panel rather than left to be inferred
   *  from a list that simply stops, the same way unreadableNote() reports what the index could not
   *  read: a truncated list that does not say it is truncated reads as a complete one. */
  private moreNote(more: number): string {
    if (!more) return '';
    return `<div class="history-note">${more} older ${more === 1 ? 'session' : 'sessions'} not shown; the filter searches all of them</div>`;
  }

  /** How many transcripts the server found but could not read. The server counts them instead of
   *  logging them, so this line is the only place a person can learn the list is incomplete. */
  private unreadableNote(): string {
    const n = this.store.sessionsUnreadable;
    if (!n) return '';
    return `<div class="history-note">${n} unreadable ${n === 1 ? 'transcript' : 'transcripts'}</div>`;
  }

  private eventsBody(): string {
    // EventStore.all() is already newest first, and this tab shows all of it rather than the
    // roster's ranking: the roster answers "who needs me", this answers "what has happened".
    const events = this.store.events.all();
    if (events.length === 0) return '<div class="history-empty">Nothing has happened yet</div>';
    const now = this.now();
    return events.map((e) => this.eventRow(e, now)).join('') + this.eventCapNote(events.length);
  }

  /** Said out loud once the list is at its cap, because at that point this tab is a window rather
   *  than the whole stream and nothing else on screen says so. The page holds EVENT_MAX events and
   *  the server replays that many on connect, while the log behind it keeps up to ten thousand
   *  lines over thirty days: the older ones exist, they are simply not here. Same reasoning as
   *  unreadableNote() on the sessions tab, which is the only place an incomplete index is admitted
   *  to be incomplete. */
  private eventCapNote(shown: number): string {
    if (shown < EVENT_MAX) return '';
    return `<div class="history-note">the last ${EVENT_MAX} events; older ones are in the server's log</div>`;
  }

  private eventRow(e: WorldEvent, now: number): string {
    // describeEvent and agoLabel come from roster.ts rather than being written again here, so the
    // two panels cannot end up describing the same event in two different ways.
    const read = this.store.events.isRead(e.id) ? ' read' : '';
    // No click handling and no data-event-id: acting on an event is the roster's job, and a row
    // here that silently marked something read would clear the pill from a screen that is about
    // looking, not doing.
    return `
      <div class="history-row event${read}">
        <span class="name">${esc(e.agentName)}</span>
        <span class="what">${esc(describeEvent(e))}</span>
        <span class="when">${esc(agoLabel(e.at, now))}</span>
      </div>`;
  }

  private statsBody(): string {
    const sessions = this.store.sessions;
    if (sessions.length === 0) return '<div class="history-empty">No sessions yet</div>';
    const days = this.daysChart(perDay(sessions, this.now()));
    const projects = this.projectsChart(perProject(sessions));
    // Each heading only appears over a chart that actually drew something. daysChart comes back
    // empty whenever every indexed session ended more than 30 days ago (perDay's whole window is
    // zero), which is a real case, not a bug: a heading over nothing reads as a broken panel. If
    // both come back empty, a bare pair of headings would double that; say so in words instead.
    if (!days && !projects) return '<div class="history-empty">Nothing to chart in the last 30 days</div>';
    return `
      ${days ? `<div class="history-chart-title">sessions per day</div>${days}` : ''}
      ${projects ? `<div class="history-chart-title">by project</div>${projects}` : ''}`;
  }

  /** A column per day, oldest left. Bars are a fraction of the busiest day rather than of an absolute
   *  scale: the question this answers is "which days were busy", not "how many is a lot". */
  private daysChart(days: readonly DayCount[]): string {
    const max = Math.max(0, ...days.map((d) => d.count));
    // Nothing to divide by, and a row of zero-height bars is a chart claiming to say something it
    // does not. The sessions tab has already said there are none.
    if (max === 0) return '';
    const slot = CHART_W / days.length;
    const bars = days.map((d, i) => {
      const h = (d.count / max) * DAYS_H;
      const x = i * slot + 1;
      const w = Math.max(1, slot - 2);
      // The day's own local midnight, so clicking it can replay that day without parsing the label
      // back into a date (it has no year in it to parse). Carried by EVERY day, the zero-count ones
      // included: `count` buckets a session on the day it ended and the replay timeline selects by
      // overlap, so a bar reading zero routinely has a day's work behind it (see onClick for the
      // measurements).
      //
      // It rides on a SEPARATE full height rect rather than on the drawn bar, and that is the whole
      // point rather than a detail. A zero-count day draws at height 0, and an SVG rect with no area
      // is not hit testable: it has no fill geometry, elementFromPoint never returns it, and a real
      // click on that strip lands on the <svg> instead. Putting the attribute on the drawn bar made
      // the markup say every day was a way in while the browser still refused 26 of the 30. The unit
      // tests could not see it because dispatching a MouseEvent at an element skips hit testing
      // altogether, which is the only reason it shipped.
      //
      // Transparent rather than styled, and drawn FIRST so the visible bar sits over it: the chart
      // still draws exactly what it drew before, and only what can be clicked has changed.
      const hit = `<rect class="history-day-hit" x="${round2(x)}" y="0" width="${round2(w)}" height="${DAYS_H}" fill="transparent" data-day-start="${d.start}"><title>${esc(`${d.label}: ${d.count}`)}</title></rect>`;
      // Kept even at height zero, so bar i is always day i: skipping empty days would silently
      // compress the month and make a quiet week look like a busy one.
      return hit + this.bar(x, DAYS_H - h, w, h, `${d.label}: ${d.count}`);
    });
    return `<svg class="history-chart" data-chart="days" viewBox="0 0 ${CHART_W} ${DAYS_H}" preserveAspectRatio="none" role="img">${bars.join('')}</svg>`;
  }

  /** A row per project, busiest first, already capped by perProject so forty projects cannot become
   *  forty bars. The name used to live only in a <title>, reachable by hover alone, which fails the
   *  question this tab exists to answer ("which projects am I actually running") on sight, and is
   *  unreachable at all on a touch device or from the keyboard. It is drawn as real <text> now,
   *  sitting over its own bar rather than beside it in a label column: this is a 300 unit wide strip
   *  and every row is already that full width, so a column would just be the bars redrawn narrower.
   *  The <title> stays alongside it, since it still carries the count and is still what a screen
   *  reader reads. */
  private projectsChart(projects: readonly { project: string; count: number }[]): string {
    const max = Math.max(0, ...projects.map((p) => p.count));
    if (max === 0) return '';
    const height = projects.length * PROJECT_ROW_H;
    const bars = projects.map((p, i) => {
      const y = i * PROJECT_ROW_H;
      const w = (p.count / max) * CHART_W;
      return this.bar(0, y, w, PROJECT_ROW_H - 4, `${p.project}: ${p.count}`)
        + this.label(4, y + PROJECT_ROW_H / 2, p.project);
    });
    // No preserveAspectRatio="none" here, unlike the days chart. That attribute scales x and y
    // independently to fill whatever box CSS hands the element, which is exactly what stretches a
    // <text> horizontally the instant the rendered width and this 300 unit viewBox disagree, which
    // is always (the panel is nowhere near 300px). A bar has no shape to protect, only a height, so
    // the days chart loses nothing by scaling that way; a letter does. Leaving this at the default
    // keeps the two scale factors equal, and the chart still fills the panel's usual width because
    // nothing here gives the <svg> a fixed height to fight that scale: .history-chart in styles.css
    // sets width alone, so the browser derives the height from this viewBox, which is exactly the
    // height a uniform scale of that width already produces.
    return `<svg class="history-chart" data-chart="projects" viewBox="0 0 ${CHART_W} ${height}" role="img">${bars.join('')}</svg>`;
  }

  /** One bar, with its label as a <title> child so the browser's own tooltip names it on hover and
   *  a screen reader reads it, with no tooltip machinery of ours in between.
   *
   *  `attrs` is interpolated raw into the tag and defaults to nothing, so the projects chart keeps
   *  calling this unchanged. It is for attributes THIS FILE writes (the day chart's data-day-start),
   *  never for anything that came off a transcript: everything from outside goes through esc, and a
   *  raw hook wide enough to take a caller's string is only safe while every caller is here. */
  private bar(x: number, y: number, w: number, h: number, label: string, attrs = ''): string {
    return `<rect x="${round2(x)}" y="${round2(y)}" width="${round2(w)}" height="${round2(h)}"${attrs}><title>${esc(label)}</title></rect>`;
  }

  /** A project's name, drawn over its own bar rather than measured and given a solid backing rect.
   *  Contrast against both the filled part of the bar and the empty track past a short one comes
   *  entirely from styles.css: a thin stroke in the panel's own background colour, painted before
   *  the fill (`paint-order: stroke fill`), acts as a halo that reads against either one without
   *  this file knowing where the bar ends. */
  private label(x: number, y: number, text: string): string {
    return `<text x="${round2(x)}" y="${round2(y)}" class="history-chart-label" dominant-baseline="central">${esc(text)}</text>`;
  }
}
