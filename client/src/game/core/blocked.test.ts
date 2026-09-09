import { describe, it, expect } from 'vitest';
import type { Cubicle, MapDimensions } from '@agent-world/shared';
import { blockedTiles } from './blocked.js';

// Tall enough that a real 13x16 cubicle (see below) sits well clear of the border row: at the
// phase-4 minimum height (20) a cubicle's own bottom wall lands exactly on the map's border row,
// which would make the border-vs-cubicle tests below indistinguishable from each other.
const map: MapDimensions = { width: 60, height: 40, dividerX: 40 };

// Same shape server/src/world/layout.ts actually produces: doorX = cx + floor(CUB_W / 2), doorY the
// bottom wall row (cy + CUB_H - 1). Values below are a real 13x16 cubicle sitting a few tiles
// inside the floor, well clear of the border and the divider so the two blocked sets in these
// tests never overlap by accident.
const cubicle = (over: Partial<Cubicle> = {}): Cubicle =>
  ({ projectId: 'p1', x: 2, y: 4, w: 13, h: 16, doorX: 8, doorY: 19, ...over });

describe('blockedTiles', () => {
  it('blocks the map border', () => {
    const blocked = blockedTiles(map, []);
    expect(blocked.has('0,0')).toBe(true);
    expect(blocked.has(`${map.width - 1},0`)).toBe(true);
    expect(blocked.has(`0,${map.height - 1}`)).toBe(true);
    expect(blocked.has(`${map.width - 1},${map.height - 1}`)).toBe(true);
  });

  it('blocks the divider except its three-row doorway', () => {
    const blocked = blockedTiles(map, []);
    const doorTop = Math.floor(map.height / 2) - 1;
    expect(blocked.has(`${map.dividerX},0`)).toBe(true);
    expect(blocked.has(`${map.dividerX},${doorTop - 1}`)).toBe(true);
    expect(blocked.has(`${map.dividerX},${doorTop}`)).toBe(false);
    expect(blocked.has(`${map.dividerX},${doorTop + 1}`)).toBe(false);
    expect(blocked.has(`${map.dividerX},${doorTop + 2}`)).toBe(false);
    expect(blocked.has(`${map.dividerX},${doorTop + 3}`)).toBe(true);
  });

  it("blocks a cubicle's wall tiles", () => {
    const c = cubicle();
    const blocked = blockedTiles(map, [c]);
    expect(blocked.has(`${c.x},${c.y}`)).toBe(true); // top-left corner
    expect(blocked.has(`${c.x + c.w - 1},${c.y}`)).toBe(true); // top-right corner
    expect(blocked.has(`${c.x},${c.y + c.h - 1}`)).toBe(true); // bottom-left corner
    expect(blocked.has(`${c.x + c.w - 1},${c.y + c.h - 1}`)).toBe(true); // bottom-right corner
    expect(blocked.has(`${c.x},${c.y + 5}`)).toBe(true); // left wall, mid-height
    expect(blocked.has(`${c.x + c.w - 1},${c.y + 5}`)).toBe(true); // right wall, mid-height
  });

  it("leaves a cubicle's doorway tile open", () => {
    const c = cubicle();
    const blocked = blockedTiles(map, [c]);
    expect(blocked.has(`${c.doorX},${c.doorY}`)).toBe(false);
  });

  it("leaves a cubicle's interior open", () => {
    const c = cubicle();
    const blocked = blockedTiles(map, [c]);
    for (let x = c.x + 1; x < c.x + c.w - 1; x++) {
      for (let y = c.y + 1; y < c.y + c.h - 1; y++) {
        expect(blocked.has(`${x},${y}`)).toBe(false);
      }
    }
  });

  it('leaves a tile outside everything open', () => {
    const blocked = blockedTiles(map, [cubicle()]);
    expect(blocked.has('30,10')).toBe(false);
  });
});
