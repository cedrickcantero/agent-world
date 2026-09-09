/**
 * The one copy of the world's grid geometry. It was duplicated three ways before: `TILE` in
 * server/src/world/layout.ts, `TILE` again in client/src/game/config.ts, and `DESK_SPACING = 64` in
 * client/src/game/DeskLayer.ts, which is just the slot width in pixels written out by hand. The
 * server places things on this grid and the client measures label widths against it, so the two
 * have to agree exactly or desk labels get a width cap sized to a spacing the desks do not have.
 */

/** World pixels per tile. Every position the server emits is a tile centre in these units. */
export const TILE = 32;

/** Tiles between two adjacent floor slots: one desk (or one session's seat) per slot. */
export const SLOT_W = 2;

/** World pixels between two adjacent floor slots. What a desk label's width cap is sized to. */
export const SLOT_SPACING = SLOT_W * TILE;

/**
 * Tiles between the divider wall and the library's first shelf column. The server places the
 * library at `dividerX + LIBRARY_GAP` (see server/src/world/layout.ts), and the divider itself moves
 * when the office cubicle block grows past its minimum width, so the library column is not a
 * fixed tile index the client can hardcode: it must be computed from the server-supplied
 * `dividerX` on every layout, the same way the server computes it. Duplicating this as a client
 * constant is exactly the bug this file exists to prevent (see the file comment above) -- a
 * client-side `LIB_X = 25` agreed with the server only by coincidence, when there were zero or
 * one configured projects, and silently detached vault signs from their shelves once the divider
 * moved for two or more.
 */
export const LIBRARY_GAP = 2;

/**
 * True when path comparison should ignore case. macOS (APFS and HFS+ as shipped) and Windows are
 * case-insensitive but case-preserving, so two spellings of the same directory are the same
 * directory there and must compare equal; Linux is case-sensitive, where `/w/Alpha` and `/w/alpha`
 * really can be two different projects, so case is honoured.
 *
 * Probed rather than compiled in because this runs on both sides: `process` exists on the server
 * and not in the browser bundle, so the browser falls back to what the platform string says. A
 * browser on macOS talking to a Linux server would fold case where the server would not, which
 * only ever affects whether a scenery label reads occupied, never where anything is placed.
 */
export function isCaseInsensitiveFs(): boolean {
  const g = globalThis as { process?: { platform?: string }; navigator?: { platform?: string; userAgent?: string } };
  const node = g.process?.platform;
  if (typeof node === 'string') return node === 'darwin' || node === 'win32';
  const browser = `${g.navigator?.platform ?? ''} ${g.navigator?.userAgent ?? ''}`;
  return /mac|win/i.test(browser);
}

/**
 * Normalizes a path for comparison only: drops any trailing separator (but never turns `/` into
 * the empty string) and folds case where the filesystem does. Never used to build a path that is
 * then handed to the filesystem, since folding case would corrupt it on a case-sensitive volume.
 */
export function normalizePathForCompare(p: string, caseInsensitive: boolean = isCaseInsensitiveFs()): string {
  let out = p;
  while (out.length > 1 && (out.endsWith('/') || out.endsWith('\\'))) out = out.slice(0, -1);
  return caseInsensitive ? out.toLowerCase() : out;
}

/** Whether two paths name the same directory, ignoring a trailing separator and, where the
 *  filesystem does, case. Symlinks are resolved separately, server side, before this is reached. */
export function samePath(a: string, b: string, caseInsensitive: boolean = isCaseInsensitiveFs()): boolean {
  return normalizePathForCompare(a, caseInsensitive) === normalizePathForCompare(b, caseInsensitive);
}
