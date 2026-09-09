import { describe, it, expect } from 'vitest';
import type { SessionSummary } from '@agent-world/shared';
import { durationLabel, matchesQuery, perDay, perProject, sessionLabel, whenLabel } from './historyData.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-09-07T12:00:00.000Z');

/** The month and day of an instant as the browser's own timezone sees it, in the same MM-DD shape
 *  perDay and whenLabel produce. Written out here rather than imported from historyData: a test
 *  that formats its expected value with the function under test cannot catch that function
 *  formatting the wrong day. */
const localMonthDay = (at: number) => {
  const d = new Date(at);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** An instant on the same local calendar day as `base` whose UTC calendar day is a different one:
 *  half an hour after local midnight east of Greenwich, half an hour before it in the west. This
 *  is the only kind of instant that can tell a local-day implementation from a UTC one, and it
 *  exists at every offset except zero, which is why the suite pins a non-UTC zone. */
function crossesUtcMidnight(base: number): number {
  const d = new Date(base);
  d.setHours(d.getTimezoneOffset() < 0 ? 0 : 23, 30, 0, 0);
  return d.getTime();
}

const session = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: '7e713ff5-d95b-4a0c-85dc-a81822175e58', cwd: '/w/demo', project: 'demo',
  startedAt: T0, endedAt: T0 + 60_000, durationMs: 60_000, bytes: 4096, ...over,
});

describe('sessionLabel', () => {
  it('uses the transcript title when it has one', () => {
    expect(sessionLabel(session({ title: 'Host console rebuild' }))).toBe('Host console rebuild');
  });

  // The same fallback agentTracker uses for a live session with no title, so a session called one
  // thing while it runs is not called something else once it is history.
  it('falls back to the project and the first four characters of the id', () => {
    expect(sessionLabel(session({ title: undefined }))).toBe('demo-7e71');
  });

  it('falls back to the id alone when there is no project either', () => {
    expect(sessionLabel(session({ title: undefined, project: '' }))).toBe('7e71');
  });
});

describe('durationLabel', () => {
  it('is coarse, like the rest of this app', () => {
    expect(durationLabel(5_000)).toBe('5s');
    expect(durationLabel(90_000)).toBe('2m');
    expect(durationLabel(2 * 60 * 60 * 1000)).toBe('2h');
  });

  it('says nothing useful rather than 0s for a session with no measurable duration', () => {
    expect(durationLabel(0)).toBe('');
  });

  // Guarding on raw seconds while displaying separately rounded minutes produced "60m", which reads
  // as an hour without saying so.
  it('never renders sixty of a smaller unit', () => {
    expect(durationLabel(3_599_000)).toBe('1h');
    expect(durationLabel(59_600)).toBe('1m');
  });
});

describe('whenLabel', () => {
  // Inside the first day the ago form is what you want to read, and it is the same wording the
  // roster and the events tab use for the same idea, from the same function.
  it('says how long ago for a session that ran today', () => {
    expect(whenLabel(T0 - 20 * 60_000, T0)).toBe('20m');
    expect(whenLabel(T0 - 6 * 60 * 60_000, T0)).toBe('6h');
  });

  // agoLabel stops at hours by design, since the queue it was written for only holds recent
  // events. Left alone, a transcript from last month renders as "720h".
  it('gives a local calendar date to anything older than a day, not a count of hours', () => {
    const label = whenLabel(T0 - 30 * DAY, T0);
    expect(label).toBe(localMonthDay(T0 - 30 * DAY));
    expect(label).not.toMatch(/h$/);
  });

  // The same MM-DD the day chart labels its bars with, and local for the same reason: the date a
  // person reads off a row has to be the date they remember working, not the UTC one.
  it('dates by the local calendar day, not the UTC one', () => {
    const at = crossesUtcMidnight(T0 - 5 * DAY);
    expect(new Date(at).toISOString().slice(5, 10)).not.toBe(localMonthDay(at));
    expect(whenLabel(at, T0)).toBe(localMonthDay(at));
  });

  // A summary the index could not date at all. The epoch's own date rendered as a real one would
  // claim January 1970 happened, the same reason durationLabel is empty for zero.
  it('says nothing rather than dating a session with no end time', () => {
    expect(whenLabel(0, T0)).toBe('');
  });
});

