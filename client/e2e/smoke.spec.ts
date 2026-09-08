import { test, expect, type Page } from '@playwright/test';

// Phaser's JustDown() reads a per-key flag on the next animation frame. A Playwright
// page.keyboard.press() sends keydown+keyup back to back with no gap, and in headless Chromium
// that pair can land before Phaser's input manager samples it, so the tap is silently dropped
// (reproduced directly: press('e') and press('Escape') both left the panel state unchanged, while
// the same key held for even a short span was picked up every time). Hold the key briefly instead.
async function tap(page: Page, key: string) {
  await page.keyboard.down(key);
  await page.waitForTimeout(100);
  await page.keyboard.up(key);
}

// Walks the player onto the fixture agent and opens its panel with E. Shared by the read-the-note
// test and the permission-prompt test below, both of which need the agent panel open before they
// can assert on what is rendered inside it.
async function openAgentPanel(page: Page) {
  await expect(page.locator('#topbar')).toContainText('1 working');
  // The fixture refuses an unsigned control message, same as the real server, and both callers of
  // this helper go on to send one. The token arrives asynchronously after the socket opens.
  await page.waitForFunction(() => (window as any).__app?.net?.hasToken?.() === true);
  // The agent's overlay label is middle-truncated for display (truncateName in agentLayer.ts,
  // head 8 / tail 4 chars): 'fixture-agent' is 13 chars, one over the 12-char threshold, so it
  // renders as 'fixture-…gent'. Assert the truncated form actually shown, not the raw name.
  await expect(page.locator('.ov .name', { hasText: 'fixture-…gent' })).toBeVisible();
  // Clicks the tile the avatar is already standing on. The click is only here to put focus on the
  // page so the keys below reach the game, but a canvas click now also means "walk here"
  // (WorldScene.walkTo), and an arbitrary point started a walk that raced the ArrowDown press:
  // where the avatar ended up depended on how far the walk had got before the key cancelled it.
  // findPath returns an empty path for the tile you are already on, so this focuses and provably
  // moves nothing. Computed from the camera rather than hardcoded, since the camera is clamped to
  // the world bounds and follows the avatar, so the mapping is not fixed.
  await page.locator('canvas').click({ position: await page.evaluate(() => {
    const scene = (window as any).__app.scene;
    const view = scene.cameras.main.worldView;
    const rect = document.querySelector('canvas')!.getBoundingClientRect();
    const at = scene.avatar.position;
    return { x: ((at.x - view.x) / view.width) * rect.width, y: ((at.y - view.y) / view.height) * rect.height };
  }) });
  await page.keyboard.down('ArrowDown');
  await page.waitForTimeout(650);
  await page.keyboard.up('ArrowDown');
  await expect(page.locator('.hint')).toContainText('open fixture-agent');
  await tap(page, 'e');
  await expect(page.locator('#panel h4')).toContainText('fixture-agent');
}

test('walk to the agent, open its panel, read the note', async ({ page }) => {
  await page.goto('/');
  await openAgentPanel(page);
  await expect(page.locator('#panel .tail')).toContainText('npm test');
  await tap(page, 'Escape');
  await expect(page.locator('#panel')).toBeHidden();
});

test('note links walk you to the shelf and render the body', async ({ page }) => {
  await page.goto('/');
  // Wait for the shelf to exist in libraryLayer's own id -> shelf map (the same map walkToNote
  // reads) before calling it, since that build happens once the scene finishes creating and the
  // snapshot has synced, which is not guaranteed the instant goto() resolves. Checking the shelf
  // map directly, rather than waiting for the note's overlay label to become visible: the library
  // focus radius (see libraryLayer.ts's notesInFocus/LIBRARY_FOCUS_RADIUS) only shows a note's
  // name once the avatar is near it, and the avatar spawns far from this fixture's one note, so
  // the label is never shown at all before walkToNote's own glide brings the avatar close.
  await page.waitForFunction(() => {
    const scene = (window as any).__app?.scene;
    return !!scene?.libraryLayer?.shelves?.has('Notes/overview');
  });
  await page.evaluate(() => (window as any).__app.scene.walkToNote('Notes/overview'));
  await expect(page.locator('#panel h4')).toContainText('overview');
  await expect(page.locator('#panel .note-body')).toContainText('fixture body');
  await expect(page.locator('#panel .props')).toContainText('hub');
});

// Collects every outbound ClientMessage of the given type sent on the page's websocket. Attached
// via page.on('websocket', ...) rather than reading wsClient state directly, so this asserts on
// the actual bytes that left the browser, the same thing the real server would receive.
function collectSent(page: Page, type: string): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  page.on('websocket', (ws) => {
    ws.on('framesent', (frame) => {
      try {
        const msg = JSON.parse(String(frame.payload));
        if (msg && msg.type === type) frames.push(msg);
      } catch {
        // not JSON (a ping frame, for example) - not a ClientMessage, ignore
      }
    });
  });
  return frames;
}

