import { test, expect, type Page } from '@playwright/test';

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
  await expect(page.locator('svg[data-chart="days"] rect')).toHaveCount(30);
  await expect(page.locator('svg[data-chart="days"] rect').last()).toBeVisible();
  const projectBars = page.locator('svg[data-chart="projects"] rect');
  await expect(projectBars).toHaveCount(2);
  await expect(page.locator('svg[data-chart="projects"] text')).toContainText(['demo', 'other']);
});

test('escape closes the history panel', async ({ page }) => {
  await ready(page);
  await page.locator('[data-history]').click();
  await expect(page.locator('.history-panel')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.locator('.history-panel')).toHaveCount(0);
});
