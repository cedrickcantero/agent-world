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

export interface Position { x: number; y: number }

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
