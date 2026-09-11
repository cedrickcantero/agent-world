import { test, expect, type Page } from '@playwright/test';
import type { Agent } from '@agent-world/shared';
import { collectReceived, collectSent } from './frames.js';

const position = (page: Page) => page.evaluate(() => (window as any).__app.scene.avatar.position as { x: number; y: number });

const movedSince = async (page: Page, before: { x: number; y: number }) => {
  const at = await position(page);
  return Math.round(Math.hypot(at.x - before.x, at.y - before.y));
};

/** Holds a key briefly: a press with no gap can land between Phaser's input samples and be dropped.
 *  Same reason smoke.spec.ts and roster.spec.ts tap rather than press. */
async function tap(page: Page, key: string) {
  await page.keyboard.down(key);
  await page.waitForTimeout(250);
  await page.keyboard.up(key);
}

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
  // The topbar renders from the store, which fills in as soon as the websocket snapshot lands, and
  // that can beat Phaser's own create(). Wait for the avatar to actually exist before touching the
  // scene, the same guard awareness.spec.ts and roster.spec.ts use.
  await page.waitForFunction(() => !!(window as any).__app?.scene?.avatar);
  // agent:watch is a control message, and the fixture refuses an unsigned one exactly as the real
  // server does. The token is fetched asynchronously when the socket opens, so a send() issued
  // before it lands would go out unsigned and be silently refused, which is a flake, not a finding
  // (see smoke.spec.ts's launch test and awareness.spec.ts's own ready()).
  await page.waitForFunction(() => (window as any).__app?.net?.hasToken?.() === true);
}

test('the history button opens the panel on the sessions tab, listing both fixture sessions', async ({ page }) => {
  await ready(page);
  await expect(page.locator('.history-panel')).toHaveCount(0);

  await page.locator('[data-history]').click();
  await expect(page.locator('.history-panel')).toHaveCount(1);
  await expect(page.locator('.history-filter')).toBeFocused();
  await expect(page.locator('.history-tab.active')).toHaveAttribute('data-tab', 'sessions');

  const rows = page.locator('.history-row.session');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Fix the flaky launch test');
  await expect(rows.nth(1)).toContainText('other');
});

test('the filter narrows the sessions tab to one row', async ({ page }) => {
  await ready(page);
  await page.locator('[data-history]').click();
  await expect(page.locator('.history-row.session')).toHaveCount(2);

  await page.locator('.history-filter').fill('other');
  await expect(page.locator('.history-row.session')).toHaveCount(1);
  await expect(page.locator('.history-row.session')).toContainText('other');
});

test('the events tab shows an event pushed by the fixture', async ({ page }) => {
  await ready(page);
  // agent:watch is the fixture's own trigger for pushing an event, the same one awareness.spec.ts
  // uses; the history panel's events tab shows the raw stream rather than the roster's ranking.
  await page.evaluate(() => (window as any).__app.net.send({ type: 'agent:watch', agentId: 'sess1', watch: true }));

  await page.locator('[data-history]').click();
  await page.locator('.history-tab[data-tab="events"]').click();
  await expect(page.locator('.history-tab.active')).toHaveAttribute('data-tab', 'events');

  const rows = page.locator('.history-row.event');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('fixture-agent');
});

test('the stats tab renders SVG bars for both charts', async ({ page }) => {
  await ready(page);
  await page.locator('[data-history]').click();
  await page.locator('.history-tab[data-tab="stats"]').click();
  await expect(page.locator('.history-tab.active')).toHaveAttribute('data-tab', 'stats');

  // Both fixture sessions ended a few hours ago, today's local calendar day, so the days chart's
  // last bar (today, see perDay in historyData.ts) is the one with a real height; the rest of the
  // 30 day window is legitimately zero-height, so asserting on the first bar rather than the last
  // would be asserting on an empty day.
  // Two rects per day: the drawn bar, plus the full height transparent one that carries the click
  // (a zero-height bar cannot be clicked at all, see daysChart).
  await expect(page.locator('svg[data-chart="days"] rect:not(.history-day-hit)')).toHaveCount(30);
  await expect(page.locator('svg[data-chart="days"] rect.history-day-hit')).toHaveCount(30);
  await expect(page.locator('svg[data-chart="days"] rect:not(.history-day-hit)').last()).toBeVisible();
  const projectBars = page.locator('svg[data-chart="projects"] rect');
  await expect(projectBars).toHaveCount(2);
  // A count alone is satisfied by width="NaN", which draws nothing at all and throws no error. The
  // days chart above is saved by its visibility assertion (Playwright visibility needs a non-empty
  // box), and this one had nothing equivalent, so read the widths back and insist they are real
  // numbers with something in them.
  const widths = await projectBars.evaluateAll((els) => els.map((el) => el.getAttribute('width')));
  expect(widths).toHaveLength(2);
  for (const width of widths) expect(Number(width)).toBeGreaterThan(0);
  await expect(page.locator('svg[data-chart="projects"] text')).toContainText(['demo', 'other']);
});

