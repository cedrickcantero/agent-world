import { EventEmitter } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type { Note, NoteLink, Vault } from '@agent-world/shared';
import { parseNote, resolveLink } from './note.js';
import { renderBody } from './render.js';

interface Stored { note: Note; rawLinks: string[] }

export interface VaultTrackerOptions {
  /** Use chokidar's polling backend instead of native fs events. Default false (native watching, production default). */
  usePolling?: boolean;
  /** Poll interval in ms, only used when usePolling is true. Default 100. */
  pollIntervalMs?: number;
}

export class VaultTracker extends EventEmitter {
  private readonly byId = new Map<string, Stored>();
  // Per-vault view of byId, kept in step with it. links() resolves every raw link against the
  // notes of its vault, and rebuilding that map once per stored note made the whole graph O(N^2):
  // about 41.6 ms per call at 246 notes and 2470 links, on the event loop.
  private readonly byVault = new Map<string, Map<string, Note>>();
  private readonly watchers: FSWatcher[] = [];
  private readonly vaultList: Vault[];
  private readonly usePolling: boolean;
  private readonly pollIntervalMs: number;

  constructor(vaults: Vault[], opts?: VaultTrackerOptions) {
    super();
    this.vaultList = vaults.map((v) => ({ ...v }));
    this.usePolling = opts?.usePolling ?? false;
    this.pollIntervalMs = opts?.pollIntervalMs ?? 100;
  }

  async start(): Promise<void> {
    for (const v of this.vaultList) {
      for (const rel of await this.listMarkdown(v.path)) await this.load(v, rel, false);
    }
    this.emit('change');
    await Promise.all(this.vaultList.map((v) => new Promise<void>((resolve) => {
      const w = watch(v.path, {
        ignoreInitial: true,
        ignored: (p: string) => relative(v.path, p).split(sep).some((seg) => seg.startsWith('.')),
        awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
        ...(this.usePolling ? { usePolling: true, interval: this.pollIntervalMs } : {}),
      });
      w.on('add', (p) => this.onFile(v, p));
      w.on('change', (p) => this.onFile(v, p));
      w.on('unlink', (p) => this.onUnlink(v, p));
      w.on('ready', () => resolve());
      this.watchers.push(w);
    })));
  }

  async stop(): Promise<void> {
    await Promise.all(this.watchers.map((w) => w.close()));
    this.watchers.length = 0;
  }

  notes(): Note[] { return [...this.byId.values()].map((s) => s.note); }

  vaults(): Vault[] {
    return this.vaultList.map((v) => ({ ...v, noteCount: this.byVault.get(v.id)?.size ?? 0 }));
  }

  links(): NoteLink[] {
    const out: NoteLink[] = [];
    for (const s of this.byId.values()) {
      const inVault = this.notesIn(s.note.vaultId);
      for (const raw of s.rawLinks) {
        const to = resolveLink(raw, s.note.vaultId, inVault);
        out.push(to ? { from: s.note.id, to, resolved: true } : { from: s.note.id, to: raw, resolved: false });
      }
    }
    return out;
  }

  async body(id: string): Promise<string | null> {
    const s = this.byId.get(id);
    if (!s) return null;
    const v = this.vaultList.find((x) => x.id === s.note.vaultId)!;
    let raw: string;
    try { raw = await readFile(join(v.path, s.note.relPath), 'utf8'); } catch { return null; }
    const { body } = parseNote(v.id, s.note.relPath, raw);
    const inVault = this.notesIn(v.id);
    return renderBody(body, (t) => resolveLink(t, v.id, inVault));
  }

  private notesIn(vaultId: string): Map<string, Note> {
    return this.byVault.get(vaultId) ?? new Map<string, Note>();
  }

  private index(note: Note): void {
    let m = this.byVault.get(note.vaultId);
    if (!m) { m = new Map<string, Note>(); this.byVault.set(note.vaultId, m); }
    m.set(note.id, note);
  }

  private unindex(note: Note): void {
    const m = this.byVault.get(note.vaultId);
    if (!m) return;
    m.delete(note.id);
    if (m.size === 0) this.byVault.delete(note.vaultId);
  }

  private async listMarkdown(root: string, dir = root): Promise<string[]> {
    const out: string[] = [];
    let entries: import('node:fs').Dirent[] = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) out.push(...(await this.listMarkdown(root, full)));
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(relative(root, full));
    }
    return out;
  }

  private async load(v: Vault, rel: string, emit: boolean): Promise<void> {
    let raw: string;
    try { raw = await readFile(join(v.path, rel), 'utf8'); } catch { return; }
    const parsed = parseNote(v.id, rel, raw);
    const prev = this.byId.get(parsed.note.id);
    const note: Note = { ...parsed.note, position: prev?.note.position ?? { x: 0, y: 0 } };
    this.byId.set(note.id, { note, rawLinks: parsed.links });
    this.index(note);
    if (emit) { this.emit('note:upsert', note); this.emit('change'); }
  }

  private onFile(v: Vault, p: string) {
    if (!p.toLowerCase().endsWith('.md')) return;
    // A throw inside a downstream 'note:upsert' listener would otherwise surface as an unhandled
    // rejection, which terminates the process on Node 24. Watching must survive a bad listener.
    this.load(v, relative(v.path, p), true).catch((e) => console.error('vault load failed', p, e));
  }

  private onUnlink(v: Vault, p: string) {
    if (!p.toLowerCase().endsWith('.md')) return;
    const rel = relative(v.path, p);
    const id = `${v.id}/${rel.replace(/\.md$/i, '')}`;
    const stored = this.byId.get(id);
    if (stored && this.byId.delete(id)) {
      this.unindex(stored.note);
      this.emit('note:remove', id);
      this.emit('change');
    }
  }
}
