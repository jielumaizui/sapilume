import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CognitionVectorQueryCapacityExceeded, SqliteCognitionVectorStore } from '../../../adapters/sqlite/cognition-vector-store.js';
import type { SqliteDatabase } from '../../../adapters/sqlite/database.js';
import { runMigrations } from '../../../adapters/sqlite/migrations.js';
import { requireWindowsSqliteCheckpointPort } from '../../../adapters/sqlite/windows-sqlite-database.js';
import { openDatabase } from '../../../composition/database-platform-policy.js';
import { openReadonlyDatabase } from '../../../composition/readonly-database-platform-policy.js';
import { defaultMigrationsDir } from '../../../composition/paths.js';
import { modelDestinationFingerprint } from '../../../support/model-destination-fingerprint.js';
import { frozenBoundaryResponse } from '../../../test-support/context-worker-boundary-responses.js';
import { canonicalDataUseScopeJson, dataUseScopeAllAny, exactDataUseScope } from '../../data-lifecycle/data-lifecycle-contract.js';
import { freezeModelDestination } from '../../user-control/user-control-contract.js';
import { ContextSelectionUnavailable } from '../context-errors.js';
import { ContextWorkerPool } from '../context-worker-pool.js';
import { evidenceAnswerRetrievalMode } from '../evidence-answer-contract.js';
import { extractRetrievalTerms, RETRIEVAL_TERM_MAX_CHARS } from '../retrieval-terms.js';
import type { ContextWorkerSelectionRequest } from './context-worker-protocol.js';
import { recheckContextCandidateSelection, selectContextCandidatePair, selectContextCandidates } from './context-worker-selection.js';

