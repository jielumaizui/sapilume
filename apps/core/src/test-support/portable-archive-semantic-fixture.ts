import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlitePortableArchiveRelationshipIndex } from '../adapters/sqlite/portable-archive-relationship-index.js';
import type {
  PortableContentRestoreWritePort,
  PortableOwnerId,
  PortableOwnerRecord,
  PortableOwnerRestoreRecord,
  PortableOwnerRestoreWritePort,
} from '../composition/portable-owner-records.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { portableOwnerRecord as ownerRecord } from './portable-archive-test-support.js';

export class MemoryRestoreTarget implements PortableOwnerRestoreWritePort {
  readonly records: PortableOwnerRestoreRecord[] = [];
  constructor(readonly ownerId: PortableOwnerId) {}
  writeRecord(record: PortableOwnerRestoreRecord): void {
    this.records.push(record);
  }
}

export class MemoryContentTarget implements PortableContentRestoreWritePort {
  readonly ownerId = 'source-evidence' as const;
  readonly values = new Map<string, Buffer>();
  private active: { id: string; bytes: Buffer[] } | null = null;
  beginContent(contentId: string): void {
    this.active = { id: contentId, bytes: [] };
  }
  writeContent(chunk: Uint8Array): void {
    this.active?.bytes.push(Buffer.from(chunk));
  }
  finishContent(): void {
    if (this.active === null) throw new Error('missing active content');
    this.values.set(this.active.id, Buffer.concat(this.active.bytes));
    this.active = null;
  }
}

/** Each suite owns its temporary relation databases; callers close each index before cleanup. */
export function createPortableSemanticFixture() {
  const relationshipRoots: string[] = [];

  function sqliteRelationships(): SqlitePortableArchiveRelationshipIndex {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-semantic-relations-'));
    relationshipRoots.push(root);
    const path = join(root, 'relations.sqlite');
    writeFileSync(path, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return SqlitePortableArchiveRelationshipIndex.open({
      path,
      busyTimeoutMs: 1_000,
      fail: () => {
        throw new Error('portable semantic relationship index rejected');
      },
    });
  }

  function cleanup(): void {
    productionResourceCleanupPolicy.run(
      'portable semantic fixture cleanup failed',
      relationshipRoots.map(() => () => rmSync(relationshipRoots.pop()!, { recursive: true, force: true })),
    );
  }

  return { sqliteRelationships, cleanup };
}

export function sourceRecord(): PortableOwnerRecord {
  const body = {
    createdAtMs: 1,
    lifecycleState: 'ACTIVE',
    originAlias: 'a'.repeat(43),
    sourceGeneration: 1,
    sourceId: 'source-1',
    sourceKind: 'FILE',
    userId: 'user-1',
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'SOURCE',
    ordinal: 3,
    tuple: ['source-1'],
    body,
  });
}

export function sourceOrganization(): PortableOwnerRecord {
  const body = {
    displayName: 'Source 1',
    folderId: null,
    organizationRevision: 1,
    sourceId: 'source-1',
    updatedAtMs: 1,
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'ORGANIZATION',
    ordinal: 1,
    tuple: ['source-1'],
    body,
  });
}

export function sourceRevision(): PortableOwnerRecord {
  const body = {
    capturedAtMs: 1,
    committedAtMs: 1,
    completeness: 'COMPLETE',
    contentId: 'content-1',
    deletionGenerationObserved: 0,
    occurredAtMs: 1,
    originAlias: 'a'.repeat(43),
    parentSourceRevisionId: null,
    revisionKind: 'FILE_IMPORTED',
    revisionSeq: 1,
    sourceId: 'source-1',
    sourceRevisionId: 'source-revision-1',
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'SOURCE_REVISION',
    ordinal: 4,
    tuple: ['source-revision-1'],
    body,
    contentRefs: ['content-1'],
  });
}

export function portableOrigin(): PortableOwnerRecord {
  const body = {
    agentType: null,
    captureOrigin: null,
    fidelity: 'CANONICAL',
    originAlias: 'a'.repeat(43),
    originClass: 'FILE',
    readerVersion: null,
    sourceKind: 'FILE',
    surface: null,
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'PORTABLE_ORIGIN',
    ordinal: 2,
    tuple: ['a'.repeat(43)],
    body,
  });
}
