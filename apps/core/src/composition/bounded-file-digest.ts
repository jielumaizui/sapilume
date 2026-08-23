import { createHash } from 'node:crypto';
import { fstatSync, lstatSync, readSync } from 'node:fs';
import { closeRegularFileNoFollowSync, openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';

export interface BoundedRegularFileDigest {
  readonly bytes: number;
  readonly sha256: string;
}

/** Hashes one identity-pinned, single-link regular file without following links. */
export function hashBoundedRegularFileNoFollow(path: string, maximumBytes: number, invalid: (detail: string) => Error): BoundedRegularFileDigest {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) throw invalid('regular file byte bound is invalid');
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximumBytes)) {
    throw invalid('target is not one bounded single-link regular file');
  }
  const descriptor = openRegularFileNoFollowSync(path);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs)
      throw invalid('regular file changed while opening');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    try {
      for (let position = 0n; position < opened.size; ) {
        const length = Number(opened.size - position > BigInt(buffer.length) ? BigInt(buffer.length) : opened.size - position);
        const bytes = readSync(descriptor, buffer, 0, length, Number(position));
        if (bytes <= 0) throw invalid('regular file read stalled');
        hash.update(buffer.subarray(0, bytes));
        position += BigInt(bytes);
      }
    } finally {
      buffer.fill(0);
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs)
      throw invalid('regular file changed while hashing');
    return Object.freeze({ bytes: Number(opened.size), sha256: hash.digest('hex') });
  } finally {
    closeRegularFileNoFollowSync(descriptor);
  }
}
