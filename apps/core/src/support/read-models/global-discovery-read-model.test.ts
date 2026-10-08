import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GlobalSearchResponseSchema } from '../../adapters/loopback-http/contracts/discovery.js';
import { SqliteCognitionRepository } from '../../adapters/sqlite/cognition-repository.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import { openDatabase } from '../../composition/database-platform-policy.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { CognitionContextReadFacade } from '../../modules/cognition/cognition-context-read-facade.js';
import { ContextEvidencePackager } from '../../modules/context/context-evidence-packager.js';
import type { EvidenceAnswerStage } from '../../modules/context/evidence-answer-stage.js';
import { canonicalDataUseScopeJson, exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { openMigratedFixtureDatabase } from '../../test-support/migrated-database-fixture.js';
import { productionResourceCleanupPolicy } from '../resource-cleanup.js';
import { GardenSummaryReadModel } from './garden-summary-read-model.js';
import { GlobalDiscoveryReadModel, type GlobalRetrievalSelectorPort } from './global-discovery-read-model.js';
import { ReadModelStore } from './read-model-store.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const EVIDENCE_TEXT = 'Architecture decisions stay canonical';
const EVIDENCE_DIGEST = createHash('sha256').update(EVIDENCE_TEXT).digest('hex');
const searchSignal = new AbortController().signal;

afterEach(() => {
  productionResourceCleanupPolicy.run('discovery fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()?.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

function setup(
  afterSelection?: (db: SqliteDatabase) => void,
  evidenceAnswer: Pick<EvidenceAnswerStage, 'answer' | 'isCurrent'> = {
    answer: async () => ({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' }),
    isCurrent: () => true,
  },
  expectedSignal?: AbortSignal,
  nowMs?: () => number,
): {
  db: SqliteDatabase;
  discovery: GlobalDiscoveryReadModel;
} {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-discovery-'));
  directories.push(directory);
  const db = openMigratedFixtureDatabase(join(directory, 'sapilume.db'), 1_000, openDatabase);
  databases.push(db);
  db.exec(`
    INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
    INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
    UPDATE dl_data_use_generations SET current_generation=1 WHERE use_kind='CONTEXT_DELIVERY';
  `);
  db.run(
    `INSERT INTO dl_data_use_grants (
       permission_id, use_kind, user_id, scope_json, state, generation,
       retention_policy, created_at_ms, updated_at_ms
     ) VALUES ('grant-1', 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', 1, 'SESSION', 1, 1)`,
    canonicalDataUseScopeJson(exactDataUseScope({ agent: 'agent-1' })),
  );
  const applicability = JSON.stringify({
    summary: 'coding',
    activities: [],
    objects: [],
    toolsTechnologies: [],
    environments: [],
    audiences: [],
  });
  db.exec(`
    INSERT INTO se_sources (
      source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
      source_generation, lifecycle_state, created_at_ms
    ) VALUES ('source-1', 'user-1', 'FILE', x'01', 'agent-1', 1, 'ACTIVE', 10);
    INSERT INTO cg_triggers (
      trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
    ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'test', 1, 20);
    INSERT INTO cg_operations (
      operation_id, trigger_id, state, input_digest, priority, interpretation_rounds,
      retry_count, due_at_ms, created_at_ms, updated_at_ms
    ) VALUES ('operation-1', 'trigger-1', 'interpreting', 'digest', 1, 1, 0, 20, 20, 21);
    INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
    VALUES ('cognition-1', NULL, 'ACTIVE', 22);
    INSERT INTO cg_revisions (
      cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
      applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
      expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
      lifecycle_state, created_at_ms
    ) VALUES (
      'revision-1', 'cognition-1', 1, 'Architecture decisions stay canonical',
      'UserDirective', '${applicability}', '["RETRIEVAL","EXPRESSION"]',
      'STANDING', NULL, NULL, 0.1, 'USER_CONFIRMED', 'operation-1', 'ACTIVE', 22
    );
    UPDATE cg_cognitions SET current_revision_id='revision-1' WHERE cognition_id='cognition-1';
    INSERT INTO app_cognition_fts VALUES (
      'Architecture decisions stay canonical', 'revision-1', 'cognition-1', 'UserDirective'
    );
    INSERT INTO cg_proposals (
      proposal_id, proposal_identity, operation_id, canonical_statement, statement_digest,
      cognition_type, applicability_json, allowed_influence_json, temporal_validity,
      uncertainty, assertion_status, disposition, created_at_ms
    ) VALUES (
      'proposal-1', 'identity-1', 'operation-1', 'Architecture proposal', 'digest',
      'UserDirective', '{"summary":"coding"}', '["RETRIEVAL"]', 'STANDING',
      0.2, 'AUTO_DERIVED', 'DEFERRED', 23
    );
    INSERT INTO app_cognition_workshop_rows (
      operation_id, state, created_at_ms, updated_at_ms, row_updated_at_ms
    ) VALUES ('operation-1', 'interpreting', 20, 23, 23);
    INSERT INTO app_workshop_fts VALUES (
      'interpreting architecture proposal', 'operation-1', 'PROPOSAL', 'proposal-1'
    );
  `);
  const evidencePayload = Buffer.from(EVIDENCE_TEXT);
  db.run(`INSERT INTO se_content_objects VALUES ('content-1', ?, ?, ?, 10, NULL)`, EVIDENCE_DIGEST, evidencePayload.byteLength, evidencePayload);
  db.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, parent_source_revision_id, revision_seq,
       revision_kind, completeness, content_id, cwd_hint, native_turn_id,
       permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES (
       'revision-source-1', 'source-1', NULL, 1, 'FILE_IMPORTED', 'COMPLETE',
       'content-1', NULL, NULL, 0, 0, 10, 10, 10
     )`,
  );
  db.exec(`
    INSERT INTO se_evidence (
      evidence_id, source_revision_id, role, fragment_ordinal,
      agent_registration_id, created_at_ms
    ) VALUES (
      'evidence-1', 'revision-source-1', 'DOCUMENT', 0, NULL, 10
    );
  `);
  db.run(`INSERT INTO se_evidence_spans VALUES ('span-1', 'evidence-1', 0, ?, ?, 1, 1, 10)`, evidencePayload.byteLength, EVIDENCE_DIGEST);
  db.exec(`
    INSERT INTO cg_revision_evidence VALUES (
      'revision-1', 'span-1', 'revision-source-1', 'BASIS', 0
    );
  `);
  db.exec(`
    UPDATE app_projection_watermarks
    SET garden_source_count = 1
    WHERE projection_kind = 'SOURCES';
    INSERT INTO app_source_library_rows (
      source_id, source_kind, origin_agent_id, latest_revision_id, latest_revision_seq,
      latest_revision_kind, display_name, folder_id, folder_path, organization_revision,
      received_at_ms, source_generation, lifecycle_state, evidence_span_count,
      referenced_operation_count, coverage_state, row_updated_at_ms
    ) VALUES (
      'source-1', 'FILE', 'agent-1', 'revision-source-1', 1, 'FILE_IMPORTED',
      'Architecture notes', NULL, 'Research', 1, 10, 1, 'ACTIVE', 1, 1, 'PROCESSED', 10
    );
    INSERT INTO app_source_metadata_fts (rowid, text)
    SELECT rowid, 'Architecture notes Research FILE'
    FROM app_source_library_rows WHERE source_id = 'source-1';
  `);
  const garden = new GardenSummaryReadModel(db);
  garden.applyOperations(['operation-1'], 30);
  garden.applyCognitions(['cognition-1'], 30);
  const selector: GlobalRetrievalSelectorPort = {
    search: async (input) => {
      if (expectedSignal !== undefined) expect(input.signal).toBe(expectedSignal);
      afterSelection?.(db);
      return {
        cognitionWatermark: '0',
        contextWatermark: 0,
        candidateRefs: [{ revisionId: 'revision-1', cognitionId: 'cognition-1' }],
        protectedCount: 0,
        retrievalTrace: {
          evaluatedAtMs: 30,
          cognitionWatermark: '0',
          contextWatermark: 0,
          eligibilityDigest: '0'.repeat(64),
          deletionGeneration: 0,
          rejectionCounts: {
            DELIVERY_DENIED: 0,
            INFLUENCE_NOT_RETRIEVAL: 0,
            NOT_YET_EFFECTIVE: 0,
            TEMPORALLY_EXPIRED: 0,
          },
          eligibleCount: 1,
          lexicalCandidateCount: 1,
          lexicalState: 'USED',
          vectorCandidateCount: 0,
          vectorState: 'DISABLED_INDEX' as const,
          vectorReceipt: null,
          relationCandidateCount: 0,
          relationState: 'NOT_USED_NO_MATCHES' as const,
          rerankCandidateCount: 0,
          rerankState: 'DISABLED_PROFILE' as const,
          rerankReceipt: null,
        },
      };
    },
  };
  const readModels = new ReadModelStore(db);
  const sourceEvidence = new SourceEvidence(createSourceEvidencePersistenceComposition(db, readModels, process.platform).repository, {
    deletionBarrierFor: () => null,
  });
  const cognition = new CognitionContextReadFacade({
    repository: new SqliteCognitionRepository(db, readModels),
    sourceEvidence,
  });
  return {
    db,
    discovery: new GlobalDiscoveryReadModel(
      db,
      garden,
      selector,
      new ContextEvidencePackager({ cognition, sourceEvidence }),
      evidenceAnswer,
      () => 'user-1',
      nowMs,
    ),
  };
}

describe('global discovery read model', () => {
  it.each(['selection', 'recheck', 'return', 'valid'] as const)('rechecks temporal expiry using the current clock at %s', async (mode) => {
    let now = 30;
    let answerCalls = 0;
    const { db, discovery } = setup(
      () => {
        now = mode === 'selection' ? 40 : 39;
      },
      {
        answer: async (input) => {
          answerCalls += 1;
          expect(input.retrievalTrace.evaluatedAtMs).toBe(30);
          if (mode !== 'valid') now = 40;
          if (mode === 'recheck') expect(await input.recheck()).toBe(false);
          return {
            kind: 'ANSWER',
            claims: [{ text: EVIDENCE_TEXT, evidenceSpanIds: ['span-1'] }],
            qualificationId: 'qualification-1',
            bindingDigest: 'a'.repeat(64),
            retrievalMode: 'L1V0N0R0',
            permissionId: 'permission-1',
            permissionGeneration: 1,
          };
        },
        isCurrent: () => true,
      },
      searchSignal,
      () => now,
    );
    db.run("UPDATE cg_revisions SET temporal_validity = 'EXPIRES_AT', expires_at_ms = 40 WHERE cognitive_revision_id = 'revision-1'");
    const before = db.get('SELECT * FROM cg_owner_state WHERE owner_id = 1');
    const pending = discovery.search('architect', 8, searchSignal);
    await expect(pending).resolves.toMatchObject({ cognitions: expect.any(Array) });
    const result = await pending;
    expect(db.get('SELECT * FROM cg_owner_state WHERE owner_id = 1')).toEqual(before);
    expect(answerCalls).toBe(mode === 'selection' ? 0 : 1);
    if (mode === 'valid') {
      expect(result.evidenceAnswer.kind).toBe('ANSWER');
      expect(result.cognitionRetrieval).toMatchObject({ state: 'CURRENT', trace: { evaluatedAtMs: 30 } });
      expect(result.cognitions).toHaveLength(1);
    } else {
      expect(result.evidenceAnswer).toEqual({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' });
      expect(result.cognitionRetrieval.state).toBe('INDEX_STALE');
      expect(result.cognitions).toEqual([]);
    }
  });

  it('returns a contract-valid unavailable trace when the query has no searchable term', async () => {
    await expect(setup().discovery.search('!!!', 8, searchSignal)).resolves.toEqual({
      cognitions: [],
      sources: [],
      workshopArtifacts: [],
      cognitionRetrieval: { state: 'UNAVAILABLE', trace: null },
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUESTION_UNAVAILABLE' },
    });
  });

  it('feeds exact packaged evidence to the shared answer stage and returns its cited answer', async () => {
    const signal = new AbortController().signal;
    const discovery = setup(
      undefined,
      {
        answer: async (input) => {
          expect(input.question).toBe('architect');
          expect(input.signal).toBe(signal);
          expect(input.candidates[0]?.evidenceContents).toEqual([
            {
              evidenceSpanId: 'span-1',
              quoteSha256: EVIDENCE_DIGEST,
              quote: EVIDENCE_TEXT,
            },
          ]);
          return {
            kind: 'ANSWER',
            claims: [{ text: EVIDENCE_TEXT, evidenceSpanIds: ['span-1'] }],
            qualificationId: 'qualification-1',
            bindingDigest: 'a'.repeat(64),
            retrievalMode: 'L1V0N0R0',
            permissionId: 'permission-1',
            permissionGeneration: 1,
          };
        },
        isCurrent: () => true,
      },
      signal,
    ).discovery;
    await expect(discovery.search('architect', 8, signal)).resolves.toMatchObject({
      evidenceAnswer: {
        kind: 'ANSWER',
        claims: [{ text: EVIDENCE_TEXT, evidenceSpanIds: ['span-1'] }],
      },
    });
  });

  it('downgrades a cited answer when its final qualification or permission snapshot is stale', async () => {
    const discovery = setup(undefined, {
      answer: async () => ({
        kind: 'ANSWER',
        claims: [{ text: EVIDENCE_TEXT, evidenceSpanIds: ['span-1'] }],
        qualificationId: 'qualification-1',
        bindingDigest: 'a'.repeat(64),
        retrievalMode: 'L1V0N0R0',
        permissionId: 'permission-1',
        permissionGeneration: 1,
      }),
      isCurrent: () => false,
    }).discovery;
    await expect(discovery.search('architect', 8, searchSignal)).resolves.toMatchObject({
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' },
    });
  });

  it('delegates cognition selection and reads the real Source and Workshop indexes', async () => {
    const { discovery } = setup();
    await expect(discovery.search('architect', 8, searchSignal)).resolves.toEqual({
      cognitions: [
        {
          id: 'cognition-1',
          title: 'Architecture decisions stay canonical',
          detail: 'UserDirective',
          occurredAtMs: 22,
          evidenceSpans: [
            {
              evidenceSpanId: 'span-1',
              sourceRevisionId: 'revision-source-1',
              sourceId: 'source-1',
              revisionSeq: 1,
              fragmentOrdinal: 0,
              role: 'DOCUMENT',
              linkRole: 'BASIS',
              linkOrdinal: 0,
              startUtf8Byte: 0,
              endUtf8Byte: Buffer.byteLength(EVIDENCE_TEXT),
              quoteSha256: EVIDENCE_DIGEST,
              lineStart: 1,
              lineEnd: 1,
            },
          ],
        },
      ],
      sources: [
        {
          id: 'source-1',
          title: 'Architecture notes',
          detail: 'FILE · Research',
          occurredAtMs: 10,
        },
      ],
      workshopArtifacts: [
        {
          id: 'proposal-1',
          operationId: 'operation-1',
          artifactKind: 'PROPOSAL',
          title: 'interpreting architecture proposal',
          detail: 'interpreting',
          occurredAtMs: 23,
        },
      ],
      cognitionRetrieval: {
        state: 'CURRENT',
        trace: {
          evaluatedAtMs: 30,
          cognitionWatermark: '0',
          contextWatermark: 0,
          eligibilityDigest: '0'.repeat(64),
          deletionGeneration: 0,
          rejectionCounts: {
            DELIVERY_DENIED: 0,
            INFLUENCE_NOT_RETRIEVAL: 0,
            NOT_YET_EFFECTIVE: 0,
            TEMPORALLY_EXPIRED: 0,
          },
          eligibleCount: 1,
          lexicalCandidateCount: 1,
          vectorCandidateCount: 0,
          lexicalState: 'USED',
          relationCandidateCount: 0,
          relationState: 'NOT_USED_NO_MATCHES',
          vectorState: 'DISABLED_INDEX',
          vectorReceipt: null,
          rerankCandidateCount: 0,
          rerankState: 'DISABLED_PROFILE',
          rerankReceipt: null,
        },
      },
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' },
    });
  });

  it('bounds legal Source folder paths before the global response schema boundary', async () => {
    const { db, discovery } = setup();
    const currentReadModel = {
      schemaVersion: 1,
      ownerWatermark: 0,
      latestWrittenOwnerWatermark: 0,
      displayCacheGeneration: 0,
      permissionGeneration: 0,
      deletionGeneration: 0,
      readiness: 'CURRENT',
      backlogCount: 0,
      lastErrorCode: null,
    } as const;
    const paths = [
      'Architecture'.padEnd(511, 'a'),
      'Architecture'.padEnd(512, 'b'),
      'Architecture'.padEnd(513, 'c'),
      `${'Parent'.padEnd(300, 'p')} / ${'Architecture'.padEnd(300, 'm')}`,
    ];

    for (const folderPath of paths) {
      db.run(`UPDATE app_source_library_rows SET display_name=NULL, folder_path=? WHERE source_id='source-1'`, folderPath);
      db.run(
        `UPDATE app_source_metadata_fts SET text=?
         WHERE rowid=(SELECT rowid FROM app_source_library_rows WHERE source_id='source-1')`,
        `${folderPath} FILE`,
      );

      const results = await discovery.search('architect', 8, searchSignal);
      expect(results.sources).toEqual([
        {
          id: 'source-1',
          title: folderPath.slice(0, 512),
          detail: `FILE · ${folderPath}`.slice(0, 512),
          occurredAtMs: 10,
        },
      ]);
      expect(results.sources.every((source) => source.title.length <= 512 && source.detail.length <= 512)).toBe(true);
      const { cognitionRetrieval, evidenceAnswer, ...groups } = results;
      expect(
        GlobalSearchResponseSchema.safeParse({
          query: 'architect',
          groups,
          projections: { cognitions: 'CURRENT', sources: currentReadModel, workshop: currentReadModel },
          cognitionRetrieval,
          evidenceAnswer,
        }).success,
      ).toBe(true);
    }
  });

  it('drops a cognition result when canonical eligibility drifts after child selection', async () => {
    const { discovery } = setup((db) => {
      db.run(
        `UPDATE cg_revisions SET allowed_influence_json = '["EXPRESSION"]'
         WHERE cognitive_revision_id = 'revision-1'`,
      );
    });
    const pending = discovery.search('architect', 8, searchSignal);
    await expect(pending).resolves.toMatchObject({ cognitions: expect.any(Array) });
    const result = await pending;
    expect(result.cognitions).toEqual([]);
    expect(result.cognitionRetrieval).toEqual({ state: 'INDEX_STALE', trace: null });
    expect(result.sources).toHaveLength(1);
    expect(result.workshopArtifacts).toHaveLength(1);
  });

  it('drops relation-ranked cognition results when the Context owner watermark drifts', async () => {
    const { discovery } = setup((db) => {
      db.run(`UPDATE cg_owner_state SET context_watermark = 1 WHERE owner_id = 1`);
    });
    const pending = discovery.search('architect', 8, searchSignal);
    await expect(pending).resolves.toMatchObject({ cognitions: expect.any(Array) });
    const result = await pending;
    expect(result.cognitions).toEqual([]);
    expect(result.cognitionRetrieval).toEqual({ state: 'INDEX_STALE', trace: null });
  });

  it('drops cognition results when the global deletion watermark drifts', async () => {
    const { discovery } = setup((db) => {
      db.run(
        `UPDATE dl_owner_generation_watermarks SET deletion_generation = 1
         WHERE metadata_id = 1`,
      );
    });
    const pending = discovery.search('architect', 8, searchSignal);
    await expect(pending).resolves.toMatchObject({ cognitions: expect.any(Array) });
    const result = await pending;
    expect(result.cognitions).toEqual([]);
    expect(result.cognitionRetrieval).toEqual({ state: 'INDEX_STALE', trace: null });
  });

  it('drops cognition results when exact SourceEvidence becomes unreadable after selection', async () => {
    const { discovery } = setup((db) => {
      db.run(
        `UPDATE se_content_objects SET payload = NULL, removed_at_ms = 31
         WHERE content_id = 'content-1'`,
      );
    });
    const pending = discovery.search('architect', 8, searchSignal);
    await expect(pending).resolves.toMatchObject({ cognitions: expect.any(Array) });
    const result = await pending;
    expect(result.cognitions).toEqual([]);
    expect(result.cognitionRetrieval).toEqual({ state: 'INDEX_STALE', trace: null });
  });

  it('counts canonical Garden facts and exact deliverable influence pairs', () => {
    const { db, discovery } = setup();
    expect(discovery.gardenSummary()).toEqual({
      allowedSources: 1,
      formingOperations: 1,
      formingProposals: 1,
      activeCognitions: 1,
      deliverableInfluences: 2,
    });
    db.run(`INSERT INTO cg_delivery_exceptions (
      cognition_id, agent_registration_id, decision, authorized_by_user_id,
      created_at_ms, updated_at_ms
    ) VALUES ('cognition-1', 'agent-1', 'DENY', 'user-1', 31, 31)`);
    new GardenSummaryReadModel(db).applyCognitions(['cognition-1'], 32);
    expect(discovery.gardenSummary().deliverableInfluences).toBe(0);
  });
});
