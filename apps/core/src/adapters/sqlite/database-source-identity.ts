import { lstatSync, realpathSync } from 'node:fs';

interface DatabaseSourceIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export function databaseSourceIdentity(sourcePath: string): DatabaseSourceIdentity {
  if (sourcePath.length === 0) throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  try {
    const path = realpathSync.native(sourcePath);
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
    return Object.freeze({ path, dev: stat.dev, ino: stat.ino });
  } catch (cause) {
    throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID', { cause });
  }
}

export function assertDatabaseSourceIdentity(input: {
  readonly sourcePath: string;
  readonly expectedDev: string;
  readonly expectedIno: string;
}): DatabaseSourceIdentity {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(input.expectedDev) || !/^(?:0|[1-9][0-9]*)$/u.test(input.expectedIno)) {
    throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  }
  const identity = databaseSourceIdentity(input.sourcePath);
  if (identity.dev !== BigInt(input.expectedDev) || identity.ino !== BigInt(input.expectedIno)) {
    throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_CHANGED');
  }
  return identity;
}

export function assertDatabaseSourceIdentityUnchanged(identity: DatabaseSourceIdentity): void {
  assertDatabaseSourceIdentity({
    sourcePath: identity.path,
    expectedDev: identity.dev.toString(),
    expectedIno: identity.ino.toString(),
  });
}
