import { describe, it, expect, vi } from 'vitest';
import { fetchControlToken, needsControlToken } from './controlToken.js';

describe('needsControlToken', () => {
  it('is true for exactly the four control messages', () => {
    for (const t of ['agent:launch', 'agent:send', 'agent:permission', 'agent:openTerminal']) {
      expect(needsControlToken(t)).toBe(true);
    }
  });

  it('is false for the read-only messages, which stay open to non-browser clients', () => {
    expect(needsControlToken('note:get')).toBe(false);
    expect(needsControlToken('snapshot')).toBe(false);
  });
});

describe('fetchControlToken', () => {
  it('posts to the endpoint and returns the token', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ token: 'tok-1' }) }));
    expect(await fetchControlToken(fetchImpl as any)).toBe('tok-1');
    expect(fetchImpl).toHaveBeenCalledWith('/control-token', expect.objectContaining({ method: 'POST' }));
  });

  // A refused or unreachable endpoint must not throw into the socket's onopen handler: the
  // read-only half of the app keeps working, and a control message is simply refused by the server.
  it('returns null when the endpoint refuses, when the body is not json, and when the fetch throws', async () => {
    expect(await fetchControlToken((async () => ({ ok: false, json: async () => ({}) })) as any)).toBeNull();
    expect(await fetchControlToken((async () => ({ ok: true, json: async () => { throw new Error('nope'); } })) as any)).toBeNull();
    expect(await fetchControlToken((async () => ({ ok: true, json: async () => ({ token: 7 }) })) as any)).toBeNull();
    expect(await fetchControlToken((async () => { throw new Error('offline'); }) as any)).toBeNull();
  });
});
