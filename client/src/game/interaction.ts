// Pure proximity choice behind WorldScene.update(), extracted so it is testable without a Phaser
// scene. Split out of WorldScene.ts specifically: that file extends Phaser.Scene at module scope
// (a runtime use, unlike the other game files which only use Phaser as an erased type), so
// importing it directly under the node test environment crashes on `window is not defined`.
//
// Prefer the nearest agent over the nearest shelf when both are within interaction radius: a
// walking character is more likely the reason someone approached, and this keeps the choice
// deterministic regardless of exact distances. The shelf argument is a thunk, not a plain value,
// so the (up to 246-shelf) library scan is only ever performed when no agent is in range - the
// same short circuit a plain `agent ?? shelfLookup()` would give, but expressed as a pure,
// testable function.
export function chooseInteractionTarget<A, B>(agent: A | null, shelf: () => B | null): A | B | null {
  return agent ?? shelf();
}
