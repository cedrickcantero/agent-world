import { EventEmitter } from 'node:events';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Activity, ActivityKind, Agent, AgentStatus, TailLine, Task, WorldEvent } from '@agent-world/shared';
import { activityFrom } from './activity.js';
import { parseEntry, toTailLines, type Entry } from './entry.js';
import { deriveStatus } from './status.js';
import { TranscriptTailer } from './tailer.js';
import { isPidAlive, readProcStarts, readRegistry, type ProcStartsFor, type RegistryEntry } from './registry.js';
import { readTasks } from './tasks.js';
import { deriveEvents, type AgentSnapshot } from '../awareness/events.js';

export interface AgentTrackerOptions {
  claudeHome: string;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  /** Observes the real start time of a pid, so a reused pid cannot pass a dead session's socket
   *  path on. Injected for the same reason isAlive is: a suite must be able to describe the
   *  process table it wants without owning the processes in it. */
  procStartsFor?: ProcStartsFor;
  liveWindowMs?: number;
  idleAfterMs?: number;
  subagentGraceMs?: number;
  /** Reports whether an agent id was launched by this server's controller. Injected rather than
   *  importing the controller here, so the dependency between tracker and control stays one way. */
  isOwned?: (id: string) => boolean;
  /** Reports whether an agent id has a live, controller-owned stream that can still take a
   *  message. Injected for the same reason as isOwned. */
  canMessage?: (id: string) => boolean;
  /** Called with the events implied by one agent's status changing. Injected as a callback rather
   *  than by importing the notifier, so the tracker keeps knowing nothing about notifications and
   *  the dependency stays one way, exactly as isOwned and canMessage already do. */
  onEvents?: (events: WorldEvent[]) => void;
}

const TAIL_MAX = 30;

interface Tracked {
  id: string;
  kind: 'session' | 'subagent';
  parentId?: string;
  sessionId: string;
  path: string;
  tailer: TranscriptTailer;
  last: Entry | null;
  firstPromptSeen: boolean;   // true once a prompt has been seen *before* the current last entry
  promptCount: number;
  title?: string;
  metaName?: string;
  cwd?: string;
  encodedCwd: string;
  model?: string;
  gitBranch?: string;
  firstAt: number;
  lastActivityAt: number;
  tail: TailLine[];
  tasks: Task[];
  registry?: RegistryEntry;
  finishedAt?: number;
  lastEmitted?: string;
  lastStatus?: AgentStatus;
  /** The activity currently showing, and when its KIND last changed. Stamped in ingest(), where
   *  the transition is actually seen, never in toAgent(): that is a read accessor reached from
   *  agents() on every relayout, so stamping there would restamp every agent whenever any note in
   *  the world changed, and nothing would ever hold still long enough for the client to walk. */
  activity?: { kind: ActivityKind; path?: string; since: number };
}

export function spriteIndexFor(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h % 8;
}

function decodeCwd(encoded: string): string {
  return encoded.startsWith('-') ? encoded.slice(1).replace(/-/g, '/') : encoded;
}

