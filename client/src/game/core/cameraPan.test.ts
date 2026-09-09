import { describe, it, expect } from 'vitest';
import { EDGE_ZONE, dragPanDelta, edgePanDirection, inRect } from './cameraPan.js';

const W = 1280, H = 800;

describe('edgePanDirection', () => {
  it('does not pan from the middle of the canvas', () => {
    expect(edgePanDirection(640, 400, W, H)).toEqual({ x: 0, y: 0 });
  });

  it('pans toward whichever edge the pointer is near', () => {
    expect(edgePanDirection(2, 400, W, H)).toEqual({ x: -1, y: 0 });
    expect(edgePanDirection(W - 2, 400, W, H)).toEqual({ x: 1, y: 0 });
    expect(edgePanDirection(640, 2, W, H)).toEqual({ x: 0, y: -1 });
    expect(edgePanDirection(640, H - 2, W, H)).toEqual({ x: 0, y: 1 });
  });

  it('pans diagonally in a corner', () => {
    expect(edgePanDirection(1, 1, W, H)).toEqual({ x: -1, y: -1 });
    expect(edgePanDirection(W - 1, H - 1, W, H)).toEqual({ x: 1, y: 1 });
  });

  it('engages exactly at the zone boundary and not one pixel inside it', () => {
    expect(edgePanDirection(EDGE_ZONE - 1, 400, W, H).x).toBe(-1);
    expect(edgePanDirection(EDGE_ZONE, 400, W, H).x).toBe(0);
    expect(edgePanDirection(W - EDGE_ZONE, 400, W, H).x).toBe(1);
    expect(edgePanDirection(W - EDGE_ZONE - 1, 400, W, H).x).toBe(0);
  });

  // Phaser keeps reporting the last pointer position it saw, so a pointer that leaves the window
  // through the edge zone would otherwise leave the camera panning forever with nothing to stop it.
  it('does not pan for a pointer outside the canvas', () => {
    expect(edgePanDirection(-5, 400, W, H)).toEqual({ x: 0, y: 0 });
    expect(edgePanDirection(640, -5, W, H)).toEqual({ x: 0, y: 0 });
    expect(edgePanDirection(W, 400, W, H)).toEqual({ x: 0, y: 0 });
    expect(edgePanDirection(640, H, W, H)).toEqual({ x: 0, y: 0 });
  });
});

describe('dragPanDelta', () => {
  // Grab and drag: pulling the pointer right pulls the world right, which is the camera moving
  // left. Getting this backwards is the classic drag-pan bug and it feels wrong instantly.
  it('scrolls the camera opposite to the pointer', () => {
    expect(dragPanDelta({ x: 600, y: 400 }, { x: 700, y: 450 }, 1)).toEqual({ x: -100, y: -50 });
    expect(dragPanDelta({ x: 700, y: 450 }, { x: 600, y: 400 }, 1)).toEqual({ x: 100, y: 50 });
  });

  it('converts screen pixels to world pixels through the zoom', () => {
    expect(dragPanDelta({ x: 600, y: 400 }, { x: 300, y: 400 }, 1.5)).toEqual({ x: 200, y: 0 });
    expect(dragPanDelta({ x: 600, y: 400 }, { x: 300, y: 400 }, 0.75)).toEqual({ x: 400, y: 0 });
  });

  it('is zero when the pointer has not moved', () => {
    expect(dragPanDelta({ x: 10, y: 10 }, { x: 10, y: 10 }, 2)).toEqual({ x: 0, y: 0 });
  });
});

describe('inRect', () => {
  const r = { x: 10, y: 20, width: 100, height: 50 };
  it('is half open on the far edges', () => {
    expect(inRect(r, 10, 20)).toBe(true);
    expect(inRect(r, 109, 69)).toBe(true);
    expect(inRect(r, 110, 45)).toBe(false);
    expect(inRect(r, 60, 70)).toBe(false);
    expect(inRect(r, 9, 45)).toBe(false);
  });
});
