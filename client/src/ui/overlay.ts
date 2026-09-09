import type Phaser from 'phaser';

// `title` becomes the element's native browser tooltip (element.title), shown on hover -- used by
// folder labels to reveal the full path behind a shortened name. `spacingPx` opts an item into
// the zoom-aware name width below (see scaledNameWidth()): the on-screen distance, at zoom 1,
// between this item and its nearest same-kind neighbour -- for a library shelf that is one world
// tile, since shelves in a row sit exactly one tile apart. Only shelves set it; folder labels,
// vault signs and agent names are unaffected and keep their fixed CSS max-width, since those
// don't share the same crowded-row problem a dense shelf row has.
export interface OverlayItem { x: number; y: number; name?: string; bubble?: string; bubbleClass?: string; dy?: number; cls?: string; title?: string; spacingPx?: number }

// How much narrower than the raw on-screen spacing a spacingPx-scaled name's cap is kept, so two
// full-width neighbouring names can never actually touch even when their items sit exactly one
// spacingPx apart.
const NAME_WIDTH_MARGIN = 6;

// Pure width computation behind the zoom-aware shelf name cap (OverlayItem.spacingPx), extracted
// so it is testable without the DOM or a real camera. A shelf's on-screen spacing scales with the
// camera's zoom, so a fixed pixel cap is only safe at the one zoom it was measured against and
// collides again at any smaller zoom, since shelves move closer together on screen while a fixed
// cap stays the same width (measured live: at zoom 1.0, TILE * zoom = 32px screen spacing, a 44px
// fixed cap produced 2 overlapping pairs standing in a dense real folder). Scaling the cap by zoom
// instead keeps it under the actual on-screen spacing at every zoom, and is also strictly better
// than merely safe: zooming in reveals more of each title, which is the natural expectation.
export function scaledNameWidth(spacingPx: number, zoom: number, margin: number = NAME_WIDTH_MARGIN): number {
  return Math.max(0, spacingPx * zoom - margin);
}

export class Overlay {
  // Every sink this class writes to -- name/bubble via textContent, title via the native
  // `element.title` property, cls via className -- is a plain DOM text sink, never innerHTML, so
  // none of it interprets markup. Callers must pass raw strings, not pre-escaped ones: a value run
  // through an HTML escaper (e.g. `esc()` from ui/core/format.ts) would show its escaped entities
  // literally on screen (`&#39;` instead of `'`), since textContent/property assignment never
  // decodes them back.
  private items = new Map<string, { item: OverlayItem; el: HTMLDivElement; name: HTMLDivElement; bubble: HTMLDivElement }>();
  private hint: HTMLDivElement;
  private hintPos: { x: number; y: number } | null = null;

  constructor(private root: HTMLElement) {
    this.hint = document.createElement('div');
    this.hint.className = 'hint';
    this.hint.hidden = true;
    root.appendChild(this.hint);
  }

  set(id: string, item: OverlayItem) {
    let rec = this.items.get(id);
    if (!rec) {
      const el = document.createElement('div'); el.className = 'ov';
      const bubble = document.createElement('div'); bubble.className = 'bubble';
      const name = document.createElement('div'); name.className = 'name';
      el.append(bubble, name); this.root.appendChild(el);
      rec = { item, el, name, bubble }; this.items.set(id, rec);
    }
    rec.item = item;
    rec.el.className = `ov ${item.cls ?? ''}`;
    rec.el.title = item.title ?? '';
    rec.name.textContent = item.name ?? ''; rec.name.hidden = !item.name;
    rec.bubble.textContent = item.bubble ?? ''; rec.bubble.hidden = !item.bubble;
    rec.bubble.className = `bubble ${item.bubbleClass ?? ''}`;
  }

  // Move an existing item's world point without rebuilding it. AgentLayer.update() runs once per
  // frame for every agent, and routing that through set() would rewrite the name, the bubble, the
  // className and the title on all of them every frame just to change two numbers. An unknown id
  // is deliberately a no-op rather than an implicit create: an overlay item can be gone while its
  // owner still exists (a departing agent's item is removed when its walk-out finishes), and a
  // per-frame caller should not have to track that to avoid resurrecting a dead label.
  move(id: string, x: number, y: number) {
    const rec = this.items.get(id);
    if (!rec) return;
    rec.item.x = x; rec.item.y = y;
  }

  remove(id: string) { const r = this.items.get(id); if (r) { r.el.remove(); this.items.delete(id); } }

  setHint(text: string | null, x = 0, y = 0) {
    this.hint.hidden = !text; this.hint.textContent = text ?? ''; this.hintPos = text ? { x, y } : null;
  }

  layout(cam: Phaser.Cameras.Scene2D.Camera) {
    const project = (x: number, y: number) => ({ sx: (x - cam.worldView.x) * cam.zoom, sy: (y - cam.worldView.y) * cam.zoom });
    for (const { item, el, name } of this.items.values()) {
      const { sx, sy } = project(item.x, item.y + (item.dy ?? 0));
      const visible = sx > -100 && sy > -100 && sx < cam.width + 100 && sy < cam.height + 100;
      el.style.display = visible ? '' : 'none';
      if (visible) el.style.transform = `translate(${Math.round(sx)}px, ${Math.round(sy)}px)`;
      // Recomputed every frame (zoom can change without the item itself changing, e.g. the user
      // scrolling to zoom while standing still), and only for items that opted in via spacingPx --
      // everything else keeps whatever fixed max-width its CSS class already gives it.
      if (item.spacingPx !== undefined) name.style.maxWidth = `${scaledNameWidth(item.spacingPx, cam.zoom)}px`;
    }
    if (this.hintPos) { const { sx, sy } = project(this.hintPos.x, this.hintPos.y); this.hint.style.transform = `translate(${Math.round(sx)}px, ${Math.round(sy)}px)`; }
  }
}
