import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { CONTROL_MESSAGE_TYPES, type Activity, type ActivityKind, type ClientMessage, type ReplayTimeline, type ServerMessage, type SessionSummary, type WorldState } from '@agent-world/shared';

const TILE = 32;
const FIXTURE_AGENT_ID = 'sess1';
const state: WorldState = {
  agents: [{
    id: FIXTURE_AGENT_ID, kind: 'session', name: 'fixture-agent', project: 'demo', cwd: '/w/demo', startedAt: Date.now() - 60000, lastActivityAt: Date.now(),
    status: 'working', currentTool: 'Bash', tail: [{ kind: 'tool', text: 'Bash  npm test', at: Date.now() }], tasks: [{ id: '1', subject: 'Run tests', status: 'in_progress' }],
    messageable: false, owned: false, spriteIndex: 2, position: { x: 2 * TILE + TILE / 2, y: 4 * TILE + TILE / 2 },
  }],
  notes: [{ id: 'Notes/overview', vaultId: 'Notes', title: 'overview', folder: '', relPath: 'overview.md', frontmatter: { type: 'hub' }, position: { x: 25 * TILE + TILE / 2, y: 5 * TILE + TILE / 2 } }],
  vaults: [{ id: 'Notes', name: 'Notes', path: '/v/Notes', noteCount: 1 }],
  desks: [{ id: '/w/demo', name: 'demo', path: '/w/demo', position: { x: 6 * TILE + TILE / 2, y: 2 * TILE + TILE / 2 } }],
  // A single cubicle for the fixture's own project, so an activity sent through the agent:send
  // branch below has a real room to place its prop in: propPoint/destinationFor (client/src/game/
  // props.ts) fall back to the seat with no cubicle, which would make every motion assertion in
  // livingWorld.spec.ts pass against a sprite that never actually moved.
  //
  // Placed at x 17-22, y 10-18 rather than around the fixture agent's own seat (tile 2,4) or the
  // avatar's spawn point (tile 3,2): a cubicle's wall ring is real collision (WorldScene.buildMap
  // and CubicleLayer both read it via blockedTiles), and this rectangle deliberately avoids every
  // tile another spec already spawns on or clicks -- the avatar's spawn (3,2), the desk (6,2), and
  // clickToMove.spec.ts's clicked floor tiles (12,9), (16,9) and the border check at (0,5). It also
  // stays clear of the library divider at x=23. The agent's seat is left exactly where it was: the
  // walk to a prop is a straight tween with no pathfinding (AgentSprite.walkTo), so the seat does
  // not need to sit inside this room for the walk itself to work.
  //
  // 6 by 9 is deliberately SMALLER than the only room the server ever emits (CUB_W 13 by CUB_H 16,
  // server/src/world/layout.ts), and it stays that way on purpose. props.ts used to place its furniture
  // at hand-tuned tile counts measured against the server's height alone, which put this room's
  // `search` prop below its own bottom wall, where CubicleLayer duly drew it. The offsets are now
  // fractions of the room's interior, so any size works; this fixture is the second size that
  // proves it, alongside the two rooms props.test.ts describes.
  cubicles: [{ projectId: '/w/demo', x: 17, y: 10, w: 6, h: 9, doorX: 20, doorY: 18 }],
  links: [], parseFailures: 0, map: { width: 51, height: 20, dividerX: 23 },
};

// The real server hands the page a per-run control token, which the client then attaches to the
// control messages (see client/src/net/controlToken.ts). The fixture speaks the same handshake, so
// the specs exercise the real path instead of a client that quietly has no token.
//
// It also ENFORCES the token, exactly as the real server does. It used to accept anything, and
// that hole is why the whole suite stayed green while the client had stopped signing agent:watch:
// the fixture happily answered an unsigned message the real server would have refused, so watching
// was dead in the running app and no test anywhere said so. A fixture that is laxer than the
// server it stands in for is a fixture that certifies bugs.
const CONTROL_TOKEN = `fixture-${randomUUID()}`;

// Every client:presence message this run has received, oldest first. Exists only so a Playwright
// spec can pin client/src/main.ts's wiring of reportPresenceOnConnect: the unit tests exercise that
// function against a fake store, and this fixture used to discard client:presence the same way the
// real server does, which meant deleting the one line that wires it into main.ts left every suite
// green. See awareness.spec.ts's presence test.
const presenceLog: Array<{ focused: boolean; canNotify: boolean }> = [];

