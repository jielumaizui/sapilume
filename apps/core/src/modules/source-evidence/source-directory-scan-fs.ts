import { type BigIntStats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type NoFollowFileHandle, openRegularFileNoFollow } from '../../platform/open-regular-file-no-follow.js';
import type { DirectoryFileReadResult, DirectoryRootReadResult } from './source-directory-contract.js';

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

function matchesObservedPath(stats: BigIntStats, observed: { dev: string; ino: string; byteLength: number }): boolean {
  return stats.isFile() && String(stats.dev) === observed.dev && String(stats.ino) === observed.ino && Number(stats.size) === observed.byteLength;
}

/**
 * Reads exactly the enumerated byte length from one no-follow file descriptor.
 * The opened identity and post-close path identity must equal the enumeration.
 * Windows also replays the bounded content from the same descriptor because
 * its path timestamps may remain stale after another writer closes.
 */
export async function readDirectoryFileAtCut(
  input: {
    readonly absolutePath: string;
    readonly dev: string;
    readonly ino: string;
    readonly byteLength: number;
    readonly mtimeNs: string;
    readonly ctimeNs: string;
    readonly deadlineAtMs: number;
    readonly signal: AbortSignal;
  },
  afterChunk: (chunkIndex: number) => void = () => undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<DirectoryFileReadResult> {
  let handle: NoFollowFileHandle;
  try {
    // Hard-link multiplicity is classified by the Source scan owner so the
    // second path becomes TERMINAL_UNSUPPORTED rather than an unreadable gap.
    handle = openRegularFileNoFollow(input.absolutePath, false);
  } catch {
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
    const after = await lstat(input.absolutePath, { bigint: true }).catch(() => null);
    if (after === null || !(platform === 'win32' ? matchesObservedPath(after, input) : matchesObservedFile(after, input))) {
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
  /** Raw filesystem name segments (never normalized); every fs call joins these. */
  readonly rawSegments: readonly string[];
  readonly dev: string;
  readonly ino: string;
  readonly byteLength: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export interface DirectoryEnumeration {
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

/**
 * Recursively observes one bound root. Every filesystem touch uses raw name
 * segments; only receipt keys are NFC-normalized. A directory is re-lstated
 * after its listing so a mid-scan swap (e.g. replaced by a symlink out of the
 * tree) discards the listing as a blocking gap instead of importing foreign
 * content. Enumeration stops at the frozen scan deadline as a gap.
 */
export async function enumerateDirectory(
  rootPath: string,
  deadlineAtMs: number,
  rootDev: string | null,
  rootIno: string | null,
  signal: AbortSignal,
): Promise<DirectoryEnumeration> {
  const files: ObservedFile[] = [];
  const gaps: string[] = [];
  const unsupported: string[] = [];
  let foldDuplicates = 0;
  const seenKeys = new Set<string>();
  const seenInodes = new Set<string>();

  const walk = async (
    absoluteDirectory: string,
    rawPrefix: readonly string[],
    nfcPrefix: string,
    directoryDev: string | null,
    directoryIno: string | null,
  ): Promise<void> => {
    const receiptKey = nfcPrefix === '' ? '.' : nfcPrefix;
    const canContinue = (): boolean => {
      signal.throwIfAborted();
      if (Date.now() <= deadlineAtMs) return true;
      gaps.push(receiptKey);
      return false;
    };
    if (!canContinue()) return;
    let dirents: import('node:fs').Dirent[];
    try {
      dirents = await readdir(absoluteDirectory, { withFileTypes: true });
    } catch {
      signal.throwIfAborted();
      // Permission loss or an interrupted enumeration is a blocking gap:
      // the ScanCut is incomplete, so nothing observed through it may delete.
      gaps.push(receiptKey);
      return;
    }
    if (!canContinue()) return;
    const after = await lstat(absoluteDirectory, { bigint: true }).catch(() => null);
    if (!canContinue()) return;
    if (
      after === null ||
      !after.isDirectory() ||
      (directoryDev !== null && String(after.dev) !== directoryDev) ||
      (directoryIno !== null && String(after.ino) !== directoryIno)
    ) {
      gaps.push(receiptKey);
      return;
    }
    for (const dirent of dirents) {
      if (!canContinue()) return;
      const rawName = dirent.name;
      const nfcName = rawName.normalize('NFC');
      const relativePath = nfcPrefix === '' ? nfcName : `${nfcPrefix}/${nfcName}`;
      const stats = await lstat(join(absoluteDirectory, rawName), { bigint: true }).catch(() => null);
      if (!canContinue()) return;
      if (stats === null) {
        gaps.push(relativePath);
        continue;
      }
      if (stats.isDirectory()) {
        if (seenKeys.has(relativePath)) {
          foldDuplicates += 1;
          continue;
        }
        seenKeys.add(relativePath);
        await walk(join(absoluteDirectory, rawName), [...rawPrefix, rawName], relativePath, String(stats.dev), String(stats.ino));
      } else if (stats.isFile()) {
        if (seenKeys.has(relativePath)) {
          foldDuplicates += 1;
          continue;
        }
        seenKeys.add(relativePath);
        const inodeKey = `${stats.dev}:${stats.ino}`;
        if (seenInodes.has(inodeKey)) {
          unsupported.push(relativePath);
          continue;
        }
        seenInodes.add(inodeKey);
        files.push({
          relativePath,
          rawSegments: [...rawPrefix, rawName],
          dev: String(stats.dev),
          ino: String(stats.ino),
          byteLength: Number(stats.size),
          mtimeNs: stats.mtimeNs.toString(),
          ctimeNs: stats.ctimeNs.toString(),
        });
      } else {
        unsupported.push(relativePath);
      }
    }
  };
  await walk(rootPath, [], '', rootDev, rootIno);
  return { files, gaps, unsupported, foldDuplicates };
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
