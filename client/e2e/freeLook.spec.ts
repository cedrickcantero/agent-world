import { test, expect, type Page } from '@playwright/test';

// The minimap camera is placed bottom-right with a fixed 10px margin (Minimap.place()), 220x120.
// Asked of the running page rather than restated, so this cannot drift if the panel is resized.
const minimapRect = (page: Page) => page.evaluate(() => {
  const cams = (window as any).__app.game.scene.getScene('world').cameras.cameras;
  const mini = cams.find((c: any) => c.name === 'minimap');
  return { x: mini.x, y: mini.y, width: mini.width, height: mini.height };
});

const camScroll = (page: Page) => page.evaluate(() => {
  const cam = (window as any).__app.scene.cameras.main;
  return { x: cam.scrollX, y: cam.scrollY };
});

const position = (page: Page) => page.evaluate(() => (window as any).__app.scene.avatar.position as { x: number; y: number });

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
}

/** Clicks the right-hand side of the minimap, which points at the far side of the map. */
async function lookFarRight(page: Page) {
  const r = await minimapRect(page);
  await page.mouse.click(r.x + r.width - 12, r.y + r.height / 2);
}

test('clicking the minimap moves the camera without moving the avatar', async ({ page }) => {
  await ready(page);
  const beforeCam = await camScroll(page);
  const beforeAvatar = await position(page);

  await lookFarRight(page);
  await page.waitForTimeout(300);

  // The camera went to the far side of the map, and the avatar did not budge. That second half is
  // the bug this feature had to fix on the way in: the minimap click used to fall through to the
  // floor behind the panel and walk the avatar there.
  expect((await camScroll(page)).x).toBeGreaterThan(beforeCam.x + 400);
  expect(await position(page)).toEqual(beforeAvatar);
});

test('space brings the camera back to the avatar without moving it', async ({ page }) => {
  await ready(page);
  const homeCam = await camScroll(page);
  const homeAvatar = await position(page);

  await lookFarRight(page);
  await page.waitForTimeout(300);
  expect((await camScroll(page)).x).toBeGreaterThan(homeCam.x + 400);

  await page.keyboard.down('Space');
  await page.waitForTimeout(120);
  await page.keyboard.up('Space');

  // startFollow lerps, so the camera slides home over several frames rather than snapping.
  await expect.poll(async () => Math.round((await camScroll(page)).x), { timeout: 5000 }).toBe(Math.round(homeCam.x));
  expect(await position(page)).toEqual(homeAvatar);
});

// Wanting to move is wanting to see what you are moving, so driving the character ends free look.
// This is the escape hatch for a user who looked away and cannot find their character.
test('moving the character ends free look', async ({ page }) => {
  await ready(page);
  const homeCam = await camScroll(page);

  await lookFarRight(page);
  await page.waitForTimeout(300);
  expect((await camScroll(page)).x).toBeGreaterThan(homeCam.x + 400);

  const beforeAvatar = await position(page);
  await page.keyboard.down('ArrowDown');
  await page.waitForTimeout(400);
  await page.keyboard.up('ArrowDown');

  // The camera came back from the far side of the map to where it sits when it is following.
  // Compared against the home scroll rather than against the avatar's own x: the avatar spawns near
  // the left edge of the world, where the camera is clamped to the world bounds and so is NOT
  // centred on it, which is what makes "camera centre equals avatar x" the wrong question to ask.
  // ArrowDown moves the avatar on y only, so the home x is the right target either way.
  await expect.poll(async () => (await camScroll(page)).x, { timeout: 5000 }).toBeLessThan(homeCam.x + 50);
  // And the key really did drive the character, so this is a cancelled free look and not a click
  // that never detached the camera in the first place.
  expect((await position(page)).y).toBeGreaterThan(beforeAvatar.y);
});
