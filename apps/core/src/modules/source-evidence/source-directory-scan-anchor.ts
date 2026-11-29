import { isUtf8 } from 'node:buffer';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type DirectoryScanHandle, directoryScan } from '../../platform/directory-scan.js';

/** Shared ancestry, one node per directory instead of a copied chain per file. */
export interface ObservedDirectory {
  readonly parent: ObservedDirectory | null;
  readonly name: string;
  readonly relativePath: string;
  readonly dev: string;
  readonly ino: string;
}

type EntryStat = ReturnType<typeof directoryScan.stat>;

function linkKey(entry: EntryStat): string {
  return `${entry.kind}:${entry.dev}:${entry.ino}`;
}

function matchLinkPage(reader: DirectoryScanHandle, counts: Map<string, number>): 'MORE' | 'COMPLETE' | 'CHANGED' {
  try {
    const page = directoryScan.page(reader);
    if (page === null) return counts.size === 0 ? 'COMPLETE' : 'CHANGED';
    for (const raw of page) {
      if (Buffer.isBuffer(raw) && !isUtf8(raw)) return 'CHANGED';
      const key = linkKey(directoryScan.stat(reader, typeof raw === 'string' ? raw : raw.toString('utf8')));
      const count = counts.get(key);
      if (count === undefined) return 'CHANGED';
      if (count === 1) counts.delete(key);
      else counts.set(key, count - 1);
    }
    return 'MORE';
  } catch {
    return 'CHANGED';
  }
}

/** Holds the root and only the current ancestry, bounded by tree depth. */
export class DirectoryScanAnchor {
  readonly directories = new Map<string, ObservedDirectory>();
  private readonly links = new Map<ObservedDirectory, { changeTime: bigint; counts: Map<string, number> }>();
  private readonly generations = new Map<ObservedDirectory, number>();
  private readonly recursiveGeneration: bigint | null;
  private readonly held: Array<{ node: ObservedDirectory; handle: DirectoryScanHandle }>;

