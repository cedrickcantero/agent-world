import { describe, it, expect, vi } from 'vitest';
import { CompositeController } from '../../src/control/composite.js';
import type { AgentController, LaunchRequest } from '../../src/control/types.js';

/** A stub AgentController, standing in for the SDK adapter (the "owned" side of the composite). */
function makeOwned(ownedIdsList: string[]): AgentController {
  return {
    launch: vi.fn(async () => ({ sessionId: 'new-id' })),
    send: vi.fn(async () => {}),
    respondToPermission: vi.fn(),
    canMessage: vi.fn(() => false),
    ownedIds: vi.fn(() => ownedIdsList),
    stop: vi.fn(async () => {}),
    stopAll: vi.fn(async () => {}),
  };
}

/** A stub for the socket side: only send and canMessage, matching what SocketAdapter implements. */
function makeExternal() {
  return {
    send: vi.fn(async (_id: string, _text: string) => {}),
    canMessage: vi.fn((_id: string) => false),
  };
}

describe('CompositeController', () => {
  it('routes send for an owned id to the owned controller, not the socket one', async () => {
    const owned = makeOwned(['owned-1']);
    const external = makeExternal();
    const c = new CompositeController(owned, external);

    await c.send('owned-1', 'hi');

    expect(owned.send).toHaveBeenCalledWith('owned-1', 'hi');
    expect(external.send).not.toHaveBeenCalled();
  });

  it('routes send for an id the owned controller does not own to the socket one', async () => {
    const owned = makeOwned(['owned-1']);
    const external = makeExternal();
    const c = new CompositeController(owned, external);

    await c.send('external-1', 'hi');

    expect(external.send).toHaveBeenCalledWith('external-1', 'hi');
    expect(owned.send).not.toHaveBeenCalled();
  });

  it('canMessage is true when either side says true, false when neither does', () => {
    const owned = makeOwned([]);
    const external = makeExternal();
    const c = new CompositeController(owned, external);

    expect(c.canMessage('x')).toBe(false);

    (owned.canMessage as ReturnType<typeof vi.fn>).mockReturnValue(true);
    expect(c.canMessage('x')).toBe(true);

    (owned.canMessage as ReturnType<typeof vi.fn>).mockReturnValue(false);
    external.canMessage.mockImplementation((id: string) => id === 'x');
    expect(c.canMessage('x')).toBe(true);
    expect(c.canMessage('y')).toBe(false);
  });

  it('always routes launch to the owned controller: launching over a socket is not possible', async () => {
    const owned = makeOwned([]);
    const external = makeExternal();
    const c = new CompositeController(owned, external);
    const req: LaunchRequest = { cwd: '/tmp', prompt: 'go', model: 'm', permissionMode: 'default' };

    const result = await c.launch(req);

    expect(owned.launch).toHaveBeenCalledWith(req);
    expect(result).toEqual({ sessionId: 'new-id' });
  });

  it('routes stopAll to the owned controller', async () => {
    const owned = makeOwned([]);
    const external = makeExternal();
    const c = new CompositeController(owned, external);

    await c.stopAll();

    expect(owned.stopAll).toHaveBeenCalled();
  });
});

// The message box the panel shows is gated on canMessage, but send used to route on ownership
// alone, so the two could disagree: an owned agent whose SDK stream had ended but which had not
// been stopped is still in ownedIds while its canMessage is false, and an external session with a
// live socket answering for the same id would have been routed to the dead owned side anyway.
// Routing send on the same predicate the gate uses is what keeps a shown box from being a box
// whose every send fails.
describe('CompositeController: the message-box gate and send cannot disagree', () => {
  const cases: Array<{ ownedCan: boolean; externalCan: boolean; isOwnedId: boolean }> = [];
  for (const ownedCan of [true, false]) {
    for (const externalCan of [true, false]) {
      for (const isOwnedId of [true, false]) cases.push({ ownedCan, externalCan, isOwnedId });
    }
  }

  for (const { ownedCan, externalCan, isOwnedId } of cases) {
    it(`owned.canMessage=${ownedCan} external.canMessage=${externalCan} ownedId=${isOwnedId}`, async () => {
      const owned = makeOwned(isOwnedId ? ['x'] : []);
      (owned.canMessage as ReturnType<typeof vi.fn>).mockReturnValue(ownedCan);
      const external = makeExternal();
      external.canMessage.mockReturnValue(externalCan);
      const c = new CompositeController(owned, external);

      if (!c.canMessage('x')) return; // no box is offered, so there is nothing to disagree with

      await c.send('x', 'hi');

      // Whichever side took the send must be a side that said it could take one.
      if ((owned.send as ReturnType<typeof vi.fn>).mock.calls.length > 0) expect(ownedCan).toBe(true);
      else expect(externalCan).toBe(true);
    });
  }

  it('still routes an owned id nobody can message to the owned side, so the error names the right failure', async () => {
    const owned = makeOwned(['x']);
    const external = makeExternal();
    const c = new CompositeController(owned, external);
    expect(c.canMessage('x')).toBe(false);
    await c.send('x', 'hi');
    expect(owned.send).toHaveBeenCalledWith('x', 'hi');
    expect(external.send).not.toHaveBeenCalled();
  });
});