describe('matchesQuery', () => {
  const s = session({ title: 'Host console rebuild', project: 'pickleball', cwd: '/w/pickleball' });

  it('matches everything on an empty query', () => {
    expect(matchesQuery(s, '')).toBe(true);
  });

  it('matches the title, the project and the cwd, ignoring case', () => {
    expect(matchesQuery(s, 'HOST')).toBe(true);
    expect(matchesQuery(s, 'pickle')).toBe(true);
    expect(matchesQuery(s, '/w/pick')).toBe(true);
  });

  // A session with no title is displayed by its fallback label, so that is what a person sees and
  // what they will type. Matching only the raw fields would make a visible row unfindable.
  it('matches the fallback label of an untitled session', () => {
    expect(matchesQuery(session({ title: undefined }), 'demo-7e71')).toBe(true);
  });

  it('matches nothing that is not there', () => {
    expect(matchesQuery(s, 'zzz')).toBe(false);
  });
});

describe('perDay', () => {
  it('counts sessions into calendar days, newest last', () => {
    const sessions = [
      session({ endedAt: T0 }),
      session({ endedAt: T0 - 1000 }),
      session({ endedAt: T0 - DAY }),
    ];
    const days = perDay(sessions, T0, 3);
    expect(days).toHaveLength(3);
    expect(days.at(-1)).toMatchObject({ count: 2 });
    expect(days.at(-2)).toMatchObject({ count: 1 });
  });

  // A day with nothing in it still has to appear, or the chart's bars lie about the shape of a week.
  it('includes empty days', () => {
    const days = perDay([session({ endedAt: T0 })], T0, 3);
    expect(days.map((d) => d.count)).toEqual([0, 0, 1]);
  });

  it('ignores sessions older than the window', () => {
    expect(perDay([session({ endedAt: T0 - 10 * DAY })], T0, 3).every((d) => d.count === 0)).toBe(true);
  });

  // The bug this guards: bucketing by toISOString is UTC, so at UTC+8 every session before 8am
  // local landed on the previous day's bar, and "today" was wrong for the first eight hours.
  //
  // Asserting the COUNT here is what the first version of this test did, and it could not fail. A
  // wholly-UTC implementation keys the buckets and the day cursor through the same function, so
  // both shift by the same offset and the session still lands on the last bar: the two wrongs line
  // up. The label is the assertion that separates them, because the label is what a person reads
  // off the chart and it has to say the local day. Verified by reimplementing perDay with
  // `d.toISOString().slice(0, 10)` as its key and nothing else changed: the count assertion passes
  // against it, the label assertion does not.
  it('buckets by the local calendar day, and labels the last bar with the local date of now', () => {
    const now = crossesUtcMidnight(T0);
    // The whole test rests on local and UTC naming different days for this instant, which is only
    // true away from Greenwich. Asserted rather than assumed: without the TZ pin in
    // client/vitest.config.ts a UTC runner makes the two implementations identical and everything
    // below goes quietly inert again, which is exactly how the original bug shipped.
    expect(new Date(now).toISOString().slice(5, 10)).not.toBe(localMonthDay(now));

    const days = perDay([session({ endedAt: now })], now, 2);
    expect(days.at(-1)!.count).toBe(1);
    expect(days.at(-1)!.label).toBe(localMonthDay(now));
  });

  it('labels each day', () => {
    expect(perDay([], T0, 1)[0].label).toMatch(/\d/);
  });
});

describe('perProject', () => {
  it('counts by project, busiest first', () => {
    const sessions = [
      session({ project: 'a' }), session({ project: 'b' }), session({ project: 'b' }),
    ];
    expect(perProject(sessions)).toEqual([
      { project: 'b', count: 2 },
      { project: 'a', count: 1 },
    ]);
  });

  it('keeps only the busiest few, so one bar per project does not become a wall', () => {
    const sessions = Array.from({ length: 20 }, (_, i) => session({ project: `p${i}` }));
    expect(perProject(sessions, 5)).toHaveLength(5);
  });

  it('groups sessions with no project under one label rather than dropping them', () => {
    expect(perProject([session({ project: '' })])).toEqual([{ project: 'unknown', count: 1 }]);
  });

  it('is empty for no sessions', () => {
    expect(perProject([])).toEqual([]);
  });
});
