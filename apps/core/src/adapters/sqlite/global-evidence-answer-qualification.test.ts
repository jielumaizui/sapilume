import { afterEach, describe, expect, it } from 'vitest';
import { EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE, EVIDENCE_QA_BENCHMARK_VERSION } from '../../modules/context/evidence-answer-contract.js';
import { SqliteEvidenceQaQualificationRepository } from './evidence-qa-qualification-repository.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

describe('migration 0026 Evidence Answer qualification owner', () => {
  it('persists immutable content-free receipts only for the exact active LLM profile', () => {
    const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
         credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
         state, generation, created_at_ms, updated_at_ms
       ) VALUES (?, 'LLM', 'OPENAI_COMPATIBLE', ?, ?, ?, NULL, NULL, ?, ?, 'active', 2, 1, 2)`,
      'llm-1',
      'https://models.example.test/v1/chat/completions',
      'model-2026-08-01',
      JSON.stringify({
        scheme: 'https',
        host: 'models.example.test',
        port: 443,
        basePath: '/v1/chat/completions',
        tls: 'required',
        proxy: 'none',
        redirect: 'deny',
        transport: 'https-fetch/1',
      }),
      JSON.stringify({ kind: 'LLM', inputBudgetTokens: 8000, outputBudgetTokens: 1000, timeoutMs: 30000 }),
      `sha256:${'a'.repeat(64)}`,
    );
    const repository = new SqliteEvidenceQaQualificationRepository(database);
    const receipt = {
      qualificationId: 'qualification-1',
      bindingDigest: 'b'.repeat(64),
      retrievalMode: 'L1V0N0R0' as const,
      profileId: 'llm-1',
      profileGeneration: 2,
      modelId: 'model-2026-08-01',
      modelIdentityKind: 'IMMUTABLE_REVISION' as const,
      providerFingerprint: null,
      benchmarkVersion: EVIDENCE_QA_BENCHMARK_VERSION,
      benchmarkDigest: 'c'.repeat(64),
      benchmarkThresholdPermille: EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE,
      benchmarkCaseCount: 4,
      benchmarkPassedCount: 4,
      qualifiedAtMs: 1000,
      expiresAtMs: null,
    } as const;
    repository.save([receipt]);
    expect(repository.latest(receipt.bindingDigest, receipt.retrievalMode)).toEqual(receipt);
    const replacement = { ...receipt, qualificationId: 'qualification-0' };
    repository.save([replacement]);
    expect(repository.latest(receipt.bindingDigest, receipt.retrievalMode)).toEqual(replacement);
    expect(() =>
      database.run(`UPDATE ct_evidence_qa_qualifications SET benchmark_passed_count = 0 WHERE qualification_id = ?`, receipt.qualificationId),
    ).toThrow(/immutable/u);
    expect(() => database.run(`DELETE FROM ct_evidence_qa_qualifications WHERE qualification_id = ?`, receipt.qualificationId)).toThrow(/immutable/u);
    expect(() => repository.save([{ ...receipt, qualificationId: 'qualification-stale', profileGeneration: 1 }])).toThrow(/profile is not current/u);
    expect(JSON.stringify(database.all('SELECT * FROM ct_evidence_qa_qualifications'))).not.toContain('orchard');
  });

  it('rejects live retrieval receipts that disagree with their executed lane states', () => {
    const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    harness.seedRun(database, 'run-1', 'turn-1');
    database.exec(`
      INSERT INTO ar_context_delivery_results (
        exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
        request_fingerprint, status, outcome, detail_code, context_pack_identity,
        duration_ms, context_permission_generation, deletion_generation_observed,
        agent_session_generation, handoff, created_at_ms, settled_at_ms
      ) VALUES (
        'exposure-1', 'run-1', 'request-1', 1, 'INITIAL', NULL,
        'fingerprint-1', 'SETTLED', 'EMPTY', NULL, 'identity-1',
        1, 1, 0, 1, 'NOT_ATTEMPTED', 1, 1
      );
      INSERT INTO ct_context_packs (
        pack_id, pack_identity, request_identity, run_id, exposure_id, agent_registration_id,
        connector_installation_id, agent_session_generation, native_session_id,
        native_turn_id, context_permission_generation, deletion_generation_observed,
        cognition_watermark, renderer_version, rendered_content, truncated,
        evaluated_at_ms, created_at_ms, expires_at_ms, evidence_answer_state, evidence_answer_reason_code
      ) VALUES (
        'pack-1', 'identity-1', 'request-1', 'run-1', 'exposure-1', 'agent-1', 'installation-1',
        1, 'session-1', 'turn-1', 1, 0, 0, 'v2', '', 0, 1, 1, 100000,
        'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE'
      );
    `);
    expect(() =>
      database.run(
        `INSERT INTO ct_context_retrieval_traces (
         pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
         eligibility_digest, deletion_generation, eligible_count, rejection_counts_json,
         lexical_candidate_count, lexical_state, vector_candidate_count, vector_state,
         vector_receipt_json, relation_candidate_count, relation_state,
         rerank_candidate_count, rerank_state, rerank_receipt_json
       ) VALUES (
         'pack-1', 1, 0, 0, ?, 0, 0, ?, 0, 'USED', 1, 'USED', NULL,
         0, 'NOT_USED_NO_MATCHES', 0, 'DISABLED_PROFILE', NULL
       )`,
        'a'.repeat(64),
        JSON.stringify({
          DELIVERY_DENIED: 0,
          INFLUENCE_NOT_RETRIEVAL: 0,
          NOT_YET_EFFECTIVE: 0,
          TEMPORALLY_EXPIRED: 0,
        }),
      ),
    ).toThrow(/execution receipts must match/u);
    expect(
      database.all<{ name: string }>(
        `SELECT name FROM sqlite_schema
       WHERE type = 'trigger' AND tbl_name = 'ct_context_retrieval_traces'
         AND name LIKE '%live%'
       ORDER BY name`,
      ),
    ).toEqual([{ name: 'ct_context_retrieval_traces_live_insert' }]);
  });
});
