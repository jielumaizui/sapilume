import { afterEach, describe, expect, it } from 'vitest';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import { SqliteCognitionPortableExportRepository } from './cognition-portable-export-repository.js';
import {
  createGlobalCognitionTestHarness,
  insertFinalRevision,
} from './global-cognition-test-support.js';

const harness = createGlobalCognitionTestHarness();
const { setup } = harness;
afterEach(harness.cleanup);

describe('Cognition portable export snapshot port', () => {
  it('streams canonical cognition records and sends operation provenance only to the coordinator', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-1', 'revision-1', 'WorldClaim');
    database.exec(`
      INSERT INTO cg_topics (
        topic_id, display_name, state, suggested_by_operation_id, authorized_by_user_id, created_at_ms, updated_at_ms
      ) VALUES ('topic-1', 'Architecture', 'SUGGESTED', 'operation-1', 'user-1', 3, 4);
      INSERT INTO cg_topic_memberships (topic_id, cognition_id, created_at_ms)
      VALUES ('topic-1', 'cognition-1', 5);
      INSERT INTO cg_collections (collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms)
      VALUES ('collection-1', 'System', 'user-1', 6, 7);
      INSERT INTO cg_collection_items (collection_id, cognition_id, created_at_ms)
      VALUES ('collection-1', 'cognition-1', 8);
    `);
    const subject = new SqliteCognitionPortableExportRepository(database);

    expect([...subject.originFacts()]).toEqual([
      { originKind: 'REVISION', primaryId: 'revision-1', operationId: 'operation-1', admissionDecisionId: null },
      { originKind: 'TOPIC', primaryId: 'topic-1', operationId: 'operation-1', admissionDecisionId: null },
    ]);
    expect([...subject.cognitions()]).toEqual([expect.objectContaining({
      cognitionId: 'cognition-1', currentRevisionId: 'revision-1', lifecycleState: 'ACTIVE', currentStatementUtf8Bytes: 20,
    })]);
    expect([...subject.revisions()]).toEqual([expect.objectContaining({
      revisionId: 'revision-1', cognitionId: 'cognition-1', cognitionType: 'WorldClaim',
      applicabilityJsonUtf8: expect.any(String), allowedInfluenceJsonUtf8: '["RETRIEVAL"]',
      temporalValidity: 'STANDING', assertionStatus: 'AUTO_DERIVED', lifecycleState: 'ACTIVE',
    })]);
    expect([...subject.revisions()][0]).not.toHaveProperty('createdByOperationId');
    expect([...subject.revisionParents()]).toEqual([]);
    expect([...subject.revisionEvidence()]).toEqual([expect.objectContaining({
      revisionId: 'revision-1', evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', linkRole: 'BASIS', ordinal: 0,
    })]);
    expect([...subject.relations()]).toEqual([]);
    expect([...subject.topics()]).toEqual([{
      topicId: 'topic-1', displayName: 'Architecture', state: 'SUGGESTED', requiresOriginAlias: true, authorizedByUserId: 'user-1', createdAtMs: 3, updatedAtMs: 4,
    }]);
    expect([...subject.topicMemberships()]).toEqual([{
      membershipSeq: 1, topicId: 'topic-1', cognitionId: 'cognition-1', createdAtMs: 5,
    }]);
    expect([...subject.collections()]).toEqual([{
      collectionId: 'collection-1', displayName: 'System', authorizedByUserId: 'user-1', createdAtMs: 6, updatedAtMs: 7,
    }]);
    expect([...subject.collectionItems()]).toEqual([{
      itemSeq: 1, collectionId: 'collection-1', cognitionId: 'cognition-1', createdAtMs: 8,
    }]);
    expect([...subject.collectionEdges()]).toEqual([]);
  });

  it('rejects a schema-valid but semantically unusable raw influence JSON before export', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-1', 'revision-1', 'WorldClaim');
    database.run(`UPDATE cg_revisions SET allowed_influence_json = '[]' WHERE cognitive_revision_id = 'revision-1'`);
    const subject = new SqliteCognitionPortableExportRepository(database);
    expect(() => [...subject.revisions()]).toThrow(CognitionStateCorrupt);
  });
});
