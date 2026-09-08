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
import { RosterPanel } from './ui/roster.js';
import { HistoryPanel } from './ui/history.js';
import { exclusiveOpen } from './ui/exclusivePanels.js';
import { rankAgents } from './ui/rank.js';
import { nextNeedy } from './ui/nextNeedy.js';
import { startPresence, reportPresenceOnConnect } from './ui/presence.js';
import { Chime } from './ui/sound.js';

export function boot() {
  const overlayRoot = document.createElement('div');
  overlayRoot.id = 'overlay';
  document.body.appendChild(overlayRoot);

  // connect() needs the Store to route incoming messages to, and the Store needs a Sender to
  // report what it has read to, so neither can be built strictly before the other. `net` is
  // assigned right after and every real call into this wrapper happens later, in response to a
  // user action or a replayed event:read, by which point it is set.
  let net: ReturnType<typeof connect> | undefined;
  const store = new Store({ send: (msg) => net?.send(msg) });
  const overlay = new Overlay(overlayRoot);
  net = connect(store);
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

  // Shared by the roster's row click and a browser notification's onclick: both mean "take me to
  // this agent". travelTo opens the panel itself once the avatar arrives, so this no longer does.
  const goToAgent = (agentId: string) => { scene.travelTo(agentId); };
  // Given the whole Store, not just its events: the roster's rows come from store.state.agents and
  // their pinning from store.events, and it has to re-render on a change to either.
  const roster = new RosterPanel(ui, store, goToAgent);
  // Given the whole Store for the same reason the roster is: its sessions tab reads store.sessions
  // (refilled by the request it makes on every open) and its events tab reads store.events, and it
  // has to re-render on a change to either. net.send attaches the control token to session:open
  // itself, since that type is in CONTROL_MESSAGE_TYPES, so there is nothing to sign here.
  const history = new HistoryPanel(ui, store, (sessionId, cwd) => net?.send({ type: 'session:open', sessionId, cwd }));

  // Both panels render fixed over the same corner (see .roster-panel and .history-panel in
  // styles.css), and the history panel is the larger of the two, so opening it over an open
  // roster used to hide the roster completely while it stayed live and subscribed. Wrapped once
  // here rather than at each of the roster's three call sites below, so a call site that opens
  // either panel gets the "close the other" step for free instead of having to remember it.
  const openRoster = exclusiveOpen(roster, [history], (opts?: { needyOnly?: boolean }) => roster.toggle(opts));
  const openHistory = exclusiveOpen(history, [roster], () => history.toggle());

  scene.onOpenRoster = () => {
    openRoster();
    // Focused so you can type immediately, which is the whole point of a key over a click.
    roster.filter?.focus();
  };
  let lastNeedy: string | null = null;
  scene.onNextNeedy = () => {
    // rankAgents already drops read events, so the only thing left to filter out here is a row
    // whose agent has left the world: there is nowhere to walk to.
    const needy = rankAgents(store.state.agents, store.events.all(), '', (id) => store.events.isRead(id)).needy
      .filter((row) => row.agent)
      .map((row) => row.event.agentId);
    const next = nextNeedy([...new Set(needy)], lastNeedy);
    if (!next) return;
    lastNeedy = next;
    // Arriving opens that agent's panel, which is the same "you have now dealt with this" moment a
    // roster row click already treats as reading the event. Without this the pill, the marker and
    // the minimap dot stayed lit after N had walked you through the entire backlog, and with a
    // single needy agent a second press of N just went back to the same one: nextNeedy steps
    // through what is still unread, so nothing ever left the list. All of that agent's events, not
    // just one: the panel shows its whole transcript, so they are all dealt with together.
    scene.travelTo(next, () => store.events.markReadWhere((e) => e.agentId === next));
  };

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
    onToggleAttention: () => openRoster({ needyOnly: true }),
    onToggleHistory: () => openHistory(),
    isMuted: () => chime.muted,
    onToggleMute,
  });
  // Opens the panel of an agent launched from here, once the watcher has put it in the world.
  followLaunch(store, (agentId) => panel.open({ kind: 'agent', id: agentId }));

  // Tells the server whether this page is focused and able to raise a browser notification, so
  // the server can pick the right channel for an interrupt instead of guessing.
  const presence = startPresence(net.send);
  // The report above goes out while the socket is still CONNECTING and wsClient drops it, so the
  // server would otherwise keep its conservative default of "nobody is here" for the life of the
  // page and notify your desktop while you sat looking at the map. Re-report on every open, which
  // also covers a reconnect to a restarted server that has never heard of this page. Registering
  // after connect() is safe: a websocket cannot open synchronously inside connect().
  reportPresenceOnConnect((fn) => store.on(fn), presence);

  // The chime and the browser notification both react to a new event landing in the queue, not
  // to EventStore.on (which also fires on markRead/markReadWhere and would replay the cue for
  // actions that never happened). The event comes with the store event: reading it back off the
  // store would give whatever is newest, which is not the same thing once the server replays.
  store.on((e) => {
    if (e.type !== 'event') return;
    // The cue is the server's call, not the client's. It is off for an agent this server neither
    // launched nor was asked to watch, and off when the policy rate limited the agent, which is
    // what stops an external session in your own terminal chiming at the end of every turn.
    if (e.event.sound) chime.play();
    // interrupt is set only on the one copy of the event sent to the client the server picked to
    // raise a notification on; absent on every other client, and absent when the server used
    // osascript instead. Still gated on the live permission here: a client can go from granted to
    // denied after the server made its choice, and firing anyway would throw.
    if (e.event.interrupt && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      const notification = new Notification('Agent World', { body: e.event.interrupt });
      notification.onclick = () => { window.focus(); goToAgent(e.event.agentId); };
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
