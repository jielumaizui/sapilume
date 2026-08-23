import { fstat, fstatSync, lstatSync, read, type BigIntStats, type Stats } from 'node:fs';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';

function observedIdentity(path: string, requireSingleLink: boolean): BigIntStats {
  const observed = lstatSync(path, { bigint: true });
  if (!observed.isFile() || observed.isSymbolicLink() || (requireSingleLink && observed.nlink !== 1n) || observed.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`NO_FOLLOW_REGULAR_FILE_INVALID: ${path}`);
  }
  return observed;
}

function nativeOpen(path: string, requireSingleLink: boolean): number {
  const observed = observedIdentity(path, requireSingleLink);
  return secureNativeFiles.openRegularFileNoFollow(path, observed.dev, observed.ino, Number(observed.size), observed.mtimeNs, requireSingleLink);
}

/** Root-anchored no-follow open. Windows rejects every reparse component in native code. */
export function openRegularFileNoFollowSync(path: string, requireSingleLink = true): number {
  return nativeOpen(path, requireSingleLink);
}

export function closeRegularFileNoFollowSync(descriptor: number): void {
  secureNativeFiles.closeDescriptor(descriptor);
}

export interface NoFollowFileHandle {
  stat(): Promise<Stats>;
  statBigInt(): Promise<BigIntStats>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  close(): Promise<void>;
}

export function openRegularFileNoFollow(path: string, requireSingleLink = true): NoFollowFileHandle {
  const descriptor = nativeOpen(path, requireSingleLink);
  let closed = false;
  const held = (): number => {
    if (closed) throw new Error('NO_FOLLOW_REGULAR_FILE_CLOSED');
    return descriptor;
  };
  return {
    stat: () => new Promise((resolve, reject) => fstat(held(), (error, value) => (error === null ? resolve(value) : reject(error)))),
    statBigInt: () => new Promise((resolve, reject) => fstat(held(), { bigint: true }, (error, value) => (error === null ? resolve(value) : reject(error)))),
    read: (buffer, offset, length, position) =>
      new Promise((resolve, reject) =>
        read(held(), buffer, offset, length, position, (error, bytesRead) => (error === null ? resolve({ bytesRead }) : reject(error))),
      ),
    close: () =>
      new Promise((resolve, reject) => {
        if (closed) return resolve();
        closed = true;
        try {
          secureNativeFiles.closeDescriptor(descriptor);
          resolve();
        } catch (error) {
          reject(error);
        }
      }),
  };
}

export function assertNoFollowDescriptorIdentity(descriptor: number, expected: BigIntStats): void {
  const opened = fstatSync(descriptor, { bigint: true });
  if (opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size !== expected.size || opened.mtimeNs !== expected.mtimeNs) {
    closeRegularFileNoFollowSync(descriptor);
    throw new Error('NO_FOLLOW_REGULAR_FILE_CHANGED');
  }
}
