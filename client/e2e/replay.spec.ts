import { test, expect, type Page } from '@playwright/test';
import { collectSent } from './frames.js';

const position = (page: Page) => page.evaluate(() => (window as any).__app.scene.avatar.position as { x: number; y: number });

const movedSince = async (page: Page, before: { x: number; y: number }) => {
  const at = await position(page);
  return Math.round(Math.hypot(at.x - before.x, at.y - before.y));
};

/** Which agent sprites the world is actually drawing, by id. The store's own lists are not the
 *  question here: what a replay has to get right is that the office on screen is yesterday's. */
const spriteIds = (page: Page) =>
  page.evaluate(() => [...(window as any).__app.scene.agentLayer.sprites.keys()] as string[]);

const ghostAt = (page: Page) => page.evaluate(() => {
  const s = (window as any).__app.scene.agentLayer.sprites.get('ghost1');
  return s ? { x: s.sprite.x as number, y: s.sprite.y as number } : null;
});

/** How far the ghost has moved from `before`, or -1 while it is not on screen at all, so a poll on
 *  this can never mistake an absent sprite for a stationary one. */
const ghostMovedSince = async (page: Page, before: { x: number; y: number }) => {
  const at = await ghostAt(page);
  if (!at) return -1;
  return Math.round(Math.hypot(at.x - before.x, at.y - before.y));
};

/** Drags the playhead to a fraction of the replayed window, the way a pointer drag reaches the bar:
 *  the value on the input, then the input event the bar listens for. The instant is computed from
 *  the store's own window rather than written here, because the window is whichever local day the
 *  bar happened to be clicked on. */
async function scrubTo(page: Page, fraction: number) {
  await page.evaluate((f) => {
    const replay = (window as any).__app.store.replay;
    const el = document.querySelector('.replay-scrub') as HTMLInputElement;
    el.value = String(Math.round(replay.from + (replay.to - replay.from) * f));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, fraction);
}

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
  // The topbar renders from the store, which fills in as soon as the websocket snapshot lands, and
  // that can beat Phaser's own create(). Wait for the avatar to actually exist before touching the
  // scene, the same guard history.spec.ts and roster.spec.ts use.
  await page.waitForFunction(() => !!(window as any).__app?.scene?.avatar);
  await page.waitForFunction(() => (window as any).__app?.net?.hasToken?.() === true);
}

/** Opens the history panel's stats tab and clicks the last day bar that has anything in it, which
 *  is today's: both fixture sessions ended a few hours ago. Every day in the 30 day window is a way
 *  in, including the ones drawn at zero height, through a full height transparent hit rect (see
 *  daysChart, and the test at the bottom of this file that clicks one for real).
 *
 *  The LAST rather than the only one: run in the small hours, the session that ended seven thousand
 *  seconds ago falls on yesterday's bar, which would make two of them clickable. Today's is the one
 *  every assertion below is written against, and it is the last either way. */
async function replayToday(page: Page) {
  await page.locator('[data-history]').click();
  await page.locator('.history-tab[data-tab="stats"]').click();
  const clickable = page.locator('svg[data-chart="days"] rect.history-day-hit');
  await expect(clickable.last()).toBeVisible();
  await clickable.last().click();
  await expect(page.locator('.replay-bar')).toHaveCount(1);
}

/** The ghost's position once it has stopped moving, so a distance measured against it is measuring
 *  the next thing that happens rather than the tail of the spawn tween it is still finishing. */
async function settledGhost(page: Page) {
  let last: { x: number; y: number } | null = null;
  await expect.poll(async () => {
    const at = await ghostAt(page);
    const still = !!at && !!last && Math.hypot(at.x - last.x, at.y - last.y) < 0.5;
    last = at;
    return still;
  }, { timeout: 10_000 }).toBe(true);
  return (await ghostAt(page))!;
}

test('clicking a day bar asks for that whole local day and opens the replay bar over the world', async ({ page }) => {
  const sent = collectSent(page, 'replay:timeline');
  await ready(page);
  await replayToday(page);

  // The panel the day was clicked in gets out of the way: replay takes the world over, and that
  // panel was sitting in front of the world just asked for.
  await expect(page.locator('.history-panel')).toHaveCount(0);
  await expect(page.locator('.replay-bar')).toContainText('replaying');

  // The bytes, not just the callback. main.ts is the only place a day's `start` becomes a window,
  // and a unit test of the panel's callback stays green whatever main.ts does with it.
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  const { from, to } = sent[0] as { from: number; to: number };
  const midnight = await page.evaluate(() => new Date().setHours(0, 0, 0, 0));
  expect(from).toBe(midnight);
  // The next local midnight, which is what the server's own 24 hour cap is measured against.
  const nextMidnight = await page.evaluate(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + 1);
    return d.getTime();
  });
  expect(to).toBe(nextMidnight);
});

