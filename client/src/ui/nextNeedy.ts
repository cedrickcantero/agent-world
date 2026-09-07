/**
 * Which agent the N key should take you to, given the agents currently needing you in roster order
 * and the one it took you to last.
 *
 * Pure, because the interesting part is what happens when the list changes under you, and that is
 * exactly what a test can pin and a keypress cannot. Travel itself reads nothing; what reads an
 * agent's events is ARRIVING somewhere its panel opens, which is what main.ts asks travelTo to do
 * on the trips N starts (a roster row click reads its own event instead, on the click). Either way
 * the common case is that the last visited agent is off this list by the time you press N again:
 * starting over from the first beats refusing to move.
 */
export function nextNeedy(needy: readonly string[], lastAgentId: string | null): string | null {
  if (needy.length === 0) return null;
  const at = lastAgentId === null ? -1 : needy.indexOf(lastAgentId);
  if (at === -1) return needy[0];
  return needy[(at + 1) % needy.length];
}
