import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8');

// Minimal rule reader: enough to ask "what does this exact selector declare", which is the only
// question here. Comments are stripped first so the long explanatory blocks in styles.css cannot
// be mistaken for declarations.
function declarations(selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (!selectors.includes(selector)) continue;
    for (const decl of m[2].split(';')) {
      const i = decl.indexOf(':');
      if (i < 0) continue;
      out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
    }
  }
  return out;
}

// The plan asked for the full folder path in a title attribute so hovering reveals it, and the
// overlay does set it -- but a native tooltip only fires on an element the pointer can actually
// hit, and both #overlay and .ov carry pointer-events: none, so it never could. The existing test
// only asserted the property was set, which passed either way.
describe('overlay pointer events', () => {
  it('lets the pointer reach a folder label and a vault sign, so their title tooltip can fire', () => {
    expect(declarations('.ov.label-item .name')['pointer-events']).toBe('auto');
    expect(declarations('.ov.sign-item .name')['pointer-events']).toBe('auto');
  });

  it('leaves the overlay itself click-through, so the game canvas underneath keeps its clicks', () => {
    expect(declarations('#overlay')['pointer-events']).toBe('none');
    expect(declarations('.ov')['pointer-events']).toBe('none');
    // Nothing broader may opt in: a desk label, a shelf name, an agent name or a bubble becoming
    // a hit target would carve dead zones out of the canvas across the whole floor.
    for (const selector of ['.ov .name', '.ov .bubble', '.ov.desk .name', '.ov.shelf .name']) {
      expect(declarations(selector)['pointer-events']).toBeUndefined();
    }
  });
});
