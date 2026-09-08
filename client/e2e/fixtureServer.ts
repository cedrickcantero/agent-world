import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { CONTROL_MESSAGE_TYPES, type ClientMessage, type ServerMessage, type SessionSummary, type WorldState } from '@agent-world/shared';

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
  cubicles: [],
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
