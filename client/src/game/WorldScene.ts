import Phaser from 'phaser';
import { TILE, type MapDimensions } from '@agent-world/shared';
import { FRAME_H, FRAME_W, INTERACT_RADIUS, ZOOM_DEFAULT, ZOOM_MAX, ZOOM_MIN } from './config.js';
import { Avatar } from './Avatar.js';
import type { Store } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';
import { AgentLayer } from './agentLayer.js';
import { LibraryLayer } from './libraryLayer.js';
import { DeskLayer } from './deskLayer.js';
import { AgentSprite } from './AgentSprite.js';
import { ShelfSprite } from './ShelfSprite.js';
import { chooseInteractionTarget } from './interaction.js';
import type { Panel, Target } from '../ui/panel.js';
import { Minimap } from './Minimap.js';
import { isTextEntryFocused } from '../ui/textEntry.js';

export class WorldScene extends Phaser.Scene {
  static KEY = 'world';
  agentLayer!: AgentLayer;
  libraryLayer!: LibraryLayer;
  deskLayer!: DeskLayer;
  panel!: Panel; // assigned by main.ts after construction
  private avatarRef!: Avatar;
  private layer?: Phaser.Tilemaps.TilemapLayer;
  private tilemap?: Phaser.Tilemaps.Tilemap;
  private collider?: Phaser.Physics.Arcade.Collider;
  private ready = false;
  private highlighted: AgentSprite | ShelfSprite | null = null;
  private keyE!: Phaser.Input.Keyboard.Key;
  private keyEsc!: Phaser.Input.Keyboard.Key;
  private glideTween?: Phaser.Tweens.Tween;
  private minimap!: Minimap;

  constructor(private store: Store, private overlay: Overlay) { super(WorldScene.KEY); }

  get avatar() { return this.avatarRef; }

  preload() {
    this.load.spritesheet('chars', '/sprites.png', { frameWidth: FRAME_W, frameHeight: FRAME_H });
    this.load.spritesheet('shelves', '/shelves.png', { frameWidth: 32, frameHeight: 32 });
  }

  create() {
    const g = this.make.graphics({ x: 0, y: 0 }, false);
    g.fillStyle(0x07080c).fillRect(0, 0, TILE, TILE).lineStyle(1, 0x0f1220).strokeRect(0, 0, TILE, TILE);       // 0 floor
    g.fillStyle(0x1a1f2e).fillRect(TILE, 0, TILE, TILE).lineStyle(1, 0x2a3040).strokeRect(TILE, 0, TILE, TILE); // 1 wall
    g.generateTexture('tiles', TILE * 2, TILE);
    g.destroy();

    this.avatarRef = new Avatar(this, 3 * TILE, 2 * TILE);
    this.cameras.main.setZoom(ZOOM_DEFAULT).startFollow(this.avatarRef.sprite, true, 0.12, 0.12).setRoundPixels(true);
    this.input.on('wheel', (_p: unknown, _o: unknown, _dx: number, dy: number) => {
      const z = Phaser.Math.Clamp(this.cameras.main.zoom - dy * 0.001, ZOOM_MIN, ZOOM_MAX);
      this.cameras.main.setZoom(z);
    });
    this.ready = true;
    this.agentLayer = new AgentLayer(this, this.store, this.overlay);
    this.physics.add.collider(this.avatarRef.sprite, this.agentLayer.group);
    this.libraryLayer = new LibraryLayer(this, this.store, this.overlay);
    this.physics.add.collider(this.avatarRef.sprite, this.libraryLayer.group);
    // Desks are presentation only: no physics group, no collider, and never fed into
    // chooseInteractionTarget below, so a desk never blocks movement, is never highlighted, and
    // pressing E near one does nothing.
    this.deskLayer = new DeskLayer(this, this.store, this.overlay);
    this.minimap = new Minimap(this, this.store);
    this.store.on((e) => { if (e.type === 'snapshot' || e.type === 'map') this.buildMap(this.store.state.map); });
    this.buildMap(this.store.state.map);

    // enableCapture false on both, then clearCaptures() once every key in the scene (these two and
    // the Avatar's cursors/WASD) has been registered: with any capture left in place Phaser calls
    // preventDefault on that key, which is what stopped arrow presses from moving the caret inside
    // a focused input. Verified in the browser afterwards: game.input.keyboard.manager.captures is
    // empty.
    this.keyE = this.input.keyboard!.addKey('E', false);
    this.keyEsc = this.input.keyboard!.addKey('ESC', false);
    this.input.keyboard!.clearCaptures();
    this.input.on('pointerdown', (p: Phaser.Input.Pointer) => {
      if (!this.highlighted) return;
      const s = this.highlighted.sprite;
      if (s.getBounds().contains(p.worldX, p.worldY)) this.openHighlighted();
    });
  }

