// The four messages that can start, steer or answer for an agent. They carry the server run's
// control token; everything else on the socket is read-only and does not. Kept in step with
// CONTROL_MESSAGE_TYPES in server/src/ws.ts.
const CONTROL_MESSAGE_TYPES = new Set(['agent:launch', 'agent:send', 'agent:permission', 'agent:openTerminal']);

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
