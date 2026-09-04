/**
 * The pure half of camera panning: how far the camera should move this frame, given where the
 * pointer is. Phaser free so it is unit testable without a scene, in the same spirit as blocked.ts
 * and pathfinding.ts. WorldScene owns the Phaser side (reading the pointer, scrolling the camera,
 * and every guard about whether panning should be happening at all).
 */

/** How close to a canvas edge the pointer has to be, in screen pixels, for edge pan to engage. */
export const EDGE_ZONE = 24;
/**
 * How long the pointer has to sit in the edge zone before panning starts, in milliseconds. This is
 * the whole defence against accidental pans: in a browser window (unlike a fullscreen game) the
 * canvas edge is also the route to the tab strip, the dock, the scrollbar and the next monitor, so
 * a pointer that merely crosses the zone on its way somewhere else must not move the camera. Only a
 * pointer that stays there is asking to pan.
 */
export const EDGE_DWELL_MS = 150;
/** Edge pan speed in SCREEN pixels per second, divided by zoom at the call site so the map appears
 *  to slide past at the same rate whether zoomed in or out. */
export const EDGE_SPEED = 600;

export interface Rect { x: number; y: number; width: number; height: number }

/** Whether a point falls inside a rectangle, half open on the far edges. */
export function inRect(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

/**
 * Which way edge pan should push, as a unit-ish vector with each axis in {-1, 0, 1}. Zero on both
 * axes means "not panning", which is also what a pointer outside the canvas entirely returns: a
 * pointer that has left the window is not asking for anything, and Phaser keeps reporting the last
 * position it saw, so without this an exit through the edge zone would pan forever.
 */
export function edgePanDirection(x: number, y: number, width: number, height: number, zone = EDGE_ZONE): { x: number; y: number } {
  if (x < 0 || y < 0 || x >= width || y >= height) return { x: 0, y: 0 };
  const dx = x < zone ? -1 : x >= width - zone ? 1 : 0;
  const dy = y < zone ? -1 : y >= height - zone ? 1 : 0;
  return { x: dx, y: dy };
}

/**
 * How far the camera should scroll for a middle-button drag, in world pixels. The map is "grabbed"
 * and dragged: moving the pointer right pulls the world right, which means scrolling the camera
 * left, so this is the previous position minus the current one, not the other way round. Divided by
 * zoom because the pointer moves in screen pixels and the camera scrolls in world pixels.
 */
export function dragPanDelta(from: { x: number; y: number }, to: { x: number; y: number }, zoom: number): { x: number; y: number } {
  return { x: (from.x - to.x) / zoom, y: (from.y - to.y) / zoom };
}
