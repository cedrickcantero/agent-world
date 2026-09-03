import Phaser from 'phaser';
import './ui/styles.css';
import { WorldScene } from './game/WorldScene.js';
import { Store } from './state/store.js';
import { connect } from './net/wsClient.js';
import { Overlay } from './ui/overlay.js';
import { TopBar } from './ui/topbar.js';
import { Panel } from './ui/panel.js';
import { LaunchPanel } from './ui/launchPanel.js';
import { PermissionStore } from './ui/permissions.js';
import { followLaunch } from './state/followLaunch.js';

export function boot() {
  const overlayRoot = document.createElement('div');
  overlayRoot.id = 'overlay';
  document.body.appendChild(overlayRoot);

  const store = new Store();
  const overlay = new Overlay(overlayRoot);
  const net = connect(store);
  const scene = new WorldScene(store, overlay);

  const ui = document.createElement('div'); ui.id = 'ui'; document.body.appendChild(ui);
  const launchPanel = new LaunchPanel(ui, net);
  // One PermissionStore, read by the panel that renders the prompts and by the top bar that counts
  // them. The Panel is constructed first on purpose: store listeners run in registration order, so
  // the Panel's handler (which adds and resolves prompts) has to run before the top bar renders the
  // count for the same event, or the counter is always one event behind.
  const permissions = new PermissionStore();
  const panel = new Panel(ui, store, net, (noteId) => scene.walkToNote(noteId), permissions);
  scene.panel = panel;
  new TopBar(ui, store, (p) => scene.agentLayer?.setProjectFilter(p), () => launchPanel.open(), {
    approvals: permissions,
    onOpenApproval: (agentId) => panel.open({ kind: 'agent', id: agentId }),
  });
  // Opens the panel of an agent launched from here, once the watcher has put it in the world.
  followLaunch(store, (agentId) => panel.open({ kind: 'agent', id: agentId }));

  const paused = document.createElement('div'); paused.id = 'paused'; paused.textContent = 'reconnecting to server'; paused.hidden = true; ui.appendChild(paused);
  store.on((e) => { if (e.type === 'connection') paused.hidden = e.connected; });

  // Phaser's RESIZE mode sizes the canvas from the parent's measured bounds and ignores the
  // configured size, and a 0 x 0 drawing buffer kills the WebGL renderer during Game.boot().
  // A page that has not been laid out yet (a hidden or background context) measures zero, so
  // floor the parent with explicit pixel dimensions, which a fixed-position element reports
  // even before layout. The floor is released as soon as a real viewport shows up.
  const app = document.getElementById('app');
  const width = Math.max(1, app?.clientWidth || window.innerWidth || 1280);
  const height = Math.max(1, app?.clientHeight || window.innerHeight || 720);
  const floored = !!app && (app.clientWidth < 1 || app.clientHeight < 1);
  if (app && floored) {
    app.style.width = `${width}px`;
    app.style.height = `${height}px`;
  }

  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: 'app',
    backgroundColor: '#07080c',
    pixelArt: true,
    scale: { mode: Phaser.Scale.RESIZE, width, height },
    physics: { default: 'arcade', arcade: { debug: false } },
    input: { keyboard: { capture: [] } },
    scene: [scene],
  });

  if (app && floored) {
    const release = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w < 1 || h < 1) return;
      window.removeEventListener('resize', release);
      document.removeEventListener('visibilitychange', release);
      app.style.removeProperty('width');
      app.style.removeProperty('height');
      game.scale.resize(w, h);
    };
    window.addEventListener('resize', release);
    document.addEventListener('visibilitychange', release);
    requestAnimationFrame(release);
  }

  return { game, store, net, scene, overlay };
}

const app = boot();
(window as any).__app = app;
