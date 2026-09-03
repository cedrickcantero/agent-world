import { PNG } from 'pngjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'public');
mkdirSync(out, { recursive: true });

const FW = 16, FH = 24, DIRS = 4, FRAMES = 3;
const BODY = ['#3b7dd8', '#c94f4f', '#2d9c6a', '#d97a3b', '#7a5cc9', '#d9b04c', '#3aa6b9', '#b54f8f', '#eeeeee'];
const HAIR = ['#3b2a1a', '#8a2f1a', '#111111', '#d9b04c', '#5a3a1a', '#222222', '#6b3e26', '#1c1c2e', '#111111'];
const SKIN = '#f2cba0', LEGS = '#2b2f3a', EYE = '#111111', SHOE = '#1a1a1a';

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

function makePng(w, h) { const p = new PNG({ width: w, height: h }); p.data.fill(0); return p; }
function px(p, x, y, color) {
  if (x < 0 || y < 0 || x >= p.width || y >= p.height) return;
  const i = (p.width * y + x) << 2; const [r, g, b] = hex(color);
  p.data[i] = r; p.data[i + 1] = g; p.data[i + 2] = b; p.data[i + 3] = 255;
}
function rect(p, x, y, w, h, color) { for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) px(p, x + i, y + j, color); }

// Draw one character frame at origin (ox, oy). dir: 0 down 1 left 2 right 3 up. frame: 0,1,2.
function drawChar(p, ox, oy, c, dir, frame) {
  const bob = frame === 1 ? 0 : 1; // walk frames sit 1px lower
  rect(p, ox + 4, oy + 2 + bob, 8, 3, HAIR[c]);            // hair
  rect(p, ox + 4, oy + 5 + bob, 8, 6, SKIN);               // head
  if (dir === 0) { px(p, ox + 6, oy + 7 + bob, EYE); px(p, ox + 9, oy + 7 + bob, EYE); }
  if (dir === 1) { px(p, ox + 5, oy + 7 + bob, EYE); }
  if (dir === 2) { px(p, ox + 10, oy + 7 + bob, EYE); }
  if (dir === 3) { rect(p, ox + 4, oy + 5 + bob, 8, 3, HAIR[c]); }
  rect(p, ox + 3, oy + 11 + bob, 10, 7, BODY[c]);          // body
  rect(p, ox + 1, oy + 12 + bob, 2, 5, SKIN);              // arms
  rect(p, ox + 13, oy + 12 + bob, 2, 5, SKIN);
  const legOff = frame === 0 ? -1 : frame === 2 ? 1 : 0;   // stride
  rect(p, ox + 4 + Math.max(0, legOff), oy + 18 + bob, 3, 4, LEGS);
  rect(p, ox + 9 + Math.min(0, legOff), oy + 18 + bob, 3, 4, LEGS);
  rect(p, ox + 4 + Math.max(0, legOff), oy + 22 + bob, 3, 1, SHOE);
  rect(p, ox + 9 + Math.min(0, legOff), oy + 22 + bob, 3, 1, SHOE);
}

const chars = makePng(FW * DIRS * FRAMES, FH * BODY.length);
for (let c = 0; c < BODY.length; c++)
  for (let d = 0; d < DIRS; d++)
    for (let f = 0; f < FRAMES; f++) drawChar(chars, (d * FRAMES + f) * FW, c * FH, c, d, f);
writeFileSync(join(out, 'sprites.png'), PNG.sync.write(chars));

const shelves = makePng(64, 32);
function drawShelf(p, ox, highlight) {
  rect(p, ox + 4, 2, 24, 28, highlight ? '#5a4a2a' : '#2b2314');   // case
  rect(p, ox + 4, 2, 24, 1, highlight ? '#ffd166' : '#5a4a2a');    // top edge
  for (const y of [6, 14, 22]) {
    rect(p, ox + 5, y, 22, 1, '#5a4a2a');                          // shelf plank
    const books = ['#c94f4f', '#3b7dd8', '#d9b04c', '#2d9c6a', '#7a5cc9'];
    let x = ox + 6;
    for (let i = 0; i < 5; i++) { rect(p, x, y + 1, 3, 6, books[(i + y) % books.length]); x += 4; }
  }
  if (highlight) { rect(p, ox + 3, 1, 26, 1, '#ffd166'); rect(p, ox + 3, 30, 26, 1, '#ffd166'); rect(p, ox + 3, 1, 1, 30, '#ffd166'); rect(p, ox + 28, 1, 1, 30, '#ffd166'); }
}
drawShelf(shelves, 0, false);
drawShelf(shelves, 32, true);
writeFileSync(join(out, 'shelves.png'), PNG.sync.write(shelves));
console.log('wrote sprites.png and shelves.png');
