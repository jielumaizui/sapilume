import { type BigIntStats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { directoryScan } from '../../platform/directory-scan.js';
import { type NoFollowFileHandle, openDirectoryRegularFile } from '../../platform/open-regular-file-no-follow.js';
import type { DirectoryFileReadPort, DirectoryFileReadResult, DirectoryRootReadResult } from './source-directory-contract.js';
import { DirectoryScanAnchor, type ObservedDirectory } from './source-directory-scan-anchor.js';

const DIRECTORY_READ_CHUNK_BYTES = 64 * 1024;

export async function readDirectoryRootAtCut(rootPath: string): Promise<DirectoryRootReadResult> {
  const stats = await lstat(rootPath, { bigint: true }).catch(() => null);
  return stats === null || !stats.isDirectory() ? { kind: 'UNAVAILABLE' } : { kind: 'DIRECTORY', dev: String(stats.dev), ino: String(stats.ino) };
}

function matchesObservedFile(stats: BigIntStats, observed: { dev: string; ino: string; byteLength: number; mtimeNs: string; ctimeNs: string }): boolean {
  return (
    stats.isFile() &&
    String(stats.dev) === observed.dev &&
    String(stats.ino) === observed.ino &&
    Number(stats.size) === observed.byteLength &&
    stats.mtimeNs.toString() === observed.mtimeNs &&
    stats.ctimeNs.toString() === observed.ctimeNs
  );
}

/**
 * Reads exactly the enumerated byte length from one no-follow file descriptor.
 * The opened identity and post-close parent-relative identity must equal the enumeration.
 * Windows also replays the bounded content from the same descriptor because
 * its path timestamps may remain stale after another writer closes.
 */
export async function readDirectoryFileAtCut(
  input: Parameters<DirectoryFileReadPort['read']>[0],
  afterChunk: (chunkIndex: number) => void = () => undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<DirectoryFileReadResult> {
  let handle: NoFollowFileHandle;
  try {
    // Hard-link multiplicity is classified by the Source scan owner so the
    // second path becomes TERMINAL_UNSUPPORTED rather than an unreadable gap.
    handle = openDirectoryRegularFile(input.parent.native, input.leaf, input);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'CONNECTOR_PATH_CHANGED') return { kind: 'ENTRY_DRIFT' };
    return { kind: 'UNREADABLE' };
  }
  try {
    const before = await handle.statBigInt();
    if (!matchesObservedFile(before, input)) return { kind: 'ENTRY_DRIFT' };
    const bytes = Buffer.allocUnsafe(input.byteLength);
    let offset = 0;
    let chunkIndex = 0;
    while (offset < bytes.byteLength) {
      input.signal.throwIfAborted();
      if (Date.now() > input.deadlineAtMs) return { kind: 'DEADLINE' };
      const length = Math.min(DIRECTORY_READ_CHUNK_BYTES, bytes.byteLength - offset);
      const { bytesRead } = await handle.read(bytes, offset, length, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      afterChunk(chunkIndex);
      chunkIndex += 1;
    }
    if (offset !== input.byteLength) return { kind: 'ENTRY_DRIFT' };
    if (platform === 'win32') {
      const verification = Buffer.allocUnsafe(Math.min(DIRECTORY_READ_CHUNK_BYTES, bytes.byteLength));
      let verified = 0;
      while (verified < bytes.byteLength) {
        input.signal.throwIfAborted();
        if (Date.now() > input.deadlineAtMs) return { kind: 'DEADLINE' };
        const length = Math.min(verification.byteLength, bytes.byteLength - verified);
        const { bytesRead } = await handle.read(verification, 0, length, verified);
        if (bytesRead !== length || verification.compare(bytes, verified, verified + length, 0, length) !== 0) {
          return { kind: 'ENTRY_DRIFT' };
        }
        verified += bytesRead;
      }
    }
    await handle.close();
    const after = directoryScan.stat(input.parent, input.leaf);
    if (
      after.kind !== 'FILE' ||
      String(after.dev) !== input.dev ||
      String(after.ino) !== input.ino ||
      Number(after.size) !== input.byteLength ||
      (platform !== 'win32' && (String(after.mtimeNs) !== input.mtimeNs || String(after.ctimeNs) !== input.ctimeNs))
    ) {
      return { kind: 'ENTRY_DRIFT' };
    }
    return { kind: 'STABLE', bytes };
  } catch {
    input.signal.throwIfAborted();
    return { kind: 'UNREADABLE' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** One regular file observed inside a ScanCut. */
export interface ObservedFile {
  /** NFC-normalized '/'-joined receipt key; every se_directory_entries row uses it. */
  readonly relativePath: string;
  readonly parent: ObservedDirectory;
  readonly leaf: string;
  readonly dev: string;
  readonly ino: string;
  readonly byteLength: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export interface DirectoryEnumeration {
  readonly anchor: DirectoryScanAnchor | null;
  readonly files: ObservedFile[];
  /** NFC receipt keys that could not be listed or statted ('.' marks the root). */
  readonly gaps: readonly string[];
  /**
   * Symlinks and other non-regular entries (never followed: lstat rejects
   * reparse), plus the second and later paths sharing one device/inode pair
   * inside this ScanCut (a hardlink tail is a deterministic non-import, not a
   * gap). Paths whose raw name folds onto an already-seen NFC receipt key are
   * only counted: the canonical key's own receipt speaks for them.
   */
  readonly unsupported: readonly string[];
  readonly foldDuplicates: number;
}

/** Enumerates from pinned identities; keeps only the current ancestry open. */
export async function enumerateDirectory(
  rootPath: string,
  deadlineAtMs: number,
  rootDev: string,
  rootIno: string,
  signal: AbortSignal,
): Promise<DirectoryEnumeration> {
  const files: ObservedFile[] = [];
  const gaps: string[] = [];
  const unsupported: string[] = [];
  let foldDuplicates = 0;
  const seenKeys = new Set<string>();
  const seenInodes = new Set<string>();
  const root: ObservedDirectory = { parent: null, name: rootPath, relativePath: '', dev: rootDev, ino: rootIno };
  let anchor: DirectoryScanAnchor;
  try {
    signal.throwIfAborted();
    anchor = new DirectoryScanAnchor(root);
  } catch {
    signal.throwIfAborted();
    return { anchor: null, files, gaps: ['.'], unsupported, foldDuplicates };
  }
  const canContinue = (node: ObservedDirectory): boolean => {
    signal.throwIfAborted();
    if (Date.now() <= deadlineAtMs) return true;
    gaps.push(node.relativePath || '.');
    return false;
  };
  const names = async (node: ObservedDirectory): Promise<string[] | null> => {
    try {
      if (!canContinue(node)) return null;
      const handle = anchor.parent(node);
      const entries: Array<string | Buffer> = [];
      for (;;) {
        const page = directoryScan.page(handle);
        if (!canContinue(node)) return null;
        if (page === null) break;
        for (const name of page) entries.push(name);
        await yieldToEventLoop();
        if (!canContinue(node)) return null;
      }
      if (!anchor.valid()) throw new Error('DIRECTORY_SCAN_ANCESTOR_CHANGED');
      if (!canContinue(node)) return null;
      // libuv sorts POSIX scandir entries by their raw bytes. Windows retains
      // native order. Sorting decoded UTF-16 names would change the winner of
      // hardlink and NFC collisions on POSIX.
      if (process.platform !== 'win32') entries.sort((a, b) => Buffer.compare(a as Buffer, b as Buffer));
      const decoded: string[] = [];
      let invalidName = false;
      for (const name of entries) {
        const text = typeof name === 'string' ? name : name.toString('utf8');
        if (/[\uD800-\uDFFF]/u.test(text) || (Buffer.isBuffer(name) && !Buffer.from(text).equals(name))) {
          // Receipt keys are Unicode text. Lossy encoding must never alias a
          // different U+FFFD name in SQLite or in a filesystem operation.
          invalidName = true;
        } else decoded.push(text);
      }
      if (invalidName) gaps.push(node.relativePath || '.');
      return decoded;
    } catch {
      signal.throwIfAborted();
      gaps.push(node.relativePath || '.');
      return null;
    }
  };
  type Frame = { node: ObservedDirectory; names: string[]; index: number };
  const stack: Frame[] = [];
  try {
    const rootNames = await names(root);
    if (rootNames !== null) stack.push({ node: root, names: rootNames, index: 0 });
    let sinceYield = 0;
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      if (!canContinue(frame.node)) break;
      const rawName = frame.names[frame.index++];
      if (rawName === undefined) {
        stack.pop();
        continue;
      }
      const nfcName = rawName.normalize('NFC');
      const relativePath = frame.node.relativePath === '' ? nfcName : `${frame.node.relativePath}/${nfcName}`;
      let stats: ReturnType<typeof directoryScan.stat>;
      try {
        stats = directoryScan.stat(anchor.parent(frame.node), rawName);
      } catch {
        gaps.push(relativePath);
        continue;
      }
      if (!canContinue(frame.node)) break;
      if (stats.kind === 'DIRECTORY' || stats.kind === 'FILE') {
        if (seenKeys.has(relativePath)) {
          foldDuplicates += 1;
          continue;
        }
        seenKeys.add(relativePath);
      }
      if (stats.kind === 'DIRECTORY') {
        const node: ObservedDirectory = {
          parent: frame.node,
          name: rawName,
          relativePath,
          dev: String(stats.dev),
          ino: String(stats.ino),
        };
        anchor.directories.set(relativePath, node);
        const childNames = await names(node);
        if (childNames !== null) stack.push({ node, names: childNames, index: 0 });
      } else if (stats.kind === 'FILE') {
        const inodeKey = `${stats.dev}:${stats.ino}`;
        if (seenInodes.has(inodeKey)) unsupported.push(relativePath);
        else {
          seenInodes.add(inodeKey);
          files.push({
            relativePath,
            parent: frame.node,
            leaf: rawName,
            dev: String(stats.dev),
            ino: String(stats.ino),
            byteLength: Number(stats.size),
            mtimeNs: String(stats.mtimeNs),
            ctimeNs: String(stats.ctimeNs),
          });
        }
      } else unsupported.push(relativePath);
      sinceYield += 1;
      if (sinceYield === 256) {
        sinceYield = 0;
        await yieldToEventLoop();
      }
    }
    return { anchor, files, gaps, unsupported, foldDuplicates };
  } catch (error) {
    anchor.close();
    throw error;
  }
}
export interface DirectoryTreePreview {
  readonly totalFiles: number;
  readonly totalDirectories: number;
  readonly supportedFiles: number;
  readonly unsupportedFiles: number;
  readonly oversizeFiles: number;
  readonly unreadableDirectories: number;
  readonly truncated: boolean;
}

/**
 * Bounded read-only statistics for one candidate root: same no-follow lstat
 * discipline as the scan enumeration, but counting stops at `maxEntries` and
 * the result carries counters only — never names or content.
 */
export async function previewDirectoryTree(input: {
  readonly rootPath: string;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly supportedExtensions: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}): Promise<DirectoryTreePreview> {
  const counts = {
    totalFiles: 0,
    totalDirectories: 0,
    supportedFiles: 0,
    unsupportedFiles: 0,
    oversizeFiles: 0,
    unreadableDirectories: 0,
    truncated: false,
  };
  let visited = 0;
  const walk = async (absoluteDirectory: string): Promise<void> => {
    input.signal?.throwIfAborted();
    let dirents: import('node:fs').Dirent[];
    try {
      dirents = await readdir(absoluteDirectory, { withFileTypes: true });
    } catch {
      input.signal?.throwIfAborted();
      counts.unreadableDirectories += 1;
      return;
    }
    input.signal?.throwIfAborted();
    for (const dirent of dirents) {
      input.signal?.throwIfAborted();
      if (visited >= input.maxEntries) {
        counts.truncated = true;
        return;
      }
      visited += 1;
      const stats = await lstat(join(absoluteDirectory, dirent.name), { bigint: true }).catch(() => null);
      input.signal?.throwIfAborted();
      if (stats === null) {
        counts.unreadableDirectories += dirent.isDirectory() ? 1 : 0;
        counts.unsupportedFiles += dirent.isDirectory() ? 0 : 1;
        continue;
      }
      if (stats.isDirectory()) {
        counts.totalDirectories += 1;
        await walk(join(absoluteDirectory, dirent.name));
        input.signal?.throwIfAborted();
        if (counts.truncated) return;
        continue;
      }
      if (!stats.isFile()) {
        counts.unsupportedFiles += 1;
        continue;
      }
      counts.totalFiles += 1;
      const extension = /\.([a-z0-9]+)$/i.exec(dirent.name)?.[1]?.toLowerCase();
      if (extension === undefined || !input.supportedExtensions.has(extension)) {
        counts.unsupportedFiles += 1;
      } else if (Number(stats.size) > input.maxBytes) {
        counts.oversizeFiles += 1;
      } else {
        counts.supportedFiles += 1;
      }
    }
  };
  await walk(input.rootPath);
  return counts;
}
