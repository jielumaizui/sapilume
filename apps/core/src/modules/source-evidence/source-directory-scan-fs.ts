import { isUtf8 } from 'node:buffer';
import { type BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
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
    stats.size === BigInt(observed.byteLength) &&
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
  input.signal.throwIfAborted();
  if (Date.now() > input.deadlineAtMs) return { kind: 'DEADLINE' };
  if (
    !Number.isSafeInteger(input.maxBytes) ||
    input.maxBytes < 0 ||
    !Number.isSafeInteger(input.byteLength) ||
    input.byteLength < 0 ||
    input.byteLength > input.maxBytes
  )
    return { kind: 'ENTRY_DRIFT' };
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
    input.signal.throwIfAborted();
    if (Date.now() > input.deadlineAtMs) return { kind: 'DEADLINE' };
    if (before.size < 0n || before.size > BigInt(input.maxBytes) || !matchesObservedFile(before, input)) return { kind: 'ENTRY_DRIFT' };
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
    input.signal.throwIfAborted();
    if (Date.now() > input.deadlineAtMs) return { kind: 'DEADLINE' };
    await handle.close();
    const after = directoryScan.stat(input.parent, input.leaf);
    if (
      after.kind !== 'FILE' ||
      String(after.dev) !== input.dev ||
      String(after.ino) !== input.ino ||
      after.size !== BigInt(input.byteLength) ||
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
  readonly birthtimeNs?: string;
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
  readonly hardlinkWinners: ReadonlyMap<string, ObservedFile>;
  readonly foldDuplicates: number;
}

/** Enumerates from pinned identities; keeps only the current ancestry open. */
export async function enumerateDirectory(
  rootPath: string,
  deadlineAtMs: number,
  rootDev: string,
  rootIno: string,
  signal: AbortSignal,
  checkpoint: () => void = () => undefined,
  excludedRootLeaf?: string,
): Promise<DirectoryEnumeration> {
  const files: ObservedFile[] = [];
  const gaps: string[] = [];
  const unsupported: string[] = [];
  let foldDuplicates = 0;
  const seenKeys = new Set<string>();
  const seenInodes = new Map<string, ObservedFile>();
  const hardlinkWinners = new Map<string, ObservedFile>();
  const root: ObservedDirectory = { parent: null, name: rootPath, relativePath: '', dev: rootDev, ino: rootIno };
  let anchor: DirectoryScanAnchor;
  try {
    signal.throwIfAborted();
    anchor = new DirectoryScanAnchor(root);
  } catch {
    signal.throwIfAborted();
    return { anchor: null, files, gaps: ['.'], unsupported, hardlinkWinners, foldDuplicates };
  }
  const canContinue = (node: ObservedDirectory): boolean => {
    signal.throwIfAborted();
    if (Date.now() <= deadlineAtMs) return true;
    gaps.push(node.relativePath || '.');
    return false;
  };
  const names = async (node: ObservedDirectory): Promise<string[] | null> => {
    checkpoint();
    if (!canContinue(node)) return null;
    let handle: ReturnType<DirectoryScanAnchor['parent']>;
    try {
      handle = anchor.parent(node);
      anchor.recordGeneration(node);
    } catch {
      gaps.push(node.relativePath || '.');
      return null;
    }
    const entries: Array<string | Buffer> = [];
    for (;;) {
      let page: ReturnType<typeof directoryScan.page>;
      try {
        page = directoryScan.page(handle);
      } catch {
        anchor.discardIncompleteLinks(node);
        signal.throwIfAborted();
        gaps.push(node.relativePath || '.');
        return null;
      }
      if (!canContinue(node)) return null;
      if (page === null) break;
      for (const name of page) entries.push(name);
      await yieldToEventLoop();
      checkpoint();
      if (!canContinue(node)) return null;
    }
    if (!anchor.valid()) {
      gaps.push(node.relativePath || '.');
      return null;
    }
    if (!canContinue(node)) return null;
    // libuv sorts POSIX scandir entries by their raw bytes. Windows retains
    // native order. Sorting decoded UTF-16 names would change the winner of
    // hardlink and NFC collisions on POSIX.
    if (process.platform !== 'win32') entries.sort((a, b) => Buffer.compare(a as Buffer, b as Buffer));
    const decoded: string[] = [];
    let invalidName = false;
    for (const name of entries) {
      const text = typeof name === 'string' ? name : name.toString('utf8');
      if (/[\uD800-\uDFFF]/u.test(text) || (Buffer.isBuffer(name) && !isUtf8(name))) {
        // Receipt keys are Unicode text. Lossy encoding must never alias a
        // different U+FFFD name in SQLite or in a filesystem operation.
        invalidName = true;
      } else decoded.push(text);
    }
    if (invalidName) {
      anchor.discardIncompleteLinks(node);
      gaps.push(node.relativePath || '.');
    }
    return decoded;
  };
  type Frame = { node: ObservedDirectory; names: string[]; index: number };
  const stack: Frame[] = [];
  try {
    const rootNames = await names(root);
    checkpoint();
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
        anchor.discardIncompleteLinks(frame.node);
        gaps.push(relativePath);
        continue;
      }
      if (!canContinue(frame.node)) break;
      anchor.observeLink(frame.node, stats);
      if (frame.node === root && rawName === excludedRootLeaf && stats.kind === 'DIRECTORY') continue;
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
        checkpoint();
        if (childNames !== null) stack.push({ node, names: childNames, index: 0 });
      } else if (stats.kind === 'FILE') {
        const inodeKey = `${stats.dev}:${stats.ino}`;
        const winner = seenInodes.get(inodeKey);
        if (winner !== undefined) {
          unsupported.push(relativePath);
          hardlinkWinners.set(relativePath, winner);
        } else {
          const observed = {
            relativePath,
            parent: frame.node,
            leaf: rawName,
            dev: String(stats.dev),
            ino: String(stats.ino),
            byteLength: Number(stats.size),
            mtimeNs: String(stats.mtimeNs),
            ctimeNs: String(stats.ctimeNs),
            ...(stats.birthtimeNs === undefined ? {} : { birthtimeNs: stats.birthtimeNs.toString() }),
          };
          files.push(observed);
          seenInodes.set(inodeKey, observed);
        }
      } else unsupported.push(relativePath);
      sinceYield += 1;
      if (sinceYield === 256) {
        sinceYield = 0;
        await yieldToEventLoop();
        checkpoint();
      }
    }
    return { anchor, files, gaps, unsupported, hardlinkWinners, foldDuplicates };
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

