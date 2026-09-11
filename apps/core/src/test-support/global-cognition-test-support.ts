import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultMigrationsDir } from '../composition/paths.js';
import { CognitionAdmissionPolicy } from '../modules/cognition/cognition-admission-policy.js';
import { CognitionOrganization, CognitionOrganizationCursorInvalid } from '../modules/cognition/cognition-organization.js';
import { CognitionOrganizationConflict, CognitionOrganizationInvalid } from '../modules/cognition/cognition-organization-contract.js';
import type { CognitionDependencies } from '../modules/cognition/cognition-dependencies.js';
import { CognitionStateCorrupt } from '../modules/cognition/cognition-contract.js';
import { COGNITION_RELATION_TYPES, COGNITION_TYPES, type ApplicabilityProfile } from '../modules/cognition/cognition-domain-contract.js';
import { isStrictApplicabilityNarrowing } from '../modules/cognition/cognition-relation-policy.js';
import type { AdmittedInterpretation, CognitionOrchestrationOwnerPort } from '../modules/cognition/cognition-orchestration-internals.js';
import { digestOfStatement } from '../modules/cognition/cognition-orchestration-internals.js';
import type { CognitionSourceProvenancePolicy } from '../modules/cognition/cognition-source-provenance-policy.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { CognitionOrganizationStore } from '../adapters/sqlite/cognition-organization-store.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { CognitionWorkshopStore } from '../adapters/sqlite/cognition-workshop-store.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

export const broadApplicability: ApplicabilityProfile = {
  summary: 'all coding work',
  activities: ['coding', 'review'],
  objects: [],
  toolsTechnologies: [],
  environments: [],
  audiences: [],
};

export function insertApplyingOperation(repository: SqliteCognitionRepository, operationId: string): void {
  repository.insertOperation({
    operationId,
    operationKind: 'INTERPRETATION',
    triggerId: 'trigger-1',
    state: 'applying',
    inputDigest: 'input-digest',
    permissionSnapshot: null,
    interpretationRounds: 1,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: `claim-${operationId.replace(/^operation-/u, '')}`,
    claimedAtMs: 1,
    leaseUntilMs: 10,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs: 1,
    updatedAtMs: 1,
    terminalAtMs: null,
  });
}

export function createGlobalCognitionTestHarness() {
  const directories: string[] = [];
  const databases: SqliteDatabase[] = [];
  const setup = () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-cognition-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO se_sources
      (source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms)
      VALUES ('source-1', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source-origin'),
    );
    database.run(
      `INSERT INTO se_content_objects
      (content_id, sha256, byte_length, payload, created_at_ms) VALUES ('content-1', ?, 4, ?, 1)`,
      createHash('sha256').update('test').digest('hex'),
      Buffer.from('test'),
    );
    database.run(`INSERT INTO se_source_revisions
      (source_revision_id, source_id, revision_seq, revision_kind, completeness, content_id,
       permission_generation_observed, deletion_generation_observed, committed_at_ms)
      VALUES ('source-revision-1', 'source-1', 1, 'FILE_IMPORTED', 'COMPLETE', 'content-1', 0, 0, 1)`);
    database.run(`INSERT INTO se_evidence
      (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
      VALUES ('evidence-1', 'source-revision-1', 'DOCUMENT', 0, 1)`);
    database.run(
      `INSERT INTO se_evidence_spans
      (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, created_at_ms)
      VALUES ('span-1', 'evidence-1', 0, 4, ?, 1)`,
      createHash('sha256').update('test').digest('hex'),
    );
    const readModels = new ReadModelStore(database);
    const repository = new SqliteCognitionRepository(database, readModels);
    const organizationRepository = new CognitionOrganizationStore(database, readModels);
    const workshopRepository = new CognitionWorkshopStore(database, repository);
    repository.insertTrigger({
      triggerId: 'trigger-1',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: 'source-revision-1',
      observedDeletionGeneration: 0,
      processorVersion: 'global-cognition-test-v1',
      priority: 1,
      createdAtMs: 1,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    insertApplyingOperation(repository, 'operation-1');
    return { database, repository, organizationRepository, workshopRepository };
  };
  const cleanup = (): void => {
    productionResourceCleanupPolicy.run('global cognition fixture cleanup failed', [
      ...databases.map(() => () => databases.pop()!.close()),
      ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
    ]);
  };
  return { cleanup, setup };
}

export function contextWatermark(database: SqliteDatabase): number {
  return database.get<{ context_watermark: number }>('SELECT context_watermark FROM cg_owner_state WHERE owner_id = 1')!.context_watermark;
}

export function sourceDeletionSnapshot(repository: SqliteCognitionRepository, sourceRevisionIds: readonly string[]) {
  let watermark: number | null = null;
  let afterRevisionId: string | null = null;
  let count = 0;
  for (;;) {
    const page = repository.scanExclusiveSourceDeletionCandidates({ sourceRevisionIds, afterRevisionId, limit: 64 });
    watermark ??= page.watermark;
    if (page.watermark !== watermark) throw new Error('test snapshot drifted during candidate scan');
    count += page.exclusiveCount;
    if (page.nextRevisionId === null) break;
    afterRevisionId = page.nextRevisionId;
  }
  const snapshot = repository.materializeExclusiveSourceDeletionSnapshot({
    sourceRevisionIds,
    expectedWatermark: watermark!,
    expectedCount: count,
  });
  if (snapshot === null) throw new Error('test snapshot drifted without a concurrent writer');
  return snapshot;
}

export function insertFinalRevision(
  repository: SqliteCognitionRepository,
  cognitionId: string,
  revisionId: string,
  type: (typeof COGNITION_TYPES)[number],
): void {
  repository.insertCognitionWithFirstRevision({
    cognitionId,
    revisionId,
    statement: `${type} statement`,
    type,
    applicability: broadApplicability,
    allowedInfluence: ['RETRIEVAL'],
    temporalValidity: { kind: 'STANDING' },
    uncertainty: 0.1,
    assertion: 'AUTO_DERIVED',
    createdByOperationId: 'operation-1',
    basisSpanRefs: [{ evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', sourceId: 'source-1', ordinal: 0 }],
    createdAtMs: 2,
  });
}

export {
  COGNITION_RELATION_TYPES,
  COGNITION_TYPES,
  CognitionAdmissionPolicy,
  CognitionOrganization,
  createHash,
  CognitionOrganizationConflict,
  CognitionOrganizationCursorInvalid,
  CognitionOrganizationInvalid,
  CognitionStateCorrupt,
  digestOfStatement,
  isStrictApplicabilityNarrowing,
};
export type {
  ApplicabilityProfile,
  AdmittedInterpretation,
  CognitionDependencies,
  CognitionOrchestrationOwnerPort,
  CognitionSourceProvenancePolicy,
  SqliteDatabase,
};
