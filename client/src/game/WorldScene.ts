import Phaser from 'phaser';
import { TILE, type MapDimensions } from '@agent-world/shared';
import { FRAME_H, FRAME_W, INTERACT_RADIUS, ZOOM_DEFAULT, ZOOM_MAX, ZOOM_MIN } from './config.js';
import { Avatar } from './Avatar.js';
import type { Store } from '../state/store.js';
import type { Overlay } from '../ui/overlay.js';
import { AgentLayer } from './AgentLayer.js';
import { LibraryLayer } from './LibraryLayer.js';
import { DeskLayer } from './DeskLayer.js';
import { CubicleLayer } from './CubicleLayer.js';
import { blockedTiles } from './core/blocked.js';
import { WalkDriver, pathfindingBlockedTiles, tileForWorldPoint } from './clickToMove.js';
import { findPath } from './core/pathfinding.js';
import { travelPlan } from './core/travel.js';
import { EDGE_DWELL_MS, EDGE_SPEED, dragPanDelta, edgePanDirection } from './core/cameraPan.js';
import { AgentSprite } from './AgentSprite.js';
import { ShelfSprite } from './ShelfSprite.js';
import { chooseInteractionTarget } from './core/interaction.js';
import type { Panel, Target } from '../ui/panel.js';
import { Minimap } from './Minimap.js';
import { isTextEntryFocused } from '../ui/textEntry.js';

export class WorldScene extends Phaser.Scene {
  static KEY = 'world';
  agentLayer!: AgentLayer;
  libraryLayer!: LibraryLayer;
  deskLayer!: DeskLayer;
  cubicleLayer!: CubicleLayer;
  panel!: Panel; // assigned by main.ts after construction
  private avatarRef!: Avatar;
  private layer?: Phaser.Tilemaps.TilemapLayer;
  private tilemap?: Phaser.Tilemaps.Tilemap;
  private collider?: Phaser.Physics.Arcade.Collider;
  private ready = false;
  private highlighted: AgentSprite | ShelfSprite | null = null;
  private keyE!: Phaser.Input.Keyboard.Key;
  private keyEsc!: Phaser.Input.Keyboard.Key;
  private keySpace!: Phaser.Input.Keyboard.Key;
  private keySlash!: Phaser.Input.Keyboard.Key;
  private keyN!: Phaser.Input.Keyboard.Key;
  /** Set by main.ts, which owns the roster and the event store the scene knows nothing about. */
  onOpenRoster?: () => void;
  onNextNeedy?: () => void;
  // Injected rather than imported, so the game layer keeps knowing nothing about browser storage
  // or the top bar. Defaults to motion on for a scene nobody wires, which is every unit test.
  motionEnabled: () => boolean = () => true;
  // Same precedent as motionEnabled just above: injected from main.ts (Task 4's wiring) rather than
  // importing Store into the scene. Returns the replay cursor while replay is open, null otherwise,
  // so update() below knows which clock to hand AgentLayer. Defaults to "no replay" for every scene
  // nobody wires, which keeps live behaviour exactly as it was before this existed.
  replayNow: () => number | null = () => null;
  // True while the camera has been sent somewhere by a minimap click and is no longer following
  // the avatar. Tracked rather than read back off the camera because Phaser exposes no "is
  // following" flag, and calling startFollow again on an already-following camera restarts its lerp
  // and makes a stationary camera visibly twitch every frame.
  private freeLook = false;
  // Where the pointer was on the previous frame of a middle-button drag, or undefined when no drag
  // is in progress.
  private dragFrom?: { x: number; y: number };
  // When the pointer entered the edge zone, or 0 while it is outside. Edge pan only engages once it
  // has stayed there for EDGE_DWELL_MS, which is what keeps a pointer merely passing through on its
  // way to the tab strip or the dock from dragging the camera with it.
  private edgeSince = 0;
  private glideTween?: Phaser.Tweens.Tween;
  private walker!: WalkDriver;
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
    this.walker = new WalkDriver(this.avatarRef);
    // The keyboard always wins: holding any movement key drops an in-flight click-to-move walk on
    // the spot. Assigned here rather than passed to either constructor because each of the two
    // needs the other to already exist -- see Avatar.onMovementKey's own comment. Driving the
    // character also ends free look: wanting to move is wanting to see what you are moving, and it
    // means a user who looked away and cannot find their character gets back by doing the most
    // obvious possible thing rather than having to know a key.
    this.avatarRef.onMovementKey = () => { this.walker.cancel(); this.followAvatar(); };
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
    // Purely visual, like DeskLayer above: no physics group and no collider of its own. Collision
    // for a cubicle wall comes from the tilemap built in buildMap() below, which marks the same
    // tiles blocked via blockedTiles() -- see CubicleLayer.ts's own doc for why.
    this.cubicleLayer = new CubicleLayer(this, this.store, this.overlay);
    // The minimap draws each agent where its SPRITE is, not where the layout seated it: see the
    // Minimap constructor. Read through the layer's sprite map on demand rather than mirrored into
    // the store, because a walking sprite's position is a rendering detail the store deliberately
    // never learns (see the spec: Agent.position stays the seat).
    this.minimap = new Minimap(this, this.store, (id) => {
      const s = this.agentLayer.sprites.get(id);
      return s ? { x: s.sprite.x, y: s.sprite.y } : undefined;
    });
    this.store.on((e) => { if (e.type === 'snapshot' || e.type === 'map') this.buildMap(this.store.state.map); });
    this.buildMap(this.store.state.map);

