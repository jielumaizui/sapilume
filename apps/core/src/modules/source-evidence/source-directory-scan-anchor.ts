import { type DirectoryScanHandle, directoryScan } from '../../platform/directory-scan.js';

/** Shared ancestry, one node per directory instead of a copied chain per file. */
export interface ObservedDirectory {
  readonly parent: ObservedDirectory | null;
  readonly name: string;
  readonly relativePath: string;
  readonly dev: string;
  readonly ino: string;
}

/** Holds the root and only the current ancestry, bounded by tree depth. */
export class DirectoryScanAnchor {
  readonly directories = new Map<string, ObservedDirectory>();
  private readonly held: Array<{ node: ObservedDirectory; handle: DirectoryScanHandle }>;

  constructor(readonly root: ObservedDirectory) {
    this.held = [{ node: root, handle: directoryScan.open(root.name, root.dev, root.ino) }];
    this.directories.set('', root);
  }

  parent(node: ObservedDirectory): DirectoryScanHandle {
    const chain: ObservedDirectory[] = [];
    for (let cursor: ObservedDirectory | null = node; cursor !== null; cursor = cursor.parent) chain.push(cursor);
    chain.reverse();
    let shared = 0;
    while (shared < chain.length && this.held[shared]?.node === chain[shared]) shared += 1;
    if (shared === 0) throw new Error('DIRECTORY_SCAN_CLOSED_OR_FOREIGN_ROOT');
    while (this.held.length > shared) directoryScan.close(this.held.pop()!.handle);
    for (let index = shared; index < chain.length; index += 1) {
      const next = chain[index]!;
      const handle = directoryScan.open(next.name, next.dev, next.ino, this.held.at(-1)!.handle);
      this.held.push({ node: next, handle });
    }
    return this.held.at(-1)!.handle;
  }

  /** Synchronous final fence: no JS yield between identity checks and the effect. */
  valid(): boolean {
    try {
      const root = directoryScan.open(this.root.name, this.root.dev, this.root.ino);
      directoryScan.close(root);
      for (let index = 1; index < this.held.length; index += 1) {
        const { node } = this.held[index]!;
        const current = directoryScan.stat(this.held[index - 1]!.handle, node.name);
        if (current.kind !== 'DIRECTORY' || String(current.dev) !== node.dev || String(current.ino) !== node.ino) return false;
      }
      return this.held.length > 0;
    } catch {
      return false;
    }
  }

  nearestParent(relativePath: string): ObservedDirectory {
    let key = relativePath;
    for (;;) {
      const separator = key.lastIndexOf('/');
      key = separator === -1 ? '' : key.slice(0, separator);
      const parent = this.directories.get(key);
      if (parent !== undefined) return parent;
      if (key === '') throw new Error('DIRECTORY_SCAN_ROOT_MISSING');
    }
  }

  close(): void {
    while (this.held.length > 0) directoryScan.close(this.held.pop()!.handle);
  }
}
