/**
 * A short message over the world that takes itself away again.
 *
 * Lifted out of Panel, which had the only copy, because the replay travel refusal needs exactly
 * the same thing and a second copy is how two messages end up looking different. It lives in ui/
 * rather than ui/core/ because it touches the document, which is the rule the README's "Where code
 * goes" states.
 *
 * Appended to #ui rather than to the caller's own element so it outlives a panel that closes in the
 * same breath as the message: the travel refusal closes nothing, but the send failure that Panel
 * uses it for can arrive as its panel is being torn down.
 */
const TOAST_MS = 4000;

export function showToast(message: string, ms = TOAST_MS): void {
  const host = document.getElementById('ui');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast';
  // textContent, never innerHTML: a message can carry a server string or an agent's name.
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => el.remove(), ms);
}
