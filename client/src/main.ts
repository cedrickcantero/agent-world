import Phaser from 'phaser';
import './ui/styles.css';
import { WorldScene } from './game/WorldScene.js';
import { Store } from './state/store.js';
import { connect } from './net/wsClient.js';
import { Overlay } from './ui/overlay.js';
import { TopBar } from './ui/topbar.js';
import { Panel } from './ui/panel.js';
import { LaunchPanel } from './ui/launchPanel.js';
import { PermissionStore } from './ui/core/permissions.js';
import { followLaunch } from './state/followLaunch.js';
import { RosterPanel } from './ui/roster.js';
import { HistoryPanel } from './ui/history.js';
import { ReplayBar } from './ui/replayBar.js';
import { dayWindow } from './ui/core/historyData.js';
import { alwaysExclusive, exclusiveOpen, type ClosablePanel } from './ui/exclusivePanels.js';
import { showToast } from './ui/toast.js';
import { rankAgents } from './ui/core/rank.js';
import { nextNeedy } from './ui/core/nextNeedy.js';
import { startPresence, reportPresenceOnConnect } from './ui/presence.js';
import { Chime } from './ui/sound.js';
import { MotionPref } from './ui/motion.js';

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

  // Given the whole Store, not just its events: the roster's rows come from store.state.agents and
  // their pinning from store.events, and it has to re-render on a change to either. Wrapped in an
  // arrow because goToAgent is declared below, once the panels it has to close exist.
  const roster = new RosterPanel(ui, store, (agentId) => goToAgent(agentId));
  // Given the whole Store for the same reason the roster is: its sessions tab reads store.sessions
  // (refilled by the request it makes on every open) and its events tab reads store.events, and it
  // has to re-render on a change to either. net.send attaches the control token to session:open
  // itself, since that type is in CONTROL_MESSAGE_TYPES, so there is nothing to sign here.
  // The replay day callback is wrapped in an arrow for the same reason the roster's row click is:
  // openReplay is declared below, once the panels it has to close exist.
  const history = new HistoryPanel(ui, store, (sessionId, cwd) => net?.send({ type: 'session:open', sessionId, cwd }), (start) => openReplay(start));

  // All three panels render over the same corner (see .roster-panel, .history-panel and #panel in
  // styles.css), so at most one of them may be up at a time. The roster and the history panel are
  // the same size and shape and hid each other outright; the agent panel is the one underneath,
  // and the history panel covered 310 of its 320px from y=40 down, including the permissions block
  // and its Allow and Deny buttons, so an agent could be asking to run a command behind a list of
  // last month's sessions.
  //
  // Wrapped once here rather than at each of the roster's three call sites below, so a call site
  // that opens any of them gets the "close the others" step for free instead of having to remember
  // it. The agent panel is the exception: its own call sites are mostly inside WorldScene (`E`, and
  // arrival at the end of travelTo, which is where both `N` and a notification click end up), which
  // this file cannot wrap, so it closes the overlays from inside open() instead. See Panel.overlays.
  const agentPanel: ClosablePanel = { get open() { return panel.isOpen; }, close: () => panel.close() };
  const openRoster = exclusiveOpen(roster, [history, agentPanel], (opts?: { needyOnly?: boolean }) => roster.toggle(opts));
  const openHistory = exclusiveOpen(history, [roster, agentPanel], () => history.toggle());
  panel.overlays = [roster, history];

  // The bar is the OPENER in that group and never a member of it: it docks along the bottom of the
  // window rather than in the corner the other three share (see .replay-bar in styles.css), so
  // opening the roster over an open replay covers nothing, and the bar has to survive that anyway
  // since it is the only way out of replay. Entering one does close all three, which is what
  // exclusiveOpen is for: replay takes the world over, and the panel you clicked the day in was
  // sitting in front of the world you just asked to watch.
  const replayBar = new ReplayBar(ui, store);
  // Escape dismisses the thing in front. All three of these sit over the world with their own
  // Escape handlers on the document, so without this one press would close the panel and throw the
  // replay away with it, which costs a fresh request and a re-read of the day's transcripts to get
  // back. With nothing in front, Escape leaves replay.
  replayBar.escapeBlocked = () => roster.open || history.open || agentPanel.open;
  const openReplay = alwaysExclusive([roster, history, agentPanel], (start: number) => {
    // A day bar knows a day; the request needs an interval. dayWindow turns the one into the other
    // with setDate rather than by adding 24 hours, so the day a clock changes is still asked for
    // whole. See historyData.ts.
    const { from, to } = dayWindow(start);
    replayBar.openDay(from, to);
  });

  // The replay cursor while replay is open, null otherwise: WorldScene hands whichever this
  // answers to AgentLayer as `now`, because a ghost's Activity.since is stamped in replay time.
  // Wired here rather than imported into the scene, the same way motionEnabled is just below.
  scene.replayNow = () => store.replay?.cursor ?? null;

  /**
   * Take me to this agent. Shared by the roster's row click, a browser notification's onclick and
   * the `N` key. travelTo walks the avatar there and opens that agent's panel on arrival, so this
   * does not open anything itself.
   *
   * Both overlays are closed before the trip starts rather than on arrival, and that ordering is
   * load bearing twice over. WalkDriver cancels a walk in progress on any frame where the world is
   * suppressed (clickToMove.ts's update, via textEntry.ts, where an open overlay panel is now one
   * of the suppression conditions), so a notification clicked with the history panel up used to
   * start a walk that was killed on the very next frame and arrived nowhere. And the panel that
   * opens on arrival is in the same exclusive group as these two anyway, so they were going to
   * close a moment later regardless: doing it up front is the same thing the roster already does
   * for its own row click, where getting out of the way is part of acting on the row.
   */
  const goToAgent = (agentId: string, onArrive?: () => void) => {
    // Refused outright while replay is open, and this is the only gate on it. WorldScene.travelTo
    // resolves its id through store.agent(), which reads the LIVE agents and is therefore inert for
    // an id that only exists as a ghost -- but a session that ran yesterday and is STILL RUNNING
    // right now resolves perfectly well, so a roster row, the N key or a desktop notification would
    // walk the avatar across the office to today's seat in the middle of watching yesterday, and
    // open that live agent's panel on arrival. AgentLayer.nearest() already returns null during
    // replay, which kills the highlight and E; these three entry points are the ones that carry an
    // id of their own and never go through it.
    if (store.replay) {
      // Said out loud rather than dropped on the floor. Every one of these entry points is a
      // deliberate act (a roster row, the N key, clicking a desktop notification), so silence reads
      // as the app being broken rather than as a decision, and the reason is not guessable: the
      // agent you asked for may well be on screen right now as a ghost.
      showToast('not while replay is open: leave replay to travel to an agent');
      return;
    }
    roster.close();
    history.close();
    scene.travelTo(agentId, onArrive);
  };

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
    goToAgent(next, () => store.events.markReadWhere((e) => e.agentId === next));
  };

  // One MotionPref for the whole page, read by the scene every frame and by the top bar for its
  // label. Ten agents walking around a small window is a lot of motion, and this is the switch
  // that freezes them all at their seats.
  const motion = new MotionPref();
  scene.motionEnabled = () => motion.enabled;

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
    isMotionEnabled: () => motion.enabled,
    onToggleMotion: () => motion.setEnabled(!motion.enabled),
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

  // goToAgent rides along so a Playwright spec can drive the desktop notification path, which is
  // otherwise only reachable by clicking a real browser notification. It is the same function the
  // notification's onclick calls, so a test that calls it tests the wiring rather than a copy of it.
  return { game, store, net, scene, overlay, goToAgent };
}

const app = boot();
(window as any).__app = app;