    // enableCapture false on both, then clearCaptures() once every key in the scene (these two and
    // the Avatar's cursors/WASD) has been registered: with any capture left in place Phaser calls
    // preventDefault on that key, which is what stopped arrow presses from moving the caret inside
    // a focused input. Verified in the browser afterwards: game.input.keyboard.manager.captures is
    // empty.
    this.keyE = this.input.keyboard!.addKey('E', false);
    this.keyEsc = this.input.keyboard!.addKey('ESC', false);
    // Space recentres on the avatar without moving it, for looking around and coming straight back.
    // Registered with capture off like every other key here, so a space typed into a form still
    // reaches the field.
    this.keySpace = this.input.keyboard!.addKey('SPACE', false);
    // Slash opens the roster, N goes straight to the next agent needing you. Registered with
    // capture off like every other key here, so both still reach a focused input.
    this.keySlash = this.input.keyboard!.addKey(Phaser.Input.Keyboard.KeyCodes.FORWARD_SLASH, false);
    this.keyN = this.input.keyboard!.addKey('N', false);
    this.input.keyboard!.clearCaptures();
    this.input.on('pointerdown', (p: Phaser.Input.Pointer) => {
      // Left button only. Phaser fires pointerdown for every button, so without this a right click
      // walked the avatar (or opened a panel) at the same time as the browser's own context menu
      // came up over the canvas, which is not a thing the user asked for with either gesture. The
      // context menu itself is deliberately left alone rather than suppressed: nothing in this app
      // binds right click, so taking away the browser's own menu would only remove a capability.
      if (!p.leftButtonDown()) return;
      // The minimap is a second camera drawn OVER the world, so a click on it is not a click on the
      // floor beneath it and must never fall through to one. Checked first, before anything else
      // this handler does. p.x/p.y are game canvas coordinates, the same space the minimap camera's
      // own viewport rectangle is in.
      if (this.minimap.contains(p.x, p.y)) { this.lookAt(this.minimap.worldPointAt(p.x, p.y)); return; }
      // A click landing on the highlighted sprite opens it and stops there. It must never also
      // start a walk, or opening a panel would send the avatar off across the floor behind it.
      if (this.highlighted?.sprite.getBounds().contains(p.worldX, p.worldY)) { this.openHighlighted(); return; }
      this.walkTo(p.worldX, p.worldY);
    });

