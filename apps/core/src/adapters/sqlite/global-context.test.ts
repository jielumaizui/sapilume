import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import type { PreparedContextPack } from '../../modules/context/context-contract.js';
import { CONTEXT_RENDERER_VERSION } from '../../modules/context/context-contract.js';
import { ContextStateCorrupt } from '../../modules/context/context-errors.js';
import { contextRequestIdentity } from '../../modules/context/context-request-identity.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { SqliteContextRepository } from './context-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  productionResourceCleanupPolicy.run('SQLite fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()!.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

describe('global Context repository', () => {
  it('persists a Project-free frozen pack and invalidates it through normalized Source refs', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-context-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(
      `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, source_generation,
         lifecycle_state, created_at_ms
       ) VALUES ('source-1', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('origin-1'),
    );
    database.exec(`
      INSERT INTO se_content_objects VALUES ('content-1', '${'a'.repeat(64)}', 1, x'78', 1, NULL);
      INSERT INTO se_source_revisions (
        source_revision_id, source_id, parent_source_revision_id, revision_seq,
        revision_kind, completeness, content_id, cwd_hint, native_turn_id,
        permission_generation_observed, deletion_generation_observed,
        occurred_at_ms, captured_at_ms, committed_at_ms
      ) VALUES (
        'source-revision-1', 'source-1', NULL, 1, 'FILE_IMPORTED', 'COMPLETE',
        'content-1', NULL, NULL, 0, 0, 1, 1, 1
      );
      INSERT INTO se_evidence (
        evidence_id, source_revision_id, role, fragment_ordinal,
        agent_registration_id, created_at_ms
      ) VALUES (
        'evidence-1', 'source-revision-1', 'DOCUMENT', 0, NULL, 1
      );
      INSERT INTO se_evidence_spans VALUES (
        'span-1', 'evidence-1', 0, 1, '${'a'.repeat(64)}', 1, 1, 1
      );
      INSERT INTO se_evidence (
        evidence_id, source_revision_id, role, fragment_ordinal,
        agent_registration_id, created_at_ms
      ) VALUES (
        'evidence-2', 'source-revision-1', 'DOCUMENT', 1, NULL, 1
      );
      INSERT INTO se_evidence_spans VALUES (
        'span-2', 'evidence-2', 0, 1, '${'a'.repeat(64)}', 1, 1, 1
      );
      INSERT INTO cg_triggers (
        trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
      ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'test', 1, 1);
      INSERT INTO cg_operations (
        operation_id, trigger_id, state, input_digest, due_at_ms, created_at_ms,
        updated_at_ms, terminal_at_ms
      ) VALUES ('operation-1', 'trigger-1', 'completed', 'test', 1, 1, 1, 1);
      INSERT INTO cg_cognitions (
        cognition_id, current_revision_id, lifecycle_state, created_at_ms
      ) VALUES ('cognition-1', NULL, 'ACTIVE', 1);
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
        applicability_json, allowed_influence_json, temporal_validity, uncertainty,
        assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
      ) VALUES (
        'cognition-revision-1', 'cognition-1', 1, 'Canonical owner', 'UserDirective',
        '{"summary":"global"}', '["RETRIEVAL"]', 'STANDING', 0,
        'USER_CONFIRMED', 'operation-1', 'ACTIVE', 1
      );
      UPDATE cg_cognitions SET current_revision_id = 'cognition-revision-1'
      WHERE cognition_id = 'cognition-1';
      INSERT INTO cg_revision_evidence VALUES (
        'cognition-revision-1', 'span-1', 'source-revision-1', 'BASIS', 0
      );
    `);
    const repository = new SqliteContextRepository(database);
    database.run(`UPDATE dl_data_use_generations SET current_generation = 1 WHERE use_kind = 'CONTEXT_DELIVERY'`);
    database.run(
      `INSERT INTO dl_data_use_grants VALUES ('delivery-grant', 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', 1, '{}', 1, 1)`,
      JSON.stringify(exactDataUseScope({ agent: 'agent-1' })),
    );
    const initial: Omit<PreparedContextPack, 'evidenceOnlyFallback'> = {
      packId: 'pack-1',
      packIdentity: 'pack-identity-1',
      requestIdentity: 'request-identity-1',
      runId: 'run-1',
      request: {
        runId: 'run-1',
        exposureId: 'exposure-1',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        maxItems: 20,
        outputBudgetChars: 2_200,
      },
      evaluatedAtMs: 1,
      deadlineMs: Number.MAX_SAFE_INTEGER,
      cognitionWatermark: '0',
      contextWatermark: 0,
      retrievalTrace: {
        evaluatedAtMs: 1,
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
        eligibleCount: 0,
        lexicalCandidateCount: 0,
        lexicalState: 'USED',
        vectorCandidateCount: 0,
        vectorState: 'DISABLED_INDEX',
        vectorReceipt: null,
        relationCandidateCount: 0,
        relationState: 'NOT_USED_NO_SEEDS',
        rerankCandidateCount: 2,
        rerankState: 'USED',
        rerankReceipt: {
          profileId: 'reranker-1',
          profileGeneration: 1,
          permissionId: 'permission-1',
          permissionGeneration: 1,
          destinationFingerprint: `sha256:${'a'.repeat(64)}`,
          capabilityFingerprint: `sha256:${'b'.repeat(64)}`,
          candidateDigest: 'c'.repeat(64),
        },
      },
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'SYNTHESIS_NOT_REQUESTED' },
      rendererVersion: CONTEXT_RENDERER_VERSION,
      items: [
        {
          cognitionId: 'cognition-1',
          revisionId: 'cognition-revision-1',
          type: 'UserDirective',
          applicabilitySummary: 'global',
          statement: 'Canonical owner',
          allowedInfluence: ['RETRIEVAL'],
          temporalSummary: '{"kind":"STANDING"}',
          uncertainty: 0,
          conflictNotice: null,
          provenanceHealth: 'HEALTHY',
          evidenceState: 'PACKAGED',
          evidenceSpans: [
            {
              evidenceSpanId: 'span-1',
              sourceRevisionId: 'source-revision-1',
              sourceId: 'source-1',
              revisionSeq: 1,
              fragmentOrdinal: 0,
              role: 'DOCUMENT',
              linkRole: 'BASIS',
              linkOrdinal: 0,
              startUtf8Byte: 0,
              endUtf8Byte: 1,
              quoteSha256: 'a'.repeat(64),
              lineStart: 1,
              lineEnd: 1,
            },
          ],
          inclusionCodes: ['INCLUDED_APPLICABILITY_MATCH'],
        },
      ],
      decisions: [],
      renderedContent: '',
      truncated: false,
    };
    let prepared: PreparedContextPack = {
      ...initial,
      evidenceOnlyFallback: {
        items: initial.items,
        decisions: initial.decisions,
        renderedContent: initial.renderedContent,
        truncated: initial.truncated,
        evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' },
      },
    };
    prepared = {
      ...prepared,
      requestIdentity: contextRequestIdentity(
        {
          ...prepared.request,
          taskText: 'Canonical owner',
          currentCwd: null,
          deadlineMs: prepared.deadlineMs,
          signal: new AbortController().signal,
        },
        prepared.cognitionWatermark,
        repository.cacheBinding(),
      ),
    };
    expect(() =>
      repository.persist({
        ...prepared,
        packId: 'pack-invalid',
        items: prepared.items.map((item) => ({
          ...item,
          evidenceState: 'UNAVAILABLE_HISTORICAL',
          evidenceSpans: [],
        })),
      }),
    ).toThrow(ContextStateCorrupt);
    repository.persist(prepared);

    database.exec(`
      DROP TRIGGER ct_context_packs_evidence_answer_immutable;
      UPDATE ct_context_packs SET
        evidence_answer_state = 'ANSWER', evidence_answer_reason_code = NULL,
        evidence_qualification_id = 'qualification-corrupt',
        evidence_binding_digest = '${'b'.repeat(64)}', evidence_retrieval_mode = 'L1V0N0R1',
        evidence_permission_id = 'permission-corrupt', evidence_permission_generation = 1
      WHERE pack_id = 'pack-1';
    `);
    expect(() => repository.readExplanation('pack-1')).toThrow(ContextStateCorrupt);
    database.exec(`
      INSERT INTO ct_context_evidence_answer_claims VALUES ('pack-1', 1, 'Non-contiguous claim');
      INSERT INTO ct_context_evidence_answer_citations VALUES ('pack-1', 1, 2, 'span-1');
    `);
    expect(() => repository.readExplanation('pack-1')).toThrow(ContextStateCorrupt);
    expect(() => database.run(`INSERT INTO ct_context_evidence_answer_citations VALUES ('pack-1', 1, 0, 'span-2')`)).toThrow(
      /not packaged in the same Context pack/u,
    );
    database.exec(`
      DELETE FROM ct_context_evidence_answer_claims WHERE pack_id = 'pack-1';
      UPDATE ct_context_packs SET
        evidence_answer_state = 'EVIDENCE_LIST_ONLY',
        evidence_answer_reason_code = 'QUALIFICATION_REQUIRED',
        evidence_qualification_id = NULL, evidence_binding_digest = NULL,
        evidence_retrieval_mode = NULL, evidence_permission_id = NULL,
        evidence_permission_generation = NULL
      WHERE pack_id = 'pack-1';
    `);

    expect(
      repository.readFrozen({
        runId: 'run-1',
        nativeTurnId: 'turn-1',
        packIdentity: 'pack-identity-1',
      }),
    ).toEqual({ packIdentity: 'pack-identity-1', content: '', truncated: false });
    for (const mutation of [
      `UPDATE sl_schema_metadata SET restore_epoch = restore_epoch + 1`,
      `UPDATE dl_data_use_generations SET current_generation = current_generation + 1 WHERE use_kind = 'CONTEXT_DELIVERY'`,
      `UPDATE dl_data_use_generations SET current_generation = current_generation + 1 WHERE use_kind = 'MODEL_PROCESSING'`,
      `UPDATE cg_owner_state SET watermark = watermark + 1`,
      `UPDATE dl_data_use_grants SET state = 'revoked' WHERE permission_id = 'delivery-grant'`,
      `UPDATE cg_revisions SET temporal_validity = 'EXPIRES_AT', expires_at_ms = 2`,
      `UPDATE ct_context_packs SET request_identity = 'legacy-unbound-request'`,
    ]) {
      database.exec('SAVEPOINT frozen_adverse');
      try {
        database.exec(mutation);
        expect(repository.readFrozen({ runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: 'pack-identity-1' }), mutation).toBeNull();
      } finally {
        database.exec('ROLLBACK TO frozen_adverse');
        database.exec('RELEASE frozen_adverse');
      }
    }
    expect(repository.readExplanation('pack-1')?.retrievalTrace).toMatchObject({
      rerankCandidateCount: 2,
      rerankState: 'USED',
      rerankReceipt: {
        profileId: 'reranker-1',
        permissionId: 'permission-1',
        candidateDigest: 'c'.repeat(64),
      },
    });
    expect(repository.readExplanation('pack-1')?.decisions).toEqual([]);
    expect(database.get('SELECT source_id FROM ct_context_pack_evidence_spans')).toEqual({ source_id: 'source-1' });
    expect(() =>
      database.run(
        `INSERT INTO ct_context_pack_evidence_spans
       SELECT pack_id, item_ordinal, 100, evidence_span_id, source_revision_id,
              source_id, revision_seq, fragment_ordinal, evidence_role, link_role,
              link_ordinal, start_utf8_byte, end_utf8_byte, quote_sha256,
              line_start, line_end
       FROM ct_context_pack_evidence_spans WHERE pack_id = 'pack-1'`,
      ),
    ).toThrow();
    database.run(`DELETE FROM ct_context_pack_evidence_spans WHERE pack_id = 'pack-1'`);
    expect(() => repository.readExplanation('pack-1')).toThrow(ContextStateCorrupt);
    expect(repository.invalidateSource('source-1', 2)).toBe(1);
    expect(
      repository.readFrozen({
        runId: 'run-1',
        nativeTurnId: 'turn-1',
        packIdentity: 'pack-identity-1',
      }),
    ).toBeNull();
    expect(database.get(`SELECT state FROM ct_work_receipts WHERE receipt_kind = 'SOURCE_INVALIDATION'`)).toEqual({ state: 'completed' });
    expect(database.get(`SELECT state FROM ct_work_receipts WHERE receipt_kind = 'PACK_EXPIRY'`)).toEqual({ state: 'pending' });
  });
});
