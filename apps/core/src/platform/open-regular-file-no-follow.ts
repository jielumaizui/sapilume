import { type BigIntStats, close, fstat, lstatSync, read, type Stats } from 'node:fs';
import { type NativeDirectoryScanHandle, secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';

function observedIdentity(path: string, requireSingleLink: boolean): BigIntStats {
  const observed = lstatSync(path, { bigint: true });
  if (!observed.isFile() || observed.isSymbolicLink() || (requireSingleLink && observed.nlink !== 1n) || observed.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`NO_FOLLOW_REGULAR_FILE_INVALID: ${path}`);
  }
  return observed;
}

function nativeOpen(path: string, requireSingleLink: boolean): number {
  const observed = observedIdentity(path, requireSingleLink);
  return secureNativeFiles.openRegularFileNoFollow(
    path,
    observed.dev,
    observed.ino,
    Number(observed.size),
    observed.mtimeNs,
    observed.ctimeNs,
    requireSingleLink,
  );
}

/** Root-anchored no-follow open. Windows rejects every reparse component in native code. */
export function openRegularFileNoFollowSync(path: string, requireSingleLink = true): number {
  return nativeOpen(path, requireSingleLink);
}

export interface NoFollowFileHandle {
  stat(): Promise<Stats>;
  statBigInt(): Promise<BigIntStats>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  close(): Promise<void>;
}

export function openRegularFileNoFollow(path: string, requireSingleLink = true): NoFollowFileHandle {
  return wrapDescriptor(nativeOpen(path, requireSingleLink));
}

/** Opens the enumerated identity relative to the still-held parent directory. */
export function openDirectoryRegularFile(
  parent: NativeDirectoryScanHandle,
  leaf: string,
  observed: { readonly dev: string; readonly ino: string; readonly byteLength: number; readonly mtimeNs: string; readonly ctimeNs: string },
): NoFollowFileHandle {
  return wrapDescriptor(
    secureNativeFiles.openRegularFileNoFollow(
      leaf,
      BigInt(observed.dev),
      BigInt(observed.ino),
      observed.byteLength,
      BigInt(observed.mtimeNs),
      BigInt(observed.ctimeNs),
      false,
      parent,
    ),
  );
}

function wrapDescriptor(descriptor: number): NoFollowFileHandle {
  let closing: Promise<void> | undefined;
  const held = (): number => {
    if (closing !== undefined) throw new Error('NO_FOLLOW_REGULAR_FILE_CLOSED');
    return descriptor;
  };
  return {
    stat: () => new Promise((resolve, reject) => fstat(held(), (error, value) => (error === null ? resolve(value) : reject(error)))),
    statBigInt: () => new Promise((resolve, reject) => fstat(held(), { bigint: true }, (error, value) => (error === null ? resolve(value) : reject(error)))),
    read: (buffer, offset, length, position) =>
      new Promise((resolve, reject) =>
        read(held(), buffer, offset, length, position, (error, bytesRead) => (error === null ? resolve({ bytesRead }) : reject(error))),
      ),
    close: () => {
      if (closing !== undefined) return closing;
      let resolveClose!: () => void;
      let rejectClose!: (reason: unknown) => void;
      closing = new Promise<void>((resolve, reject) => {
        resolveClose = resolve;
        rejectClose = reject;
      });
      // Publish closing before entering native code, including synchronous reentry.
      try {
        close(descriptor, (error) => (error === null ? resolveClose() : rejectClose(error)));
      } catch (error) {
        rejectClose(error);
      }
      return closing;
    },
  };
}