test('escape closes the history panel', async ({ page }) => {
  await ready(page);
  await page.locator('[data-history]').click();
  await expect(page.locator('.history-panel')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.locator('.history-panel')).toHaveCount(0);
});

// The one place session:open is constructed is main.ts, and the unit tests only ever assert that
// the panel's onOpenSession callback fired: renaming a field on the wire left every suite green,
// for a token gated message whose whole job is running `claude --resume` in a directory. Assert the
// bytes, the way smoke.spec.ts already does for agent:launch.
test('clicking a session row sends session:open carrying the id, the directory and the token', async ({ page }) => {
  const sent = collectSent(page, 'session:open');
  await ready(page);
  await page.locator('[data-history]').click();
  // Newest first, so the fixture's titled session is the top row (see HISTORY_SESSIONS).
  await page.locator('.history-row.session').first().click();

  await expect.poll(() => sent.length).toBeGreaterThan(0);
  expect(sent[0]).toMatchObject({ type: 'session:open', sessionId: 'hist-titled', cwd: '/w/demo' });
  // The token itself is minted per run, so only its presence can be asserted here. Its absence is
  // what the real server refuses on.
  expect(typeof sent[0].token).toBe('string');
  expect(sent[0].token).not.toBe('');
});

// exclusivePanels.test.ts rebuilds the wiring by hand in its own harness, so it tests the helper
// rather than the app: replacing main.ts's two exclusiveOpen lines with plain roster.toggle and
// history.toggle left every unit test and the whole Playwright suite green. Only a check against
// the running page can say the app is actually wired that way, the same reason fixtureServer's
// presenceLog exists.
test('opening the history panel from the top bar closes an open roster', async ({ page }) => {
  await ready(page);
  await tap(page, '/');
  await expect(page.locator('.roster-panel')).toHaveCount(1);

  await page.locator('[data-history]').click();
  await expect(page.locator('.history-panel')).toHaveCount(1);
  await expect(page.locator('.roster-panel')).toHaveCount(0);
});

// The three tabs are the first focusable non-text controls any overlay in this app has put on
// screen, and clicking one is the only way to reach two of the three. A real browser leaves focus
// on the button, which isTextEntryFocused's tag check called false, so WorldScene's whole key block
// came back to life behind the open panel: the avatar walked on WASD, Space re-centred the camera,
// and Escape hit both this panel's handler and WorldScene's `this.panel?.close()`.
//
// The two-panels-closed-by-one-Escape case cannot be staged any more, because the agent panel is
// now in the same exclusive group and the two can no longer be open together. What is asserted
// instead is the guard that made it happen, on the exact tab that broke it: the world does not see
// the key, and the same key is live again the moment the panel is gone, which is what separates a
// suppressed key from an unbound one.
test('the world holds still behind the panel while a tab button holds focus', async ({ page }) => {
  await ready(page);
  await page.locator('[data-history]').click();
  await page.locator('.history-tab[data-tab="events"]').click();
  await expect(page.locator('.history-tab[data-tab="events"]')).toBeFocused();

  const before = await position(page);
  await tap(page, 'd');
  expect(await movedSince(page, before)).toBe(0);

  await page.keyboard.press('Escape');
  await expect(page.locator('.history-panel')).toHaveCount(0);
  // Nothing else was closed by that Escape either: the agent panel was never opened here, and it
  // is still shut.
  await expect(page.locator('#panel')).toBeHidden();

  await tap(page, 'd');
  await expect.poll(() => movedSince(page, before), { timeout: 5000 }).toBeGreaterThan(0);
});

