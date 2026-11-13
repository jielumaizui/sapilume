import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteContextRepository } from '../../adapters/sqlite/context-repository.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { Context } from './context.js';
import type { ContextDependencies, ContextRequest } from './context-contract.js';

const noEvaluation = {
  previewAnswer: async () => {
    throw new Error('unexpected evaluation preview');
  },
  evaluationQualificationPlan: () => {
    throw new Error('unexpected evaluation qualification');
  },
  runEvaluationQualificationCase: async () => {
    throw new Error('unexpected evaluation qualification case');
  },
  saveEvaluationQualification: () => {
    throw new Error('unexpected evaluation qualification save');
  },
} satisfies Pick<
  ContextDependencies['evidenceAnswer'],
  'previewAnswer' | 'evaluationQualificationPlan' | 'runEvaluationQualificationCase' | 'saveEvaluationQualification'
>;

const roots: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];
afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-query-binding-'));
  roots.push(root);
  const database = openDatabase(join(root, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(`INSERT INTO ar_run_coordination_records (
    run_id, run_key, turn_id, restore_epoch, fidelity, agent_registration_id,
    connector_installation_id, agent_session_generation, native_session_id,
    native_turn_id, initial_context_eligible, context_permission_generation,
    deletion_generation_observed, observability, state, created_at_ms,
    last_observed_at_ms
  ) VALUES ('run-1', 'key-1', 'turn-1', 0, 'TURN_BOUNDED', 'agent-1',
    'installation', 1, 'session', 'native-turn', 0, 0, 0, 'OBSERVABLE', 'OPEN', 1, 1)`);
  const repository = new SqliteContextRepository(database);
  const bind = (taskText: string, currentCwd: string | null) =>
    repository.bindLiveQuery({
      runId: 'run-1',
      nativeTurnId: 'native-turn',
      taskText,
      currentCwd,
    });
  const addTurn = (id: string, text: string, cwdHint: string | null) => {
    const payload = Buffer.from(text, 'utf8');
    const digest = createHash('sha256').update(payload).digest('hex');
    database.run(
      `INSERT INTO se_sources (
      source_id, user_id, source_kind, stable_origin_key, origin_agent_id, native_session_id, source_generation,
      lifecycle_state, created_at_ms
    ) VALUES (?, 'user-1', 'AGENT_CONVERSATION', ?, 'agent-1', 'session', 1, 'ACTIVE', 1)`,
      `source-${id}`,
      Buffer.from(`origin-${id}`),
    );
    database.run(`INSERT INTO se_content_objects VALUES (?, ?, ?, ?, 1, NULL)`, `content-${id}`, digest, payload.length, payload);
    database.run(
      `INSERT INTO se_source_revisions (
      source_revision_id, source_id, revision_seq, revision_kind, completeness,
      content_id, cwd_hint, native_turn_id, permission_generation_observed,
      deletion_generation_observed, occurred_at_ms, captured_at_ms, committed_at_ms
    ) VALUES (?, ?, 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE', ?, ?, 'native-turn', 0, 0, 1, 1, 1)`,
      `revision-${id}`,
      `source-${id}`,
      `content-${id}`,
      cwdHint,
    );
    database.run(
      `INSERT INTO se_evidence (
      evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms
    ) VALUES (?, ?, 'USER', 0, 'agent-1', 1)`,
      `evidence-${id}`,
      `revision-${id}`,
    );
    database.run(`INSERT INTO se_evidence_spans VALUES (?, ?, 0, ?, ?, 1, 1, 1)`, `span-${id}`, `evidence-${id}`, payload.length, digest);
    database.run(
      `INSERT INTO ar_run_fact_links (
      link_id, run_id, kind, source_id, source_revision_id, evidence_span_id,
      native_session_id, native_turn_id, created_at_ms
    ) VALUES (?, 'run-1', 'SOURCE_TURN', ?, ?, ?, 'session', 'native-turn', 1)`,
      `link-${id}`,
      `source-${id}`,
      `revision-${id}`,
      `span-${id}`,
    );
  };
  const addPack = (queryBinding: ReturnType<typeof bind>) => {
    database.run(
      `INSERT INTO ct_context_packs (
        pack_id, pack_identity, request_identity, run_id, exposure_id,
        agent_registration_id, connector_installation_id, agent_session_generation,
        native_session_id, native_turn_id, context_permission_generation,
        deletion_generation_observed, cognition_watermark, renderer_version,
        rendered_content, truncated, evaluated_at_ms, created_at_ms, expires_at_ms,
        evidence_answer_state, evidence_answer_reason_code
      ) VALUES ('pack-1', 'identity-1', 'request-1', 'run-1', 'exposure-1',
        'agent-1', 'installation', 1, 'session', 'native-turn', 0,
        0, 0, 'renderer', '', 0, 100, 1, 1000,
        'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE')`,
    );
    database.run(
      `INSERT INTO ct_context_selection_frames (pack_id, metadata_json, query_binding_json, expires_at_ms)
       VALUES ('pack-1', ?, ?, 1000)`,
      JSON.stringify({ candidates: [], maxItems: 1, outputBudgetChars: 256, qaListOnlyByUserChoice: true }),
      JSON.stringify(queryBinding),
    );
  };
  return { database, repository, bind, addTurn, addPack };
}

describe('Context live query binding', () => {
  it.each([
    { label: 'complete', text: '请比较两个方法，保留原文否定约束。', truncated: false },
    { label: 'bounded', text: '必须保留原始约束，不要改变用户意图。'.repeat(400), truncated: true },
  ])('reconstructs $label query and rejects a changed truncation proof or Source hash', ({ text, truncated }) => {
    const { database, repository, bind, addTurn, addPack } = fixture();
    addTurn('one', text, '/workspace');
    const binding = bind(text, '/workspace');
    expect(binding).toMatchObject({ kind: 'EXACT_SOURCE', queryTruncated: truncated });
    addPack(binding);
    const query = repository.readEvaluationQuery('pack-1', 100);
    expect(query).toMatchObject({ taskText: text, taskQuery: { truncated } });
    expect(query!.taskQuery!.text.length).toBeLessThanOrEqual(4096);
    database.run(
      'UPDATE ct_context_selection_frames SET query_binding_json = ? WHERE pack_id = ?',
      JSON.stringify({ ...binding, queryTruncated: !truncated }),
      'pack-1',
    );
    expect(repository.readEvaluationQuery('pack-1', 100)).toBeNull();
    database.run('UPDATE ct_context_selection_frames SET query_binding_json = ? WHERE pack_id = ?', JSON.stringify(binding), 'pack-1');
    expect(repository.readEvaluationQuery('pack-1', 100)).toEqual(query);
    database.run('UPDATE se_evidence_spans SET quote_sha256 = ? WHERE evidence_span_id = ?', '0'.repeat(64), 'span-one');
    expect(repository.readEvaluationQuery('pack-1', 100)).toBeNull();
  });

  it('reads a controlled Source span with its saved cwd and rejects altered or deleted refs', () => {
    const { database, repository, addTurn } = fixture();
    addTurn('one', 'Controlled task', '/saved/workspace');
    const ref = {
      kind: 'CONTROLLED_NEW' as const,
      sourceId: 'source-one',
      sourceRevisionId: 'revision-one',
      evidenceSpanId: 'span-one',
      agentRegistrationId: 'agent-1',
      maxItems: 5,
      outputBudgetChars: 1200,
      expiresAtMs: 1000,
    };
    expect(repository.readControlledEvaluationQuery(ref, 100)).toMatchObject({
      taskText: 'Controlled task',
      cwd: '/saved/workspace',
      sourceRevisionId: 'revision-one',
    });
    expect(repository.readControlledEvaluationQuery({ ...ref, agentRegistrationId: 'wrong-agent' }, 100)).toBeNull();
    expect(repository.readControlledEvaluationQuery({ ...ref, evidenceSpanId: 'wrong-span' }, 100)).toBeNull();
    expect(repository.readControlledEvaluationQuery(ref, 1000)).toBeNull();
    database.run(`UPDATE se_source_revisions SET cwd_hint = NULL WHERE source_revision_id = 'revision-one'`);
    expect(repository.readControlledEvaluationQuery(ref, 100)).toBeNull();
    database.run(`UPDATE se_source_revisions SET cwd_hint = '/saved/workspace' WHERE source_revision_id = 'revision-one'`);
    database.run(`UPDATE se_sources SET lifecycle_state = 'DELETE_PENDING' WHERE source_id = 'source-one'`);
    expect(repository.readControlledEvaluationQuery(ref, 100)).toBeNull();
  });

  it('passes the reconstructed Source query and cwd into the paired selector without persisting either', async () => {
    const { database, repository, addTurn, bind, addPack } = fixture();
    addTurn('one', 'Same task', '/workspace');
    addPack(bind('Same task', '/workspace'));
    const selection = {
      cognitionWatermark: '0',
      contextWatermark: 0,
      candidateRefs: [],
      protectedCount: 0,
      retrievalTrace: {
        evaluatedAtMs: 100,
        cognitionWatermark: '0',
        contextWatermark: 0,
        eligibilityDigest: '0'.repeat(64),
        deletionGeneration: 0,
        rejectionCounts: { DELIVERY_DENIED: 0, INFLUENCE_NOT_RETRIEVAL: 0, NOT_YET_EFFECTIVE: 0, TEMPORALLY_EXPIRED: 0 },
        eligibleCount: 0,
        lexicalCandidateCount: 0,
        lexicalState: 'USED' as const,
        vectorCandidateCount: 0,
        vectorState: 'DISABLED_INDEX' as const,
        vectorReceipt: null,
        relationCandidateCount: 0,
        relationState: 'NOT_USED_NO_SEEDS' as const,
        rerankCandidateCount: 0,
        rerankState: 'NOT_USED_NO_CANDIDATES' as const,
        rerankReceipt: null,
      },
    };
    const selectPair = vi.fn(async () => [selection, selection] as const);
    const rerankEvaluationArm = vi.fn(async () => selection);
    const qualification = vi.fn(() => ({ state: 'PROFILE_UNAVAILABLE' as const }));
    const context = new Context({
      repository,
      interventionBudget: { reserve: () => true },
      p5Settings: { read: () => ({ p5Enabled: false, p5Revision: 0, decisionSupportEnabled: false, decisionSupportRevision: 0 }) },
      decisionSupportDeliveryPolicy: () => ({
        cadence: 'QUIET',
        expressionDepth: 'COMPACT',
        candidateId: null,
        evaluationId: null,
        policyRevision: 0,
        bundleDigest: null,
        targetDigest: 'a'.repeat(64),
      }),
      judgmentStandards: { isStructuredRevision: () => false, read: () => null, currentEvidenceRelations: () => [], currentCounterexamples: () => [] },
      judgmentSignals: { presentationHold: () => false },
      selector: {
        selectWorkshop: async () => {
          throw new Error('Workshop selection is outside this Agent Run fixture');
        },
        select: async () => selection,
        selectPair,
        rerankEvaluationArm,
        close: async () => undefined,
      },
      evidencePackager: { package: () => [] },
      evidenceAnswer: {
        ...noEvaluation,
        evaluationQualificationPlan: qualification,
        answer: async () => ({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' }),
        qualify: async () => undefined,
        status: () => ({ state: 'UNQUALIFIED', qualifiedModes: 0, executableModes: 0, modelIdentityKind: null, expiresAtMs: null }),
        isCurrent: () => true,
        listOnlyByUserChoice: () => false,
      },
      retentionDays: () => 30,
      nowMs: () => 100,
      deadlineNowMs: () => 0,
    });
    const baseline = { weightMode: 'EQUAL' as const, route: 'CURRENT' as const, optionalBudgetPercent: 100 as const };
    const candidate = { ...baseline, route: 'LEXICAL_ONLY' as const };
    const attempt = { beforeSend: vi.fn(), settle: vi.fn() };
    const result = await context.prepareEvaluationCut({
      inputRef: { kind: 'EXACT_SOURCE', packId: 'pack-1' },
      baseline,
      candidate,
      deadlineMs: 1_000,
      signal: new AbortController().signal,
      embeddingAttempt: attempt,
    });
    expect(result).toMatchObject({ state: 'READY', sourceRevisionId: 'revision-one', arms: [{ candidateRefs: [] }, { candidateRefs: [] }] });
    expect(selectPair).toHaveBeenCalledWith(expect.objectContaining({ queryText: 'Same task', limit: 20, arms: [baseline, candidate] }));
    if (result.state !== 'READY') throw new Error('expected evaluation cut');
    await expect(
      context.rerankEvaluationArm({
        inputRef: { kind: 'EXACT_SOURCE', packId: 'pack-1' },
        selection: result.arms[0],
        route: 'CURRENT',
        deadlineMs: 1_000,
        signal: new AbortController().signal,
        attempt,
      }),
    ).resolves.toMatchObject({ state: 'READY' });
    expect(rerankEvaluationArm).toHaveBeenCalledWith(expect.objectContaining({ queryText: 'Same task', selection: result.arms[0], attempt }));
    const controlled = {
      kind: 'CONTROLLED_NEW' as const,
      sourceId: 'source-one',
      sourceRevisionId: 'revision-one',
      evidenceSpanId: 'span-one',
      agentRegistrationId: 'agent-1',
      maxItems: 20,
      outputBudgetChars: 2200,
      expiresAtMs: 1000,
    };
    expect(context.evaluationQaPlan({ inputRef: controlled, selection, policyPayloadDigest: 'a'.repeat(64) })).toEqual({ state: 'NOT_REQUIRED' });
    expect(qualification).not.toHaveBeenCalled();
    addTurn('two', '比较两个方法，说明可能的反例。', '/workspace');
    expect(
      context.evaluationQaPlan({
        inputRef: { ...controlled, sourceId: 'source-two', sourceRevisionId: 'revision-two', evidenceSpanId: 'span-two' },
        selection,
        policyPayloadDigest: 'a'.repeat(64),
      }),
    ).toEqual({ state: 'PROFILE_UNAVAILABLE' });
    expect(qualification).toHaveBeenCalledTimes(1);
    database.run(`UPDATE se_sources SET lifecycle_state = 'DELETE_PENDING' WHERE source_id = 'source-one'`);
    await expect(
      context.rerankEvaluationArm({
        inputRef: { kind: 'EXACT_SOURCE', packId: 'pack-1' },
        selection: result.arms[0],
        route: 'CURRENT',
        deadlineMs: 1_000,
        signal: new AbortController().signal,
        attempt,
      }),
    ).resolves.toEqual({ state: 'INPUT_UNAVAILABLE', reason: 'EXACT_SOURCE_UNAVAILABLE' });
    expect(rerankEvaluationArm).toHaveBeenCalledTimes(1);
  });

  it('reconstructs a frozen evaluation query only from the exact live Source span and saved cwd', () => {
    const { database, repository, bind, addTurn, addPack } = fixture();
    addTurn('one', 'Same task', '/workspace');
    addPack(bind('Same task', '/workspace'));
    expect(repository.readEvaluationQuery('pack-1', 100)).toMatchObject({
      taskText: 'Same task',
      cwd: '/workspace',
      sourceId: 'source-one',
      sourceRevisionId: 'revision-one',
      runId: 'run-1',
      agentRegistrationId: 'agent-1',
      evaluatedAtMs: 100,
    });
    expect(
      database.get<{ query_binding_json: string }>('SELECT query_binding_json FROM ct_context_selection_frames WHERE pack_id = ?', 'pack-1')
        ?.query_binding_json,
    ).not.toContain('Same task');
    database.run(`UPDATE se_source_revisions SET cwd_hint = NULL WHERE source_revision_id = 'revision-one'`);
    expect(repository.readEvaluationQuery('pack-1', 100)).toBeNull();
    database.run(`UPDATE se_source_revisions SET cwd_hint = '/workspace' WHERE source_revision_id = 'revision-one'`);
    database.run(`UPDATE se_sources SET lifecycle_state = 'DELETE_PENDING' WHERE source_id = 'source-one'`);
    expect(repository.readEvaluationQuery('pack-1', 100)).toBeNull();
    database.run(`UPDATE se_sources SET lifecycle_state = 'ACTIVE' WHERE source_id = 'source-one'`);
    expect(repository.readEvaluationQuery('pack-1', 1000)).toBeNull();
  });

  it('uses only the exact Source user span and cwd from this Run', () => {
    const { bind, addTurn } = fixture();
    expect(bind('Same task', '/workspace')).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' });
    addTurn('one', 'Same task', '/workspace');
    expect(bind('Same task', '/workspace')).toMatchObject({
      kind: 'EXACT_SOURCE',
      sourceRevisionId: 'revision-one',
      evidenceSpanId: 'span-one',
    });
    expect(bind('Same task', '/other')).toEqual({ kind: 'UNAVAILABLE', reason: 'CWD_UNAVAILABLE' });
    expect(bind('Refresh task', '/workspace')).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_MISMATCH' });
    addTurn('two', 'Same task', '/workspace');
    expect(bind('Same task', '/workspace')).toEqual({ kind: 'UNAVAILABLE', reason: 'AMBIGUOUS_SOURCE' });
  });

  it('does not retroactively bind a Source that arrives while live selection is awaiting', async () => {
    const { repository, addTurn } = fixture();
    const context = new Context({
      repository,
      interventionBudget: { reserve: () => true },
      p5Settings: { read: () => ({ p5Enabled: false, p5Revision: 0, decisionSupportEnabled: false, decisionSupportRevision: 0 }) },
      decisionSupportDeliveryPolicy: () => ({
        cadence: 'QUIET',
        expressionDepth: 'COMPACT',
        candidateId: null,
        evaluationId: null,
        policyRevision: 0,
        bundleDigest: null,
        targetDigest: 'a'.repeat(64),
      }),
      judgmentStandards: { isStructuredRevision: () => false, read: () => null, currentEvidenceRelations: () => [], currentCounterexamples: () => [] },
      judgmentSignals: { presentationHold: () => false },
      selector: {
        selectWorkshop: async () => {
          throw new Error('Workshop selection is outside this Agent Run fixture');
        },
        select: async () => {
          addTurn('late', 'Same task', '/workspace');
          return {
            cognitionWatermark: '0',
            contextWatermark: 0,
            candidateRefs: [],
            protectedCount: 0,
            retrievalTrace: {
              evaluatedAtMs: Date.now(),
              cognitionWatermark: '0',
              contextWatermark: 0,
              eligibilityDigest: '0'.repeat(64),
              deletionGeneration: 0,
              rejectionCounts: { DELIVERY_DENIED: 0, INFLUENCE_NOT_RETRIEVAL: 0, NOT_YET_EFFECTIVE: 0, TEMPORALLY_EXPIRED: 0 },
              eligibleCount: 0,
              lexicalCandidateCount: 0,
              lexicalState: 'USED',
              vectorCandidateCount: 0,
              vectorState: 'DISABLED_INDEX',
              vectorReceipt: null,
              relationCandidateCount: 0,
              relationState: 'NOT_USED_NO_SEEDS',
              rerankCandidateCount: 0,
              rerankState: 'NOT_USED_NO_CANDIDATES',
              rerankReceipt: null,
            },
          };
        },
        selectPair: async () => {
          throw new Error('paired selection is not part of this live binding fixture');
        },
        rerankEvaluationArm: async () => {
          throw new Error('rerank is outside this live binding fixture');
        },
        close: async () => undefined,
      },
      evidencePackager: { package: () => [] },
      evidenceAnswer: {
        ...noEvaluation,
        answer: async () => ({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' }),
        qualify: async () => undefined,
        status: () => ({ state: 'UNQUALIFIED', qualifiedModes: 0, executableModes: 0, modelIdentityKind: null, expiresAtMs: null }),
        isCurrent: () => true,
        listOnlyByUserChoice: () => true,
      },
      retentionDays: () => 30,
      nowMs: () => Date.now(),
      deadlineNowMs: () => performance.now(),
    });
    const request: ContextRequest = {
      runId: 'run-1',
      exposureId: 'exposure-1',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'session',
      nativeTurnId: 'native-turn',
      currentCwd: '/workspace',
      taskText: 'Same task',
      deadlineMs: performance.now() + 10_000,
      signal: new AbortController().signal,
      contextPermissionGeneration: 0,
      deletionGenerationObserved: 0,
      maxItems: 1,
      outputBudgetChars: 256,
    };
    const prepared = await context.prepare(request);
    expect(prepared.selectionFrame?.queryBinding).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' });
    expect(repository.bindLiveQuery({ runId: 'run-1', nativeTurnId: 'native-turn', taskText: 'Same task', currentCwd: '/workspace' })).toMatchObject({
      kind: 'EXACT_SOURCE',
      sourceRevisionId: 'revision-late',
    });
    expect(prepared.selectionFrame?.queryBinding).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' });
  });
});
