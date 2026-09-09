// Short, distinguishing labels for library folder groups. Plain middle truncation (see
// AgentLayer.ts's truncateName) collapses every `projects/<subvault>/...` group to the same
// leading text once a vault has several project subfolders, which is exactly the largest vault's
// real shape: 12 of its 17 groups start with `projects/`. This picks the shortest suffix of each
// folder path that still tells every group in the vault apart, instead of cutting on a fixed
// character count.
export function shortFolderLabel(folder: string, siblings: string[], vaultName: string): string {
  if (folder === '') return vaultName;

  const nonRoot = Array.from(new Set(siblings.filter((s) => s !== '').concat(folder)));
  const segmentsOf = new Map(nonRoot.map((f) => [f, f.split('/')]));

  // Longest leading run of whole segments every non-root sibling shares. Capped so the shortest
  // sibling always keeps at least one segment of its own -- dropping a folder down to nothing
  // would make its label empty instead of just short.
  const minSegCount = Math.min(...nonRoot.map((f) => segmentsOf.get(f)!.length));
  let commonLen = 0;
  const first = segmentsOf.get(nonRoot[0])!;
  outer: for (let i = 0; i < minSegCount - 1; i++) {
    for (const f of nonRoot) if (segmentsOf.get(f)![i] !== first[i]) break outer;
    commonLen = i + 1;
  }

  const remainderOf = new Map(nonRoot.map((f) => [f, segmentsOf.get(f)!.slice(commonLen)]));
  // How many trailing segments of the remainder each folder currently shows. Starts at 2 (or the
  // whole remainder, if shorter); grows only for folders that collide with a sibling at their
  // current length.
  const keep = new Map(nonRoot.map((f) => [f, Math.min(2, remainderOf.get(f)!.length)]));
  const labelOf = (f: string): string => {
    const rem = remainderOf.get(f)!;
    const n = keep.get(f)!;
    return rem.slice(rem.length - n).join('/');
  };

  // Walk back one more segment for every folder still colliding with a sibling, until each has
  // its own label or has grown to its full remainder (the whole path, once the universally shared
  // prefix -- which by definition cannot distinguish anything -- is discounted).
  let changed = true;
  while (changed) {
    changed = false;
    const byLabel = new Map<string, string[]>();
    for (const f of nonRoot) {
      const l = labelOf(f);
      const group = byLabel.get(l);
      if (group) group.push(f); else byLabel.set(l, [f]);
    }
    for (const group of byLabel.values()) {
      if (group.length <= 1) continue;
      for (const f of group) {
        const n = keep.get(f)!;
        if (n < remainderOf.get(f)!.length) { keep.set(f, n + 1); changed = true; }
      }
    }
  }

  return labelOf(folder);
}
