import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { normalizePathForCompare } from '@agent-world/shared';

/**
 * The physical path behind `p`, or `p` unchanged when it cannot be resolved (it does not exist,
 * or is not readable). Never throws: a project directory that has since been deleted, or a
 * session whose cwd is gone, must not take the layout down with it.
 *
 * This matters because a process reports its *physical* working directory. A project reached
 * through a symlink, or discovered under a symlinked root, therefore produces a desk path that no
 * session's cwd can ever equal unless both sides are resolved the same way.
 */
export function realPathSync(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/** Async twin of realPathSync, for the discovery scan, which is already async. */
export async function realPath(p: string): Promise<string> {
  try { return await realpath(p); } catch { return p; }
}

/**
 * The key two paths are compared on: physical path first, then a trailing separator dropped and,
 * on a case-insensitive filesystem, case folded (see normalizePathForCompare in shared). Used for
 * matching a session's cwd against a project's path, never for building a path to open.
 */
export function pathKey(p: string): string {
  return normalizePathForCompare(realPathSync(p));
}