// N reaches the world through the same guard, and travelling opens an agent panel at the end of it,
// which is one of the four paths that used to open the agent panel underneath this one.
test('N does not travel from behind the panel, and still travels once it is closed', async ({ page }) => {
  await ready(page);
  await page.evaluate(() => (window as any).__app.net.send({ type: 'agent:watch', agentId: 'sess1', watch: true }));
  await expect(page.locator('[data-attention]')).toContainText('1');

  await page.locator('[data-history]').click();
  // On the events tab, so focus is on a button rather than the filter: without that this test
  // would pass on the filter's own focus alone and say nothing about the tabs.
  await page.locator('.history-tab[data-tab="events"]').click();
  const before = await position(page);
  await tap(page, 'n');
  await expect(page.locator('.history-panel')).toHaveCount(1);
  expect(await movedSince(page, before)).toBe(0);
  await expect(page.locator('#panel')).toBeHidden();

  await page.keyboard.press('Escape');
  await expect(page.locator('.history-panel')).toHaveCount(0);
  await tap(page, 'n');
  await expect.poll(() => movedSince(page, before), { timeout: 5000 }).toBeGreaterThan(20);
  await expect(page.locator('#panel h4')).toContainText('fixture-agent');
});

// travelTo is where a desktop notification click ends up (goToAgent in main.ts), and it opens the
// agent panel on arrival. #panel is 320px at right: 0 with no z-index; .history-panel is 340px at
// right: 10px with z-index 5, so the panel it just asked for opened almost entirely behind this
// one, permissions block included.
test('travelling to an agent closes the history panel rather than opening its panel underneath', async ({ page }) => {
  await ready(page);
  await page.locator('[data-history]').click();
  await expect(page.locator('.history-panel')).toHaveCount(1);

  // goToAgent, not scene.travelTo: this is the desktop notification's own onclick, and part of
  // what it has to do is get the overlays out of the way before the walk starts (see main.ts).
  await page.evaluate(() => (window as any).__app.goToAgent('sess1'));
  await expect(page.locator('#panel h4')).toContainText('fixture-agent');
  await expect(page.locator('.history-panel')).toHaveCount(0);
  await expect(page.locator('#panel')).toBeVisible();
});

// The launch path: followLaunch opens the panel of an agent launched from the top bar as soon as it
// shows up in the world, with no key press and no click in between, so an open history panel would
// simply be sitting in front of it.
test('an agent launched from the top bar opens its panel in front of an open history panel', async ({ page }) => {
  const launched = collectReceived(page, 'agent:launched');
  await ready(page);
  await page.locator('[data-history]').click();
  await expect(page.locator('.history-panel')).toHaveCount(1);

  await page.locator('[data-launch]').click();
  await page.locator('#launch-panel [name=cwd]').fill('/tmp');
  await page.locator('#launch-panel [name=prompt]').fill('say hello');
  await page.locator('#launch-panel [name=model]').selectOption('claude-opus-5');
  await page.locator('#launch-panel [name=permissionMode]').selectOption('acceptEdits');
  await page.locator('#launch-panel button[type=submit]').click();
  await expect(page.locator('#launch-panel')).toBeHidden();
  await expect.poll(() => launched.length).toBeGreaterThan(0);

  // followLaunch deliberately holds the id until the agent actually exists, which on a real server
  // is the transcript watcher's next poll: opening a panel for an id the world has never heard of
  // renders an empty panel. The fixture has no watcher, so the agent:upsert that watcher would
  // send is applied to the store here. What is under test is main.ts's followLaunch wiring and the
  // exclusive group, not how the agent reached the world.
  const agentId = launched[0].agentId as string;
  await page.evaluate((id) => {
    const agent: Agent = {
      id, kind: 'session', name: 'launched-agent', project: 'demo', cwd: '/tmp',
      startedAt: Date.now(), lastActivityAt: Date.now(), status: 'working',
      tail: [], tasks: [], messageable: true, owned: true, spriteIndex: 3,
      position: { x: 100, y: 100 },
    };
    (window as any).__app.store.apply({ type: 'agent:upsert', agent });
  }, agentId);

  await expect(page.locator('#panel h4')).toContainText('launched-agent');
  await expect(page.locator('.history-panel')).toHaveCount(0);
  await expect(page.locator('#panel')).toBeVisible();
});
