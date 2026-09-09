import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverProjects } from '../../src/projects/projects.js';

describe('discoverProjects', () => {
  // The root is realpath'd here because discoverProjects now resolves what it returns: on macOS
  // mkdtemp hands back /var/... which is a symlink to /private/var/..., and a session reports the
  // physical path, so the resolved form is the one a desk has to carry.
  it('reads one level deep, skips files and dotted directories, sorted by name', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    await mkdir(join(root, 'zebra'));
    await mkdir(join(root, 'alpha'));
    await mkdir(join(root, 'mango'));
    await mkdir(join(root, '.hidden'));
    await writeFile(join(root, 'a-file.txt'), 'not a project');
    const out = await discoverProjects([root]);
    expect(out).toEqual([
      { id: join(root, 'alpha'), name: 'alpha', path: join(root, 'alpha') },
      { id: join(root, 'mango'), name: 'mango', path: join(root, 'mango') },
      { id: join(root, 'zebra'), name: 'zebra', path: join(root, 'zebra') },
    ]);
  });

  it('skips a root that does not exist and warns once, without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await discoverProjects(['/nonexistent/root/for/agent-world']);
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('skips a root that is a file, not a directory, and warns once, without throwing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'projects-'));
    const filePath = join(root, 'not-a-dir.txt');
    await writeFile(filePath, 'hi');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await discoverProjects([filePath]);
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('collapses duplicate paths across roots to one entry', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    await mkdir(join(root, 'shared'));
    const out = await discoverProjects([root, root]);
    expect(out).toEqual([{ id: join(root, 'shared'), name: 'shared', path: join(root, 'shared') }]);
  });

  it('returns an empty list for an empty roots list', async () => {
    expect(await discoverProjects([])).toEqual([]);
  });
  // A process reports its physical working directory, so a project reached through a symlink has
  // to be resolved to its real path or no session's cwd can ever equal the desk's path.
  it('keeps a symlinked project directory, resolved to its real path', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    const target = await realpath(await mkdtemp(join(tmpdir(), 'projects-target-')));
    await mkdir(join(target, 'real-alpha'));
    await symlink(join(target, 'real-alpha'), join(root, 'alpha'), 'dir');
    const out = await discoverProjects([root]);
    expect(out).toEqual([{ id: join(target, 'real-alpha'), name: 'real-alpha', path: join(target, 'real-alpha') }]);
  });

  it('resolves a symlinked root so its projects carry real paths', async () => {
    const real = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    await mkdir(join(real, 'alpha'));
    const linkRoot = join(await realpath(await mkdtemp(join(tmpdir(), 'projects-link-'))), 'via-link');
    await symlink(real, linkRoot, 'dir');
    const out = await discoverProjects([linkRoot]);
    expect(out).toEqual([{ id: join(real, 'alpha'), name: 'alpha', path: join(real, 'alpha') }]);
  });

  it('accepts a root written with a trailing separator', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    await mkdir(join(root, 'alpha'));
    const out = await discoverProjects([`${root}/`]);
    expect(out).toEqual([{ id: join(root, 'alpha'), name: 'alpha', path: join(root, 'alpha') }]);
  });

  it('skips node_modules, dist and build so a repository pointed at by mistake is not all desks', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    for (const name of ['node_modules', 'dist', 'build', 'alpha']) await mkdir(join(root, name));
    const out = await discoverProjects([root]);
    expect(out.map((o) => o.name)).toEqual(['alpha']);
  });

  it('warns once when a root yields an implausible number of projects', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    for (let i = 0; i < 121; i++) await mkdir(join(root, `p${String(i).padStart(3, '0')}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await discoverProjects([root]);
    expect(out).toHaveLength(121);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain('121');
    warn.mockRestore();
  });

  // warnedRoots exists specifically because ProjectWatcher now calls discoverProjects again and
  // again against the same configured roots, not once at startup. Nothing above calls
  // discoverProjects twice against the same implausible root, so this is the only test that would
  // actually notice if the guard were removed: without it, the second call would warn again just
  // like the first, since IMPLAUSIBLE is exceeded again. The root is built fresh with mkdtemp
  // (rather than reused from another test) because warnedRoots is module-level state that persists
  // for the life of this test file, and a shared root would let this test's first call poison the
  // "warns once" test above (or vice versa) depending on run order.
  it('does not warn again on a second call against the same implausible root', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'projects-')));
    for (let i = 0; i < 121; i++) await mkdir(join(root, `p${String(i).padStart(3, '0')}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await discoverProjects([root]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockClear();
    const out = await discoverProjects([root]);
    expect(out).toHaveLength(121);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