  buildMap(map: MapDimensions): void {
    if (!this.ready) return;
    const data: number[][] = [];
    const doorTop = Math.floor(map.height / 2) - 1;
    for (let y = 0; y < map.height; y++) {
      const row: number[] = [];
      for (let x = 0; x < map.width; x++) {
        const border = x === 0 || y === 0 || x === map.width - 1 || y === map.height - 1;
        const divider = x === map.dividerX && !(y >= doorTop && y < doorTop + 3);
        row.push(border || divider ? 1 : 0);
      }
      data.push(row);
    }
    this.collider?.destroy();
    this.layer?.destroy();
    this.tilemap?.destroy();
    this.tilemap = this.make.tilemap({ data, tileWidth: TILE, tileHeight: TILE });
    const tileset = this.tilemap.addTilesetImage('tiles', 'tiles', TILE, TILE, 0, 0)!;
    this.layer = this.tilemap.createLayer(0, tileset, 0, 0)!.setDepth(0);
    this.layer.setCollision(1);
    this.collider = this.physics.add.collider(this.avatarRef.sprite, this.layer);
    const w = map.width * TILE, h = map.height * TILE;
    this.physics.world.setBounds(0, 0, w, h);
    this.cameras.main.setBounds(0, 0, w, h);
    this.events.emit('map:built', map);
    this.minimap?.resize(map);
  }

  update() {
    if (!this.ready) return;
    this.avatarRef.update();
    this.minimap.update(this.avatarRef.position);

    const { x, y } = this.avatarRef.position;
    // agentLayer.nearest() is called eagerly, but libraryLayer.nearest() (a scan of every shelf -
    // 246 in the real vault) is wrapped in a thunk so chooseInteractionTarget only evaluates it
    // when no agent is already in range, the same short circuit a plain `??` would give.
    const near = chooseInteractionTarget(this.agentLayer.nearest(x, y, INTERACT_RADIUS), () => this.libraryLayer.nearest(x, y, INTERACT_RADIUS));
    if (near !== this.highlighted) {
      const left = this.targetFor(this.highlighted);
      this.highlighted?.setHighlight(false);
      this.highlighted = near;
      near?.setHighlight(true);
      if (near instanceof AgentSprite) this.overlay.setHint(`E  open ${near.agent.name}`, near.sprite.x, near.sprite.y + TILE);
      else if (near) this.overlay.setHint(`E  read ${near.note.title}`, near.sprite.x, near.sprite.y + TILE);
      else this.overlay.setHint(null);
      // Only close the panel when the sprite that just left proximity is the thing it is showing:
      // a panel opened via a link click (or the "parent: X" link) is not tied to what is nearby,
      // so walking near-and-away-from something unrelated must leave it open.
      const t = this.panel?.target;
      if (t && left && t.kind === left.kind && t.id === left.id) this.panel.close();
    }
    // JustDown is read unconditionally so the flag is always consumed on the frame the key went
    // down: skipping the read while a field has focus would leave a stale "just pressed" behind,
    // to fire the moment focus left. The result is only acted on when the user is not typing, so
    // `e` in a prompt no longer opens a panel and Escape no longer closes one. Escape still closes
    // the launch modal (LaunchPanel's own document keydown handler) and the panel has its own close
    // button, so neither dismissal depends on this path.
    const eJustDown = Phaser.Input.Keyboard.JustDown(this.keyE);
    const escJustDown = Phaser.Input.Keyboard.JustDown(this.keyEsc);
    if (!isTextEntryFocused()) {
      if (eJustDown) this.openHighlighted();
      if (escJustDown) this.panel?.close();
    }

    // A shelf's note name (and its links) stay visible outside the focus radius when it is the
    // shelf currently highlighted for interaction, or the open panel's own target -- otherwise
    // reading a note's panel while standing still would blank its own shelf label the moment the
    // radius recomputes.
    const pinnedNoteIds: string[] = [];
    if (this.highlighted instanceof ShelfSprite) pinnedNoteIds.push(this.highlighted.id);
    const panelTarget = this.panel?.target;
    if (panelTarget?.kind === 'note') pinnedNoteIds.push(panelTarget.id);
    this.libraryLayer.updateFocus(x, y, pinnedNoteIds);

    this.overlay.layout(this.cameras.main);
  }

  private targetFor(s: AgentSprite | ShelfSprite | null): Target {
    if (!s) return null;
    return s instanceof AgentSprite ? { kind: 'agent', id: s.id } : { kind: 'note', id: s.id };
  }

  private openHighlighted() {
    const t = this.targetFor(this.highlighted);
    if (!t || !this.panel) return;
    this.panel.open(t);
  }

  walkToNote(noteId: string) {
    const shelf = this.libraryLayer.shelves.get(noteId);
    if (!shelf) return;
    // Do not disable the avatar's physics body for the glide: a tween that never completes (the
    // scene is torn down, the target moves, or a second walkToNote interrupts this one) would
    // otherwise leave the body permanently disabled and the avatar stuck. Just tween the sprite,
    // and stop any glide already in flight so two do not fight over the same sprite.
    this.glideTween?.stop();
    this.glideTween = this.tweens.add({
      targets: this.avatarRef.sprite, x: shelf.sprite.x, y: shelf.sprite.y + TILE, duration: 400,
      onComplete: () => { this.panel?.open({ kind: 'note', id: noteId }); },
    });
  }
}
