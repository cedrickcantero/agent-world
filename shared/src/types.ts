export type AgentStatus = 'starting' | 'working' | 'waiting' | 'idle' | 'finished' | 'offline';

export interface TailLine {
  kind: 'text' | 'tool' | 'thinking';
  text: string;
  at: number; // epoch ms
}

export interface Task {
  id: string;
  subject: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}

export type WorldEventKind =
  | 'permission:requested' | 'turn:ended' | 'session:ended' | 'agent:stalled';

/**
 * Something that happened to an agent which is worth telling a person about. Events fire on a
 * status TRANSITION, never on a status, so a 1 Hz poll cannot raise the same event every second.
 */
export interface WorldEvent {
  /** Stable across reconnects, so a re-sent pending permission prompt cannot notify twice. For a
   *  permission event this is the requestId; for the rest it is `${agentId}:${kind}:${at}`. */
  id: string;
  kind: WorldEventKind;
  agentId: string;
  agentName: string;
  project: string;
  owned: boolean;
  at: number;
  /** permission:requested only. */
  tool?: string;
  requestId?: string;
  /** The line a browser notification should show. Set by the server on the copy sent to exactly
   *  one client, when the interrupt policy chose the client channel. Absent everywhere else, which
   *  is what stops two open tabs from both notifying about the same event. */
  interrupt?: string;
  /** Whether the client should play its attention cue for this event. Set by the server on the copy
   *  sent to EVERY client (unlike `interrupt`), because the cue is an in-app channel: it plays in
   *  all three presence states. Absent means silent, which is the case for an event about an agent
   *  this server neither launched nor was asked to watch, and for one the policy rate limited. The
   *  client cannot work this out for itself, which is why it is on the wire. */
  sound?: boolean;
}

export interface Position { x: number; y: number }

export type ActivityKind = 'terminal' | 'files' | 'search' | 'library';

/**
 * What an agent is touching right now, as scenery rather than as data: the client walks the
 * agent's sprite to a matching prop. Optional because most of an agent's life has no destination
 * worth crossing a room for, and absent means "sitting at your seat".
 */
export interface Activity {
  kind: ActivityKind;
  /** `library` only: the note being touched, resolved from a path by the layout. */
  noteId?: string;
  /** When this KIND last changed, not when a poll observed it. The client paces off this. */
  since: number;
}

/**
 * One moment an agent's activity CHANGED, which is the only thing replay records. A run of forty
 * Read calls is one change, not forty, because it is one visit to the filing cabinet: that is
 * already what Activity.since means, and it is what lets a whole day fit in one message.
 *
 * `kind` is null when the agent stopped doing anything the world has scenery for, which is how a
 * replayed agent returns to its seat. Absent is not the same as unknown here.
 */
export interface ReplayChange {
  agentId: string;
  at: number;
  kind: ActivityKind | null;
  noteId?: string;
  /**
   * The last moment the transcript still said this activity was running.
   *
   * `at` is when an activity STARTED; this is when it was last seen. For a long tool call that is
   * its tool_result, and for a run of repeated calls the final one. The two differ, and only this
   * one can answer "was the agent still there", which is the question every placement rule in the
   * live world actually asks: AgentLayer lingers at a prop for RETURN_MS after the last SIGHTING of
   * an activity, not after the next thing the agent did.
   *
   * Without it the client had to infer the end of an activity from the start of whatever followed,
   * which is a different moment, and replay drew an agent in a different place from where the live
   * world would have drawn the same session. Equal to `at` for an activity seen exactly once.
   */
  lastAt: number;
}

/**
 * Everything the client needs to replay a window, in one message.
 *
 * `agents` carry positions already, because the server holds the layout and running it here means
 * the client swaps one list and every layer, the minimap and the top bar follow unchanged. They are
 * laid out on TODAY's rooms: cubicles come from projects, which change rarely, so a past day is
 * replayed in the present office and a project created since simply has an empty room.
 */
