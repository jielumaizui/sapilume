import { afterEach, describe, expect, it } from 'vitest';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import { createGlobalCognitionTestHarness, insertFinalRevision } from '../../test-support/global-cognition-test-support.js';
import { SqliteCognitionPortableExportRepository } from './cognition-portable-export-repository.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { createPortableOwnerCodecs } from '../../composition/portable-owner-records.js';
import { freezePortableExportOrigins } from '../../composition/portable-export-origins.js';
import { collectPortableOriginFacts } from '../../composition/portable-owner-registry.js';
import { SqliteUserControlPortableExportRepository } from './user-control-portable-export-repository.js';
import { SqliteDataLifecyclePortableExportRepository } from './data-lifecycle-portable-export-repository.js';
import { SqliteSourceEvidencePortableExportRepository } from './source-evidence-portable-export-repository.js';

const harness = createGlobalCognitionTestHarness();
const { setup } = harness;
afterEach(harness.cleanup);

describe('Cognition portable export snapshot port', () => {
  it.skipIf(process.platform !== 'win32')('orders numeric and escaped text keys by the complete canonical JSON tuple', () => {
    const { database, repository } = setup();
    const sequences = [1, 2, 9, 10, 11, 99, 100, 1000, 9001];
    database.transaction(() => {
      database.run(`INSERT INTO cg_topics (topic_id, display_name, state, suggested_by_operation_id, authorized_by_user_id, created_at_ms, updated_at_ms)
        VALUES ('ordering-topic', 'Ordering', 'SUGGESTED', 'operation-1', 'user-1', 1, 1)`);
      database.run(`INSERT INTO cg_collections (collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms)
        VALUES ('ordering-collection', 'Ordering', 'user-1', 1, 1)`);
      for (const sequence of sequences) {
        const cognitionId = `ordering-cognition-${sequence}`;
        insertFinalRevision(repository, cognitionId, `ordering-revision-${sequence}`, 'WorldClaim');
        database.run(
          'INSERT INTO cg_topic_memberships (membership_seq, topic_id, cognition_id, created_at_ms) VALUES (?, ?, ?, ?)',
          sequence,
          'ordering-topic',
          cognitionId,
          1,
        );
        database.run(
          'INSERT INTO cg_collection_items (item_seq, collection_id, cognition_id, created_at_ms) VALUES (?, ?, ?, ?)',
          sequence,
          'ordering-collection',
          cognitionId,
          1,
        );
      }
    });
    const canonicalOrder = <T extends string | number>(values: readonly T[]) =>
      [...values].sort((left, right) => Buffer.compare(Buffer.from(canonicalJsonScj1([left])), Buffer.from(canonicalJsonScj1([right]))));
    const subject = new SqliteCognitionPortableExportRepository(database);
    expect([...subject.topicMemberships()].map((row) => row.membershipSeq)).toEqual(canonicalOrder(sequences));
    expect([...subject.collectionItems()].map((row) => row.itemSeq)).toEqual(canonicalOrder(sequences));
    const keys = ['a', 'a0', 'a"', 'a\\', 'a\n', 'a\t', 'a😀', 'a𐀀'];
    for (const key of keys)
      database.run(
        'INSERT INTO cg_collections (collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?)',
        key,
        'Ordering',
        'user-1',
        1,
        1,
      );
    expect([...subject.collections()].map((row) => row.collectionId)).toEqual(canonicalOrder([...keys, 'ordering-collection']));
    const sources = {
      cognition: subject,
      userControl: new SqliteUserControlPortableExportRepository(database),
      dataLifecycle: new SqliteDataLifecyclePortableExportRepository(database),
      sourceEvidence: new SqliteSourceEvidencePortableExportRepository(database),
    };
    const codecs = createPortableOwnerCodecs();
    const origins = freezePortableExportOrigins({ originAliasKey: Buffer.alloc(32, 1), facts: collectPortableOriginFacts(codecs, sources) });
    const records = [...codecs.find((codec) => codec.ownerId === 'cognition')!.records(sources, origins)];
    for (const type of ['COLLECTION_ITEM', 'TOPIC_MEMBERSHIP']) {
      expect(records.filter((record) => record.recordType === type).map((record) => JSON.parse(record.primaryKeyScj1.toString('utf8')))).toEqual(
        canonicalOrder(sequences).map((sequence) => [sequence]),
      );
    }
  });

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
      {
        originKind: 'REVISION',
        primaryId: 'revision-1',
        provenance: 'NATIVE',
        operationId: 'operation-1',
        admissionDecisionId: null,
      },
      {
        originKind: 'TOPIC',
        primaryId: 'topic-1',
        provenance: 'NATIVE',
        operationId: 'operation-1',
        admissionDecisionId: null,
      },
    ]);
    expect([...subject.cognitions()]).toEqual([
      expect.objectContaining({
        cognitionId: 'cognition-1',
        currentRevisionId: 'revision-1',
        lifecycleState: 'ACTIVE',
        currentStatementUtf8Bytes: 20,
      }),
    ]);
    expect([...subject.revisions()]).toEqual([
      expect.objectContaining({
        revisionId: 'revision-1',
        cognitionId: 'cognition-1',
        cognitionType: 'WorldClaim',
        applicabilityJsonUtf8: expect.any(String),
        allowedInfluenceJsonUtf8: '["RETRIEVAL"]',
        temporalValidity: 'STANDING',
        assertionStatus: 'AUTO_DERIVED',
        lifecycleState: 'ACTIVE',
      }),
    ]);
    expect([...subject.revisions()][0]).not.toHaveProperty('createdByOperationId');
    expect([...subject.revisionParents()]).toEqual([]);
    expect([...subject.revisionEvidence()]).toEqual([
      expect.objectContaining({
        revisionId: 'revision-1',
        evidenceSpanId: 'span-1',
        sourceRevisionId: 'source-revision-1',
        linkRole: 'BASIS',
        ordinal: 0,
      }),
    ]);
    expect([...subject.relations()]).toEqual([]);
    expect([...subject.topics()]).toEqual([
      {
        topicId: 'topic-1',
        displayName: 'Architecture',
        state: 'SUGGESTED',
        requiresOriginAlias: true,
        authorizedByUserId: 'user-1',
        createdAtMs: 3,
        updatedAtMs: 4,
      },
    ]);
    expect([...subject.topicMemberships()]).toEqual([
      {
        membershipSeq: 1,
        topicId: 'topic-1',
        cognitionId: 'cognition-1',
        createdAtMs: 5,
      },
    ]);
    expect([...subject.collections()]).toEqual([
      {
        collectionId: 'collection-1',
        displayName: 'System',
        authorizedByUserId: 'user-1',
        createdAtMs: 6,
        updatedAtMs: 7,
      },
    ]);
    expect([...subject.collectionItems()]).toEqual([
      {
        itemSeq: 1,
        collectionId: 'collection-1',
        cognitionId: 'cognition-1',
        createdAtMs: 8,
      },
    ]);
    expect([...subject.collectionEdges()]).toEqual([]);
  });

  it('rejects a schema-valid but semantically unusable raw influence JSON before export', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-1', 'revision-1', 'WorldClaim');
    database.run(`UPDATE cg_revisions SET allowed_influence_json = '[]' WHERE cognitive_revision_id = 'revision-1'`);
    const subject = new SqliteCognitionPortableExportRepository(database);
    expect(() => [...subject.revisions()]).toThrow(CognitionStateCorrupt);
  });

  it.each([null, '', 'why'])('exports the canonical relation explanation value %j without changing its semantics', (explanation) => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-a', 'revision-a', 'WorldClaim');
    insertFinalRevision(repository, 'cognition-b', 'revision-b', 'WorldClaim');
    database.run(
      `INSERT INTO cg_proposals
         (proposal_id, proposal_identity, operation_id, canonical_statement, statement_digest,
          cognition_type, applicability_json, allowed_influence_json, temporal_validity,
          uncertainty, assertion_status, disposition, cognition_id, created_at_ms)
       VALUES ('proposal-1', 'identity-1', 'operation-1', 'claim', 'digest', 'WorldClaim',
         ?, '["RETRIEVAL"]', 'STANDING', 0.1, 'AUTO_DERIVED', 'COMMITTED', 'cognition-a', 3)`,
      JSON.stringify({
        summary: 'all coding work',
        activities: ['coding', 'review'],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      }),
    );
    database.run(
      `INSERT INTO cg_admission_decisions
         (admission_decision_id, operation_id, proposal_id, decision, reason_code,
          result_cognition_id, result_revision_id, created_at_ms)
       VALUES ('decision-1', 'operation-1', 'proposal-1', 'ACCEPT', 'TEST',
         'cognition-a', 'revision-a', 3)`,
    );
    repository.insertSemanticRelation({
      relationId: 'relation-1',
      fromRevisionId: 'revision-b',
      toRevisionId: 'revision-a',
      relation: 'RELATED',
      explanation,
      admissionDecisionId: 'decision-1',
      createdByOperationId: 'operation-1',
      createdAtMs: 3,
    });

    expect([...new SqliteCognitionPortableExportRepository(database).relations()]).toEqual([
      expect.objectContaining({ relationId: 'relation-1', explanation }),
    ]);
  });

  it('re-exports restored revision and topic provenance without requiring native operation rows', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-1', 'revision-1', 'WorldClaim');
    const alias = 'a'.repeat(43);
    database.exec(`
      INSERT INTO se_portable_origins (
        portable_origin_id, origin_class, source_kind, agent_type, surface,
        reader_version, capture_origin, fidelity, exported_at_ms
      ) VALUES ('${alias}', 'COGNITION_DERIVATION', NULL, NULL, NULL, NULL, NULL, 'CANONICAL', 1);
      UPDATE cg_revisions SET created_by_operation_id = NULL, portable_origin_id = '${alias}'
      WHERE cognitive_revision_id = 'revision-1';
      INSERT INTO cg_topics (
        topic_id, display_name, state, suggested_by_operation_id, portable_origin_id,
        authorized_by_user_id, created_at_ms, updated_at_ms
      ) VALUES ('topic-1', 'Portable', 'SUGGESTED', NULL, '${alias}', 'user-1', 2, 2);
    `);
    const subject = new SqliteCognitionPortableExportRepository(database);
    expect([...subject.originFacts()]).toEqual([
      { originKind: 'REVISION', primaryId: 'revision-1', provenance: 'PORTABLE_REEXPORT', previousOriginAlias: alias },
      { originKind: 'TOPIC', primaryId: 'topic-1', provenance: 'PORTABLE_REEXPORT', previousOriginAlias: alias },
    ]);
    expect([...subject.topics()][0]).toEqual(expect.objectContaining({ topicId: 'topic-1', requiresOriginAlias: true }));
  });
});