describe('readonly Context candidate selection', () => {
  let directory: string;
  let database: SqliteDatabase;
  const pools: ContextWorkerPool[] = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sapilume-context-selection-'));
    database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    database.enableWriteAheadLog();
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(`UPDATE dl_data_use_generations SET current_generation = 1, updated_at_ms = 1
                  WHERE use_kind = 'CONTEXT_DELIVERY'`);
    if (process.platform === 'win32') requireWindowsSqliteCheckpointPort(database).enableAutomaticWriteAheadLogCheckpoints();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (process.platform === 'win32') {
      const results = await Promise.allSettled(pools.splice(0).map(async (pool) => pool.close()));
      const failures: unknown[] = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      for (const cleanup of [
        async () => {
          if (database?.isOpen) await requireWindowsSqliteCheckpointPort(database).drainWriteAheadLogCheckpoint();
        },
        () => database?.close(),
        () => rmSync(directory, { recursive: true, force: true }),
      ]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Context worker selection fixture cleanup failed');
      return;
    }
    await Promise.all(pools.splice(0).map((pool) => pool.close()));
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const request = (
    overrides: Partial<Extract<ContextWorkerSelectionRequest, { consumer: 'CONTEXT' }>> = {},
  ): Extract<ContextWorkerSelectionRequest, { consumer: 'CONTEXT' }> => ({
    kind: 'SELECT',
    consumer: 'CONTEXT',
    requestId: 'request-1',
    generation: 1,
    userId: 'user-1',
    agentRegistrationId: 'agent-1',
    contextPermissionGeneration: 1,
    terms: ['deployment'],
    evaluatedAtMs: 100,
    limit: 20,
    vectorQuery: null,
    vectorState: 'DISABLED_INDEX',
    ...overrides,
  });
  const searchRequest = (): Extract<ContextWorkerSelectionRequest, { consumer: 'GLOBAL_SEARCH' }> => ({
    kind: 'SELECT',
    consumer: 'GLOBAL_SEARCH',
    requestId: 'search-1',
    generation: 1,
    userId: 'user-1',
    terms: ['deployment'],
    evaluatedAtMs: 100,
    limit: 20,
    vectorQuery: null,
    vectorState: 'DISABLED_PERMISSION',
  });

  function grant(agentRegistrationId: string | null): void {
    database.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json, state, generation,
         retention_policy, created_at_ms, updated_at_ms
       ) VALUES (?, 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', 1,
                 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
      agentRegistrationId === null ? 'legacy-wide' : `grant-${agentRegistrationId}`,
      canonicalDataUseScopeJson(agentRegistrationId === null ? dataUseScopeAllAny() : exactDataUseScope({ agent: agentRegistrationId })),
    );
  }

  function addRevision(input: {
    id: string;
    statement: string;
    type?: string;
    influence?: string[];
    temporal?: 'STANDING' | 'EFFECTIVE_FROM' | 'EXPIRES_AT';
    effectiveFromMs?: number | null;
    expiresAtMs?: number | null;
  }): void {
    const cognitionId = `cognition-${input.id}`;
    const triggerId = `trigger-${input.id}`;
    const operationId = `operation-${input.id}`;
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, target_span_refs_json, context_span_refs_json,
         observed_deletion_generation, processor_version, priority, created_at_ms
       ) VALUES (?, 'USER_REVISION', '[]', '[]', 0, 'selection-test', 1, 1)`,
      triggerId,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, due_at_ms,
         created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES (?, ?, 'completed', 'selection-test', 1, 1, 1, 1)`,
      operationId,
      triggerId,
    );
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       VALUES (?, NULL, 'ACTIVE', 1)`,
      cognitionId,
    );
    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
         applicability_json, allowed_influence_json, temporal_validity,
         effective_from_ms, expires_at_ms, uncertainty, assertion_status,
         created_by_operation_id, lifecycle_state, created_at_ms
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0.1, 'USER_CONFIRMED', ?, 'ACTIVE', 1)`,
      input.id,
      cognitionId,
      input.statement,
      input.type ?? 'WorldClaim',
      JSON.stringify({
        summary: 'deployment work',
        activities: ['deployment'],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      }),
      JSON.stringify(input.influence ?? ['RETRIEVAL']),
      input.temporal ?? 'STANDING',
      input.effectiveFromMs ?? null,
      input.expiresAtMs ?? null,
      operationId,
    );
    database.run('UPDATE cg_cognitions SET current_revision_id = ? WHERE cognition_id = ?', input.id, cognitionId);
    database.run(
      `INSERT INTO app_cognition_fts (statement, revision_id, cognition_id, cognition_type)
       VALUES (?, ?, ?, ?)`,
      input.statement,
      input.id,
      cognitionId,
      input.type ?? 'WorldClaim',
    );
  }

  function markProjectionCurrent(watermark: number): void {
    database.run(
      `INSERT INTO app_cognition_fts_work_receipts (
         receipt_id, owner_kind, owner_object_id, owner_watermark, status,
         due_at_ms, created_at_ms, applied_at_ms
       ) VALUES (?, 'COGNITION_REVISION', 'selection', ?, 'done', 1, 1, 1)`,
      `selection-receipt-${watermark}`,
      watermark,
    );
    database.run(
      `UPDATE app_cognition_fts_watermark
       SET owner_watermark = ?, latest_written_owner_watermark = ?,
           backlog_count = 0, pending_count = 0, processing_count = 0, failed_count = 0,
           readiness = 'CURRENT', updated_at_ms = 1 WHERE metadata_id = 1`,
      watermark,
      watermark,
    );
    database.run(`UPDATE cg_owner_state SET watermark = ?, context_watermark = ? WHERE owner_id = 1`, watermark, watermark);
  }

  it('resolves an exact revision ref through the same eligibility relation without a text match', () => {
    grant('agent-1');
    addRevision({ id: 'revision-exact', statement: 'unrelated body' });
    addRevision({ id: 'revision-denied', statement: 'unrelated body', influence: [] });
    markProjectionCurrent(1);
    const exact = selectContextCandidates(database, request({ terms: ['revision-exact'] }));
    expect(exact).toMatchObject({ outcome: 'READY', candidateRefs: [{ revisionId: 'revision-exact', cognitionId: 'cognition-revision-exact' }] });
    expect(selectContextCandidates(database, request({ terms: ['revision-denied'] }))).toMatchObject({ outcome: 'READY', candidateRefs: [] });
  });

  function addRelation(fromRevisionId: string, toRevisionId: string): void {
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         result_cognition_id, result_revision_id, created_at_ms
       ) VALUES (?, ?, NULL, 'ACCEPT', 'TEST_RELATION', ?, ?, 1)`,
      `decision-${fromRevisionId}-${toRevisionId}`,
      `operation-${fromRevisionId}`,
      `cognition-${fromRevisionId}`,
      fromRevisionId,
    );
    database.run(
      `INSERT INTO cg_relations (
         relation_id, from_revision_id, to_revision_id, relation_type,
         admission_decision_id, created_by_operation_id, explanation,
         lifecycle_state, created_at_ms
       ) VALUES (?, ?, ?, 'SUPPORTS', ?, ?, NULL, 'ACTIVE', 1)`,
      `relation-${fromRevisionId}-${toRevisionId}`,
      fromRevisionId,
      toRevisionId,
      `decision-${fromRevisionId}-${toRevisionId}`,
      `operation-${fromRevisionId}`,
    );
  }

  function installVectorQuery() {
    const destination = freezeModelDestination('https://models.example.com/v1/embeddings')!;
    const destinationFingerprint = modelDestinationFingerprint(destination);
    const capabilityFingerprint = `sha256:${'b'.repeat(64)}`;
    database.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, model_role, adapter_kind, endpoint_url, model_id,
         destination_json, limits_json, capability_fingerprint, state,
         generation, created_at_ms, updated_at_ms
       ) VALUES ('embedding-1', 'EMBEDDING', 'OPENAI_COMPATIBLE', ?, 'embed-1',
                 ?, ?, ?, 'active', 1, 1, 1)`,
      'https://models.example.com/v1/embeddings',
      JSON.stringify(destination),
      JSON.stringify({ kind: 'EMBEDDING', dimension: 2, timeoutMs: 1_000 }),
      capabilityFingerprint,
    );
    database.run(
      `UPDATE dl_data_use_generations SET current_generation = 2
       WHERE use_kind = 'MODEL_PROCESSING'`,
    );
    for (const [permissionId, purpose, generation] of [
      ['index-grant', 'EMBEDDING_INDEX', 1],
      ['query-grant', 'EMBEDDING_QUERY', 2],
      ['evaluation-grant', 'EVOLUTION_EVALUATION', 3],
    ] as const) {
      database.run(
        `INSERT INTO dl_data_use_grants (
           permission_id, use_kind, user_id, scope_json, state, generation,
           retention_policy, created_at_ms, updated_at_ms
         ) VALUES (?, 'MODEL_PROCESSING', 'user-1', ?, 'granted', ?,
                   'KEEP_UNTIL_USER_DELETES', 1, 1)`,
        permissionId,
        canonicalDataUseScopeJson(
          exactDataUseScope({
            processingLocation: 'REMOTE',
            provider: 'embedding-1',
            profileGeneration: 1,
            modelRole: 'EMBEDDING',
            modelPurpose: purpose,
            destinationFingerprint,
          }),
        ),
        generation,
      );
    }
    database.run(
      `INSERT INTO app_cognition_vector_generations (
         generation_id, profile_id, profile_generation, destination_fingerprint,
         capability_fingerprint, model_id, dimension, normalization, permission_id,
         permission_generation, deletion_generation, cognition_watermark,
         current_head_digest, expected_item_count, status, created_at_ms, activated_at_ms
       ) VALUES ('vector-1', 'embedding-1', 1, ?, ?, 'embed-1', 2, 'L2',
                 'index-grant', 1, 0, 2, ?, 2, 'ACTIVE', 1, 1)`,
      destinationFingerprint,
      capabilityFingerprint,
      'a'.repeat(64),
    );
    for (const [ordinal, id, values] of [
      [0, 'lexical', [0, 1]],
      [1, 'semantic', [1, 0]],
    ] as const) {
      database.run(
        `INSERT INTO app_cognition_vector_items (
           generation_id, ordinal, cognition_id, revision_id, status,
           vector, due_at_ms, completed_at_ms
         ) VALUES ('vector-1', ?, ?, ?, 'COMPLETED', ?, 1, 1)`,
        ordinal,
        `cognition-${id}`,
        id,
        Buffer.from(Float32Array.from(values).buffer),
      );
    }
    return {
      vectorBase64: Buffer.from(Float32Array.from([1, 0]).buffer).toString('base64'),
      generationId: 'vector-1',
      profileId: 'embedding-1',
      profileGeneration: 1,
      destinationFingerprint,
      capabilityFingerprint,
      modelId: 'embed-1',
      dimension: 2,
      indexPermissionId: 'index-grant',
      indexPermissionGeneration: 1,
      queryPermissionId: 'query-grant',
      queryPermissionGeneration: 2,
      deletionGeneration: 0,
      cognitionWatermark: 2,
      currentHeadDigest: 'a'.repeat(64),
    };
  }

  it('freezes pre-optimization complete responses for all consumers and four pair vector combinations', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.', type: 'UserDirective' });
    addRevision({ id: 'semantic', statement: 'Deployment summary with unrelated details.' });
    addRelation('lexical', 'semantic');
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    const body = Buffer.from('Fixed workshop source');
    const hash = createHash('sha256').update(body).digest('hex');
    database.run(
      `INSERT INTO se_sources (source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms) VALUES
       ('source', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source'),
    );
    database.run('INSERT INTO se_content_objects VALUES (?,?,?,?,?,NULL)', 'content', hash, body.length, body, 1);
    database.run(
      `INSERT INTO se_source_revisions (source_revision_id, source_id, revision_seq, revision_kind, completeness, content_id,
       permission_generation_observed, deletion_generation_observed, committed_at_ms) VALUES ('source-revision', 'source', 1,
       'USER_COMMAND_RECORDED', 'COMPLETE', 'content', 1, 0, 1)`,
    );
    database.run(
      "INSERT INTO se_evidence (evidence_id,source_revision_id,role,fragment_ordinal,created_at_ms) VALUES ('evidence','source-revision','USER',0,1)",
    );
    database.run(
      `INSERT INTO se_evidence_spans (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, line_start, line_end,
       created_at_ms) VALUES ('span', 'evidence', 0, ?, ?, 1, 1, 1)`,
      body.length,
      hash,
    );
    database.run(
      `INSERT INTO se_user_command_receipts (command_id, typed_kind, source_id, source_revision_id, evidence_span_id, created_at_ms) VALUES
       ('command', 'PLAIN', 'source', 'source-revision', 'span', 1)`,
    );
    database.run(
      `INSERT INTO cg_problem_threads (problem_id, user_id, command_id, revision, status, created_at_ms, updated_at_ms) VALUES ('problem',
       'user-1', 'command', 1, 'OPEN', 1, 1)`,
    );
    const cut = 'c'.repeat(64);
    database.run(
      `INSERT INTO ac_executions (
        execution_id,invocation_id,user_id,problem_id,caller_key,request_id,payload_digest,origin_kind,method_kind,method_version,method_digest,
        graph_json,budget_json,input_cut_json,input_cut_digest,restore_epoch,due_at_ms,permission_id,permission_generation,deletion_generation,
        revision,state,step_cursor,outcome_state,created_at_ms,updated_at_ms)
      VALUES ('execution','invocation','user-1','problem','WORKSHOP','action-request',?,'WORKSHOP','BUILTIN_BASELINE','PROBLEM_ANALYSIS_V1',?,
        '[]','{}',?,?,0,1,'capability-grant',1,0,1,'RUNNING',1,'UNKNOWN',1,1)`,
      'a'.repeat(64),
      'b'.repeat(64),
      JSON.stringify({ refs: [{ sourceId: 'source', sourceRevisionId: 'source-revision', evidenceSpanId: 'span', sourceGeneration: 1 }] }),
      cut,
    );
    database.run(
      `INSERT INTO dl_data_use_grants (permission_id, use_kind, user_id, scope_json, state, generation, retention_policy, created_at_ms,
       updated_at_ms) VALUES ('capability-grant', 'CAPABILITY_EXECUTION', 'user-1', ?, 'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
      canonicalDataUseScopeJson(exactDataUseScope({ operation: 'execution', source: cut })),
    );
    const workshop: ContextWorkerSelectionRequest = {
      ...searchRequest(),
      consumer: 'WORKSHOP_ANALYSIS',
      executionId: 'execution',
      inputCutDigest: cut,
      permissionId: 'capability-grant',
      permissionGeneration: 1,
    };
    const consumers = [request(), searchRequest(), workshop].flatMap((query) =>
      [false, true].map((enabled) => {
        const result = selectContextCandidates(database, {
          ...query,
          vectorQuery: enabled ? vectorQuery : null,
          vectorState: enabled ? 'USED' : 'DISABLED_INDEX',
        });
        expect(result.outcome).toBe('READY');
        if (result.outcome === 'READY') expect(result.trace.vectorState).toBe(enabled ? 'USED' : 'DISABLED_INDEX');
        return result;
      }),
    );
    const pairs = [false, true].flatMap((a) =>
      [false, true].map((b) =>
        selectContextCandidatePair(database, {
          ...request({
            vectorQuery: { ...vectorQuery, queryPurpose: 'EVOLUTION_EVALUATION', queryPermissionId: 'evaluation-grant', queryPermissionGeneration: 3 },
            vectorState: 'USED',
          }),
          kind: 'SELECT_PAIR',
          arms: [
            { weightMode: 'LEXICAL_HEAVY', vectorEnabled: a },
            { weightMode: 'VECTOR_HEAVY', vectorEnabled: b },
          ],
        }),
      ),
    );
    for (const pair of pairs) expect(pair.outcome).toBe('PAIR_READY');
    const denied = selectContextCandidates(database, { ...workshop, permissionGeneration: 2 });
    database.run("UPDATE app_cognition_fts_watermark SET readiness='UPDATING' WHERE metadata_id=1");
    const stale = selectContextCandidates(database, request());
    expect({ consumers, pairs, denied, stale }).toMatchSnapshot();
  });

  it.each(['EMPTY', 'REJECTED', 'SPECIAL_IDS'] as const)('matches the old JSON tuple digest for %s without changing SQLite order', (scenario) => {
    grant('agent-1');
    const ids = ['z', 'a"quote', 'back\\slash', 'line\n\t\u0001', '中文', '😀'];
    if (scenario !== 'EMPTY') {
      for (const id of ids) addRevision({ id, statement: 'Deployment receipt.', influence: scenario === 'REJECTED' ? ['EXPRESSION'] : ['RETRIEVAL'] });
    }
    markProjectionCurrent(17);
    database.run('UPDATE dl_owner_generation_watermarks SET deletion_generation=3 WHERE metadata_id=1');
    const tuples =
      scenario === 'SPECIAL_IDS'
        ? database
            .all<{ revision: string; cognition: string }>(
              'SELECT cognitive_revision_id AS revision, cognition_id AS cognition FROM cg_revisions ORDER BY cognitive_revision_id',
            )
            .map((row) => [row.revision, row.cognition])
        : [];
    const oldDigest = createHash('sha256')
      .update('sapilume-retrieval-eligibility-v1\0')
      .update('17\0' + '17\0' + '3\0' + '100\0')
      .update(JSON.stringify(tuples))
      .digest('hex');
    const result = selectContextCandidates(database, request());
    expect(result).toMatchObject({
      outcome: 'READY',
      trace: {
        eligibilityDigest: oldDigest,
        eligibleCount: tuples.length,
        rejectionCounts: { INFLUENCE_NOT_RETRIEVAL: scenario === 'REJECTED' ? ids.length : 0 },
      },
    });
  });

  it('counts only the SQL page own groups when a rejection reason is absent', () => {
    grant('agent-1');
    addRevision({ id: 'eligible', statement: 'Deployment receipt.' });
    markProjectionCurrent(1);
    const key = 'DELIVERY_DENIED';
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    try {
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        get() {
          throw new Error('inherited rejection count');
        },
      });
      expect(selectContextCandidates(database, request())).toMatchObject({
        outcome: 'READY',
        trace: { eligibleCount: 1, rejectionCounts: { DELIVERY_DENIED: 0 } },
      });
    } finally {
      if (previous) Object.defineProperty(Object.prototype, key, previous);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)('captures once and authorizes both pair arms for vectors %s/%s', (baselineVector, candidateVector) => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Deployment summary.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    const get = vi.spyOn(database, 'get');
    const pages = vi.spyOn(database, 'groupedTuplePage');
    const query = vi.spyOn(SqliteCognitionVectorStore.prototype, 'query');
    const result = selectContextCandidatePair(database, {
      ...request({
        vectorState: 'USED',
        vectorQuery: { ...vectorQuery, queryPurpose: 'EVOLUTION_EVALUATION', queryPermissionId: 'evaluation-grant', queryPermissionGeneration: 3 },
      }),
      kind: 'SELECT_PAIR',
      arms: [
        { vectorEnabled: baselineVector, weightMode: 'LEXICAL_HEAVY' },
        { vectorEnabled: candidateVector, weightMode: 'VECTOR_HEAVY' },
      ],
    });
    expect(result.outcome).toBe('PAIR_READY');
    expect(pages).toHaveBeenCalledTimes(1);
    expect(get.mock.calls.filter(([sql]) => sql.includes("WHERE use_kind = 'CONTEXT_DELIVERY'"))).toHaveLength(2);
    expect(query).toHaveBeenCalledTimes(Number(baselineVector) + Number(candidateVector));
    for (const [input] of query.mock.calls) expect(input.eligibleRevisionIds).toEqual(['lexical', 'semantic']);
    if (result.outcome !== 'PAIR_READY') throw new Error('expected pair');
    expect(result.baseline.trace.eligibilityDigest).toBe(result.candidate.trace.eligibilityDigest);
    expect(result.baseline.trace.vectorState).toBe(baselineVector ? 'USED' : 'DISABLED_POLICY');
    expect(result.candidate.trace.vectorState).toBe(candidateVector ? 'USED' : 'DISABLED_POLICY');
  });

  it('keeps authorization ahead of stale-index detection and stops a rejected pair before snapshot capture', () => {
    markProjectionCurrent(0);
    database.run("UPDATE app_cognition_fts_watermark SET readiness='UPDATING' WHERE metadata_id=1");
    const pages = vi.spyOn(database, 'groupedTuplePage');
    expect(selectContextCandidates(database, request())).toMatchObject({ outcome: 'REJECTED' });
    expect(
      selectContextCandidatePair(database, {
        ...request(),
        kind: 'SELECT_PAIR',
        arms: [
          { vectorEnabled: false, weightMode: 'EQUAL' },
          { vectorEnabled: false, weightMode: 'EQUAL' },
        ],
      }),
    ).toMatchObject({ outcome: 'REJECTED' });
    grant('agent-1');
    expect(selectContextCandidates(database, request())).toMatchObject({ outcome: 'INDEX_STALE' });
    expect(pages).not.toHaveBeenCalled();
  });

  it('keeps the separate active-head integrity count for a cross-cognition corrupt head', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Deployment summary.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    database.run("UPDATE cg_cognitions SET current_revision_id=NULL WHERE cognition_id='cognition-semantic'");
    database.run("INSERT INTO cg_cognitions (cognition_id,current_revision_id,lifecycle_state,created_at_ms) VALUES ('corrupt','semantic','ACTIVE',1)");
    database.run("UPDATE app_cognition_vector_generations SET expected_item_count=1 WHERE generation_id='vector-1'");
    const result = selectContextCandidates(database, request({ vectorState: 'USED', vectorQuery }));
    expect(result).toMatchObject({
      outcome: 'READY',
      trace: { eligibleCount: 1, vectorState: 'DISABLED_STALE', vectorCandidateCount: 0, vectorReceipt: null },
    });
  });

  it('preserves vector-capacity degradation and propagates unexpected vector errors without leaving an open transaction', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Deployment summary.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    const query = vi.spyOn(SqliteCognitionVectorStore.prototype, 'query').mockImplementation(() => {
      throw new CognitionVectorQueryCapacityExceeded('fixture capacity');
    });
    expect(selectContextCandidates(database, request({ vectorState: 'USED', vectorQuery }))).toMatchObject({
      outcome: 'READY',
      trace: { vectorState: 'DISABLED_CAPACITY', vectorCandidateCount: 0, vectorReceipt: null },
    });
    query.mockImplementation(() => {
      throw new Error('unexpected-vector-error');
    });
    expect(() => selectContextCandidates(database, request({ vectorState: 'USED', vectorQuery }))).toThrow('unexpected-vector-error');
    expect(database.inTransaction).toBe(false);
    query.mockRestore();
    expect(selectContextCandidates(database, request({ vectorState: 'USED', vectorQuery }))).toMatchObject({
      outcome: 'READY',
      trace: { vectorState: 'USED' },
    });
  });

  it('keeps protected capacity and tied ordering ahead of ordinary candidates', () => {
    grant('agent-1');
    for (const id of ['c', 'a', 'b']) addRevision({ id, statement: 'Identical directive.', type: 'UserDirective' });
    addRevision({ id: 'ordinary', statement: 'Deployment exact match.' });
    markProjectionCurrent(4);
    expect(selectContextCandidates(database, request({ limit: 2 }))).toMatchObject({
      outcome: 'READY',
      protectedCount: 2,
      candidateRefs: [
        { revisionId: 'a', cognitionId: 'cognition-a' },
        { revisionId: 'b', cognitionId: 'cognition-b' },
      ],
      trace: { eligibleCount: 4 },
    });
  });

  it.each(['GRANT', 'DELETE_GENERATION', 'HEAD'] as const)('rejects the selected cut after %s changes', (change) => {
    grant('agent-1');
    addRevision({ id: 'matched', statement: 'Deployment receipt.' });
    markProjectionCurrent(1);
    const selected = selectContextCandidates(database, request());
    if (selected.outcome !== 'READY') throw new Error('expected ready');
    if (change === 'GRANT') database.run("UPDATE dl_data_use_grants SET state='revoked' WHERE permission_id='grant-agent-1'");
    if (change === 'DELETE_GENERATION') database.run('UPDATE dl_owner_generation_watermarks SET deletion_generation=1 WHERE metadata_id=1');
    if (change === 'HEAD') database.run("UPDATE cg_cognitions SET current_revision_id=NULL WHERE cognition_id='cognition-matched'");
    expect(
      recheckContextCandidateSelection(database, {
        kind: 'RECHECK',
        consumer: 'CONTEXT',
        requestId: 'recheck',
        generation: 1,
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        contextPermissionGeneration: 1,
        recheckedAtMs: 100,
        cognitionWatermark: selected.trace.cognitionWatermark,
        contextWatermark: selected.trace.contextWatermark,
        deletionGeneration: selected.trace.deletionGeneration,
        candidateRefs: selected.candidateRefs,
      }),
    ).toMatchObject({ outcome: 'STALE' });
  });

  it('rolls back a failed readonly page and never publishes a partial snapshot', () => {
    grant('agent-1');
    database.transaction(() => {
      for (let i = 0; i < 2050; i++) addRevision({ id: `failure-${i.toString().padStart(4, '0')}`, statement: 'Deployment receipt.' });
    });
    markProjectionCurrent(2050);
    const readonly = openReadonlyDatabase(join(directory, 'sapilume.db'), 1_000);
    try {
      const original = readonly.groupedTuplePage.bind(readonly);
      let pages = 0;
      const pageRead = vi.spyOn(readonly, 'groupedTuplePage').mockImplementation((...parameters) => {
        if (++pages === 2) throw new Error('injected-page-failure');
        return original(...parameters);
      });
      expect(() => selectContextCandidates(readonly, request())).toThrow('injected-page-failure');
      expect(pages).toBe(2);
      expect(readonly.inTransaction).toBe(false);
      pageRead.mockRestore();
      expect(selectContextCandidates(readonly, request())).toMatchObject({ outcome: 'READY', trace: { eligibleCount: 2050 } });
      expect(() => readonly.run('DELETE FROM cg_cognitions')).toThrow();
    } finally {
      readonly.close();
    }
  });

  it('rejects legacy user-wide delivery permission and accepts only the exact receiving Agent', () => {
    grant(null);
    markProjectionCurrent(0);
    expect(selectContextCandidates(database, request())).toMatchObject({ outcome: 'REJECTED' });
    grant('agent-1');
    expect(selectContextCandidates(database, request())).toMatchObject({ outcome: 'READY' });
  });

  it('uses the same eligibility owner for local global Search without inventing a delivery grant', () => {
    addRevision({ id: 'searchable', statement: 'Deployment receipt.' });
    addRevision({ id: 'expression-only', statement: 'Deployment expression.', influence: ['EXPRESSION'] });
    addRevision({ id: 'expired-search', statement: 'Deployment expired.', temporal: 'EXPIRES_AT', expiresAtMs: 100 });
    markProjectionCurrent(3);
    expect(selectContextCandidates(database, searchRequest())).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'searchable', cognitionId: 'cognition-searchable' }],
      trace: { eligibleCount: 1, lexicalCandidateCount: 1, vectorState: 'DISABLED_PERMISSION' },
    });
  });

  it('never lets an item ALLOW create the receiving-Agent delivery channel', () => {
    addRevision({ id: 'matched', statement: 'Deployment receipt.' });
    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('cognition-matched', 'agent-1', 'ALLOW', 'user-1', 1, 1)`,
    );
    markProjectionCurrent(1);
    expect(selectContextCandidates(database, request())).toMatchObject({ outcome: 'REJECTED' });
    grant('agent-1');
    expect(selectContextCandidates(database, request())).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'matched', cognitionId: 'cognition-matched' }],
    });
  });

  it('keeps standing directives while filtering DENY, influence and TemporalValidity', () => {
    grant('agent-1');
    addRevision({ id: 'directive', statement: 'Always verify the canonical owner.', type: 'UserDirective' });
    addRevision({ id: 'matched', statement: 'Deployment requires a verified receipt.' });
    addRevision({ id: 'expired', statement: 'Old deployment rule.', temporal: 'EXPIRES_AT', expiresAtMs: 100 });
    addRevision({
      id: 'future',
      statement: 'Future deployment rule.',
      temporal: 'EFFECTIVE_FROM',
      effectiveFromMs: 101,
    });
    addRevision({ id: 'no-influence', statement: 'Deployment archive.', influence: ['EXPRESSION'] });
    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('cognition-matched', 'agent-1', 'DENY', 'user-1', 1, 1)`,
    );
    markProjectionCurrent(5);

    const result = selectContextCandidates(database, request());
    expect(result).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'directive', cognitionId: 'cognition-directive' }],
      trace: {
        eligibleCount: 1,
        rejectionCounts: {
          DELIVERY_DENIED: 1,
          INFLUENCE_NOT_RETRIEVAL: 1,
          NOT_YET_EFFECTIVE: 1,
          TEMPORALLY_EXPIRED: 1,
        },
      },
    });
  });

  it('reserves Context capacity for an eligible directive before ordinary lexical ranking without changing Search', () => {
    grant('agent-1');
    addRevision({ id: 'directive', statement: 'Always verify the canonical owner.', type: 'UserDirective' });
    addRevision({ id: 'ordinary', statement: 'Deployment notes with an exact lexical match.' });
    markProjectionCurrent(2);

    expect(selectContextCandidates(database, request({ limit: 1 }))).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'directive', cognitionId: 'cognition-directive' }],
    });
    expect(selectContextCandidates(database, { ...searchRequest(), limit: 1 })).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'ordinary', cognitionId: 'cognition-ordinary' }],
    });
  });

  it('applies hard eligibility before the candidate limit', () => {
    grant('agent-1');
    addRevision({ id: 'aaa-denied', statement: 'Deployment alpha.' });
    addRevision({ id: 'zzz-eligible', statement: 'Deployment omega.' });
    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('cognition-aaa-denied', 'agent-1', 'DENY', 'user-1', 1, 1)`,
    );
    markProjectionCurrent(2);

    expect(selectContextCandidates(database, request({ limit: 1 }))).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'zzz-eligible', cognitionId: 'cognition-zzz-eligible' }],
    });
  });

  it('freezes one eligibility digest and expands only through accepted eligible relations', () => {
    grant('agent-1');
    addRevision({ id: 'seed', statement: 'Deployment root receipt.' });
    addRevision({ id: 'neighbour', statement: 'Semantically connected guidance.' });
    addRevision({ id: 'hidden', statement: 'Hidden semantic guidance.' });
    addRevision({ id: 'historical', statement: 'Historical semantic guidance.' });
    addRelation('seed', 'neighbour');
    addRelation('seed', 'hidden');
    addRelation('seed', 'historical');
    database.run(
      `UPDATE cg_relations SET lifecycle_state = 'HISTORICAL'
       WHERE relation_id = 'relation-seed-historical'`,
    );
    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id,
         created_at_ms, updated_at_ms
       ) VALUES ('cognition-hidden', 'agent-1', 'DENY', 'user-1', 1, 1)`,
    );
    markProjectionCurrent(4);

    const first = selectContextCandidates(database, request());
    expect(first).toMatchObject({
      outcome: 'READY',
      candidateRefs: [
        { revisionId: 'seed', cognitionId: 'cognition-seed' },
        { revisionId: 'neighbour', cognitionId: 'cognition-neighbour' },
      ],
      trace: {
        eligibleCount: 3,
        rejectionCounts: { DELIVERY_DENIED: 1 },
        lexicalState: 'USED',
        relationCandidateCount: 1,
        relationState: 'USED',
      },
    });
    if (first.outcome !== 'READY') throw new Error('expected ready selection');
    expect(first.trace.eligibilityDigest).toMatch(/^[0-9a-f]{64}$/u);

    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id,
         created_at_ms, updated_at_ms
       ) VALUES ('cognition-neighbour', 'agent-1', 'DENY', 'user-1', 2, 2)`,
    );
    const second = selectContextCandidates(database, request());
    expect(second).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'seed', cognitionId: 'cognition-seed' }],
      trace: {
        eligibleCount: 2,
        rejectionCounts: { DELIVERY_DENIED: 2 },
        relationCandidateCount: 0,
        relationState: 'NOT_USED_NO_MATCHES',
      },
    });
    if (second.outcome !== 'READY') throw new Error('expected ready selection');
    expect(second.trace.eligibilityDigest).not.toBe(first.trace.eligibilityDigest);
  });

  it('rejects the frozen candidate cut when delivery eligibility drifts before remote egress', () => {
    grant('agent-1');
    addRevision({ id: 'matched', statement: 'Deployment receipt.' });
    markProjectionCurrent(1);
    const selected = selectContextCandidates(database, request());
    if (selected.outcome !== 'READY') throw new Error('expected ready selection');

    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id,
         created_at_ms, updated_at_ms
       ) VALUES ('cognition-matched', 'agent-1', 'DENY', 'user-1', 101, 101)`,
    );

    expect(
      recheckContextCandidateSelection(database, {
        kind: 'RECHECK',
        requestId: 'recheck-1',
        generation: 1,
        consumer: 'CONTEXT',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        contextPermissionGeneration: 1,
        recheckedAtMs: 101,
        cognitionWatermark: selected.trace.cognitionWatermark,
        contextWatermark: selected.trace.contextWatermark,
        deletionGeneration: selected.trace.deletionGeneration,
        candidateRefs: selected.candidateRefs,
      }),
    ).toMatchObject({ outcome: 'STALE' });
  });

  it('keeps an exact evaluation cut across unrelated owner writes but rejects a changed selected ref', () => {
    grant('agent-1');
    addRevision({ id: 'matched', statement: 'Deployment receipt.' });
    markProjectionCurrent(1);
    const selected = selectContextCandidates(database, request());
    if (selected.outcome !== 'READY') throw new Error('expected ready selection');
    const recheck = () =>
      recheckContextCandidateSelection(database, {
        kind: 'RECHECK',
        requestId: 'evaluation-recheck',
        generation: 1,
        consumer: 'CONTEXT',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        contextPermissionGeneration: 1,
        recheckedAtMs: 101,
        cognitionWatermark: selected.trace.cognitionWatermark,
        contextWatermark: selected.trace.contextWatermark,
        deletionGeneration: selected.trace.deletionGeneration,
        candidateRefs: selected.candidateRefs,
        exactCutOnly: true,
      });

    addRevision({ id: 'unrelated', statement: 'A separate planning note.' });
    markProjectionCurrent(2);
    expect(recheck()).toMatchObject({ outcome: 'CURRENT' });
    database.run('UPDATE cg_owner_state SET watermark = 3 WHERE owner_id = 1');
    expect(recheck()).toMatchObject({ outcome: 'CURRENT' });

    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id,
         created_at_ms, updated_at_ms
       ) VALUES ('cognition-matched', 'agent-1', 'DENY', 'user-1', 101, 101)`,
    );
    expect(recheck()).toMatchObject({ outcome: 'STALE' });
  });

  it('reports index lag as INDEX_STALE instead of timeout or empty', () => {
    grant('agent-1');
    addRevision({ id: 'matched', statement: 'Deployment receipt.' });
    markProjectionCurrent(1);
    database.run('UPDATE cg_owner_state SET watermark = 2 WHERE owner_id = 1');
    expect(selectContextCandidates(database, request())).toMatchObject({ outcome: 'INDEX_STALE' });
  });

  it('scores lexical and vector over the same exact eligible relation and degrades on revoke', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Unrelated words.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();

    expect(
      selectContextCandidates(
        database,
        request({
          vectorQuery,
          vectorState: 'USED',
        }),
      ),
    ).toMatchObject({
      outcome: 'READY',
      candidateRefs: [
        { revisionId: 'lexical', cognitionId: 'cognition-lexical' },
        { revisionId: 'semantic', cognitionId: 'cognition-semantic' },
      ],
      trace: {
        eligibleCount: 2,
        lexicalCandidateCount: 1,
        vectorCandidateCount: 2,
        vectorState: 'USED',
        vectorReceipt: expect.objectContaining({
          generationId: 'vector-1',
          profileId: 'embedding-1',
          queryPermissionId: 'query-grant',
        }),
      },
    });

    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('cognition-semantic', 'agent-1', 'DENY', 'user-1', 2, 2)`,
    );
    expect(
      selectContextCandidates(
        database,
        request({
          vectorQuery,
          vectorState: 'USED',
        }),
      ),
    ).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'lexical', cognitionId: 'cognition-lexical' }],
      trace: {
        eligibleCount: 1,
        vectorCandidateCount: 1,
        vectorState: 'USED',
        vectorReceipt: expect.objectContaining({ generationId: 'vector-1' }),
      },
    });

    database.run(`UPDATE dl_data_use_grants SET state = 'revoked' WHERE permission_id = 'query-grant'`);
    database.run(`UPDATE dl_data_use_generations SET current_generation = 3 WHERE use_kind = 'MODEL_PROCESSING'`);
    expect(
      selectContextCandidates(
        database,
        request({
          vectorQuery,
          vectorState: 'USED',
        }),
      ),
    ).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'lexical', cognitionId: 'cognition-lexical' }],
      trace: { lexicalCandidateCount: 1, vectorCandidateCount: 0, vectorState: 'DISABLED_STALE', vectorReceipt: null },
    });
  });

  it('uses the same eligible snapshot while the Context weight changes the lexical/vector ordering', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Deployment summary with unrelated details.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    const selected = (weightMode: 'EQUAL' | 'LEXICAL_HEAVY' | 'VECTOR_HEAVY') =>
      selectContextCandidates(database, request({ vectorQuery, vectorState: 'USED', weightMode }));
    const lexical = selected('LEXICAL_HEAVY');
    const vector = selected('VECTOR_HEAVY');
    expect(lexical).toMatchObject({ outcome: 'READY', candidateRefs: [{ revisionId: 'lexical' }, { revisionId: 'semantic' }] });
    expect(vector).toMatchObject({ outcome: 'READY', candidateRefs: [{ revisionId: 'semantic' }, { revisionId: 'lexical' }] });
    if (lexical.outcome !== 'READY' || vector.outcome !== 'READY') throw new Error('expected ready selection');
    expect(lexical.trace.eligibilityDigest).toBe(vector.trace.eligibilityDigest);
    expect(lexical.trace.vectorReceipt).toEqual(vector.trace.vectorReceipt);
  });

  it('selects both policy arms inside one readonly snapshot with one prepared vector', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Deployment summary with unrelated details.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    const wrongPurpose = selectContextCandidatePair(database, {
      ...request({ vectorQuery, vectorState: 'USED', limit: 2 }),
      kind: 'SELECT_PAIR',
      arms: [
        { weightMode: 'LEXICAL_HEAVY', vectorEnabled: false },
        { weightMode: 'VECTOR_HEAVY', vectorEnabled: true },
      ],
    });
    expect(wrongPurpose).toMatchObject({ outcome: 'PAIR_READY', candidate: { trace: { vectorState: 'DISABLED_STALE' } } });
    const pair = selectContextCandidatePair(database, {
      ...request({
        vectorQuery: { ...vectorQuery, queryPurpose: 'EVOLUTION_EVALUATION', queryPermissionId: 'evaluation-grant', queryPermissionGeneration: 3 },
        vectorState: 'USED',
        limit: 2,
      }),
      kind: 'SELECT_PAIR',
      arms: [
        { weightMode: 'LEXICAL_HEAVY', vectorEnabled: false },
        { weightMode: 'VECTOR_HEAVY', vectorEnabled: true },
      ],
    });
    if (pair.outcome !== 'PAIR_READY') throw new Error('expected paired selection');
    expect(pair.baseline.candidateRefs.map((ref) => ref.revisionId)).toEqual(['lexical', 'semantic']);
    expect(pair.candidate.candidateRefs.map((ref) => ref.revisionId)).toEqual(['semantic', 'lexical']);
    expect(pair.baseline.trace).toMatchObject({ vectorState: 'DISABLED_POLICY', vectorReceipt: null });
    expect(pair.candidate.trace.vectorState).toBe('USED');
    expect(pair.baseline.trace.eligibilityDigest).toBe(pair.candidate.trace.eligibilityDigest);
    expect(new Set([...pair.baseline.candidateRefs, ...pair.candidate.candidateRefs].map((ref) => ref.revisionId)).size).toBeLessThanOrEqual(160);
  });

  it('produces the qualified L0V1 mode when a one-character query skips lexical search but executes vector search', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Unrelated words.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    const result = selectContextCandidates(
      database,
      request({
        terms: extractRetrievalTerms('a'),
        vectorQuery,
        vectorState: 'USED',
      }),
    );

    expect(extractRetrievalTerms('a')).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'READY',
      trace: { lexicalState: 'NOT_USED_EMPTY_QUERY', vectorState: 'USED', relationState: 'NOT_USED_NO_MATCHES' },
    });
    if (result.outcome !== 'READY') throw new Error('expected ready selection');
    expect(evidenceAnswerRetrievalMode({ ...result.trace, rerankState: 'DISABLED_PROFILE' })).toBe('L0V1N0R0');
  });

  it('rejects a vector query whose exact Query grant generation does not match its proof', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Unrelated words.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();

    expect(
      selectContextCandidates(
        database,
        request({
          vectorQuery: { ...vectorQuery, queryPermissionGeneration: 1 },
          vectorState: 'USED',
        }),
      ),
    ).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'lexical', cognitionId: 'cognition-lexical' }],
      trace: { lexicalCandidateCount: 1, vectorCandidateCount: 0, vectorState: 'DISABLED_STALE' },
    });
  });

  it('rejects a vector query when its exact Query grant becomes ambiguous before selection', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Unrelated words.' });
    markProjectionCurrent(2);
    const vectorQuery = installVectorQuery();
    database.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json, state, generation,
         retention_policy, created_at_ms, updated_at_ms
       ) VALUES ('duplicate-query-grant', 'MODEL_PROCESSING', 'user-1', ?, 'granted', 3,
                 'KEEP_UNTIL_USER_DELETES', 2, 2)`,
      canonicalDataUseScopeJson(
        exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: 'embedding-1',
          profileGeneration: 1,
          modelRole: 'EMBEDDING',
          modelPurpose: 'EMBEDDING_QUERY',
          destinationFingerprint: vectorQuery.destinationFingerprint,
        }),
      ),
    );
    database.run(
      `UPDATE dl_data_use_generations SET current_generation = 3
       WHERE use_kind = 'MODEL_PROCESSING'`,
    );

    expect(
      selectContextCandidates(
        database,
        request({
          vectorQuery,
          vectorState: 'USED',
        }),
      ),
    ).toMatchObject({
      outcome: 'READY',
      candidateRefs: [{ revisionId: 'lexical', cognitionId: 'cognition-lexical' }],
      trace: { lexicalCandidateCount: 1, vectorCandidateCount: 0, vectorState: 'DISABLED_STALE' },
    });
  });

  it('runs the compiled production entry against the same WAL database in readonly mode', async () => {
    grant('agent-1');
    addRevision({ id: 'matched', statement: 'Deployment receipt.' });
    markProjectionCurrent(1);
    const pool = new ContextWorkerPool({
      databasePath: join(directory, 'sapilume.db'),
      workerEntryPath: fileURLToPath(new URL('../../../../dist/modules/context/worker/context-worker-entry.js', import.meta.url)),
      defaultSize: 1,
      maxSize: 1,
    });
    pools.push(pool);

    const selectionInput = {
      consumer: 'CONTEXT',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      terms: ['deployment'],
      evaluatedAtMs: 100,
      limit: 20,
      deadlineMs: performance.now() + 1_500,
      vectorQuery: null,
      vectorState: 'DISABLED_INDEX',
    } as const;
    const selection = await pool.select(selectionInput);
    expect(selection).toMatchObject({
      cognitionWatermark: '1',
      contextWatermark: 1,
      candidateRefs: [{ revisionId: 'matched', cognitionId: 'cognition-matched' }],
    });
    const [baseline, candidate] = await pool.selectPair({
      ...selectionInput,
      deadlineMs: performance.now() + 1_500,
      arms: [
        { weightMode: 'EQUAL', vectorEnabled: false },
        { weightMode: 'LEXICAL_HEAVY', vectorEnabled: false },
      ],
    });
    expect(baseline.candidateRefs).toEqual(selection.candidateRefs);
    expect(candidate.candidateRefs).toEqual(selection.candidateRefs);
    expect(baseline.retrievalTrace.eligibilityDigest).toBe(candidate.retrievalTrace.eligibilityDigest);
    await expect(
      pool.recheck({
        consumer: 'CONTEXT',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        contextPermissionGeneration: 1,
        selection,
        recheckedAtMs: 100,
        deadlineMs: performance.now() + 1_500,
      }),
    ).resolves.toBe(true);
    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id,
         created_at_ms, updated_at_ms
       ) VALUES ('cognition-matched', 'agent-1', 'DENY', 'user-1', 101, 101)`,
    );
    await expect(
      pool.recheck({
        consumer: 'CONTEXT',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        contextPermissionGeneration: 1,
        selection,
        recheckedAtMs: 101,
        deadlineMs: performance.now() + 1_500,
      }),
    ).resolves.toBe(false);
  });

  it('keeps every supported long query inside the real worker protocol while raw invalid IPC still retires the child', async () => {
    grant('agent-1');
    markProjectionCurrent(0);
    const pool = new ContextWorkerPool({
      databasePath: join(directory, 'sapilume.db'),
      workerEntryPath: fileURLToPath(new URL('../../../../dist/modules/context/worker/context-worker-entry.js', import.meta.url)),
      defaultSize: 1,
      maxSize: 1,
    });
    pools.push(pool);
    const queries = [
      'a'.repeat(128),
      'b'.repeat(129),
      'abcdefghijklmnopqrstuvwxyz'.repeat(47).slice(0, 1_200),
      '检索'.repeat(600),
      `C:\\${'directory_'.repeat(160)}\\file-name`,
    ];

    for (const query of queries) {
      const terms = extractRetrievalTerms(query);
      expect(terms.every((term) => term.length <= RETRIEVAL_TERM_MAX_CHARS)).toBe(true);
      await expect(
        pool.select({
          consumer: 'CONTEXT',
          userId: 'user-1',
          agentRegistrationId: 'agent-1',
          contextPermissionGeneration: 1,
          terms,
          evaluatedAtMs: 100,
          limit: 20,
          deadlineMs: performance.now() + 1_500,
          vectorQuery: null,
          vectorState: 'DISABLED_INDEX',
        }),
      ).resolves.toMatchObject({ candidateRefs: [] });
    }

    await expect(
      pool.select({
        consumer: 'CONTEXT',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        contextPermissionGeneration: 1,
        terms: ['x'.repeat(RETRIEVAL_TERM_MAX_CHARS + 1)],
        evaluatedAtMs: 100,
        limit: 20,
        deadlineMs: performance.now() + 1_500,
        vectorQuery: null,
        vectorState: 'DISABLED_INDEX',
      }),
    ).rejects.toBeInstanceOf(ContextSelectionUnavailable);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(
      pool.select({
        consumer: 'CONTEXT',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        contextPermissionGeneration: 1,
        terms: extractRetrievalTerms('healthy query'),
        evaluatedAtMs: 100,
        limit: 20,
        deadlineMs: performance.now() + 1_500,
        vectorQuery: null,
        vectorState: 'DISABLED_INDEX',
      }),
    ).resolves.toMatchObject({ candidateRefs: [] });
  });
  it.each([1024, 1025, 4098])('matches complete old responses across %i rows including empty eligible batches', (count) => {
    grant('agent-1');
    database.transaction(() => {
      for (let i = 0; i < count; i++)
        addRevision({
          id: `batch-${i.toString().padStart(5, '0')}`,
          statement: 'Deployment receipt.',
          influence: i >= 1024 && i < 3072 ? ['EXPRESSION'] : ['RETRIEVAL'],
        });
    });
    markProjectionCurrent(count);
    const actual = selectContextCandidates(database, request());
    expect(actual).toEqual(frozenBoundaryResponse(count, request()));
    expect(actual).toMatchObject({ outcome: 'READY', trace: { eligibleCount: count - Math.max(0, Math.min(count, 3072) - 1024) } });
  });

  it('deduplicates both exact IDs before limit and preserves the corrupt-head eligibility boundary', () => {
    grant('agent-1');
    addRevision({ id: 'exact-a', statement: 'Unrelated receipt.' });
    addRevision({ id: 'exact-b', statement: 'Unrelated receipt.' });
    addRevision({ id: 'denied', statement: 'Unrelated receipt.', influence: [] });
    markProjectionCurrent(3);
    for (const terms of [
      ['exact-a', 'cognition-exact-a', 'exact-b', 'cognition-exact-b'],
      ['denied', 'cognition-denied'],
    ]) {
      const input = request({ terms, limit: 2 });
      expect(selectContextCandidates(database, input)).toEqual(frozenBoundaryResponse(3, input));
    }
    database.run("UPDATE cg_cognitions SET current_revision_id=NULL WHERE cognition_id='cognition-exact-a'");
    database.run("INSERT INTO cg_cognitions (cognition_id,current_revision_id,lifecycle_state,created_at_ms) VALUES ('corrupt','exact-a','ACTIVE',1)");
    const input = request({ terms: ['corrupt', 'exact-a', 'cognition-exact-a'] });
    expect(selectContextCandidates(database, input)).toEqual(frozenBoundaryResponse(3, input));
    expect(selectContextCandidates(database, input)).toMatchObject({ outcome: 'READY', candidateRefs: [] });
  });

  it('retains every eligible vector ID across batch boundaries in SQLite order', () => {
    grant('agent-1');
    addRevision({ id: 'lexical', statement: 'Deployment receipt.' });
    addRevision({ id: 'semantic', statement: 'Deployment receipt.' });
    const vectorQuery = installVectorQuery();
    database.transaction(() => {
      for (let i = 0; i < 2050; i++) addRevision({ id: `vector-${i.toString().padStart(4, '0')}`, statement: 'Deployment receipt.' });
    });
    markProjectionCurrent(2052);
    database.run("UPDATE app_cognition_vector_generations SET cognition_watermark=2052,expected_item_count=2052 WHERE generation_id='vector-1'");
    vectorQuery.cognitionWatermark = 2052;
    const expected = database.all<{ id: string }>('SELECT cognitive_revision_id AS id FROM cg_revisions ORDER BY cognitive_revision_id').map((r) => r.id);
    const query = vi.spyOn(SqliteCognitionVectorStore.prototype, 'query').mockImplementation(() => {
      throw new CognitionVectorQueryCapacityExceeded('bounded-vector-proof');
    });
    expect(selectContextCandidates(database, request({ vectorState: 'USED', vectorQuery }))).toMatchObject({ outcome: 'READY' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0].eligibleRevisionIds).toEqual(expected);
  });
});