test('the world swaps the live agent for the replayed one, and swaps it back on close', async ({ page }) => {
  await ready(page);
  await expect.poll(() => spriteIds(page)).toEqual(['sess1']);

  await replayToday(page);
  // The scrubber only appears once the timeline has actually landed, so waiting for it is waiting
  // for the answer rather than sleeping for it.
  await expect(page.locator('.replay-scrub')).toBeVisible();
  await expect.poll(() => spriteIds(page)).toEqual(['ghost1']);

  await page.locator('[data-replay-close]').click();
  await expect(page.locator('.replay-bar')).toHaveCount(0);
  // state.agents was never touched by replay, only shadowed, so leaving shows the world as it is
  // NOW rather than as it was when replay started.
  await expect.poll(() => spriteIds(page)).toEqual(['sess1']);
});

// The top bar used to keep describing today while the world showed a past day: live status counts
// sitting over a set of ghosts. It cannot count the ghosts BY STATUS either, since the server gives
// every one of them 'idle' by construction, which would report any past day as entirely idle.
test('the top bar describes the replayed day rather than today, and goes back on close', async ({ page }) => {
  await ready(page);
  const topbar = page.locator('#topbar');
  await expect(topbar).toContainText('working');
  await expect(topbar).not.toContainText('replaying');

  await replayToday(page);
  await expect(page.locator('.replay-scrub')).toBeVisible();
  await expect(topbar).toContainText('replaying');
  await expect(topbar).toContainText('that day');
  // No live status pills left over beside the replay ones.
  await expect(topbar).not.toContainText('working');

  await page.locator('[data-replay-close]').click();
  await expect(topbar).not.toContainText('replaying');
  await expect(topbar).toContainText('working');
});

test('scrubbing into the ghost activity walks it away from its seat', async ({ page }) => {
  await ready(page);
  await replayToday(page);
  await expect(page.locator('.replay-scrub')).toBeVisible();
  await expect.poll(() => ghostAt(page)).not.toBeNull();

  // At the very start of the window no change has happened yet, so the ghost is in its chair. Wait
  // for the spawn tween into that chair to finish before measuring, or "moved" below would be
  // measuring the arrival rather than the scrub.
  const seat = await settledGhost(page);

  // Halfway through the day: the terminal was picked up a quarter of the way in (see the fixture's
  // replayTimeline), so at this instant it has been held for hours of replayed time, far past the
  // settle window, and the ghost belongs at the terminal in its project's room.
  await scrubTo(page, 0.5);
  await expect.poll(() => ghostMovedSince(page, seat), { timeout: 10_000 }).toBeGreaterThan(20);

  // And back: three quarters of the way in the activity stops, so a little past that the ghost is
  // home again. Scrubbing to an instant has to give the same answer as playing up to it, which is
  // why worldAt derives the linger from the timeline rather than from earlier frames.
  await scrubTo(page, 0.9);
  await expect.poll(() => ghostMovedSince(page, seat), { timeout: 10_000 }).toBeLessThanOrEqual(1);
});

test('playing the day advances the clock on the bar', async ({ page }) => {
  await ready(page);
  await replayToday(page);
  await expect(page.locator('.replay-scrub')).toBeVisible();

  const clock = page.locator('.replay-clock');
  await expect(clock).toHaveText('00:00');
  // 60x, so a second of real frames is an hour of replayed time and the reading has to change.
  await page.locator('.replay-speed').selectOption('60');
  await page.locator('[data-replay-play]').click();
  await expect(page.locator('[data-replay-play]')).toHaveText('pause');
  await expect.poll(async () => await clock.textContent(), { timeout: 5000 }).not.toBe('00:00');

  await page.locator('[data-replay-play]').click();
  await expect(page.locator('[data-replay-play]')).toHaveText('play');
  const stopped = await clock.textContent();
  // Nothing moves any more, which is the half of pause a button label cannot show. A wait rather
  // than a poll, deliberately: expect.poll passes the instant its first read matches, which for an
  // assertion that nothing changes is satisfied before anything has had a chance to. At 60x these
  // 600ms are 36 minutes of replayed time, which this reading shows to the minute.
  await page.waitForTimeout(600);
  expect(await clock.textContent()).toBe(stopped);
});