test('launch panel opens from the top bar and sends a well formed launch', async ({ page }) => {
  const sent = collectSent(page, 'agent:launch');
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
  // agent:launch is a control message, and the fixture refuses an unsigned one exactly as the real
  // server does (see openAgentPanel's own wait above). The token is fetched asynchronously once the
  // socket opens, so submitting before it lands sent one out unsigned about one run in six, which
  // the fixture silently refused: sent[0].token then failed the assertion below, or sent stayed
  // empty and the expect.poll timed out, depending on how the race landed.
  await page.waitForFunction(() => (window as any).__app?.net?.hasToken?.() === true);
  await page.locator('[data-launch]').click();
  await expect(page.locator('#launch-panel')).toBeVisible();
  await page.locator('#launch-panel [name=cwd]').fill('/tmp');
  await page.locator('#launch-panel [name=prompt]').fill('say hello');
  await page.locator('#launch-panel [name=model]').selectOption('claude-opus-5');
  await page.locator('#launch-panel [name=permissionMode]').selectOption('acceptEdits');
  await page.locator('#launch-panel button[type=submit]').click();
  await expect(page.locator('#launch-panel')).toBeHidden();
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  expect(sent[0]).toMatchObject({
    type: 'agent:launch', cwd: '/tmp', prompt: 'say hello', model: 'claude-opus-5', permissionMode: 'acceptEdits',
  });
  // A control message carries the token the page fetched from the server (the fixture hands out
  // one of its own, POST /control-token, exactly as the real server does). Without it the real
  // server refuses the launch.
  expect(typeof sent[0].token).toBe('string');
  expect(sent[0].token).not.toBe('');
});

// The world used to react to every keystroke typed into a form: Phaser's key state stayed live, so
// the avatar walked while a prompt was typed, `e` opened a panel mid-word, and captured arrow keys
// never reached the caret. This is the live check for all three.
test('typing into a form does not drive the world, and arrows reach the caret', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');

  // Nothing is captured any more, which is what let Phaser call preventDefault on arrow keys.
  const captures = await page.evaluate(() => (window as any).__app.game.input.keyboard.captures.length);
  expect(captures).toBe(0);

  await page.locator('[data-launch]').click();
  const cwd = page.locator('#launch-panel [name=cwd]');
  await cwd.click();
  // '1 working' only proves the websocket snapshot landed, which routinely beats Phaser's create():
  // reading scene.avatar straight after it is a race, and it does lose under load. Every other spec
  // waits for the avatar before touching the scene (see awareness.spec.ts's ready), and so does this
  // one now.
  await page.waitForFunction(() => !!(window as any).__app?.scene?.avatar);
  const before = await page.evaluate(() => (window as any).__app.scene.avatar.position);

  // Every one of w, a, s, d, e and space, typed for real.
  await page.keyboard.type('was sad ewe');
  await expect(cwd).toHaveValue('was sad ewe');

  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  expect(await cwd.evaluate((el) => (el as HTMLInputElement).selectionStart)).toBe(9);

  const after = await page.evaluate(() => (window as any).__app.scene.avatar.position);
  expect(after).toEqual(before);
  // The `e` keystrokes did not open the interaction panel either.
  await expect(page.locator('#panel')).toBeHidden();
});

test('permission prompt shows Allow and Deny and sends the chosen decision', async ({ page }) => {
  const decisions = collectSent(page, 'agent:permission');
  await page.goto('/');
  await openAgentPanel(page);
  // The fixture server has no standalone "push a permission" trigger in the real protocol, so the
  // test asks for one the way the brief suggests: send a real agent:launch and let the fixture's
  // handler (client/e2e/fixtureServer.ts) push an agent:permission for the already-open fixture
  // agent as a side effect, mirroring how a real launch can raise a tool approval mid-session.
  await page.evaluate(() => (window as any).__app.net.send({
    type: 'agent:launch', cwd: '/tmp', prompt: 'trigger a permission prompt', model: 'claude-sonnet-5', permissionMode: 'default',
  }));
  await expect(page.locator('#panel .permission-tool')).toContainText('Bash');
  const allow = page.locator('#panel [data-permission-decision=allow]');
  const deny = page.locator('#panel [data-permission-decision=deny]');
  await expect(allow).toBeVisible();
  await expect(deny).toBeVisible();
  await allow.click();
  await expect.poll(() => decisions.length).toBeGreaterThan(0);
  expect(decisions[0]).toMatchObject({ type: 'agent:permission', agentId: 'sess1', decision: 'allow' });
});

// The shortened folder label leans on a native title tooltip to reveal the full path, and a
// native tooltip only fires on an element the pointer can actually hit. #overlay and .ov both
// carry pointer-events: none, so it could not: the unit test only proved the title property was
// set, which passed either way. This asserts the real hit target in a real browser, and that the
// canvas underneath still takes the clicks that are not on a label.
test('a folder label is the hover target for its title, and the canvas keeps its own clicks', async ({ page }) => {
  await page.goto('/');
  const label = page.locator('.ov.label-item .name').first();
  await expect(label).toBeVisible();
  await expect(label.locator('xpath=..')).toHaveAttribute('title', 'Notes');

  const hit = await label.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { isLabel: el.contains(top) || el === top, tag: top?.tagName ?? null };
  });
  expect(hit.isLabel).toBe(true);

  // A point on the canvas well away from any overlay label still resolves to the canvas, so the
  // opt-in is scoped to the label itself and does not carve a dead zone out of the floor.
  const overCanvas = await page.evaluate(() => document.elementFromPoint(200, 700)?.tagName ?? null);
  expect(overCanvas).toBe('CANVAS');

  // And a real click there still reaches the game: the avatar is still driveable afterwards.
  await page.locator('canvas').click({ position: { x: 200, y: 700 } });
  const before = await page.evaluate(() => (window as any).__app.scene.avatar.position);
  await page.keyboard.down('ArrowUp');
  await page.waitForTimeout(300);
  await page.keyboard.up('ArrowUp');
  const after = await page.evaluate(() => (window as any).__app.scene.avatar.position);
  expect(after.y).toBeLessThan(before.y);
});