  constructor(readonly root: ObservedDirectory) {
    const handle = directoryScan.open(root.name, root.dev, root.ino);
    try {
      this.recursiveGeneration = directoryScan.recursiveGeneration(handle);
    } catch (error) {
      directoryScan.close(handle);
      throw error;
    }
    this.held = [{ node: root, handle }];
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

  private nearestParent(relativePath: string): ObservedDirectory {
    let key = relativePath;
    for (;;) {
      const separator = key.lastIndexOf('/');
      key = separator === -1 ? '' : key.slice(0, separator);
      const parent = this.directories.get(key);
      if (parent !== undefined) return parent;
      if (key === '') throw new Error('DIRECTORY_SCAN_ROOT_MISSING');
    }
  }

  recordGeneration(node: ObservedDirectory): void {
    if (this.recursiveGeneration !== null && node.dev === this.root.dev) return;
    const handle = this.parent(node);
    const generation = directoryScan.generation(handle);
    if (generation === null) {
      directoryScan.watch(this.held[0]!.handle, handle);
      this.links.set(node, { changeTime: directoryScan.changeTime(handle), counts: new Map() });
    } else this.generations.set(node, generation);
  }

  discardIncompleteLinks(directory: ObservedDirectory): void {
    this.links.delete(directory);
  }

  observeLink(directory: ObservedDirectory, entry: EntryStat): void {
    const links = this.links.get(directory)?.counts;
    if (links === undefined) return;
    const key = linkKey(entry);
    links.set(key, (links.get(key) ?? 0) + 1);
  }

  /** Each page counts links before Source hardlink deduplication. Names are only used for handle-relative stat. */
  async checkLinks(canContinue: () => boolean): Promise<'UNCHANGED' | 'CHANGED' | 'STOPPED'> {
    if (this.witnessChanged()) return 'CHANGED';
    if (this.links.size === 0) return 'UNCHANGED';
    let checked = 0;
    for (const [node, witness] of this.links) {
      if (!canContinue()) return 'STOPPED';
      let reader: DirectoryScanHandle;
      try {
        const parent = node.parent === null ? undefined : this.parent(node.parent);
        reader = directoryScan.open(node.name, node.dev, node.ino, parent);
      } catch {
        return 'CHANGED';
      }
      try {
        try {
          directoryScan.watch(this.held[0]!.handle, reader);
        } catch {
          return 'CHANGED';
        }
        for (;;) {
          const page = matchLinkPage(reader, witness.counts);
          if (page === 'CHANGED') return 'CHANGED';
          if (page === 'COMPLETE') break;
          await yieldToEventLoop();
          if (!canContinue()) return 'STOPPED';
        }
      } finally {
        directoryScan.close(reader);
      }
      if (++checked % 256 === 0) await yieldToEventLoop();
    }
    // A dirty directory can have regained exactly the same set of objects.
    // A changed native timestamp vetoes the cut; a matching timestamp alone does not establish it.
    for (const node of this.links.keys()) {
      if (!canContinue()) return 'STOPPED';
      try {
        this.assertDirectoryWitnessUnchanged(node);
      } catch {
        return 'CHANGED';
      }
      if (++checked % 256 === 0) await yieldToEventLoop();
    }
    return this.witnessChanged() ? 'CHANGED' : 'UNCHANGED';
  }

  witnessChanged(): boolean {
    const root = this.held[0]!.handle;
    try {
      return (
        (this.recursiveGeneration !== null && directoryScan.recursiveGeneration(root) !== this.recursiveGeneration) ||
        (this.links.size > 0 && directoryScan.sawChange(root))
      );
    } catch {
      return true;
    }
  }

  generationWitnesses(): IterableIterator<ObservedDirectory> {
    return this.generations.keys();
  }

  /** Identity drift vetoes deletion even without a generation capability. Neither proves a complete cut. */
  assertDirectoryWitnessUnchanged(node: ObservedDirectory): void {
    const handle = this.parent(node);
    if (!this.valid()) throw new Error('DIRECTORY_SCAN_DIRECTORY_IDENTITY_CHANGED');
    const weak = this.links.get(node);
    if (weak !== undefined && directoryScan.changeTime(handle) !== weak.changeTime) throw new Error('DIRECTORY_SCAN_DIRECTORY_CHANGED');
    const before = this.generations.get(node);
    if (before !== undefined && directoryScan.generation(handle) !== before) {
      throw new Error('DIRECTORY_SCAN_DIRECTORY_GENERATION_CHANGED');
    }
  }

  /** Positive evidence veto only: ENOENT here is not a complete namespace cut. */
  assertMissingPathNotReappeared(relativePath: string): void {
    if (this.witnessChanged()) throw new Error('DIRECTORY_SCAN_DIRECTORY_CHANGED');
    const parent = this.nearestParent(relativePath);
    const handle = this.parent(parent);
    // If an ancestor was absent from enumeration, its reappearance alone
    // invalidates this missing observation. Never follow an unobserved path.
    const leaf = relativePath.slice(parent.relativePath.length === 0 ? 0 : parent.relativePath.length + 1).split('/')[0]!;
    let absent = false;
    try {
      directoryScan.stat(handle, leaf);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      absent = true;
    }
    if (!absent || !this.valid()) throw new Error('DIRECTORY_SCAN_MISSING_OBSERVATION_CHANGED');
  }

  assertSourceLessReceiptCanBePruned(relativePath: string): void {
    const directory = this.directories.get(relativePath === '.' ? '' : relativePath);
    if (directory === undefined) {
      this.assertMissingPathNotReappeared(relativePath);
      return;
    }
    // A recovered directory has no file receipt once it can be enumerated.
    if (this.witnessChanged()) throw new Error('DIRECTORY_SCAN_DIRECTORY_CHANGED');
    this.assertDirectoryWitnessUnchanged(directory);
  }

  close(): void {
    while (this.held.length > 0) directoryScan.close(this.held.pop()!.handle);
  }
}
