import { readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { realPath } from '../paths.js';

async function isDirectory(p: string): Promise<boolean> {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

// Never a project directory: pointing PROJECT_DIRS at a repository by mistake (rather than at the
// workspace root above it) otherwise fills the floor with build output and dependencies.
const SKIP = new Set(['node_modules', 'dist', 'build']);

// A workspace root holding more than this many directories is almost certainly not a workspace
// root. Warned about rather than truncated: the desks are still drawn, since the guess could be
// wrong, but the reason the floor looks like that is said out loud once per root.
const IMPLAUSIBLE = 100;

// discoverProjects used to run once, at startup, so the warning below could only ever fire once
// per root anyway. Now ProjectWatcher reruns it on every directory event under a watched root, so
// a misconfigured root would otherwise print that paragraph again on every rescan, forever. Keyed
// on the resolved absolute root so a root reached by two different configured paths still warns
// once, not twice.
const warnedRoots = new Set<string>();

/**
 * Reads each root one level deep and returns one entry per subdirectory: a project. `id` is the
 * absolute *physical* path (stable and unique across roots), `name` is its basename, `path` is the
 * same absolute path repeated for callers that want a named field rather than reusing `id`.
 *
 * Both the root and each entry are resolved through any symlinks. A process reports its physical
 * working directory, so a project discovered under a symlinked root, or a project directory that
 * is itself a symlink, produces a desk path no session's cwd could ever equal unless it is
 * resolved here first. `stat` is used rather than the dirent's own `isDirectory()` for the same
 * reason: a dirent for a symlink says it is not a directory, which silently dropped the project.
 *
 * Never derived from the encoded directory names under `$CLAUDE_HOME/projects`: that encoding
 * replaces every `/` with `-` and is lossy, so it cannot be turned back into a real path. Paths
 * here come only from a configured root read directly off the filesystem.
 */
export async function discoverProjects(roots: string[]): Promise<{ id: string; name: string; path: string }[]> {
  const out: { id: string; name: string; path: string }[] = [];
  for (const root of roots) {
    const abs = await realPath(resolve(root));
    if (!(await isDirectory(abs))) { console.warn(`agent-world: project root missing, skipping: ${root}`); continue; }
    let entries;
    try { entries = await readdir(abs, { withFileTypes: true }); } catch { console.warn(`agent-world: project root unreadable, skipping: ${root}`); continue; }
    let found = 0;
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (SKIP.has(entry.name)) continue;
      const here = join(abs, entry.name);
      // isDirectory() rather than entry.isDirectory(): the dirent describes the link itself.
      if (!(await isDirectory(here))) continue;
      found++;
      const p = await realPath(here);
      if (out.some((o) => o.id === p)) continue;
      out.push({ id: p, name: basename(p), path: p });
    }
    if (found > IMPLAUSIBLE && !warnedRoots.has(abs)) {
      warnedRoots.add(abs);
      console.warn(`agent-world: project root ${root} has ${found} directories one level down, which is more than a workspace root usually holds -- every one of them becomes a desk. Point PROJECT_DIRS at the directory your projects live in, not at a project.`);
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