// Two hand written past sessions for the history panel's history:sessions answer. Computed off
// Date.now() rather than hardcoded, so perDay's 30 day window (see historyData.ts) still has them
// in range no matter how old this fixture gets. One titled, one not, and in different projects, so
// the sessions list, the filter and both charts all have something real to render.
const HISTORY_SESSIONS: SessionSummary[] = [
  {
    sessionId: 'hist-titled', cwd: '/w/demo', project: 'demo',
    startedAt: Date.now() - 3_600_000, endedAt: Date.now() - 3_000_000, durationMs: 600_000,
    bytes: 45_000, title: 'Fix the flaky launch test', model: 'claude-opus-4', gitBranch: 'main',
  },
  {
    sessionId: 'hist-untitled', cwd: '/w/other', project: 'other',
    startedAt: Date.now() - 7_200_000, endedAt: Date.now() - 7_000_000, durationMs: 200_000,
    bytes: 12_000,
  },
];

const REPLAY_GHOST_ID = 'ghost1';

/**
 * A hand written timeline for whatever window was asked for, standing in for the real server's
 * buildTimeline (a scan of every transcript that overlaps the window).
 *
 * Every instant in it is a FRACTION of the requested window rather than a fixed date, for the same
 * reason HISTORY_SESSIONS is computed off Date.now(): the client asks for the local day it was
 * clicked on, which moves every midnight, and anything hardcoded here would fall out of the window
 * and answer with an empty day the moment this fixture aged.
 *
 * One ghost, seated where the live fixture agent sits (tile 2,4) and therefore a long way from the
 * cubicle at tiles 17-22 that holds its project's furniture, so a spec can tell "walked to the
 * terminal" apart from "jittered in its chair" by distance alone. Two changes: it picks up a
 * terminal a quarter of the way through the window and puts it down three quarters of the way
 * through, so the cursor has somewhere to be where the ghost is at its seat AND somewhere it is
 * not.
 */
const replayTimeline = (from: number, to: number): ReplayTimeline => {
  const span = to - from;
  return {
    from,
    to,
    agents: [{
      id: REPLAY_GHOST_ID, kind: 'session', name: 'yesterday-agent', project: 'demo', cwd: '/w/demo',
      startedAt: from, lastActivityAt: to, status: 'working', tail: [], tasks: [],
      messageable: false, owned: false, spriteIndex: 1,
      position: { x: 2 * TILE + TILE / 2, y: 4 * TILE + TILE / 2 },
    }],
    changes: [
      // The terminal runs until it stops: lastAt is the half way mark, so the agent is at the prop
      // for the middle of the window and back in its chair well before the end. Scrubbing tests
      // depend on there being somewhere to be and somewhere not to be.
      {
        agentId: REPLAY_GHOST_ID,
        at: from + Math.round(span * 0.25),
        kind: 'terminal',
        lastAt: from + Math.round(span * 0.5),
      },
      {
        agentId: REPLAY_GHOST_ID,
        at: from + Math.round(span * 0.75),
        kind: null,
        lastAt: from + Math.round(span * 0.75),
      },
    ],
    unreadable: 0,
  };
};

