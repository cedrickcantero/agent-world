import { test, expect, type Page } from '@playwright/test';

const TILE = 32;
const centreOf = (tileX: number, tileY: number) => ({ x: tileX * TILE + TILE / 2, y: tileY * TILE + TILE / 2 });

const position = (page: Page) => page.evaluate(() => (window as any).__app.scene.avatar.position as { x: number; y: number });

/**
 * Where on the canvas to click to hit a given tile, asked of the camera itself rather than derived
 * from zoom and scroll by hand: the camera is clamped to the world bounds and follows the avatar,
 * so the mapping is not a fixed one and a hardcoded version of it silently aimed these clicks at
 * the wrong tiles. `worldView` is the world rectangle actually on screen, which is exactly the
 * question. Fails loudly if the tile is off screen, since a click outside the canvas would be
 * reported as a missing element rather than as a walk that did not happen.
 */
async function screenFor(page: Page, tileX: number, tileY: number) {
  const point = await page.evaluate(({ tileX, tileY }) => {
    const cam = (window as any).__app.scene.cameras.main;
    const view = cam.worldView;
    const canvas = document.querySelector('canvas')!.getBoundingClientRect();
    const world = { x: tileX * 32 + 16, y: tileY * 32 + 16 };
    return {
      x: ((world.x - view.x) / view.width) * canvas.width,
      y: ((world.y - view.y) / view.height) * canvas.height,
      w: canvas.width, h: canvas.height,
    };
  }, { tileX, tileY });
  expect(point.x, `tile ${tileX},${tileY} is off screen`).toBeGreaterThan(0);
  expect(point.x).toBeLessThan(point.w);
  expect(point.y).toBeGreaterThan(0);
  expect(point.y).toBeLessThan(point.h);
  return { x: point.x, y: point.y };
}

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
  // The topbar renders from the store, which fills in as soon as the websocket snapshot lands, and
  // that can beat Phaser's own create(). Wait for the avatar to actually exist before touching the
  // scene, or an early test reads `undefined` off a scene that is not built yet.
  await page.waitForFunction(() => !!(window as any).__app?.scene?.avatar);
}

async function clickTile(page: Page, tileX: number, tileY: number) {
  await page.locator('canvas').click({ position: await screenFor(page, tileX, tileY) });
}

test('clicking a floor tile walks the avatar to it', async ({ page }) => {
  await ready(page);
  const before = await position(page);
  const target = centreOf(12, 9);

  await clickTile(page, 12, 9);

  // Polled, not waited out: the walk is a chain of one-tile tweens (WalkDriver in clickToMove.ts),
  // so arrival time depends on path length, and a fixed sleep would be either flaky or slow.
  await expect.poll(async () => {
    const p = await position(page);
    return Math.round(Math.hypot(p.x - target.x, p.y - target.y));
  }, { timeout: 10_000 }).toBeLessThanOrEqual(2);

  const after = await position(page);
  expect(after.x).toBeGreaterThan(before.x);
  expect(after.y).toBeGreaterThan(before.y);
});

// The keyboard always wins: WorldScene wires Avatar.onMovementKey to WalkDriver.cancel(), so a held
// direction key takes the avatar over mid-walk instead of the two fighting over the same sprite.
test('holding a movement key cancels a walk in progress', async ({ page }) => {
  await ready(page);
  const target = centreOf(16, 9);

  await clickTile(page, 16, 9);
  // Let the walk get properly under way before interrupting it, so this asserts a cancellation and
  // not a click that never started one.
  await expect.poll(async () => (await position(page)).x, { timeout: 5000 }).toBeGreaterThan(200);

  await page.keyboard.down('ArrowUp');
  await page.waitForTimeout(400);
  await page.keyboard.up('ArrowUp');
  const stopped = await position(page);
  await page.waitForTimeout(700);
  const later = await position(page);

  // Nothing drives the avatar any more: it did not resume walking toward the click target.
  expect(Math.hypot(later.x - stopped.x, later.y - stopped.y)).toBeLessThan(2);
  expect(later.x).toBeLessThan(target.x - TILE);
});

// Phaser fires pointerdown for every mouse button, so the walk has to be gated on the left one:
// a right click used to start a walk at the same moment the browser opened its context menu.
test('right clicking the floor does not move the avatar', async ({ page }) => {
  await ready(page);
  const before = await position(page);

  await page.locator('canvas').click({ position: await screenFor(page, 12, 9), button: 'right' });

  await page.waitForTimeout(600);
  expect(await position(page)).toEqual(before);
});

// findPath returns null for a destination inside a wall, and walkTo does nothing at all with that
// rather than walking as far as it can, which would look like the game misread the click.
test('clicking a wall does not move the avatar', async ({ page }) => {
  await ready(page);
  const before = await position(page);

  await clickTile(page, 0, 5); // the map's left border column

  await page.waitForTimeout(600);
  expect(await position(page)).toEqual(before);
});