export interface ReplayTimeline {
  from: number;
  to: number;
  agents: Agent[];
  changes: ReplayChange[];
  /** Transcripts the index knew about but could not be read now. Never fatal, matching the index. */
  unreadable: number;
}

export interface Agent {
  id: string;               // sessionId, or `${sessionId}/${agentId}` for subagents
  kind: 'session' | 'subagent';
  parentId?: string;
  name: string;
  project: string;
  cwd: string;
  model?: string;
  gitBranch?: string;
  startedAt: number;
  lastActivityAt: number;
  status: AgentStatus;
  currentTool?: string;
  activity?: Activity;
  tail: TailLine[];
  tasks: Task[];
  messageable: boolean;
  owned: boolean;
  spriteIndex: number;
  position: Position;
}

export interface Vault {
  id: string;      // folder basename
  name: string;
  path: string;
  noteCount: number;
}

export interface Note {
  id: string;      // `${vaultId}/${relPathWithoutExt}`
  vaultId: string;
  title: string;
  folder: string;  // vault-relative folder, '' for root
  relPath: string; // vault-relative path with .md
  frontmatter: Record<string, unknown>;
  position: Position;
}

export interface NoteLink { from: string; to: string; resolved: boolean }

/** A desk is scenery marking where a project lives on the floor: presentation only. It is never
 *  an entry in `WorldState.agents`, never messageable or launchable, and not part of the
 *  proximity search or any panel. `id` is the project's absolute path. */
export interface Desk { id: string; name: string; path: string; position: Position }

/**
 * The office room built around one project's desk. `projectId` links back to the `Desk.id` with
 * the same value, so a client can pair a cubicle with the desk it encloses. `x`/`y` is the top
 * left corner in tiles, `w`/`h` the size in tiles, and the four together describe the outer wall
 * rectangle (the wall tiles are the rectangle's own edge, not drawn outside it).
 *
 * `doorX`/`doorY` is the single tile gap in that wall a walker can pass through: always on the
 * rectangle's edge, never a corner. A cubicle with no reachable doorway is a defect, not a
 * cosmetic issue, because the user could never walk in to reach that project's desk.
 */
export interface Cubicle { projectId: string; x: number; y: number; w: number; h: number; doorX: number; doorY: number }

/**
 * What the SDK itself says about a tool-approval request, taken from the third argument it passes
 * to canUseTool. Its documentation says to prefer these over a summary reconstructed from the tool
 * name and input: for a blocked path, the reason the request fired is the whole content of the
 * decision the user is being asked to make. Every field is optional, so the approval surface falls
 * back to its own summary when the SDK offers nothing.
 */
export interface PermissionContext {
  /** Full prompt sentence rendered by the SDK, e.g. "Claude wants to read foo.txt". */
  title?: string;
  /** Human-readable subtitle, e.g. what access the approval would grant. */
  description?: string;
  /** Short noun phrase for the action, e.g. "Read file". */
  displayName?: string;
  /** The path that triggered the request, when one did. */
  blockedPath?: string;
  /** Why this request was raised at all. */
  decisionReason?: string;
}

/**
 * One past session, built from its transcript on disk. Deliberately a summary and never a body: the
 * transcripts total 853MB across about a thousand files, so the index holds what a list needs and
 * nothing more.
 */
export interface SessionSummary {
  sessionId: string;
  cwd: string;
  project: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  /** The transcript's size on disk. A free proxy for how much happened, since counting messages
   *  would mean reading every byte of every file, which is the one thing this index cannot afford. */
  bytes: number;
  /** The transcript's own customTitle, when it has one. There is no fallback to a first prompt: the
   *  Entry type for a user turn carries no text, so inventing one would mean a second parser. */
  title?: string;
  model?: string;
  gitBranch?: string;
}

export interface MapDimensions { width: number; height: number; dividerX: number } // in tiles

export interface WorldState {
  agents: Agent[];
  notes: Note[];
  vaults: Vault[];
  links: NoteLink[];
  desks: Desk[];
  cubicles: Cubicle[];
  parseFailures: number;
  map: MapDimensions;
}