    // Middle button drags the map around. A separate handler from the left-button one above rather
    // than another branch inside it: the two share no logic at all, and a middle drag deliberately
    // never opens a panel, never walks, and never cares what is under the pointer.
    this.input.on('pointerdown', (p: Phaser.Input.Pointer) => {
      if (p.middleButtonDown()) this.dragFrom = { x: p.x, y: p.y };
    });
    this.input.on('pointermove', (p: Phaser.Input.Pointer) => {
      if (!this.dragFrom) return;
      // The button can come up outside the canvas, where no pointerup ever reaches us, so the live
      // button state is checked on every move rather than trusted from the last event.
      if (!p.middleButtonDown()) { this.dragFrom = undefined; return; }
      const d = dragPanDelta(this.dragFrom, { x: p.x, y: p.y }, this.cameras.main.zoom);
      this.dragFrom = { x: p.x, y: p.y };
      this.panBy(d.x, d.y);
    });
    this.input.on('pointerup', () => { this.dragFrom = undefined; });
  }

  /**
   * Sends the camera to a point on the map without moving the avatar: the minimap click. The camera
   * stops following and is centred there, still clamped to the world bounds set in buildMap, so a
   * click on the very edge of the minimap shows the edge of the map rather than empty space past
   * it.
   */
  private lookAt(point: { x: number; y: number }): void {
    this.freeLook = true;
    this.cameras.main.stopFollow();
    this.cameras.main.centerOn(point.x, point.y);
  }

  /**
   * Puts the camera back on the avatar. A no-op unless free look is actually on, because
   * startFollow restarts the lerp every time it is called, and calling it every frame from update()
   * would leave a standing camera permanently twitching toward its own target.
   */
  /**
   * Moves the camera by a world-pixel delta, detaching it from the avatar. Shared by both pans.
   * The camera clamps itself to the bounds set in buildMap, so a pan can never run off the map.
   */
  private panBy(dx: number, dy: number): void {
    if (!dx && !dy) return;
    if (!this.freeLook) { this.freeLook = true; this.cameras.main.stopFollow(); }
    this.cameras.main.scrollX += dx;
    this.cameras.main.scrollY += dy;
  }

  /**
   * Edge pan, run once a frame. Every guard here exists because this is a window and not a
   * fullscreen game, so the canvas edge is shared with real UI and with the browser itself:
   *
   * - `isOver` is false whenever the pointer is over a DOM element above the canvas, which covers
   *   the top bar, the detail panel (docked to the full right edge, so it would otherwise make the
   *   right edge pan while you read a note) and the launch modal, without this code having to know
   *   any of their geometry.
   * - The minimap is drawn ON the canvas as a second camera, not as DOM, so `isOver` says nothing
   *   about it and it needs its own check: it sits in the bottom-right corner, exactly where two
   *   edge zones meet, so without this reaching for it would pan the camera on the approach.
   * - `document.hasFocus()` stops a background window panning under a pointer that is only resting
   *   over it while the user works somewhere else.
   * - A focused text field means the user is typing, and the world holds still while they do, the
   *   same rule Avatar.update and WalkDriver.update already follow.
   */
  private edgePan(time: number, delta: number): void {
    const p = this.input.activePointer;
    const allowed = this.game.input.isOver && document.hasFocus() && !isTextEntryFocused() && !this.minimap.contains(p.x, p.y);
    const dir = allowed ? edgePanDirection(p.x, p.y, this.scale.width, this.scale.height) : { x: 0, y: 0 };
    if (!dir.x && !dir.y) { this.edgeSince = 0; return; }
    if (!this.edgeSince) { this.edgeSince = time; return; }
    if (time - this.edgeSince < EDGE_DWELL_MS) return;
    const step = (EDGE_SPEED / this.cameras.main.zoom) * (delta / 1000);
    this.panBy(dir.x * step, dir.y * step);
  }

  private followAvatar(): void {
    if (!this.freeLook) return;
    this.freeLook = false;
    this.cameras.main.startFollow(this.avatarRef.sprite, true, 0.12, 0.12);
  }

  buildMap(map: MapDimensions): void {
    if (!this.ready) return;
    // blockedTiles (blocked.ts) is the single source of truth for collision: border, divider and
    // every cubicle wall tile, doorways left open. CubicleLayer draws its lighter partition tint
    // from the exact same function and the same inputs, so the tilemap built here (what the
    // avatar actually collides with) and what CubicleLayer draws can never disagree.
    const blocked = blockedTiles(map, this.store.state.cubicles);
    const data: number[][] = [];
    for (let y = 0; y < map.height; y++) {
      const row: number[] = [];
      for (let x = 0; x < map.width; x++) row.push(blocked.has(`${x},${y}`) ? 1 : 0);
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

  update(time: number, delta: number) {
    if (!this.ready) return;
    this.avatarRef.update();
    this.edgePan(time, delta);
    // After the avatar, so a movement key held this frame has already cancelled the walk via
    // onMovementKey above; this call is what stops a walk when a text field takes focus instead.
    this.walker.update();
    this.minimap.update(this.avatarRef.position);
    // Date.now() rather than Phaser's own `time`, because Activity.since is a wall clock stamp
    // from the server and the two have to be comparable -- EXCEPT while replay is open, where
    // worldAt() stamps `since` in REPLAY time (see replay.ts), and the comparable clock is the
    // replay cursor, not the wall clock. Handing update() Date.now() during replay would make
    // `now - since` a span of years: every ghost's activity would read as long settled and the
    // RETURN_MS linger would never expire, so nothing would ever walk anywhere and the office would
    // sit frozen. replayNow() is null outside replay (see its own comment above), which is exactly
    // when Date.now() is still the right answer.
    this.agentLayer?.update(this.replayNow() ?? Date.now(), this.motionEnabled());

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
      // Only close the panel when the sprite that just left proximity is the thing it is showing:
      // a panel opened via a link click (or the "parent: X" link) is not tied to what is nearby,
      // so walking near-and-away-from something unrelated must leave it open.
      const t = this.panel?.target;
      if (t && left && t.kind === left.kind && t.id === left.id) this.panel.close();
    }
    // Written every frame, not only on the frame the highlight changed, which is where this used
    // to live. A highlighted agent is not a fixed point any more: it walks to a prop while it
    // works (see props.ts), and a hint pinned to where it happened to be standing when it was
    // first highlighted simply detached from it and drifted. A shelf never moves, so the same call
    // costs it nothing.
    if (near instanceof AgentSprite) this.overlay.setHint(`E  open ${near.agent.name}`, near.sprite.x, near.sprite.y + TILE);
    else if (near) this.overlay.setHint(`E  read ${near.note.title}`, near.sprite.x, near.sprite.y + TILE);
    else this.overlay.setHint(null);
    // JustDown is read unconditionally so the flag is always consumed on the frame the key went
    // down: skipping the read while a field has focus would leave a stale "just pressed" behind,
    // to fire the moment focus left. The result is only acted on when the user is not typing, so
    // `e` in a prompt no longer opens a panel and Escape no longer closes one. Escape still closes
    // the launch modal (LaunchPanel's own document keydown handler) and the panel has its own close
    // button, so neither dismissal depends on this path.
    const eJustDown = Phaser.Input.Keyboard.JustDown(this.keyE);
    const escJustDown = Phaser.Input.Keyboard.JustDown(this.keyEsc);
    const spaceJustDown = Phaser.Input.Keyboard.JustDown(this.keySpace);
    const slashJustDown = Phaser.Input.Keyboard.JustDown(this.keySlash);
    const nJustDown = Phaser.Input.Keyboard.JustDown(this.keyN);
    if (!isTextEntryFocused()) {
      if (eJustDown) this.openHighlighted();
      if (escJustDown) this.panel?.close();
      if (spaceJustDown) this.followAvatar();
      if (slashJustDown) this.onOpenRoster?.();
      if (nJustDown) this.onNextNeedy?.();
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

  /**
   * Click to move: route the avatar from where it stands to the clicked tile, around walls, cubicle
   * partitions and shelves. Does nothing at all when there is no route -- the click landed inside a
   * wall, or on a tile sealed off from the avatar -- rather than walking as far as it can, because a
   * partial walk toward somewhere unreachable looks like the game misread the click.
   */
  private walkTo(worldX: number, worldY: number): void {
    // A click on the canvas while a form has focus is the user reaching for the world again; the
    // blur has not landed yet this frame, and WalkDriver.update() would cancel the walk on the next
    // one anyway. Bail rather than start something that is about to be thrown away.
    if (isTextEntryFocused()) return;
    // Same reasoning as the movement key: choosing where to walk is choosing what to watch, so a
    // click-to-move click also brings the camera home.
    this.followAvatar();
    const { x, y } = this.avatarRef.position;
    const blocked = pathfindingBlockedTiles(this.store.state.map, this.store.state.cubicles, this.store.state.notes);
    const path = findPath(tileForWorldPoint(x, y), tileForWorldPoint(worldX, worldY), blocked);
    if (!path) return;
    // walkToNote's glide tweens the same sprite. Stop it, or the two fight over x/y for as long as
    // they overlap and the avatar visibly stutters between the two destinations.
    this.glideTween?.stop();
    this.walker.walk(path);
  }

  /**
   * Walks the avatar to an agent and opens its panel on arrival. The single way to reach an agent,
   * replacing goToAgent, which moved the camera and left you standing across the floor unable to
   * press E on the thing you had just gone to look at.
   *
   * The trip runs on travel.ts's bounded budget rather than at walking speed: this map is 90 by 123
   * tiles and crossing it honestly takes over thirty seconds, which is the reason the old version
   * moved the camera only.
   */
  travelTo(agentId: string, onArrive?: () => void): void {
    const agent = this.store.agent(agentId);
    // A stale row in the roster, or a notification clicked after the session ended, is a normal
    // race rather than a bug.
    if (!agent) return;
    // Where the agent's sprite is HEADED, falling back to its seat.
    //
    // Deliberately not sprite.sprite.x/y: an AgentSprite spawns at the map edge and tweens to its
    // desk, and re-tweens whenever it is sent somewhere, so the sprite's live x/y during a tween is
    // the doorway it is walking in through, or a patch of floor halfway to the library. Routing to
    // that put the avatar nowhere near where the agent came to rest.
    //
    // And no longer the seat alone, which is what agent.position is and all this used to read.
    // Agents now leave their chairs for a prop while they work (see props.ts): the props are about
    // 130px from the seat and INTERACT_RADIUS is 48, so travelling to the seat of a working agent
    // walked you to an empty chair with nothing in range to press E on -- the panel still opened,
    // but the promise this comment used to make, that you land inside INTERACT_RADIUS and E works
    // on arrival, was false for every agent that was actually doing something.
    const target = this.agentLayer.destinationOf(agentId) ?? agent.position;
    const arrive = () => {
      // Checked again on arrival, not only on departure: a session can end during the trip, and
      // opening a panel for an agent that is gone renders an empty box.
      if (!this.agentLayer.sprites.has(agentId)) return;
      this.panel?.open({ kind: 'agent', id: agentId });
      // Only once the panel is actually up: this is how N marks the agent's events read (main.ts),
      // and nothing has been read if the agent left before you got there.
      onArrive?.();
    };
    const blocked = pathfindingBlockedTiles(this.store.state.map, this.store.state.cubicles, this.store.state.notes);
    const goal = tileForWorldPoint(target.x, target.y);
    // The tile the agent is standing on is not ground the avatar has to walk ON: travelPlan stops
    // one tile short of its goal for exactly that reason, and drops the goal tile from the path it
    // hands the walker. But an agent reading a note stands at a shelf, and pathfindingBlockedTiles
    // unions every note position into the wall set, so findPath would refuse that goal outright
    // (it returns null for a blocked destination) and the whole trip would fall through to the
    // camera-only pan below. Clearing the single goal tile lets the route reach it; every one of
    // its neighbours stays blocked, and the trim means the avatar still never steps onto it.
    blocked.delete(`${goal.x},${goal.y}`);
    const plan = travelPlan(tileForWorldPoint(this.avatarRef.position.x, this.avatarRef.position.y), goal, blocked);
    if (!plan) {
      // No route at all: fall back to what goToAgent used to do, so the feature degrades to looking
      // rather than to nothing happening.
      this.lookAt(target);
      arrive();
      return;
    }
    // The camera comes home for the trip, so you watch yourself arrive instead of being teleported.
    this.followAvatar();
    this.glideTween?.stop();
    this.walker.walk(plan.path, { stepMs: plan.stepMs, onArrive: arrive });
  }

  walkToNote(noteId: string) {
    const shelf = this.libraryLayer.shelves.get(noteId);
    if (!shelf) return;
    // The mirror of walkTo's glideTween stop: a panel-driven glide takes the sprite over from any
    // click-to-move walk still running, instead of the two tweening it in opposite directions.
    this.walker.cancel();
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
