import type { Agent, Cubicle, Desk, Note, NoteLink, PermissionContext, ReplayTimeline, SessionSummary, TailLine, Vault, WorldState, WorldEvent } from './types.js';

export type ServerMessage =
  | { type: 'snapshot'; state: WorldState }
  | { type: 'agent:upsert'; agent: Agent }
  | { type: 'agent:remove'; id: string }
  | { type: 'agent:tail'; id: string; lines: TailLine[] }
  | { type: 'note:upsert'; note: Note; links: NoteLink[]; vaults: Vault[] }
  | { type: 'note:remove'; id: string; links: NoteLink[]; vaults: Vault[] }
  | { type: 'note:body'; id: string; html: string }
  // Notes are laid out in title order, so adding or removing one moves its siblings and the server
  // sends `map` instead of a note delta. `map` is therefore the common path for a note change and
  // has to carry everything the note deltas carry, plus parseFailures, which otherwise only ever
  // reaches the client on the initial snapshot.
  | { type: 'map'; map: WorldState['map']; agents: Agent[]; notes: Note[]; desks: Desk[]; cubicles: Cubicle[]; links: NoteLink[]; vaults: Vault[]; parseFailures: number }
  | { type: 'error'; message: string }
  | { type: 'agent:permission'; agentId: string; requestId: string; tool: string; input: unknown; context?: PermissionContext }
  | { type: 'agent:permission:resolved'; agentId: string; requestId: string }
  // Every connected client receives every event, whatever the interrupt policy decided: the queue
  // and the character marker are a record, not an interrupt, and a record with holes is worse than
  // none. The policy governs only whether a DESKTOP notification also fires.
  | { type: 'event'; event: WorldEvent }
  | { type: 'agent:launched'; agentId: string }
  // The outcome of one agent:send, sent only to the client that asked for it. `ok` means the
  // server handed the text to the agent (pushed onto its SDK queue, or written to its inbox
  // socket), never that the agent read it: nothing on either path reports delivery. It exists so
  // the client can keep the user's typed text until the send has actually got that far, and say
  // something useful when it has not.
  | { type: 'agent:send:result'; agentId: string; ok: boolean; reason?: string }
  // Answered only on the socket that asked. The index is up to a thousand summaries, and a client
  // that never opens the history panel should never be sent it.
  // `unreadable` counts transcripts the scan could not stat or read at all. It is deliberately not
  // called parseFailures like the world snapshot's field: per-line parse failures are skipped by
  // design in a transcript's head and tail, since a byte-sliced chunk always ends mid line.
  | { type: 'history:sessions'; sessions: SessionSummary[]; unreadable: number }
  // Sent once after the replay, so a reconnecting page knows which of the events it just received
  // it has already dealt with. Without this a refresh shows a cleared backlog as unread again.
  | { type: 'event:read'; ids: string[] }
  | { type: 'replay:timeline'; timeline: ReplayTimeline };

// The control messages carry the server run's control token; the read-only ones do not. Optional
// in the type because the sender fills it in centrally (client/src/net/wsClient.ts) rather than at
// every call site, and because a client that could not fetch a token still has to be able to
// construct the message and be told no.
export type ControlToken = { token?: string };

/**
 * The exact set of client messages that must carry the control token. Four of them start, steer or
 * answer for an agent (launch, send, permission, openTerminal); agent:watch is the fifth, and is
 * gated because it writes server state that decides who gets interrupted. session:open is the
 * sixth, gated for the same reason as openTerminal: it runs a command on the user's machine, just
 * against a session the world stopped tracking rather than a live one.
 *
 * This is the ONLY copy on purpose. The client used to keep its own mirror of the server's list,
 * and the two drifted the moment agent:watch was added: the server demanded a token, the client's
 * mirror still named four types and sent none, and watching was silently dead in the running app
 * while every test passed. Do not reintroduce a second list. Both server/src/ws.ts (which enforces
 * the token) and client/src/net/controlToken.ts (which attaches it) read this one.
 */
export const CONTROL_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'agent:launch',
  'agent:send',
  'agent:permission',
  'agent:openTerminal',
  'agent:watch',
  'event:read',
  'session:open',
]);

export type ClientMessage =
  | { type: 'note:get'; id: string }
  | ({ type: 'agent:launch'; cwd: string; prompt: string; model: string; permissionMode: 'default' | 'acceptEdits' | 'plan' } & ControlToken)
  | ({ type: 'agent:send'; agentId: string; text: string } & ControlToken)
  | ({ type: 'agent:permission'; agentId: string; requestId: string; decision: 'allow' | 'deny' } & ControlToken)
  | ({ type: 'agent:openTerminal'; agentId: string } & ControlToken)
  // Not token gated on purpose. This is the client describing itself, not an action on an agent,
  // and the read-only half of this socket has never required the token.
  | { type: 'client:presence'; focused: boolean; canNotify: boolean }
  // Token gated like the other four: it writes server state that changes who gets interrupted.
  // See CONTROL_MESSAGE_TYPES below, which is what both sides actually read.
  | ({ type: 'agent:watch'; agentId: string; watch: boolean } & ControlToken)
  // Not token gated: reading the list of sessions already on disk is a read, and the read-only half
  // of this socket has never required the token.
  | { type: 'history:sessions' }
  // Read only, so no control token: it reads transcripts the server already indexes and writes
  // nothing. Same posture as history:sessions.
  | { type: 'replay:timeline'; from: number; to: number }
  // Token gated. Unlike client:presence, which is ephemeral and describes the client, this writes
  // durable state to disk that changes what a later session is told it has already seen.
  | ({ type: 'event:read'; id: string } & ControlToken)
  // Token gated, and for the same reason agent:openTerminal is: it runs a command on the user's
  // machine. Separate from that message rather than a widening of it, because that one resolves a
  // live agent and this one deliberately does not, which is the whole point of reaching a session
  // the world stopped tracking five minutes after it went quiet.
  | ({ type: 'session:open'; sessionId: string; cwd: string } & ControlToken);