function encodeCwd(cwd: string): string {
  return cwd.replace(/\//g, '-');
}

export class AgentTracker extends EventEmitter {
  parseFailures = 0;
  private readonly now: () => number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly procStartsFor: ProcStartsFor;
  private readonly liveWindowMs: number;
  private readonly idleAfterMs: number;
  private readonly subagentGraceMs: number;
  private readonly isOwned: (id: string) => boolean;
  private readonly canMessage: (id: string) => boolean;
  private readonly onEvents: (events: WorldEvent[]) => void;
  private readonly tracked = new Map<string, Tracked>();
  // Holds the in-flight poll so a second caller that arrives before it settles gets that same
  // promise back instead of starting its own pass. TranscriptTailer.readNew() is not re-entrant
  // (it awaits stat and open between reading a chunk and advancing its offset), so two poll()
  // calls running concurrently against the same tracker would double-ingest whatever landed in
  // that window and could even race the offset backwards. Coalescing here protects every caller
  // (the poll interval, and now the immediate poll after a launch) without each one needing its
  // own guard.
  private pollInFlight: Promise<void> | null = null;

  constructor(private readonly opts: AgentTrackerOptions) {
    super();
    this.now = opts.now ?? Date.now;
    this.isAlive = opts.isAlive ?? isPidAlive;
    this.procStartsFor = opts.procStartsFor ?? readProcStarts;
    this.liveWindowMs = opts.liveWindowMs ?? 300000;
    this.idleAfterMs = opts.idleAfterMs ?? 120000;
    this.subagentGraceMs = opts.subagentGraceMs ?? 60000;
    this.isOwned = opts.isOwned ?? (() => false);
    this.canMessage = opts.canMessage ?? (() => false);
    this.onEvents = opts.onEvents ?? (() => {});
  }

  agents(): Agent[] {
    return [...this.tracked.values()].map((t) => this.toAgent(t));
  }

  /**
   * A session's socket path, read straight from tracked state. Deliberately bypasses
   * `toAgent`/`agents()` and the injected predicates: `toAgent` computes `messageable` by
   * calling the injected `canMessage` predicate, and when that predicate is wired to a
   * controller that falls through to a socket adapter whose `socketPathFor` reads this
   * tracker, going through `agents()` here would call back into `toAgent` and recurse forever.
   * Undefined for a subagent (only session-kind entries ever get a `registry`) and for an
   * unknown id.
   */
  socketPathFor(id: string): string | undefined {
    return this.tracked.get(id)?.registry?.messagingSocketPath;
  }

  poll(): Promise<void> {
    if (!this.pollInFlight) {
      this.pollInFlight = this.doPoll().finally(() => { this.pollInFlight = null; });
    }
    return this.pollInFlight;
  }

  private async doPoll(): Promise<void> {
    const now = this.now();
    const registry = await readRegistry(join(this.opts.claudeHome, 'sessions'), this.isAlive, this.procStartsFor);
    const bySession = new Map(registry.map((r) => [r.sessionId, r]));
    const seen = new Set<string>();

    const projectsDir = join(this.opts.claudeHome, 'projects');
    let projects: string[] = [];
    try { projects = await readdir(projectsDir); } catch { /* no projects yet */ }

    for (const encoded of projects) {
      const pdir = join(projectsDir, encoded);
      let files: string[] = [];
      try { files = await readdir(pdir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const sessionId = f.slice(0, -'.jsonl'.length);
        const path = join(pdir, f);
        const reg = bySession.get(sessionId);
        let mtime = 0;
        try { mtime = (await stat(path)).mtimeMs; } catch { continue; }
        const existing = this.tracked.get(sessionId);
        const fresh = now - mtime <= this.liveWindowMs;
        if (!reg && !fresh && !existing) continue;
        const t = existing ?? this.track({ id: sessionId, kind: 'session', sessionId, path, encodedCwd: encoded, firstAt: reg?.startedAt || mtime || now });
        t.registry = reg;
        if (reg?.cwd) t.cwd = reg.cwd;
        t.lastActivityAt = Math.max(t.lastActivityAt, mtime);
        seen.add(sessionId);
        await this.ingest(t);
        t.tasks = await readTasks(join(this.opts.claudeHome, 'tasks'), sessionId);
        await this.scanSubagents(t, pdir, now, seen);
      }
    }

    // registry entries whose transcript file does not exist on disk yet are still tracked
    for (const reg of registry) {
      if (seen.has(reg.sessionId)) continue;
      const encoded = encodeCwd(reg.cwd);
      const path = join(projectsDir, encoded, `${reg.sessionId}.jsonl`);
      const existing = this.tracked.get(reg.sessionId);
      const t = existing ?? this.track({ id: reg.sessionId, kind: 'session', sessionId: reg.sessionId, path, encodedCwd: encoded, firstAt: reg.startedAt || now });
      if (!existing) t.lastActivityAt = now;
      t.registry = reg;
      t.cwd = reg.cwd;
      seen.add(reg.sessionId);
      await this.ingest(t);
      t.tasks = await readTasks(join(this.opts.claudeHome, 'tasks'), reg.sessionId);
    }

    // status + removal
    for (const t of [...this.tracked.values()]) {
      const quiet = now - t.lastActivityAt;
      if (t.kind === 'session') {
        const alive = !!t.registry || quiet <= this.liveWindowMs;
        if (!alive || !seen.has(t.id)) {
          // The end of a session has to be announced here, at the point it is dropped, because this
          // is the only place it is ever visible. deriveStatus returns 'offline' only when this
          // same aliveness check has failed, and the check is made here, before toAgent is reached:
          // a session therefore never survives long enough to be seen with status 'offline', so
          // without this line session:ended could not fire for a session at all. The status is
          // forced rather than read back off toAgent so that the other way a session leaves (its
          // transcript vanished, hence no longer in `seen`) ends it by the same rule, and so there
          // is one place that builds events rather than two.
          this.dispatchEvents(t, { ...snapshotOf(this.toAgent(t)), status: 'offline' }, now);
          this.drop(t.id); continue;
        }
      } else {
        // A subagent lives as long as its parent and its own transcript file. `seen` holds every
        // subagent file found in this poll, so a subagent missing from it has had its transcript
        // deleted and would otherwise stay on the map forever.
        if (!this.tracked.has(t.parentId!) || !seen.has(t.id)) { this.drop(t.id); continue; }
        const ended = t.last?.kind === 'assistant' && t.last.stopReason === 'end_turn';
        if (!ended) t.finishedAt = undefined;
        if (ended && quiet > this.subagentGraceMs && !t.finishedAt) t.finishedAt = now;
        if (t.finishedAt && quiet > 2 * this.subagentGraceMs) { this.drop(t.id); continue; }
      }
      const agent = this.toAgent(t);
      const key = JSON.stringify({ ...agent, tail: undefined });
      if (key !== t.lastEmitted) { t.lastEmitted = key; this.emit('upsert', agent); }
      // After the upsert, never before it: an event must not reach a client ahead of the state it
      // is about. See dispatchEvents for why the derivation is here and not inside toAgent.
      this.dispatchEvents(t, snapshotOf(agent), now);
    }
  }

  private track(init: Pick<Tracked, 'id' | 'kind' | 'sessionId' | 'path' | 'encodedCwd' | 'firstAt'> & { parentId?: string }): Tracked {
    const t: Tracked = {
      ...init, tailer: new TranscriptTailer(init.path), last: null, firstPromptSeen: false, promptCount: 0,
      lastActivityAt: init.firstAt, tail: [], tasks: [],
    };
    this.tracked.set(t.id, t);
    return t;
  }

  private drop(id: string) {
    if (this.tracked.delete(id)) this.emit('remove', id);
  }

  private async ingest(t: Tracked): Promise<void> {
    const lines = await t.tailer.readNew();
    if (lines.length === 0) return;
    const newTail: TailLine[] = [];
    for (const line of lines) {
      let e: Entry | null;
      try { e = parseEntry(line); } catch { this.parseFailures++; continue; }
      if (!e) continue;
      if (e.kind === 'title') { t.title = e.title; continue; }
      t.firstPromptSeen = t.promptCount > 0;
      if (e.kind === 'user' && !e.isToolResult) t.promptCount++;
      if (e.cwd && !t.cwd) t.cwd = e.cwd;
      if (e.kind === 'assistant') { if (e.model) t.model = e.model; }
      if (e.gitBranch) t.gitBranch = e.gitBranch;
      t.last = e;
      newTail.push(...toTailLines(e));
    }
    // Stamped against the previous kind, so a run of Bash calls is one visit to the terminal
    // rather than a new one per poll. The path is refreshed every time even when the kind holds,
    // because an agent reading twenty files in a row is at the same filing cabinet but may have
    // walked to the library for one of them.
    const raw = activityFrom(t.last);
    if (!raw) t.activity = undefined;
    else if (t.activity?.kind === raw.kind) t.activity = { ...t.activity, path: raw.path };
    else t.activity = { kind: raw.kind, path: raw.path, since: this.now() };
    if (newTail.length) {
      t.tail = [...t.tail, ...newTail].slice(-TAIL_MAX);
      // Cap the delta at the same length as the stored tail: a truncated transcript is re-read from
      // byte 0, and a large batch between polls is normal, so an uncapped slice would ship the
      // whole file to every client in a single message for lines the client would then discard.
      if (t.lastEmitted) this.emit('tail', t.id, newTail.slice(-TAIL_MAX));
    }
  }

  private async scanSubagents(parent: Tracked, pdir: string, now: number, seen: Set<string>) {
    const dir = join(pdir, parent.sessionId, 'subagents');
    let files: string[] = [];
    try { files = await readdir(dir); } catch { return; }
    for (const f of files) {
      const m = /^agent-([a-z0-9]+)\.jsonl$/.exec(f);
      if (!m) continue;
      const id = `${parent.id}/${m[1]}`;
      const path = join(dir, f);
      let mtime = 0;
      try { mtime = (await stat(path)).mtimeMs; } catch { continue; }
      const existing = this.tracked.get(id);
      if (!existing && now - mtime > this.liveWindowMs) continue;
      const t = existing ?? this.track({ id, kind: 'subagent', parentId: parent.id, sessionId: parent.sessionId, path, encodedCwd: parent.encodedCwd, firstAt: mtime || now });
      if (!t.metaName) {
        try {
          const meta = JSON.parse(await readFile(join(dir, `agent-${m[1]}.meta.json`), 'utf8'));
          t.metaName = meta.name || meta.agentType || undefined;
        } catch { /* meta may not exist yet */ }
      }
      if (!t.cwd) t.cwd = parent.cwd;
      t.lastActivityAt = Math.max(t.lastActivityAt, mtime);
      seen.add(id);
      await this.ingest(t);
    }
  }

  private toAgent(t: Tracked): Agent {
    const now = this.now();
    const cwd = t.cwd ?? decodeCwd(t.encodedCwd);
    const project = basename(cwd) || cwd;
    const alive = t.kind === 'session' ? (!!t.registry || now - t.lastActivityAt <= this.liveWindowMs) : true;
    let { status, currentTool } = deriveStatus({ last: t.last, firstPromptSeen: t.firstPromptSeen, quietMs: now - t.lastActivityAt, alive, idleAfterMs: this.idleAfterMs });
    if (t.kind === 'subagent' && t.finishedAt) { status = 'finished'; currentTool = undefined; }
    const short = t.kind === 'session' ? t.id.slice(0, 4) : t.id.split('/')[1].slice(0, 4);
    const name = t.kind === 'session'
      ? (t.registry?.name || t.title || `${project}-${short}`)
      : (t.metaName || `agent-${short}`);
    const agent: Agent = {
      id: t.id, kind: t.kind, name, project, cwd,
      startedAt: t.firstAt, lastActivityAt: t.lastActivityAt,
      status, tail: t.tail, tasks: t.kind === 'session' ? t.tasks : [],
      messageable: this.canMessage(t.id), owned: this.isOwned(t.id),
      spriteIndex: spriteIndexFor(t.id), position: { x: 0, y: 0 },
    };
    if (t.parentId) agent.parentId = t.parentId;
    if (t.model) agent.model = t.model;
    if (t.gitBranch) agent.gitBranch = t.gitBranch;
    if (currentTool) agent.currentTool = currentTool;
    // Read straight off the record, never recomputed here. See the Tracked.activity comment.
    //
    // Shown only while the agent is actually WORKING, which is the only status under which a tool
    // can be running at all. ingest() returns early the moment no new lines arrived, so t.activity
    // is recomputed only when the transcript grows and only a new non-tool entry ever clears it: a
    // session whose last line is an assistant tool_use and which then goes quiet -- Ctrl-C'd,
    // crashed, or simply waiting on something that never comes -- kept reporting that tool
    // indefinitely, and the client would stand its sprite at the prop for as long as the registry
    // entry lived, under an "idle" bubble. The client cannot fix that on its own: its RETURN_MS
    // linger measures the activity leaving the wire, and this one never leaves. The design
    // document says the opposite in as many words -- an agent that finished ten minutes ago is
    // sitting down, not standing at a filing cabinet forever.
    //
    // deriveStatus has already answered the question honestly, from the same `last` entry and the
    // same clock: 'idle' once quietMs passes idleAfterMs, 'offline' once the aliveness check
    // fails, 'waiting' on an ended turn, 'starting' before the first prompt. So the same answer
    // decides whether the activity is still worth showing. This also subsumes the finished-subagent
    // guard that used to stand here: that status is forced to 'finished' a few lines above, so it
    // fails this check by the same rule rather than by a rule of its own.
    if (t.activity && status === 'working') {
      agent.activity = { kind: t.activity.kind, since: t.activity.since };
      // The raw path rides on the wire shape only long enough for Layout.assign to resolve it into
      // a noteId and delete it. It is not part of the Agent contract and no client reads it.
      if (t.activity.path) (agent.activity as Activity & { path?: string }).path = t.activity.path;
    }
    // The session's socket path is deliberately not on the Agent: the read-only half of the
    // websocket is open to any local client with no control token, and the only reader the path
    // ever had is the socket adapter, which asks socketPathFor for it directly.
    return agent;
  }

  /**
   * Compares one agent's freshly observed status against the status the previous poll observed,
   * and hands whatever that transition implies to onEvents.
   *
   * WHY THIS LIVES IN THE POLL LOOP AND NOT IN toAgent, which is where it looks like it belongs:
   *
   * toAgent is a read accessor with no side effects. It runs from agents(), and agents() is called
   * by WorldStore.relayout on every agent change AND on every vault note change, and by index.ts
   * to look up an agent when a permission request arrives. None of those are observations of the
   * agent's state, and two things break if a status transition is consumed on one of them:
   *
   *  - t.tasks is only re-read from disk inside doPoll. A note save reaching toAgent brings a fresh
   *    clock but a stale task list, so a time-gated move into 'idle' can be consumed there against
   *    tasks that are out of date. The stall rule reads those tasks: with a stale-empty list
   *    lastStatus silently advances to 'idle', no agent:stalled is built, and the poll that would
   *    have seen the real list can never see that transition again. The mirror case fires a stall
   *    for work that has since finished.
   *  - the events would be produced before the 'upsert' that tells clients about the new status, so
   *    a client could be told "this agent is waiting for you" before it has the agent in that state.
   *
   * Deriving here, from the poll's own `now` and the task list the same poll just read, and after
   * the upsert has gone out, is what makes both of those impossible. Do not move it back.
   */
  private dispatchEvents(t: Tracked, next: AgentSnapshot, now: number) {
    const prev = t.lastStatus;
    // Advanced whether or not anything is emitted: lastStatus records what a poll has observed, and
    // a transition that implies no event (working -> starting, say) still must not be re-derived.
    t.lastStatus = next.status;
    const events = deriveEvents(prev === undefined ? undefined : { ...next, status: prev }, next, now);
    if (events.length) this.onEvents(events);
  }
}

/** The AgentSnapshot view of a fully built Agent. Kept next to toAgent so the two cannot drift. */
function snapshotOf(a: Agent): AgentSnapshot {
  return { id: a.id, name: a.name, project: a.project, owned: a.owned, kind: a.kind, status: a.status, tasks: a.tasks };
}