/** Bounded preview using the same pinned no-follow owner as directory ingestion. */
export async function previewDirectoryTree(input: {
  readonly rootPath: string;
  readonly rootDev: string;
  readonly rootIno: string;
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
  input.signal?.throwIfAborted();
  const root: ObservedDirectory = { parent: null, name: input.rootPath, relativePath: '', dev: input.rootDev, ino: input.rootIno };
  let anchor: DirectoryScanAnchor;
  try {
    anchor = new DirectoryScanAnchor(root);
  } catch {
    input.signal?.throwIfAborted();
    counts.unreadableDirectories += 1;
    return counts;
  }
  type Frame = { node: ObservedDirectory; page: readonly (string | Buffer)[]; index: number };
  const stack: Frame[] = [{ node: root, page: [], index: 0 }];
  let visited = 0;
  try {
    while (stack.length > 0) {
      input.signal?.throwIfAborted();
      const frame = stack.at(-1)!;
      if (visited >= input.maxEntries) {
        counts.truncated = true;
        break;
      }
      try {
        const handle = anchor.parent(frame.node);
        if (!anchor.valid()) throw new Error('DIRECTORY_SCAN_ANCESTOR_CHANGED');
        if (frame.index >= frame.page.length) {
          const page = directoryScan.page(handle);
          input.signal?.throwIfAborted();
          if (!anchor.valid()) throw new Error('DIRECTORY_SCAN_ANCESTOR_CHANGED');
          if (page === null) {
            stack.pop();
            continue;
          }
          frame.page = page;
          frame.index = 0;
          await yieldToEventLoop();
          continue;
        }
        const rawName = frame.page[frame.index++]!;
        visited += 1;
        const name = typeof rawName === 'string' ? rawName : rawName.toString('utf8');
        if (/[\uD800-\uDFFF]/u.test(name) || (Buffer.isBuffer(rawName) && !Buffer.from(name).equals(rawName))) {
          counts.unsupportedFiles += 1;
          continue;
        }
        const stats = directoryScan.stat(handle, name);
        input.signal?.throwIfAborted();
        if (!anchor.valid()) throw new Error('DIRECTORY_SCAN_ANCESTOR_CHANGED');
        if (stats.kind === 'DIRECTORY') {
          counts.totalDirectories += 1;
          stack.push({ node: { parent: frame.node, name, relativePath: '', dev: String(stats.dev), ino: String(stats.ino) }, page: [], index: 0 });
        } else if (stats.kind === 'FILE') {
          counts.totalFiles += 1;
          const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
          if (extension === undefined || !input.supportedExtensions.has(extension)) counts.unsupportedFiles += 1;
          else if (Number(stats.size) > input.maxBytes) counts.oversizeFiles += 1;
          else counts.supportedFiles += 1;
        } else counts.unsupportedFiles += 1;
      } catch {
        input.signal?.throwIfAborted();
        counts.unreadableDirectories += 1;
        stack.pop();
      }
    }
    return counts;
  } finally {
    anchor.close();
  }
}