// WorldScene.travelTo resolves its id through store.agent(), which reads the LIVE agents. That
// makes it inert for an id that is only a ghost, which is what made this look safe -- but the
// fixture's own sess1 is exactly the awkward case a real machine has: a session that appears in the
// replayed day AND is still running right now. Without the gate in main.ts's goToAgent, a roster
// row, the N key or a clicked desktop notification walks the avatar across the office to today's
// seat in the middle of watching yesterday, and opens that live agent's panel when it lands.
test('travelling to an agent is refused while replay is open, and works again after it closes', async ({ page }) => {
  await ready(page);
  await replayToday(page);
  await expect(page.locator('.replay-scrub')).toBeVisible();

  const before = await position(page);
  await page.evaluate(() => (window as any).__app.goToAgent('sess1'));
  // Refused OUT LOUD. Every entry point into travel is a deliberate act, so silence reads as the
  // app being broken rather than as a decision, and the reason is not guessable: the agent asked
  // for may be on screen right now as a ghost.
  await expect(page.locator('.toast')).toContainText('leave replay');
  // Given a moment to be wrong in: travelTo starts a walk that would take several frames to become
  // visible, so asserting immediately would pass against a trip that had merely not started yet.
  await page.waitForTimeout(500);
  expect(await movedSince(page, before)).toBe(0);
  await expect(page.locator('#panel')).toBeHidden();
  await expect(page.locator('.replay-bar')).toHaveCount(1);

  await page.locator('[data-replay-close]').click();
  await expect(page.locator('.replay-bar')).toHaveCount(0);
  await page.evaluate(() => (window as any).__app.goToAgent('sess1'));
  await expect(page.locator('#panel h4')).toContainText('fixture-agent');
  await expect.poll(() => movedSince(page, before), { timeout: 5000 }).toBeGreaterThan(0);
});

// The guard for the bug that shipped. Every day bar has to be a way in, including a day drawn at
// zero height, because a bar's height counts sessions that ENDED that day while a replay selects
// sessions that were RUNNING, and on a real machine those disagree on about a third of days.
//
// This has to be a REAL click, and it has to be in this file rather than in a unit test. The first
// attempt put data-day-start on the drawn bar, which for a zero-count day is a rect of height 0: no
// area, no fill geometry, not hit testable, so the click landed on the <svg> and nothing happened.
// Every unit test still passed, because dispatching a MouseEvent at an element skips hit testing
// entirely, and the markup looked right in every one of them. Only a browser can tell the
// difference, which is exactly what Playwright is here for.
// Escape means "dismiss what I am looking at". The history panel has its own Escape handler on the
// document, so this is the press that used to close the panel and throw the replay away with it.
test('escape leaves replay, but not while a panel in front is taking it', async ({ page }) => {
  await ready(page);
  await replayToday(page);
  await expect(page.locator('.replay-scrub')).toBeVisible();

  // A panel in front: Escape is its, and the replay survives.
  await page.locator('[data-history]').click();
  await expect(page.locator('.history-panel')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.history-panel')).toHaveCount(0);
  await expect(page.locator('.replay-bar')).toHaveCount(1);

  // Nothing in front now, so the next press reaches the bar.
  await page.keyboard.press('Escape');
  await expect(page.locator('.replay-bar')).toHaveCount(0);
});

test('a day bar drawn at zero height is still a way into replay', async ({ page }) => {
  await ready(page);
  await page.locator('[data-history]').click();
  await page.locator('.history-tab[data-tab="stats"]').click();

  // The oldest bar of the 30 day window. The fixture's sessions both ended today, so this day has
  // a count of zero and its drawn bar has no height at all.
  const hits = page.locator('svg[data-chart="days"] rect.history-day-hit');
  await expect(hits).toHaveCount(30);
  const oldest = hits.first();
  await expect(oldest).toHaveAttribute('data-day-start', /\d+/);

  // Asserted rather than assumed: if the fixture ever changes so the oldest day is not empty, this
  // test would quietly stop testing the thing it is named for.
  const drawn = page.locator('svg[data-chart="days"] rect:not(.history-day-hit)').first();
  expect(await drawn.getAttribute('height')).toBe('0');

  await oldest.click();
  await expect(page.locator('.replay-bar')).toHaveCount(1);
});
