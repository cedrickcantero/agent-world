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
import { AttentionPanel } from './ui/attention.js';
import { startPresence } from './ui/presence.js';
import { Chime } from './ui/sound.js';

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

  // Shared by the attention queue's row click and a browser notification's onclick: both mean
  // "take me to this agent", and the camera is how the world does that without disturbing the
  // avatar's own position.
  const goToAgent = (agentId: string) => scene.goToAgent(agentId);
  const attention = new AttentionPanel(ui, store.events, goToAgent);

  // One Chime for the whole page: a second one would duplicate the AudioContext for no reason,
  // since every event kind shares the same cue.
  const chime = new Chime();
  const onToggleMute = () => {
    chime.setMuted(!chime.muted);
    // Notification permission can only be requested from a real user gesture, and this click on
    // the mute toggle is the only gesture this page offers for it. Asking on load would be
    // silently ignored by the browser and would train the user to associate the prompt with
    // nothing they did.
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
  };

  new TopBar(ui, store, (p) => scene.agentLayer?.setProjectFilter(p), () => launchPanel.open(), {
    approvals: permissions,
    onOpenApproval: (agentId) => panel.open({ kind: 'agent', id: agentId }),
    onToggleAttention: () => attention.toggle(),
    isMuted: () => chime.muted,
    onToggleMute,
  });
  // Opens the panel of an agent launched from here, once the watcher has put it in the world.
  followLaunch(store, (agentId) => panel.open({ kind: 'agent', id: agentId }));

  // Tells the server whether this page is focused and able to raise a browser notification, so
  // the server can pick the right channel for an interrupt instead of guessing.
  startPresence(net.send);

  // The chime and the browser notification both react to a new event landing in the queue, not
  // to EventStore.on (which also fires on markRead/markAllRead and would replay the cue for
  // actions that never happened). store.events.all()[0] is the event Store.apply just unshifted,
  // read straight back rather than threaded through StoreEvent, which carries no payload for
  // 'event' on purpose (see store.ts).
  store.on((e) => {
    if (e.type !== 'event') return;
    chime.play();
    const latest = store.events.all()[0];
    // interrupt is set only on the one copy of the event sent to the client the server picked to
    // raise a notification on; absent on every other client, and absent when the server used
    // osascript instead. Still gated on the live permission here: a client can go from granted to
    // denied after the server made its choice, and firing anyway would throw.
    if (latest?.interrupt && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      const notification = new Notification('Agent World', { body: latest.interrupt });
      notification.onclick = () => { window.focus(); goToAgent(latest.agentId); };
    }
  });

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
