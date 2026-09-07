import { CONTROL_MESSAGE_TYPES } from '@agent-world/shared';

/**
 * Whether this message type must carry the server run's control token.
 *
 * The list itself deliberately lives in @agent-world/shared, not here. This module used to hold a
 * hand-written copy of the server's set, and when agent:watch was added to the server the copy was
 * not updated: the client sent agent:watch with no token, the real server refused it, and watching
 * was dead in the running app while every unit test and the e2e fixture (which checked no tokens)
 * stayed green. One list, imported by both sides, is what makes that drift impossible.
 */
export function needsControlToken(type: string): boolean {
  return CONTROL_MESSAGE_TYPES.has(type);
}

export const CONTROL_TOKEN_URL = '/control-token';

/**
 * Asks the server for this run's control token. POST, not GET: a browser omits the Origin header
 * on a same-origin GET, so the server could not tell this page apart from a bare local process,
 * and the endpoint requires a present, allowed Origin. In dev the request goes through the Vite
 * proxy, which keeps it same-origin for the browser and forwards the dev origin to the server.
 *
 * Never throws. A server that refuses (or a fixture that does not serve the endpoint) just means
 * no token: the read-only half of the app is unaffected and a control message is refused loudly by
 * the server rather than failing silently here.
 */
export async function fetchControlToken(fetchImpl: typeof fetch = fetch, url: string = CONTROL_TOKEN_URL): Promise<string | null> {
  try {
    const res = await fetchImpl(url, { method: 'POST' });
    if (!res.ok) return null;
    const body = await res.json();
    const token = (body as { token?: unknown } | null)?.token;
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}