const http = createServer((req, res) => {
  if (req.method === 'POST' && (req.url ?? '').startsWith('/control-token')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ token: CONTROL_TOKEN }));
    return;
  }
  if (req.method === 'GET' && (req.url ?? '') === '/presence-log') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(presenceLog));
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({ server: http, path: '/ws' });
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'snapshot', state } satisfies ServerMessage));
  ws.on('message', (d) => {
    const m = JSON.parse(String(d)) as ClientMessage;
    if (CONTROL_MESSAGE_TYPES.has(m.type) && (m as { token?: string }).token !== CONTROL_TOKEN) {
      ws.send(JSON.stringify({ type: 'error', message: `${m.type} requires this server run's control token` } satisfies ServerMessage));
      return;
    }
    // Mirrors server/src/ws.ts's history:sessions handler: a read, so it needs no control token and
    // answers straight off the hand written fixture list above rather than a real transcript scan.
    if (m.type === 'history:sessions') {
      ws.send(JSON.stringify({ type: 'history:sessions', sessions: HISTORY_SESSIONS, unreadable: 0 } satisfies ServerMessage));
      return;
    }
    // Mirrors server/src/ws.ts's replay:timeline handler: also a read, so also unsigned, and it
    // answers for the window it was ASKED for rather than a window of its own. That matters: the
    // client refuses a timeline whose from/to do not match the request it has outstanding (see
    // Store.apply), so a fixture that answered with its own window would be silently dropped and
    // the bar would sit on "reading this day" forever.
    if (m.type === 'replay:timeline') {
      ws.send(JSON.stringify({ type: 'replay:timeline', timeline: replayTimeline(m.from, m.to) } satisfies ServerMessage));
      return;
    }
    if (m.type === 'note:get') {
      ws.send(JSON.stringify({ type: 'note:body', id: m.id, html: '<h1>Overview</h1><p>fixture body</p>' } satisfies ServerMessage));
      return;
    }
    // Mirrors server/src/ws.ts's agent:launch handler: answer with agent:launched carrying a
    // freshly minted session id. It then pushes an agent:permission for the already-known fixture
    // agent, not the new one, so a Playwright spec can drive the permission UI (which needs an
    // Agent already present in the client's store) by sending a plain agent:launch as the trigger,
    // instead of the fixture needing a bespoke, non-protocol message type.
    if (m.type === 'agent:launch') {
      const agentId = `fixture-launch-${randomUUID()}`;
      ws.send(JSON.stringify({ type: 'agent:launched', agentId } satisfies ServerMessage));
      ws.send(JSON.stringify({
        type: 'agent:permission',
        agentId: FIXTURE_AGENT_ID,
        requestId: randomUUID(),
        tool: 'Bash',
        input: { command: 'npm test' },
      } satisfies ServerMessage));
      return;
    }
    // Mirrors controller.respondToPermission's onPermissionResolved broadcast, so the client's
    // decided-prompt UI clears the same way it would against the real server.
    if (m.type === 'agent:permission') {
      ws.send(JSON.stringify({ type: 'agent:permission:resolved', agentId: m.agentId, requestId: m.requestId } satisfies ServerMessage));
    }
    // agent:send's real job is forwarding `text` to a live agent's stdin, which this fixture has
    // none of; reused instead as livingWorld.spec.ts's own trigger for putting an activity on the
    // fixture agent, or taking it off, the same way agent:watch above is reused as this file's
    // trigger for a canned event rather than actually registering a watch. `text` is not chat text
    // here: it is a small JSON payload (kind, and for a library activity noteId), because
    // agent:send's own shape has exactly one string field to carry anything in, and an empty
    // string means "no activity", the withdrawn half of what livingWorld.spec.ts needs.
    //
    // Sends a COPY of the agent, with `state.agents` itself left untouched, and answers only on
    // this connection (ws.send, not a broadcast). Both matter for the same reason: this fixture
    // server is one process shared by the whole Playwright run, `wss.on('connection')` sends every
    // NEW connection a snapshot built straight off `state`, and workers run test FILES concurrently
    // by default. Mutating the shared agent, even briefly, is a live window a slower test in another
    // worker can connect straight into and inherit -- not "another spec sees this agent move", which
    // a broadcast would also cause, but the sneakier failure this shipped with first: another spec's
    // own fresh page loads with the fixture agent already mid-activity, before that spec has done
    // anything at all. The client's own store, once it has this agent, never asks the server for it
    // again, so a copy sent only to the one connection that asked is everything this test needs.
    //
    // `since` defaults to Date.now(), computed here rather than ever hardcoded, so the settle
    // window this drives behaves the same today as it will months from now; a spec that wants to
    // see a walk without waiting SETTLE_MS or RETURN_MS out in real time sends its own `since`
    // already in the past instead.
    if (m.type === 'agent:send') {
      const agent = state.agents.find((a) => a.id === m.agentId);
      if (agent) {
        const payload = m.text ? (JSON.parse(m.text) as { kind: ActivityKind; noteId?: string; since?: number }) : null;
        const activity: Activity | undefined = payload ? { kind: payload.kind, noteId: payload.noteId, since: payload.since ?? Date.now() } : undefined;
        ws.send(JSON.stringify({ type: 'agent:upsert', agent: { ...agent, activity } } satisfies ServerMessage));
      }
      return;
    }
    // Presence is reported constantly by a live page. The fixture answers nothing, which is exactly
    // what the real server does with it, but it does record what arrived (see presenceLog above),
    // which the real server also effectively does by acting on it.
    if (m.type === 'client:presence') { presenceLog.push({ focused: m.focused, canNotify: m.canNotify }); return; }
    // Watching an agent is the fixture's trigger for pushing an event about it, mirroring how
    // agent:launch is the trigger for pushing a permission prompt above.
    if (m.type === 'agent:watch') {
      if (!m.watch) return;
      ws.send(JSON.stringify({
        type: 'event',
        event: {
          id: `fixture-${randomUUID()}`,
          kind: 'turn:ended',
          agentId: m.agentId,
          agentName: 'fixture-agent',
          project: 'demo',
          owned: false,
          at: Date.now(),
        },
      } satisfies ServerMessage));
      return;
    }
  });
});
http.listen(4310, '127.0.0.1', () => console.log('fixture server on 4310'));
