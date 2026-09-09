import { test, expect, type Page } from '@playwright/test';
import { TILE, type ActivityKind } from '@agent-world/shared';
import { SETTLE_MS, RETURN_MS } from '../src/game/core/props.js';

// The fixture agent's own seat (fixtureServer.ts's FIXTURE_AGENT_ID entry, tile 2,4), restated here
// rather than read off the page on the fly: AgentSprite spawns at the room's edge and tweens in to
// its seat on load (see AgentSprite's own constructor, which calls walkTo from the edge point), so
// the first position a freshly loaded page reports for this sprite is mid entrance animation, not
// the seat itself. Waiting for the sprite to actually arrive here (see ready() below) is what tells
// that one-time entrance tween apart from the settle-then-walk motion this whole spec is about.
const FIXTURE_SEAT = { x: 2 * TILE + TILE / 2, y: 4 * TILE + TILE / 2 };

// Reads the fixture agent's own sprite, not the avatar: window.__app.scene.agentLayer holds every
// AgentSprite keyed by agent id, and 'sess1' is the fixture's one agent (see fixtureServer.ts's
// FIXTURE_AGENT_ID). Same shape as roster.spec.ts's position(), which reads scene.avatar.position
// -- AgentSprite has no .position of its own, only the Phaser sprite's own .x/.y (see AgentSprite.ts).
const agentSpritePos = (page: Page) => page.evaluate(() => {
  const sprite = (window as any).__app.scene.agentLayer.sprites.get('sess1').sprite;
  return { x: sprite.x, y: sprite.y };
});

const distanceFrom = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

// Added on top of SETTLE_MS/RETURN_MS (or alone, for a poll that is only waiting on a single walk)
// for every poll below that waits on a tween to finish. AgentSprite.walkTo caps a tween at 2500ms
// regardless of distance, which is the deterministic part of this margin; the rest is slack for a
// busy machine. `npm run e2e` runs this file alongside every other spec, five Playwright workers
// driving five real Chromium instances at once by default, and that contention can stall a page's
// requestAnimationFrame loop for seconds at a time -- measured directly, a poll only as generous as
// the deterministic 2500ms bound flaked under that load, not under any real bug.
const WALK_MARGIN_MS = 2500 + 7000;

// Puts an activity on the fixture agent, or (with no `kind`) takes it off. Sent as agent:send
// straight through the page's own net.send, the same way every other spec drives the fixture (see
// e.g. awareness.spec.ts's agent:watch) -- see fixtureServer.ts's own agent:send branch for why
// that message and not something invented for this alone: it is answered only on the page's own
// connection, never broadcast, so a concurrently running spec in another Playwright worker never
// sees this agent move.
async function setActivity(page: Page, activity?: { kind: ActivityKind; noteId?: string; since?: number }) {
  await page.evaluate(
    ({ agentId, text }) => (window as any).__app.net.send({ type: 'agent:send', agentId, text }),
    { agentId: 'sess1', text: activity ? JSON.stringify(activity) : '' },
  );
}

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.locator('#topbar')).toContainText('1 working');
  // The topbar renders from the store, which fills in as soon as the websocket snapshot lands, and
  // that can beat Phaser's own create(). Wait for the avatar to actually exist before touching the
  // scene, the same guard every other e2e spec's own ready() uses.
  await page.waitForFunction(() => !!(window as any).__app?.scene?.avatar);
  // agent:send is a control message (see CONTROL_MESSAGE_TYPES), and the fixture refuses an
  // unsigned one exactly as the real server does. The token is fetched asynchronously once the
  // socket opens, so setActivity() below has to wait for it the same way every other spec's own
  // control message does.
  await page.waitForFunction(() => (window as any).__app?.net?.hasToken?.() === true);
  // And past its own entrance animation, or every test below would be measuring that tween instead
  // of the one it actually sent an activity to provoke (see FIXTURE_SEAT's own comment).
  await expect.poll(() => agentSpritePos(page), { timeout: WALK_MARGIN_MS }).toEqual(FIXTURE_SEAT);
}

// Comfortably above tween/rounding noise (walkTo lands the sprite exactly on its target once the
// tween completes, but a poll can catch it mid tween) and comfortably below the real distance
// between the seat and the terminal prop in fixtureServer's cubicle, so this reads as "somewhere
// else" without pinning the exact prop coordinates the brief says never to assert on.
const MOVED_THRESHOLD = 20;

