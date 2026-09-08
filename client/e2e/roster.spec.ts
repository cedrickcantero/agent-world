import { test, expect, type Page } from '@playwright/test';

const position = (page: Page) => page.evaluate(() => (window as any).__app.scene.avatar.position as { x: number; y: number });

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
  await page.waitForFunction(() => !!(window as any).__app?.scene?.avatar);
  // And the control token, which the N test below needs: it drives agent:watch straight through
  // net.send, and a control message fired before the token lands is refused by the fixture exactly
  // as the real server refuses it. The pill never rose and the test failed on a missing
  // [data-attention], roughly one run in six. awareness, smoke and history all wait here already;
  // this was the one spec that did not.
  await page.waitForFunction(() => (window as any).__app?.net?.hasToken?.() === true);
}

/** Holds a key briefly: a press with no gap can land between Phaser's input samples and be dropped.
 *  Same reason smoke.spec.ts taps rather than presses. */
async function tap(page: Page, key: string) {
  await page.keyboard.down(key);
  await page.waitForTimeout(100);
  await page.keyboard.up(key);
}

test('slash opens the roster with the filter focused, and a row walks you there', async ({ page }) => {
  await ready(page);
  await expect(page.locator('.roster-panel')).toHaveCount(0);

  await tap(page, '/');
  await expect(page.locator('.roster-panel')).toHaveCount(1);
  await expect(page.locator('.roster-filter')).toBeFocused();

  // The fixture's one session is listed even though it needs nothing, which is the point of the
  // roster over the old queue.
  const row = page.locator('.roster-row').first();
  await expect(row).toContainText('fixture-agent');

  const before = await position(page);
  await row.click();

  // The avatar itself moves now, not just the camera, and the panel opens when it arrives.
  await expect.poll(async () => {
    const p = await position(page);
    return Math.round(Math.hypot(p.x - before.x, p.y - before.y));
  }, { timeout: 5000 }).toBeGreaterThan(20);
  await expect(page.locator('#panel h4')).toContainText('fixture-agent');
  // The panel has to be SEEN, not merely present. The roster is fixed over the top of it with a
  // near opaque background and a z-index the panel does not have, so an assertion on the panel's
  // text alone passed while the user was looking at the roster covering it.
  await expect(page.locator('.roster-panel')).toHaveCount(0);
  await expect(page.locator('#panel')).toBeVisible();
});

// The roster opens with its filter focused, which is exactly the state in which the scene
// suppresses every world key. Escape has to come from the panel itself, and only a real browser
// can prove the two do not fight.
test('escape closes the roster while the filter has focus', async ({ page }) => {
  await ready(page);
  await tap(page, '/');
  await expect(page.locator('.roster-filter')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.roster-panel')).toHaveCount(0);
});

test('the filter narrows the roster', async ({ page }) => {
  await ready(page);
  await tap(page, '/');
  await expect(page.locator('.roster-row')).toHaveCount(1);
  await page.locator('.roster-filter').fill('zzz');
  await expect(page.locator('.roster-row')).toHaveCount(0);
  await expect(page.locator('.roster-empty')).toContainText('No agent matches');
});

test('N travels to an agent needing you without going through the roster, and opens its panel on arrival', async ({ page }) => {
  await ready(page);
  await page.evaluate(() => (window as any).__app.net.send({ type: 'agent:watch', agentId: 'sess1', watch: true }));
  await expect(page.locator('[data-attention]')).toContainText('1');

  const before = await position(page);
  await tap(page, 'n');

  await expect(page.locator('.roster-panel')).toHaveCount(0);
  await expect.poll(async () => {
    const p = await position(page);
    return Math.round(Math.hypot(p.x - before.x, p.y - before.y));
  }, { timeout: 5000 }).toBeGreaterThan(20);
  await expect(page.locator('#panel h4')).toContainText('fixture-agent');
  // Arriving reads that agent's events, so the pill goes out. Without it N walked you through the
  // whole backlog and left every count exactly where it was, and a second press went back to the
  // same agent.
  await expect(page.locator('[data-attention]')).toHaveCount(0);
});

// The world holds still while you type. This is the live check that the two new keys obey the same
// rule every other key already does.
test('slash and n typed into a form do not drive the world, but the same slash opens the roster the moment focus leaves the field', async ({ page }) => {
  await ready(page);
  await page.locator('[data-launch]').click();
  const cwd = page.locator('#launch-panel [name=cwd]');
  await cwd.click();
  const before = await position(page);

  await page.keyboard.type('/tmp/nn');
  await expect(cwd).toHaveValue('/tmp/nn');

  await expect(page.locator('.roster-panel')).toHaveCount(0);
  expect(await position(page)).toEqual(before);

  // An absence check alone cannot tell a suppressed key from an unbound one. Taking focus off the
  // field and pressing the exact same key proves it is live: the guard is what stopped it above,
  // not a missing binding.
  await cwd.evaluate((el) => (el as HTMLElement).blur());
  await tap(page, '/');
  await expect(page.locator('.roster-panel')).toHaveCount(1);
});
