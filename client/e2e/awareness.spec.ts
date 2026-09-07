import { test, expect, type Page } from '@playwright/test';

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
  // The topbar renders from the store, which fills in as soon as the websocket snapshot lands, and
  // that can beat Phaser's own create(). Wait for the avatar to actually exist before touching the
  // scene, or an early test reads `undefined` off a scene that is not built yet.
  await page.waitForFunction(() => !!(window as any).__app?.scene?.avatar);
  // agent:watch is a control message, and the fixture refuses an unsigned one exactly as the real
  // server does. The token is fetched asynchronously when the socket opens, so a send() issued
  // before it lands would go out unsigned and be refused, which is a flake, not a finding.
  await page.waitForFunction(() => (window as any).__app?.net?.hasToken?.() === true);
}

// The minimap camera is placed bottom-right with a fixed 10px margin (Minimap.place()), 220x120,
// the same geometry freeLook.spec.ts reads its own rect from.
const minimapRect = (page: Page) => page.evaluate(() => {
  const cams = (window as any).__app.game.scene.getScene('world').cameras.cameras;
  const mini = cams.find((c: any) => c.name === 'minimap');
  return { x: mini.x, y: mini.y, width: mini.width, height: mini.height };
});

test('an event raises the attention pill, and clicking its row travels to the agent', async ({ page }) => {
  await ready(page);
  await expect(page.locator('[data-attention]')).toHaveCount(0);

  await page.evaluate(() => (window as any).__app.net.send({ type: 'agent:watch', agentId: 'sess1', watch: true }));

  const pill = page.locator('[data-attention]');
  await expect(pill).toContainText('1');

  // The fixture agent sits close enough to the avatar's own spawn point that the camera's world
  // bound clamp (Phaser's BaseCamera#clampX) puts both of them at the same clamped scrollX, so
  // starting the "did it move" check from the avatar's resting position is not a real assertion.
  // Send the camera to the far side of the minimap first, the same move freeLook.spec.ts makes, so
  // "before" is a position genuinely distinct from where the agent is about to send it back to.
  const r = await minimapRect(page);
  await page.mouse.click(r.x + r.width - 12, r.y + r.height / 2);
  await page.waitForTimeout(300);

  const before = await page.evaluate(() => (window as any).__app.scene.cameras.main.scrollX);
  await expect(page.locator('#panel')).toBeHidden();
  await pill.click();
  await expect(page.locator('.attention-row')).toHaveCount(1);
  await page.locator('.attention-row').click();

  // The camera went to the agent, and the pill cleared because the row was read.
  await expect.poll(async () => page.evaluate(() => (window as any).__app.scene.cameras.main.scrollX)).not.toBe(before);
  await expect(page.locator('[data-attention]')).toHaveCount(0);

  // And the agent's panel opened. Panning alone left the user looking at a character with nothing
  // to act on, which turns the queue into a counter you can only dismiss: whatever the event was
  // about (a permission to approve above all) is answered in the panel.
  await expect(page.locator('#panel h4')).toContainText('fixture-agent');
});

test('the character marks while an event is unread', async ({ page }) => {
  await ready(page);
  // The baseline first. Without it this spec passes just as happily against a marker that is
  // always on, which is no assertion at all.
  await expect(page.locator('.ov.needs-you')).toHaveCount(0);
  await page.evaluate(() => (window as any).__app.net.send({ type: 'agent:watch', agentId: 'sess1', watch: true }));
  await expect(page.locator('.ov.needs-you')).toHaveCount(1);
});

test('reports presence to the server once connected', async ({ page, request }) => {
  await ready(page);
  // startPresence's own report on boot goes out while the socket is still CONNECTING and wsClient
  // drops it (see client/src/ui/presence.ts). The only thing that gets a client:presence message
  // to actually leave the page is main.ts wiring reportPresenceOnConnect to the store's connection
  // event. The unit tests only exercise reportPresenceOnConnect against a fake store, so deleting
  // that one line of wiring in main.ts left every other suite green; this is the one place that
  // catches it, by asking the fixture server what it actually received on the wire.
  await expect.poll(async () => {
    const res = await request.get('http://127.0.0.1:4310/presence-log');
    const log = await res.json();
    return log.length;
  }).toBeGreaterThan(0);
});
