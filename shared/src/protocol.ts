import type { Agent, Cubicle, Desk, Note, NoteLink, PermissionContext, TailLine, Vault, WorldState } from './types.js';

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
  | { type: 'agent:launched'; agentId: string }
  // The outcome of one agent:send, sent only to the client that asked for it. `ok` means the
  // server handed the text to the agent (pushed onto its SDK queue, or written to its inbox
  // socket), never that the agent read it: nothing on either path reports delivery. It exists so
  // the client can keep the user's typed text until the send has actually got that far, and say
  // something useful when it has not.
  | { type: 'agent:send:result'; agentId: string; ok: boolean; reason?: string };

// The four control messages (launch, send, permission, openTerminal) carry the server run's
// control token; the read-only ones do not. Optional in the type because the sender fills it in
// centrally (client/src/net/wsClient.ts) rather than at every call site, and because a client that
// could not fetch a token still has to be able to construct the message and be told no.
export type ControlToken = { token?: string };

export type ClientMessage =
  | { type: 'note:get'; id: string }
  | ({ type: 'agent:launch'; cwd: string; prompt: string; model: string; permissionMode: 'default' | 'acceptEdits' | 'plan' } & ControlToken)
  | ({ type: 'agent:send'; agentId: string; text: string } & ControlToken)
  | ({ type: 'agent:permission'; agentId: string; requestId: string; decision: 'allow' | 'deny' } & ControlToken)
  | ({ type: 'agent:openTerminal'; agentId: string } & ControlToken);