// fixtureServer.ts's own agent:send branch never writes the activity this sends back onto its
// shared `state.agents` (only onto a copy sent to this one connection), and the whole rest of the
// suite runs against that same fixture process concurrently by default (`npm run e2e` is five
// Playwright workers running different spec FILES at once, not just the two tests in this one).
// That is what makes this safe with no cleanup step of its own: nothing here ever needs to put the
// fixture agent back the way it found it, because nothing here ever changed it for anyone but this
// test's own page.
test.describe('living world motion', () => {
  test('an agent walks to its prop once an activity has arrived, and walks back once it is withdrawn', async ({ page }) => {
    await ready(page);
    const seat = FIXTURE_SEAT;

    // No `since`: the fixture stamps Date.now() itself (see fixtureServer.ts's agent:send branch),
    // so this is a fresh sighting and has to serve SETTLE_MS same as a real transcript poll would.
    await setActivity(page, { kind: 'terminal' });

    // The sprite has not moved yet. This is CONTINUITY, not a proof of SETTLE_MS: the read is a
    // round trip after the send, so all it can honestly say is that the agent was still in its
    // chair a moment after the activity landed -- with SETTLE_MS set to zero the walk would still
    // be a tween of up to 2500ms and this read would still find the sprite here. SETTLE_MS itself
    // is pinned by the unit tests in props.test.ts and AgentLayer.test.ts, at both edges of the
    // window and against a clock the test owns. What this spec is for is the thing no unit test
    // can see: that a real page, driven by a real websocket, actually moves the sprite.
    expect(await agentSpritePos(page)).toEqual(seat);

    // Polled rather than slept out for exactly SETTLE_MS: the walk itself is a tween that takes
    // real wall clock time on top of the settle window, and a fixed sleep for the window alone
    // would be a race against that tween rather than a real assertion.
    await expect.poll(
      async () => distanceFrom(await agentSpritePos(page), seat),
      { timeout: SETTLE_MS + WALK_MARGIN_MS },
    ).toBeGreaterThan(MOVED_THRESHOLD);

    // Withdraw the activity -- "one without" from the brief -- the same shape the real tracker
    // sends once a tool stops and nothing has started yet.
    await setActivity(page);

    // Still out at the prop. The mirror of the read above, and honest about the same limit: this
    // does not demonstrate RETURN_MS. Even with RETURN_MS set to zero the walk home is a tween of
    // up to 2500ms (AgentSprite.walkTo), so the sprite would be nowhere near its seat at this
    // instant either way. The linger's actual timing is pinned by AgentLayer.test.ts, which drives
    // the clock directly. Kept because it is still worth knowing that a withdrawal does not
    // teleport the sprite home.
    expect(distanceFrom(await agentSpritePos(page), seat)).toBeGreaterThan(MOVED_THRESHOLD);

    await expect.poll(
      async () => distanceFrom(await agentSpritePos(page), seat),
      { timeout: RETURN_MS + WALK_MARGIN_MS },
    ).toBeLessThan(2);
  });

  test('the freeze toggle holds a settled agent at its seat', async ({ page }) => {
    await ready(page);
    const seat = FIXTURE_SEAT;

    // `since` already SETTLE_MS in the past, computed from this test's own Date.now() rather than
    // hardcoded: the brief's own escape hatch for a spec that wants to see a walk without waiting
    // the real window out, used here because this test is about the freeze button, not about
    // re-proving SETTLE_MS a second time.
    await setActivity(page, { kind: 'terminal', since: Date.now() - SETTLE_MS - 500 });
    await expect.poll(
      async () => distanceFrom(await agentSpritePos(page), seat),
      { timeout: WALK_MARGIN_MS },
    ).toBeGreaterThan(MOVED_THRESHOLD);

    // [data-motion] is only rendered when main.ts supplies onToggleMotion, which it does; its label
    // reads "freeze" while motion is on, which is the default MotionPref starts every fresh
    // browser context (localStorage) at.
    await expect(page.locator('[data-motion]')).toHaveText('freeze');
    await page.locator('[data-motion]').click();
    await expect(page.locator('[data-motion]')).toHaveText('unfreeze');

    // destinationFor answers the seat unconditionally once motion is disabled, activity or not
    // (see props.ts), so the walk back does not wait for RETURN_MS at all.
    await expect.poll(
      async () => distanceFrom(await agentSpritePos(page), seat),
      { timeout: WALK_MARGIN_MS },
    ).toBeLessThan(2);

    // And it stays there: a single instant read the moment it first lands on the seat would also
    // pass for a sprite merely tweening back through the seat's own coordinates on its way
    // somewhere else, which is exactly what would happen if the toggle only nudged the target for
    // one frame instead of holding it.
    await page.waitForTimeout(300);
    expect(await agentSpritePos(page)).toEqual(seat);
  });
});
