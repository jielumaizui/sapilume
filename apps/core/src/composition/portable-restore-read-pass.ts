import { SqlitePortableArchiveRelationshipIndex } from '../adapters/sqlite/portable-archive-relationship-index.js';
import { reserveOwnerOnlyRegularFile } from './fs-target-discipline.js';
import { PortableArchiveFileInventoryJournal, portableArchiveInventoryLeafNames, portableArchiveInventorySortLeafNames } from './portable-archive-files.js';
import { inspectPortableArchiveFile, type PortableArchiveFileIdentityV1 } from './portable-archive-file-identity.js';
import type { PortableArchiveInventoryJournal, PortableArchiveRelationshipIndex } from './portable-archive-semantic.js';
import { cleanupPortableScratchLeaf, createPortableScratchLeaf, type PortableScratchLeaf } from './portable-scratch-discipline.js';

const PREFIXES = ['restore-preview', 'restore-confirm', 'restore-stage'] as const;
type RestoreReadPass = (typeof PREFIXES)[number];

const invalid = (detail: string): Error => new Error(`PORTABLE_RESTORE_READ_INVALID: ${detail}`);

function ownedNames(prefix: RestoreReadPass): readonly string[] {
  const relation = `${prefix}-relations.sqlite`;
  return [
    ...portableArchiveInventoryLeafNames(prefix),
    ...portableArchiveInventorySortLeafNames([prefix]),
    relation,
    `${relation}-wal`,
    `${relation}-shm`,
    `${relation}-journal`,
  ];
}

/** One bounded, no-plaintext read pass; every derived index dies with its operation leaf. */
export async function runPortableRestoreReadPass<T>(input: {
  readonly dataDir: string;
  readonly operationId: string;
  readonly pass: RestoreReadPass;
  readonly requestedPath: string;
  readonly expectedIdentity?: PortableArchiveFileIdentityV1 | undefined;
  readonly sqliteBusyTimeoutMs: number;
  readonly consume: (input: {
    readonly chunks: AsyncIterable<Buffer>;
    readonly inventory: PortableArchiveInventoryJournal;
    readonly relationships: PortableArchiveRelationshipIndex;
  }) => Promise<T>;
}): Promise<{ readonly identity: PortableArchiveFileIdentityV1; readonly result: T }> {
  let scratch: PortableScratchLeaf | null = null;
  let relationships: SqlitePortableArchiveRelationshipIndex | null = null;
  let failure: unknown = null;
  try {
    scratch = createPortableScratchLeaf(input.dataDir, input.operationId, invalid);
    const inventory = new PortableArchiveFileInventoryJournal(scratch, invalid, input.pass);
    const relationFile = reserveOwnerOnlyRegularFile({
      parent: scratch.identity,
      leafName: `${input.pass}-relations.sqlite`,
      scratch: true,
      invalid,
    });
    relationships = SqlitePortableArchiveRelationshipIndex.open({
      path: relationFile.path,
      busyTimeoutMs: input.sqliteBusyTimeoutMs,
      fail: () => {
        throw invalid('relationship index');
      },
    });
    return await inspectPortableArchiveFile({
      requestedPath: input.requestedPath,
      expectedIdentity: input.expectedIdentity,
      consume: (chunks) => input.consume({ chunks, inventory, relationships: relationships! }),
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const cleanupFailures: unknown[] = [];
    if (relationships !== null) {
      try {
        relationships.close();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (scratch !== null) {
      try {
        cleanupPortableScratchLeaf({
          leaf: scratch,
          ownedLeafNames: ownedNames(input.pass),
          stabilizeLeafNames: [`${input.pass}-relations.sqlite-wal`, `${input.pass}-relations.sqlite-shm`, `${input.pass}-relations.sqlite-journal`],
          invalid,
        });
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(failure === null ? cleanupFailures : [failure, ...cleanupFailures], 'portable restore read cleanup failed');
    }
  }
}
