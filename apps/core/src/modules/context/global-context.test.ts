import { buildTaskQuery } from './task-query.js';
import { createHash } from 'node:crypto';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteAgentRuntimeRepository } from '../../adapters/sqlite/agent-runtime-repository.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../../adapters/sqlite/context-repository.js';
import { SqliteCognitionRepository } from '../../adapters/sqlite/cognition-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import { openMigratedFixtureDatabase } from '../../test-support/migrated-database-fixture.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { reportPreparedContextHandoff } from '../../test-support/prepared-context-handoff.js';
import { AgentRuntime } from '../agent-runtime/agent-runtime.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { JudgmentStandardView } from '../cognition/judgment-standard-view.js';
import { revision, structuredStandard } from './global-context-fixtures.js';
import { CognitionModelTransientFailure } from '../cognition/cognition-model-port.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { EvolutionConfiguration } from '../evolution/evolution-configuration.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../evolution/behavior-policy.js';
import { canonicalDataUseScopeJson, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { type CognitionModelProfile, freezeModelDestination } from '../user-control/user-control-contract.js';
import { Context } from './context.js';
import { ContextCommitRejected, ContextStateCorrupt } from './context-errors.js';
import { ContextConfiguration } from './context-configuration.js';
import type { ContextCandidateSelection, ContextDependencies, ContextRequest } from './context-contract.js';
import { CONTEXT_MAX_ITEMS_KEY, CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY, ContextDeadlineExceeded, ContextIndexStale } from './context-contract.js';
import { RerankerStage } from './reranker-stage.js';
import { CONTEXT_LIST_HEADER } from './context-policy-selection.js';
import { renderContextLine } from './context-selection-renderer.js';
import { extractRetrievalTerms, RETRIEVAL_TERM_MAX_CHARS } from './retrieval-terms.js';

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

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function seedActiveContextEvaluation(database: SqliteDatabase, packId: string, createdAtMs: number, validUntilMs: number) {
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(database));
  settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 0 });
  const evolution = new SqliteEvolutionRepository(database, settings);
  evolution.createProgramme('user-1', 'programme-1', createdAtMs);
  const bundle = { ...BASELINE_BEHAVIOR_BUNDLE, context: { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: 75 as const } };
  const digest = behaviorPolicyDigest(bundle);
  database.run(
    `INSERT INTO ev_candidates
     (candidate_id,programme_id,target,bundle_json,payload_digest,training_evaluation_id,
      prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
     VALUES ('candidate-1','programme-1','CONTEXT_SELECTION_V1',?,?,'evaluation-1','{}','TEST','{}','v1',?,?)`,
    JSON.stringify(bundle),
    digest,
    createdAtMs,
    validUntilMs,
  );
  database.run(
    `INSERT INTO ev_evaluations
     (evaluation_id,programme_id,mode,intent,target,candidate_id,state,metric_version,
      valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
     VALUES ('evaluation-1','programme-1','OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','candidate-1','PASS','v1',?,0,'{}','{}','{}',?,?)`,
    validUntilMs,
    createdAtMs,
    createdAtMs,
  );
  database.run(
    `INSERT INTO ev_dependencies (evaluation_id,owner,ref_kind,ref_id,ref_generation)
     VALUES ('evaluation-1','CT','PACK',?,?)`,
    packId,
    String(validUntilMs),
  );
  database.run(
    `UPDATE ev_policy_state SET state = 'ACTIVE', active_candidate_id = 'candidate-1',
     active_evaluation_id = 'evaluation-1', active_approval_id = 'approval-1'
     WHERE programme_id = 'programme-1'`,
  );
  return { evolution, digest };
}

const request = (overrides: Partial<ContextRequest> = {}): ContextRequest => ({
  runId: 'run-1',
  exposureId: 'exposure-1',
  userId: 'user-1',
  agentRegistrationId: 'agent-1',
  connectorInstallationId: 'installation-1',
  agentSessionGeneration: 1,
  nativeSessionId: 'session-1',
  nativeTurnId: 'turn-1',
  currentCwd: '/must/not/persist',
  taskText: 'blue deployment policy',
  deadlineMs: 100,
  signal: new AbortController().signal,
  contextPermissionGeneration: 3,
  deletionGenerationObserved: 0,
  maxItems: 20,
  outputBudgetChars: 2_200,
  ...overrides,
});

function harness(evidenceAnswer?: ContextDependencies['evidenceAnswer']) {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-context-owner-'));
  directories.push(directory);
  const database = openMigratedFixtureDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(
    `INSERT INTO uc_cognition_model_profiles (
       profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
       credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
       state, generation, created_at_ms, updated_at_ms
     ) VALUES ('llm-test', 'LLM', 'OPENAI_COMPATIBLE',
       'https://models.example.test/v1/chat/completions', 'model-test', ?, NULL, NULL, ?, ?,
       'active', 1, 1, 1)`,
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
    JSON.stringify({ kind: 'LLM', inputBudgetTokens: 8_000, outputBudgetTokens: 1_000, timeoutMs: 5_000 }),
    `sha256:${'a'.repeat(64)}`,
  );
  database.run(
    `INSERT INTO ct_evidence_qa_qualifications (
       qualification_id, binding_digest, retrieval_mode, profile_id, profile_generation,
       model_id, model_identity_kind, provider_fingerprint, benchmark_version,
       benchmark_digest, benchmark_threshold_permille, benchmark_case_count,
       benchmark_passed_count, qualified_at_ms, expires_at_ms
     ) VALUES (
       'qualification-test', ?, 'L1V0N0R0', 'llm-test', 1, 'model-test',
       'IMMUTABLE_REVISION', 'artifact-test', 'evidence-qa-human-labels-v1', ?,
       1000, 4, 4, 1, NULL
     )`,
    'b'.repeat(64),
    'c'.repeat(64),
  );
  const payload = Buffer.from('x');
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, source_generation,
       lifecycle_state, created_at_ms
     ) VALUES ('source-1', 'user-1', 'FILE', x'01', 1, 'ACTIVE', 1)`,
  );
  database.run(`INSERT INTO se_content_objects VALUES ('content-1', ?, 1, ?, 1, NULL)`, createHash('sha256').update(payload).digest('hex'), payload);
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, parent_source_revision_id, revision_seq,
       revision_kind, completeness, content_id, cwd_hint, native_turn_id,
       permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES (
       'source-revision-1', 'source-1', NULL, 1, 'FILE_IMPORTED', 'COMPLETE',
       'content-1', NULL, NULL, 0, 0, 1, 1, 1
     )`,
  );
  database.run(`INSERT INTO se_evidence (
    evidence_id, source_revision_id, role, fragment_ordinal,
    agent_registration_id, created_at_ms
  ) VALUES ('evidence-1', 'source-revision-1', 'DOCUMENT', 0, NULL, 1)`);
  database.run(`INSERT INTO se_evidence_spans VALUES ('span-1', 'evidence-1', 0, 1, ?, 1, 1, 1)`, createHash('sha256').update(payload).digest('hex'));
  database.run(`UPDATE dl_data_use_generations SET current_generation = 3 WHERE use_kind = 'CONTEXT_DELIVERY'`);
  database.run(
    `INSERT INTO dl_data_use_grants (
       permission_id, use_kind, user_id, scope_json, state, generation,
       retention_policy, created_at_ms, updated_at_ms
     ) VALUES ('context-grant', 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', 3,
               'KEEP_UNTIL_USER_DELETES', 1, 1)`,
    canonicalDataUseScopeJson(exactDataUseScope({ agent: 'agent-1' })),
  );
  database.run(`UPDATE cg_owner_state SET watermark = 7, context_watermark = 0 WHERE owner_id = 1`);
  let revisions: CurrentCognitionRevision[] = [];
  let candidateRefs: Array<{ revisionId: string; cognitionId: string }> = [];
  let appliedWatermark = '7';
  let ownerWatermark = '7';
  let nowMs = 1_700_000_000_000;
  let monotonicNowMs = 0;
  let selectorSignal: AbortSignal | undefined;
  let selectorTerms: readonly string[] | undefined;
  let selectorLimit = 0;
  let reranker: Pick<RerankerStage, 'rerank'> | null = null;
  let standardView: JudgmentStandardView | null = null;
  let decisionSupportEnabled = false;
  let decisionPolicyReads = 0;
  let heldStandard = false;
  let judgmentLaneUnavailable = false;
  let budgetAvailable = true;
  let staleAnswerCheck = 0;
  let staleAnswerOnSecondCheck = false;
  const context = new Context({
    repository: new SqliteContextRepository(database),
    interventionBudget: { reserve: () => budgetAvailable },
    selector: {
      selectWorkshop: async () => {
        throw new Error('Workshop selection is outside this Agent Run fixture');
      },
      select: async (input) => {
        selectorSignal = input.signal;
        selectorTerms = input.terms;
        selectorLimit = input.limit;
        if (appliedWatermark !== ownerWatermark) throw new ContextIndexStale();
        const selection = {
          cognitionWatermark: appliedWatermark,
          contextWatermark: 0,
          candidateRefs,
          protectedCount: 0,
          retrievalTrace: {
            evaluatedAtMs: nowMs,
            cognitionWatermark: appliedWatermark,
            contextWatermark: 0,
            eligibilityDigest: '0'.repeat(64),
            deletionGeneration: 0,
            rejectionCounts: {
              DELIVERY_DENIED: 0,
              INFLUENCE_NOT_RETRIEVAL: 0,
              NOT_YET_EFFECTIVE: 0,
              TEMPORALLY_EXPIRED: 0,
            },
            eligibleCount: candidateRefs.length,
            lexicalCandidateCount: candidateRefs.length,
            lexicalState: 'USED',
            vectorCandidateCount: 0,
            vectorState: 'DISABLED_INDEX',
            vectorReceipt: null,
            relationCandidateCount: 0,
            relationState: candidateRefs.length === 0 ? 'NOT_USED_NO_SEEDS' : 'NOT_USED_NO_MATCHES',
            rerankCandidateCount: 0,
            rerankState: candidateRefs.length === 0 ? 'NOT_USED_NO_CANDIDATES' : 'DISABLED_PROFILE',
            rerankReceipt: null,
          },
        } satisfies ContextCandidateSelection;
        return reranker === null
          ? selection
          : reranker.rerank({
              selection,
              queryText: input.queryText,
              deadlineMs: input.deadlineMs,
              signal: input.signal,
              recheckEligibility: async () => true,
            });
      },
      selectPair: async () => {
        throw new Error('paired selection is not part of this live Context fixture');
      },
      rerankEvaluationArm: async () => {
        throw new Error('rerank is outside this live Context fixture');
      },
      close: async () => undefined,
    },
    evidencePackager: {
      package: (refs) =>
        refs.map((ref) => {
          const entry = revisions.find(({ revisionId, cognitionId }) => revisionId === ref.revisionId && cognitionId === ref.cognitionId);
          if (entry === undefined) throw new ContextIndexStale();
          return {
            revision: entry,
            evidenceSpans: entry.evidenceRefs.map((link) => ({
              evidenceSpanId: link.evidenceSpanId,
              sourceRevisionId: link.sourceRevisionId,
              sourceId: 'source-1',
              revisionSeq: 1,
              fragmentOrdinal: 0,
              role: 'DOCUMENT' as const,
              linkRole: link.linkRole,
              linkOrdinal: link.ordinal,
              startUtf8Byte: 0,
              endUtf8Byte: 1,
              quoteSha256: createHash('sha256').update(payload).digest('hex'),
              lineStart: 1,
              lineEnd: 1,
            })),
            evidenceContents: entry.evidenceRefs.map((link) => ({
              evidenceSpanId: link.evidenceSpanId,
              quoteSha256: createHash('sha256').update(payload).digest('hex'),
              quote: payload.toString('utf8'),
            })),
          };
        }),
    },
    p5Settings: {
      read: () => ({
        p5Enabled: decisionSupportEnabled,
        p5Revision: Number(decisionSupportEnabled),
        decisionSupportEnabled,
        decisionSupportRevision: Number(decisionSupportEnabled),
      }),
    },
    decisionSupportDeliveryPolicy: () => {
      decisionPolicyReads += 1;
      return {
        cadence: 'NORMAL',
        expressionDepth: 'EXPANDED',
        candidateId: null,
        evaluationId: null,
        policyRevision: 0,
        bundleDigest: null,
        targetDigest: 'a'.repeat(64),
      };
    },
    judgmentStandards: {
      isStructuredRevision: (revisionId) => {
        if (judgmentLaneUnavailable) throw new Error('synthetic P5 index failure');
        return revisionId === 'structured-standard';
      },
      read: (cognitionId) => (standardView?.cognitionId === cognitionId ? standardView : null),
      currentEvidenceRelations: () => [],
      currentCounterexamples: () => [],
    },
    judgmentSignals: { presentationHold: () => heldStandard },
    evidenceAnswer: evidenceAnswer ?? {
      ...noEvaluation,
      answer: async () => ({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' }),
      qualify: async () => undefined,
      status: () => ({
        state: 'UNQUALIFIED',
        qualifiedModes: 0,
        executableModes: 1,
        modelIdentityKind: null,
        expiresAtMs: null,
      }),
      isCurrent: () => !staleAnswerOnSecondCheck || ++staleAnswerCheck !== 2,
      listOnlyByUserChoice: () => true,
    },
    retentionDays: () => 30,
    nowMs: () => nowMs,
    deadlineNowMs: () => monotonicNowMs,
  });
  return {
    database,
    context,
    setRevisions: (value: CurrentCognitionRevision[]) => {
      revisions = value;
      for (const entry of value) {
        database.run(
          `INSERT OR IGNORE INTO cg_triggers (
             trigger_id, kind, target_span_refs_json, context_span_refs_json,
             observed_deletion_generation, processor_version, priority, created_at_ms
           ) VALUES (?, 'USER_REVISION', '[]', '[]', 0, 'context-test', 1, 1)`,
          `trigger-${entry.revisionId}`,
        );
        database.run(
          `INSERT OR IGNORE INTO cg_operations (
             operation_id, trigger_id, state, input_digest, due_at_ms,
             created_at_ms, updated_at_ms, terminal_at_ms
           ) VALUES (?, ?, 'completed', 'context-test', 1, 1, 1, 1)`,
          `operation-${entry.revisionId}`,
          `trigger-${entry.revisionId}`,
        );
        database.run(
          `INSERT OR IGNORE INTO cg_cognitions
             (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
           VALUES (?, NULL, 'ACTIVE', 1)`,
          entry.cognitionId,
        );
        database.run(
          `INSERT OR IGNORE INTO cg_revisions (
             cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
             applicability_json, allowed_influence_json, temporal_validity, uncertainty,
             assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
           ) VALUES (?, ?, 1, ?, ?, ?, ?, 'STANDING', ?, ?, ?, 'ACTIVE', 1)`,
          entry.revisionId,
          entry.cognitionId,
          entry.statement,
          entry.type,
          JSON.stringify(entry.applicability),
          JSON.stringify(entry.allowedInfluence),
          entry.uncertainty,
          entry.assertion,
          `operation-${entry.revisionId}`,
        );
        database.run('UPDATE cg_cognitions SET current_revision_id = ? WHERE cognition_id = ?', entry.revisionId, entry.cognitionId);
        for (const link of entry.evidenceRefs) {
          database.run(
            `INSERT OR IGNORE INTO cg_revision_evidence (
               cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
             ) VALUES (?, ?, ?, ?, ?)`,
            entry.revisionId,
            link.evidenceSpanId,
            link.sourceRevisionId,
            link.linkRole,
            link.ordinal,
          );
        }
      }
      candidateRefs = value.map((entry) => ({
        revisionId: entry.revisionId,
        cognitionId: entry.cognitionId,
      }));
    },
    setWatermarks: (applied: string, owner: string) => {
      appliedWatermark = applied;
      ownerWatermark = owner;
    },
    setNow: (value: number) => {
      nowMs = value;
    },
    setDeadlineNow: (value: number) => {
      monotonicNowMs = value;
    },
    selectorSignal: () => selectorSignal,
    selectorTerms: () => selectorTerms,
    selectorLimit: () => selectorLimit,
    setReranker: (value: Pick<RerankerStage, 'rerank'>) => {
      reranker = value;
    },
    setDecisionStandard: (value: JudgmentStandardView) => {
      standardView = value;
    },
    setDecisionSupportEnabled: (value: boolean) => {
      decisionSupportEnabled = value;
    },
    decisionPolicyReads: () => decisionPolicyReads,
    setHeldStandard: (value: boolean) => {
      heldStandard = value;
    },
    setJudgmentLaneUnavailable: (value: boolean) => {
      judgmentLaneUnavailable = value;
    },
    setBudgetAvailable: (value: boolean) => {
      budgetAvailable = value;
    },
    staleAnswerOnSecondCheck: () => {
      staleAnswerCheck = 0;
      staleAnswerOnSecondCheck = true;
    },
  };
}

afterEach(() => {
  productionResourceCleanupPolicy.run('Context fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()?.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

describe('global Context owner', () => {
  it('does not read the delivery policy for an ineligible ordinary Context request', async () => {
    const fixture = harness();
    fixture.setRevisions([revision('ordinary', { statement: 'ordinary fallback' })]);
    fixture.setDecisionSupportEnabled(true);

    const ordinary = await fixture.context.prepare(request({ taskText: 'Summarize the current workspace status.' }));
    expect(ordinary.decisionSupport?.reason).toBe('INELIGIBLE_SITUATION');
    expect(ordinary.decisionSupport?.deliveryPolicy).toBeNull();
    expect(ordinary.renderedContent).toContain('ordinary fallback');
    expect(fixture.decisionPolicyReads()).toBe(0);

    await fixture.context.prepare(request({ taskText: 'Should I choose option Alpha or option Beta?', deadlineMs: 1_000 }));
    expect(fixture.decisionPolicyReads()).toBe(1);
  });

  it('uses the same bounded Pack for an explicit choice and excludes the standard from ordinary lines', async () => {
    const fixture = harness();
    fixture.setRevisions([
      revision('ordinary', { statement: 'ordinary user preference' }),
      revision('structured-standard', { type: 'UserDecision', statement: '选择生产依赖时检查维护历史和退出成本' }),
    ]);
    fixture.setDecisionStandard(structuredStandard('选择生产依赖时检查维护历史和退出成本', '生产依赖', ['维护历史', '退出成本'], true));
    fixture.setDecisionSupportEnabled(true);
    const taskText = '我应该选择生产依赖A还是生产依赖B？请检查维护历史和退出成本。';
    const pack = await fixture.context.prepare(request({ taskText, deadlineMs: 1_000 }));
    expect(pack.decisionSupport?.reason).toBe('INCLUDED');
    expect(pack.decisionSupport?.block?.standards.map(({ revisionId }) => revisionId)).toEqual(['structured-standard']);
    expect(pack.renderedContent).toContain('Sapilume decision support:');
    expect(pack.renderedContent).toContain('ordinary user preference');
    expect(pack.items.map(({ revisionId }) => revisionId)).not.toContain('structured-standard');
    expect(JSON.stringify(pack.decisionSupport?.situation)).not.toContain(taskText);
    fixture.staleAnswerOnSecondCheck();
    fixture.context.commit(pack, () => undefined);
    const receipt = fixture.database.get<{ receipt_json: string; block_id: string }>(
      'SELECT receipt_json, block_id FROM ct_p5_decision_frames WHERE pack_id = ?',
      pack.packId,
    );
    expect(receipt?.block_id).toBe(pack.decisionSupport?.block?.blockId);
    expect(receipt?.receipt_json).not.toContain(taskText);
    expect(receipt?.receipt_json).not.toContain('选择生产依赖时检查维护历史和退出成本');
    expect(JSON.parse(receipt!.receipt_json)).toMatchObject({
      requestLineageRef: pack.requestIdentity,
      standards: [{ revisionId: 'structured-standard', situationEvidenceKey: expect.stringMatching(/^[a-f0-9]{64}$/u) }],
    });
    const explanation = fixture.context.explain({ packId: pack.packId });
    expect(explanation?.evidenceAnswer).toEqual({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' });
    expect(explanation?.decisionSupport?.block?.content).toContain('Sapilume decision support:');
    expect(explanation?.decisionSupport?.presentation).toEqual({
      packIncluded: true,
      handoffReported: false,
      renderConfirmed: false,
      renderedAtMs: null,
    });
    expect(reportPreparedContextHandoff(fixture.database, pack.packIdentity)).toMatchObject({ outcome: 'RECORDED', handoff: 'REPORTED' });
    expect(fixture.context.explain({ packId: pack.packId })?.decisionSupport?.presentation).toMatchObject({
      packIncluded: true,
      handoffReported: true,
      renderConfirmed: false,
    });
    expect(fixture.context.recordDecisionRender({ packId: pack.packId, blockId: '0'.repeat(64), rendererGeneration: 1 })).toBe('NOT_CURRENT');
    const recordRender = () =>
      fixture.context.recordDecisionRender({ packId: pack.packId, blockId: pack.decisionSupport!.block!.blockId, rendererGeneration: 1 });
    expect(recordRender()).toBe('RECORDED');
    expect(recordRender()).toBe('ALREADY_RECORDED');
    expect(fixture.context.explain({ packId: pack.packId })?.decisionSupport?.presentation.renderConfirmed).toBe(true);
  });

  it('commits the ordinary Pack when the P5 setting changes after prepare', async () => {
    const fixture = harness();
    fixture.setRevisions([revision('ordinary', { statement: 'ordinary fallback' }), revision('structured-standard', { type: 'UserDecision' })]);
    fixture.setDecisionSupportEnabled(true);
    fixture.setDecisionStandard(
      structuredStandard('choose while checking maintenance history and exit cost', 'production dependency', ['maintenance history', 'exit cost'], true),
    );
    const pack = await fixture.context.prepare(
      request({ taskText: 'Should I choose a production dependency A or B? Check maintenance history and exit cost.', deadlineMs: 1_000 }),
    );
    expect(pack.decisionSupport?.block).not.toBeNull();
    fixture.setDecisionSupportEnabled(false);
    const committed = fixture.context.commit(pack, (current) => current);
    expect(committed.decisionSupport?.reason).toBe('POLICY_CHANGED');
    expect(committed.decisionSupport?.block).toBeNull();
    expect(committed.renderedContent).toContain('ordinary fallback');
    expect(committed.renderedContent).not.toContain('Sapilume decision support:');
  });

  it('excludes a rejected standard and drops an already prepared decision block when rejection arrives before commit', async () => {
    const fixture = harness();
    fixture.setRevisions([revision('ordinary', { statement: 'ordinary fallback' }), revision('structured-standard', { type: 'UserDecision' })]);
    fixture.setDecisionSupportEnabled(true);
    fixture.setDecisionStandard(
      structuredStandard('choose while checking maintenance history and exit cost', 'production dependency', ['maintenance history', 'exit cost'], true),
    );
    const input = request({ taskText: 'Should I choose a production dependency A or B? Check maintenance history and exit cost.', deadlineMs: 1_000 });
    fixture.setHeldStandard(true);
    expect((await fixture.context.prepare(input)).decisionSupport?.block).toBeNull();
    fixture.setHeldStandard(false);
    const prepared = await fixture.context.prepare(input);
    expect(prepared.decisionSupport?.block).not.toBeNull();
    fixture.setHeldStandard(true);
    const committed = fixture.context.commit(prepared, (current) => current);
    expect(committed.decisionSupport?.reason).toBe('STANDARD_STALE');
    expect(committed.decisionSupport?.block).toBeNull();
    expect(committed.renderedContent).toContain('ordinary fallback');
  });

  it('keeps ordinary Context when the P5 work reaches its soft deadline', async () => {
    const fixture = harness();
    fixture.setRevisions([revision('ordinary', { statement: 'ordinary fallback' }), revision('structured-standard', { type: 'UserDecision' })]);
    fixture.setDecisionSupportEnabled(true);
    fixture.setDeadlineNow(901);
    const preparing = fixture.context.prepare(request({ taskText: 'Should I choose option Alpha or option Beta?', deadlineMs: 1_000, maxItems: 1 }));
    await expect(preparing).resolves.toMatchObject({ renderedContent: expect.stringContaining('ordinary fallback') });
    const pack = await preparing;
    expect(fixture.selectorLimit()).toBe(40);
    expect(pack.decisionSupport?.reason).toBe('P5_UNAVAILABLE');
    expect(pack.decisionSupport?.block).toBeNull();
    expect(pack.renderedContent).toContain('ordinary fallback');
    fixture.context.commit(pack, () => undefined);
  });

  it('omits only the judgment lane when its P5 index is unavailable', async () => {
    const fixture = harness();
    fixture.setRevisions([revision('ordinary', { statement: 'ordinary fallback' }), revision('structured-standard', { type: 'UserDecision' })]);
    fixture.setDecisionSupportEnabled(true);
    fixture.setJudgmentLaneUnavailable(true);
    const pack = await fixture.context.prepare(request({ taskText: 'Should I choose option Alpha or option Beta?', deadlineMs: 1_000 }));
    expect(pack.decisionSupport?.reason).toBe('P5_UNAVAILABLE');
    expect(pack.renderedContent).toContain('ordinary fallback');
    expect(pack.renderedContent).not.toContain('blue policy structured-standard');
    fixture.context.commit(pack, () => undefined);
  });

  it('commits ordinary Context when the shared intervention budget denies P5', async () => {
    const fixture = harness();
    fixture.setRevisions([revision('ordinary', { statement: 'ordinary fallback' }), revision('structured-standard', { type: 'UserDecision' })]);
    fixture.setDecisionStandard(structuredStandard('choose while checking maintenance history', 'dependency', ['maintenance history']));
    fixture.setDecisionSupportEnabled(true);
    const pack = await fixture.context.prepare(request({ taskText: 'Should I choose dependency A or B? Check maintenance history.', deadlineMs: 1_000 }));
    expect(pack.decisionSupport?.block).not.toBeNull();
    fixture.setBudgetAvailable(false);
    const committed = fixture.context.commit(pack, (current) => current);
    expect(committed.decisionSupport?.reason).toBe('BUDGET_EXHAUSTED');
    expect(committed.decisionSupport?.block).toBeNull();
    expect(committed.renderedContent).toContain('ordinary fallback');
    expect(committed.renderedContent).not.toContain('Sapilume decision support:');
  });

  it('never leaks a structured UserDecision through the ordinary protected line', async () => {
    const prepared = harness();
    prepared.setRevisions([
      revision('ordinary', { statement: 'ordinary user preference' }),
      revision('structured-standard', { type: 'UserDecision', statement: 'private structured judgment text' }),
    ]);

    const pack = await prepared.context.prepare(request());
    expect(pack.renderedContent).toContain('ordinary user preference');
    expect(pack.renderedContent).not.toContain('private structured judgment text');
    expect(pack.decisions).toContainEqual({
      cognitionId: 'cognition-structured-standard',
      revisionId: 'structured-standard',
      outcome: 'EXCLUDED',
      reasonCodes: ['EXCLUDED_JUDGMENT_LANE'],
    });
  });

  it('normalizes long task and cwd tokens to the shared worker term contract', async () => {
    const prepared = harness();
    const taskText = `${'背景说明。'.repeat(400)}更正：只看星云-7，不要包含退款。`;
    const currentCwd = `C:\\${'directory_'.repeat(160)}\\file-name`;

    await prepared.context.prepare(request({ taskText, currentCwd }));

    const terms = prepared.selectorTerms();
    expect(terms).toEqual(extractRetrievalTerms(`${buildTaskQuery(taskText).text} ${currentCwd.slice(0, 512)}`));
    expect(terms?.every((term) => term.length <= RETRIEVAL_TERM_MAX_CHARS)).toBe(true);
    expect(terms).toContain('不要');
  });

  it('persists and reads a local fallback after a real Reranker transient failure without an adoption receipt', async () => {
    const prepared = harness();
    const candidate = revision('rerank-transient');
    const candidates = [candidate, revision('rerank-transient-second')];
    prepared.setRevisions(candidates);
    const destination = freezeModelDestination('https://models.example.test/v1/rerank')!;
    const profile: CognitionModelProfile = {
      profileId: 'reranker-test',
      role: 'RERANKER',
      adapterKind: 'OPENAI_COMPATIBLE',
      endpointUrl: 'https://models.example.test/v1/rerank',
      modelId: 'reranker-model-test',
      destination,
      credentialRef: null,
      credentialFingerprint: null,
      limits: { kind: 'RERANKER', candidateLimit: 20, timeoutMs: 1_000 },
      capabilityFingerprint: `sha256:${'d'.repeat(64)}`,
      state: 'active',
      generation: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(prepared.database, new ReadModelStore(prepared.database)));
    dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'RERANKER',
        modelPurpose: 'RERANK',
        destinationFingerprint: modelDestinationFingerprint(destination),
      }),
    });
    let remoteCalls = 0;
    prepared.setReranker(
      new RerankerStage({
        cognition: { readCurrent: (revisionIds) => candidates.filter(({ revisionId }) => revisionIds.includes(revisionId)) },
        dataLifecycle,
        profiles: () => [profile],
        userId: () => 'user-1',
        credentials: new InMemorySecureCredentialStore(),
        credentialService: 'context-reranker-test',
        adapterFactory: () => ({
          rerank: async () => {
            remoteCalls += 1;
            throw new CognitionModelTransientFailure('MODEL_NETWORK_TRANSIENT', 'synthetic transient failure');
          },
        }),
        deadlineNowMs: () => 0,
        wallNowMs: () => 100,
      }),
    );

    const pack = await prepared.context.prepare(request({ deadlineMs: 1_000 }));
    expect(pack.retrievalTrace).toMatchObject({ rerankCandidateCount: 2, rerankState: 'DISABLED_FAILURE', rerankReceipt: null });
    expect(remoteCalls).toBe(1);
    prepared.context.commit(pack, () => undefined);

    expect(new SqliteContextRepository(prepared.database).readExplanation(pack.packId)?.retrievalTrace).toMatchObject({
      rerankCandidateCount: 2,
      rerankState: 'DISABLED_FAILURE',
      rerankReceipt: null,
    });
  });

  it('keeps one request cancellation identity through selection and Evidence Answer', async () => {
    const signal = new AbortController().signal;
    let answerSignal: AbortSignal | undefined;
    const evidenceAnswer: ContextDependencies['evidenceAnswer'] = {
      ...noEvaluation,
      answer: async (input) => {
        answerSignal = input.signal;
        return { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' };
      },
      qualify: async () => undefined,
      status: () => ({
        state: 'UNQUALIFIED',
        qualifiedModes: 0,
        executableModes: 1,
        modelIdentityKind: null,
        expiresAtMs: null,
      }),
      isCurrent: () => true,
      listOnlyByUserChoice: () => true,
    };
    const prepared = harness(evidenceAnswer);
    prepared.setRevisions([revision('cancellation')]);

    await prepared.context.prepare(request({ signal }));

    expect(prepared.selectorSignal()).toBe(signal);
    expect(answerSignal).toBe(signal);
  });

  it('persists cited answers and downgrades a stale qualification before freezing the pack', async () => {
    let current = true;
    const answer = {
      kind: 'ANSWER' as const,
      claims: [
        {
          text: `The exact source says x. ${Array.from({ length: 24 }, () => 'Supporting detail.').join(' ')}`,
          evidenceSpanIds: ['span-1'],
        },
      ],
      qualificationId: 'qualification-test',
      bindingDigest: 'b'.repeat(64),
      retrievalMode: 'L1V0N0R0' as const,
      permissionId: 'evidence-grant',
      permissionGeneration: 1,
    };
    const evidenceAnswer: ContextDependencies['evidenceAnswer'] = {
      ...noEvaluation,
      answer: async () => answer,
      qualify: async () => undefined,
      status: () => ({
        state: 'QUALIFIED',
        qualifiedModes: 1,
        executableModes: 1,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: null,
      }),
      isCurrent: (value) => value.kind === 'EVIDENCE_LIST_ONLY' || current,
      listOnlyByUserChoice: () => true,
    };
    const persisted = harness(evidenceAnswer);
    persisted.setRevisions([revision('answered')]);
    const prepared = await persisted.context.prepare(request());
    expect(prepared.renderedContent).toContain('evidence:span-1');
    expect(() => persisted.context.commit(prepared, () => undefined)).not.toThrow();
    expect(persisted.context.explain({ packId: prepared.packId })?.evidenceAnswer).toEqual(answer);
    expect(persisted.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_evidence_answer_citations')?.count).toBe(1);

    const stale = harness(evidenceAnswer);
    stale.setRevisions([revision('stale-answer', { statement: 'blue policy' })]);
    const stalePrepared = await stale.context.prepare(request());
    expect(stalePrepared.evidenceAnswer).toEqual(answer);
    const budgetLimited = await stale.context.prepare(request({ outputBudgetChars: 256, exposureId: 'budget-only' }));
    expect(budgetLimited.evidenceAnswer).toEqual({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OUTPUT_BUDGET' });
    expect(budgetLimited.truncated).toBe(true);
    current = false;
    stale.context.commit(stalePrepared, () => undefined);
    expect(persisted.context.readFrozen({ runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity })).toBeNull();
    expect(stale.context.explain({ packId: stalePrepared.packId })?.evidenceAnswer).toEqual({
      kind: 'EVIDENCE_LIST_ONLY',
      reasonCode: 'OWNER_STALE',
    });
    expect(
      stale.context.readFrozen({
        runId: 'run-1',
        nativeTurnId: 'turn-1',
        packIdentity: stalePrepared.packIdentity,
      }),
    ).toMatchObject({ truncated: false, content: expect.stringContaining('blue policy') });
    expect(stale.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_evidence_answer_claims')?.count).toBe(0);
    if (process.platform === 'win32') {
      current = true;
      const committed = harness(evidenceAnswer);
      committed.setRevisions([revision('runtime-answer')]);
      const prepare = committed.context.prepare.bind(committed.context);
      const spy = vi.spyOn(committed.context, 'prepare').mockImplementation(async (input) => {
        const result = await prepare(input);
        expect(result.renderedContent).toContain('evidence:span-1');
        current = false;
        return result;
      });
      try {
        const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(committed.database), committed.context, 1_500, () => ({
          eligible: true,
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
        }));
        const input = { ...request(), turnId: 'runtime-stale-answer' };
        const first = await runtime.requestContextForRun(input, () => 'ALLOWED');
        expect(first).toHaveProperty('content');
        if (!('content' in first)) throw new Error('expected a committed delivery');
        expect(first.content).toContain('blue policy runtime-answer');
        expect(first.content).not.toContain('evidence:span-1');
        expect(first.delivery.contextPackIdentity).not.toBeNull();
        const frozen = committed.context.readFrozen({
          runId: first.record.runId,
          nativeTurnId: input.nativeTurnId,
          packIdentity: first.delivery.contextPackIdentity!,
        });
        expect(frozen?.content).toBe(first.content);
        const replay = await runtime.requestContextForRun(input, () => 'ALLOWED');
        expect(replay).toHaveProperty('content');
        if (!('content' in replay)) throw new Error('expected the settled delivery replay');
        expect(replay.delivery).toEqual(first.delivery);
        expect(replay.content).toBe(first.content);
        expect(replay.record).toEqual(runtime.findRun(first.record.runId));
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('keeps a selected directive when an answer fits alone but not alongside its protected line', async () => {
    const answer: ContextDependencies['evidenceAnswer'] = {
      ...noEvaluation,
      answer: async () => ({
        kind: 'ANSWER',
        claims: [{ text: 'The source supports this answer with an exact citation.', evidenceSpanIds: ['span-1'] }],
        qualificationId: 'qualification-test',
        bindingDigest: 'b'.repeat(64),
        retrievalMode: 'L1V0N0R0',
        permissionId: 'evidence-grant',
        permissionGeneration: 1,
      }),
      qualify: async () => undefined,
      status: () => ({ state: 'QUALIFIED', qualifiedModes: 1, executableModes: 1, modelIdentityKind: 'IMMUTABLE_REVISION', expiresAtMs: null }),
      isCurrent: () => true,
      listOnlyByUserChoice: () => true,
    };
    const { context, setRevisions } = harness(answer);
    const directive = revision('keep', { type: 'UserDirective', statement: 'Always verify the canonical owner before changing code.' });
    setRevisions([directive]);
    const outputBudgetChars = Buffer.byteLength(CONTEXT_LIST_HEADER + renderContextLine(directive), 'utf8');
    const prepared = await context.prepare(request({ outputBudgetChars }));
    expect(prepared.items.map((item) => item.revisionId)).toEqual(['keep']);
    expect(prepared.evidenceAnswer).toEqual({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OUTPUT_BUDGET' });
    expect(prepared.renderedContent).toContain('Always verify the canonical owner');
    expect(prepared.renderedContent).not.toContain('Sapilume evidence answer:');
  });

  it('rejects an answer citing evidence outside the prepared pack before persistence', async () => {
    const foreignAnswer: ContextDependencies['evidenceAnswer'] = {
      ...noEvaluation,
      answer: async () => ({
        kind: 'ANSWER',
        claims: [{ text: 'Unsupported', evidenceSpanIds: ['span-foreign'] }],
        qualificationId: 'qualification-test',
        bindingDigest: 'b'.repeat(64),
        retrievalMode: 'L1V0N0R0',
        permissionId: 'evidence-grant',
        permissionGeneration: 1,
      }),
      qualify: async () => undefined,
      status: () => ({
        state: 'QUALIFIED',
        qualifiedModes: 1,
        executableModes: 1,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: null,
      }),
      isCurrent: () => true,
      listOnlyByUserChoice: () => true,
    };
    const { context, database, setRevisions } = harness(foreignAnswer);
    setRevisions([revision('foreign-citation')]);
    const prepared = await context.prepare(request());
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextStateCorrupt);
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ct_context_packs WHERE pack_id = ?`, prepared.packId)?.count).toBe(0);
  });

  it('rechecks an unselected frame candidate before committing a one-item Pack', async () => {
    const prepared = harness();
    const first = revision('frame-first');
    const second = revision('frame-second');
    prepared.setRevisions([first, second]);
    const pack = await prepared.context.prepare(request({ maxItems: 1 }));
    expect(pack.items.map((item) => item.revisionId)).toEqual([first.revisionId]);
    expect(pack.selectionFrame?.candidates).toMatchObject([
      { revisionId: first.revisionId, selected: true, renderedLine: true, usedForQa: true },
      { revisionId: second.revisionId, selected: false, renderedLine: false, usedForQa: false },
    ]);
    prepared.database.run(`UPDATE cg_revisions SET lifecycle_state = 'RETRACTED' WHERE cognitive_revision_id = ?`, second.revisionId);
    expect(() => prepared.context.commit(pack, () => undefined)).toThrow(ContextIndexStale);
    expect(prepared.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ct_context_packs`)?.count).toBe(0);
  });

  it('filters temporal and influence facts once and freezes content-safe explanations', async () => {
    const { database, context, setNow, setRevisions } = harness();
    const asOf = 1_700_000_000_000;
    setNow(asOf);
    setRevisions([
      revision('directive', {
        type: 'UserDirective',
        statement: 'Always use blue.',
        conflictNotice: 'CONFLICTING_CURRENT_COGNITION',
      }),
      revision('expired', {
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: asOf },
      }),
      revision('no-influence', { allowedInfluence: ['EXPRESSION'] }),
    ]);

    const prepared = await context.prepare(request());
    expect(prepared.items.map((item) => item.revisionId)).toEqual(['directive']);
    expect(prepared.items[0]?.conflictNotice).toBe('CONFLICTING_CURRENT_COGNITION');
    expect(prepared.items[0]).toMatchObject({
      evidenceState: 'PACKAGED',
      evidenceSpans: [
        {
          evidenceSpanId: 'span-1',
          sourceRevisionId: 'source-revision-1',
          sourceId: 'source-1',
          linkRole: 'BASIS',
          linkOrdinal: 0,
        },
      ],
    });
    expect(JSON.stringify(prepared)).not.toContain('"quote"');
    expect(prepared.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ revisionId: 'expired', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] }),
        expect.objectContaining({ revisionId: 'no-influence', reasonCodes: ['EXCLUDED_INFLUENCE_NOT_APPLICABLE'] }),
      ]),
    );
    expect(JSON.stringify(prepared)).not.toContain('/must/not/persist');
    expect(JSON.stringify(prepared)).not.toContain('blue deployment policy');
    context.commit(prepared, () => undefined);
    expect(JSON.stringify(database.all('SELECT * FROM ct_context_packs'))).not.toContain('/must/not/persist');
    expect(JSON.stringify(database.all('SELECT * FROM ct_context_packs'))).not.toContain('blue deployment policy');
    const frame = database.get<{ metadata_json: string; query_binding_json: string }>(
      'SELECT metadata_json, query_binding_json FROM ct_context_selection_frames WHERE pack_id = ?',
      prepared.packId,
    );
    expect(frame).toBeDefined();
    expect(JSON.parse(frame!.query_binding_json)).toMatchObject({ kind: 'UNAVAILABLE' });
    expect(JSON.parse(frame!.metadata_json)).toMatchObject({
      candidates: [expect.objectContaining({ revisionId: 'directive', selected: true, renderedLine: true, usedForQa: true })],
    });
    expect(JSON.stringify(frame)).not.toContain('blue deployment policy');
    expect(JSON.stringify(frame)).not.toContain('/must/not/persist');
    expect(
      context.suggestionEvidenceIssue({
        runId: prepared.runId,
        nativeTurnId: prepared.request.nativeTurnId,
        packIdentity: prepared.packIdentity,
      }),
    ).toEqual({ packId: prepared.packId, detailCode: 'CONFLICTING_CURRENT_COGNITION' });
    database.run(`UPDATE ct_context_pack_items SET conflict_notice=NULL, provenance_health='MISSING' WHERE pack_id=?`, prepared.packId);
    expect(
      context.suggestionEvidenceIssue({ runId: prepared.runId, nativeTurnId: prepared.request.nativeTurnId, packIdentity: prepared.packIdentity }),
    ).toEqual({ packId: prepared.packId, detailCode: 'PROVENANCE_MISSING' });
    database.run(`UPDATE ct_context_pack_items SET provenance_health='HEALTHY' WHERE pack_id=?`, prepared.packId);
    const excluded = database.get<{ decision_id: string; reason_codes_json: string }>(
      `SELECT decision_id, reason_codes_json FROM ct_context_decisions WHERE pack_id=? AND outcome='EXCLUDED' ORDER BY created_at_ms, decision_id LIMIT 1`,
      prepared.packId,
    );
    if (excluded === undefined) throw new Error('excluded decision missing');
    expect(
      context.suggestionEvidenceIssue({ runId: prepared.runId, nativeTurnId: prepared.request.nativeTurnId, packIdentity: prepared.packIdentity }),
    ).toEqual({ packId: prepared.packId, detailCode: (JSON.parse(excluded.reason_codes_json) as string[])[0] });
    database.run(`UPDATE ct_context_decisions SET reason_codes_json='[]' WHERE decision_id=?`, excluded.decision_id);
    expect(() =>
      context.suggestionEvidenceIssue({ runId: prepared.runId, nativeTurnId: prepared.request.nativeTurnId, packIdentity: prepared.packIdentity }),
    ).toThrow(ContextStateCorrupt);
    database.run(`UPDATE ct_context_decisions SET reason_codes_json=? WHERE decision_id=?`, excluded.reason_codes_json, excluded.decision_id);
    expect(context.suggestionEvidenceIssue({ runId: prepared.runId, nativeTurnId: 'other-turn', packIdentity: prepared.packIdentity })).toBeNull();

    setRevisions([]);
    const expiredExplanation = context.explain({ packId: prepared.packId, cognitionId: 'cognition-expired' });
    expect(expiredExplanation).toMatchObject({
      status: 'FROZEN',
      selectedDecision: { outcome: 'EXCLUDED', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] },
    });
    expect(expiredExplanation?.decisions).toHaveLength(3);
    expect(context.explain({ packId: prepared.packId, cognitionId: 'never-evaluated' })).toMatchObject({
      status: 'HISTORICAL_DECISION_UNAVAILABLE',
      selectedDecision: null,
      decisions: expect.arrayContaining([expect.objectContaining({ cognitionId: 'cognition-expired' })]),
    });
  });

  it('fails closed on a stale lexical watermark before writing a pack', async () => {
    const { database, context, setRevisions, setWatermarks } = harness();
    setRevisions([revision('current')]);
    setWatermarks('6', '7');
    await expect(context.prepare(request())).rejects.toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('binds the eligibility snapshot global deletion watermark through commit', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('deletion-cut')]);
    const prepared = await context.prepare(request({ deletionGenerationObserved: 7 }));
    const repository = new SqliteContextRepository(database);
    expect(repository.finalRecheck(prepared, prepared.evaluatedAtMs)).toBe('OK');
    expect(
      repository.finalRecheck(
        {
          ...prepared,
          retrievalTrace: { ...prepared.retrievalTrace, deletionGeneration: prepared.retrievalTrace.deletionGeneration + 1 },
        },
        prepared.evaluatedAtMs,
      ),
    ).toBe('INDEX_STALE');
    database.run(
      `UPDATE dl_owner_generation_watermarks SET deletion_generation = 1
       WHERE metadata_id = 1`,
    );
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('repackages exact evidence inside the commit transaction and rejects head drift', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('evidence-drift')]);
    const prepared = await context.prepare(request());
    setRevisions([]);
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('keeps an exact Agent grant valid across unrelated grant-set generations', async () => {
    const { database, context, setRevisions } = harness();
    database.run(`UPDATE dl_data_use_grants SET generation = 2 WHERE permission_id = 'context-grant'`);
    setRevisions([revision('still-granted')]);
    const prepared = await context.prepare(request({ contextPermissionGeneration: 3 }));
    expect(() => context.commit(prepared, () => undefined)).not.toThrow();
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(1);
  });

  it('rolls back a pack and its run commit when the cooperative deadline is crossed', async () => {
    const { database, context, setDeadlineNow, setRevisions } = harness();
    setRevisions([revision('deadline')]);
    const prepared = await context.prepare(request({ deadlineMs: 10 }));
    expect(() =>
      context.commit(prepared, () => {
        setDeadlineNow(10);
      }),
    ).toThrow(ContextDeadlineExceeded);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('rejects a per-item deny and an organization watermark change during final recheck', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('changing')]);
    const prepared = await context.prepare(request());
    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('cognition-changing', 'agent-1', 'DENY', 'user-1', 1, 1)`,
    );
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextCommitRejected);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);

    database.run(`DELETE FROM cg_delivery_exceptions WHERE cognition_id = 'cognition-changing'`);
    database.run('UPDATE cg_owner_state SET context_watermark = 1 WHERE owner_id = 1');
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it.each([
    [
      'the exact grant is revoked',
      (database: SqliteDatabase) => {
        database.run(
          `UPDATE dl_data_use_grants SET state = 'revoked', updated_at_ms = 2
         WHERE permission_id = 'context-grant'`,
        );
      },
    ],
    [
      'the permission generation advances',
      (database: SqliteDatabase) => {
        database.run(
          `UPDATE dl_data_use_generations SET current_generation = 4
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
        );
      },
    ],
  ] as const)('rejects a prepared Pack at the final Context owner check when %s', async (_label, mutate) => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('permission-race')]);
    const prepared = await context.prepare(request());
    mutate(database);
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextCommitRejected);

    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('rejects a revision that expires after selection but before the commit transaction', async () => {
    const { database, context, setNow, setRevisions } = harness();
    setNow(100);
    setRevisions([
      revision('expiring', {
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: 101 },
      }),
    ]);
    database.run(
      `UPDATE cg_revisions
       SET temporal_validity = 'EXPIRES_AT', expires_at_ms = 101
       WHERE cognitive_revision_id = 'expiring'`,
    );
    const prepared = await context.prepare(request());
    expect(prepared.items).toHaveLength(1);

    setNow(101);
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextCommitRejected);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('closes every Pack body read at its fixed expiry before bounded maintenance deletes it', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('expiry-directive', { type: 'UserDirective' })]);
    const prepared = await context.prepare(request());
    context.commit(prepared, () => undefined);
    const expiry = Date.now() - 1;
    database.run('UPDATE ct_context_packs SET expires_at_ms = ? WHERE pack_id = ?', expiry, prepared.packId);
    database.run('UPDATE ct_context_selection_frames SET expires_at_ms = ? WHERE pack_id = ?', expiry, prepared.packId);
    database.run(`UPDATE ct_work_receipts SET due_at_ms = ? WHERE receipt_id = ?`, expiry, `pack-expiry:${prepared.packId}`);
    expect(context.readFrozen({ runId: prepared.runId, nativeTurnId: prepared.request.nativeTurnId, packIdentity: prepared.packIdentity })).toBeNull();
    expect(context.explain({ packId: prepared.packId })).toBeNull();
    const claims = context.claimDue(Date.now(), 16);
    expect(claims).toHaveLength(1);
    await context.executeClaim(claims[0]!, new AbortController().signal);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs WHERE pack_id = ?', prepared.packId)?.count).toBe(0);
  });

  it('keeps historical Cognition revisions and invalidates an active token on withdrawal', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('head-change')]);
    const prepared = await context.prepare(request());
    context.commit(prepared, () => undefined);
    const pack = database.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ?', prepared.packId)!;
    const decision = database.get<{ cognition_id: string; cognitive_revision_id: string }>(
      'SELECT cognition_id, cognitive_revision_id FROM ct_context_decisions WHERE pack_id = ? LIMIT 1',
      prepared.packId,
    )!;
    expect(decision).toMatchObject({ cognition_id: expect.any(String), cognitive_revision_id: expect.any(String) });
    const { evolution, digest } = seedActiveContextEvaluation(database, prepared.packId, Date.now(), pack.expires_at_ms);
    database.run('UPDATE cg_owner_state SET active_head_count = 1 WHERE owner_id = 1');
    expect(evolution.invalidateCognitionWithdrawal('unrelated', Date.now())).toBe(0);
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(true);

    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,
         applicability_json,allowed_influence_json,temporal_validity,uncertainty,
         assertion_status,created_by_operation_id,lifecycle_state,created_at_ms)
       SELECT 'successor-head',cognition_id,2,statement,cognition_type,
         applicability_json,allowed_influence_json,temporal_validity,uncertainty,
         assertion_status,created_by_operation_id,'ACTIVE',created_at_ms + 1
       FROM cg_revisions WHERE cognitive_revision_id = ?`,
      decision.cognitive_revision_id,
    );
    const cognition = new SqliteCognitionRepository(database, new ReadModelStore(database));
    cognition.attachWithdrawalInvalidation((cognitionId) => evolution.invalidateCognitionWithdrawal(cognitionId, Date.now()));
    expect(database.transaction(() => cognition.compareAndSwapHead(decision.cognition_id, decision.cognitive_revision_id, 'successor-head'))).toBe(true);
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(true);
    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,
         applicability_json,allowed_influence_json,temporal_validity,uncertainty,
         assertion_status,created_by_operation_id,lifecycle_state,created_at_ms)
       SELECT 'withdrawn-head',cognition_id,3,statement,cognition_type,
         applicability_json,allowed_influence_json,temporal_validity,uncertainty,
         assertion_status,created_by_operation_id,'RETRACTED',created_at_ms + 1
       FROM cg_revisions WHERE cognitive_revision_id = 'successor-head'`,
    );
    expect(database.transaction(() => cognition.compareAndSwapHead(decision.cognition_id, 'successor-head', 'withdrawn-head', 'WITHDRAWN'))).toBe(true);
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(false);
    expect(database.get('SELECT state, validity_generation AS generation FROM ev_evaluations WHERE evaluation_id = ?', 'evaluation-1')).toEqual({
      state: 'INVALIDATED',
      generation: 2,
    });
    expect(database.get('SELECT state FROM ev_policy_state WHERE programme_id = ?', 'programme-1')).toEqual({ state: 'SUSPENDED' });
  });

  it('invalidates Context evaluations when selection settings change or reset', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('setting-change')]);
    const prepared = await context.prepare(request());
    context.commit(prepared, () => undefined);
    const expiry = database.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ?', prepared.packId)!.expires_at_ms;
    const { evolution, digest } = seedActiveContextEvaluation(database, prepared.packId, Date.now(), expiry);
    const configuration = new ContextConfiguration(new SqliteConfigurationRepository(database));
    const invalidate = vi.fn(() => evolution.invalidateContextForPolicyChange('programme-1', 'CONTEXT_CONFIGURATION_CHANGED', Date.now()));
    configuration.attachSelectionConfigurationInvalidation(invalidate);
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(true);
    expect(configuration.configure(CONTEXT_MAX_ITEMS_KEY, 10, 0)).toBe(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(false);
    expect(database.get('SELECT reason_code AS reasonCode FROM ev_policy_state WHERE programme_id = ?', 'programme-1')).toEqual({
      reasonCode: 'CONTEXT_CONFIGURATION_CHANGED',
    });
    expect(configuration.configure(CONTEXT_MAX_ITEMS_KEY, 10, 1)).toBe(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(configuration.reset(CONTEXT_MAX_ITEMS_KEY, 2)).toBe(3);
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('tightens existing Pack and frame expiry with the retention command and never revives them', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('retention-directive', { type: 'UserDirective' })]);
    const prepared = await context.prepare(request());
    context.commit(prepared, () => undefined);
    const createdAtMs = Date.now() - 2 * 86_400_000;
    const originalExpiry = createdAtMs + 30 * 86_400_000;
    database.run('UPDATE ct_context_packs SET created_at_ms = ?, expires_at_ms = ? WHERE pack_id = ?', createdAtMs, originalExpiry, prepared.packId);
    database.run('UPDATE ct_context_selection_frames SET expires_at_ms = ? WHERE pack_id = ?', originalExpiry, prepared.packId);
    database.run('UPDATE ct_work_receipts SET due_at_ms = ? WHERE receipt_id = ?', originalExpiry, `pack-expiry:${prepared.packId}`);
    const identity = { runId: prepared.runId, nativeTurnId: prepared.request.nativeTurnId, packIdentity: prepared.packIdentity };
    expect(context.readFrozen(identity)).not.toBeNull();

    const repository = new SqliteContextRepository(database);
    const configuration = new ContextConfiguration(new SqliteConfigurationRepository(database), (days) => repository.tightenRetentionDays(days));
    const { evolution, digest } = seedActiveContextEvaluation(database, prepared.packId, createdAtMs, originalExpiry);
    configuration.attachPackRetentionInvalidation(() => evolution.invalidatePackRetention(Date.now()));
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(true);
    const before = database.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ?', prepared.packId);
    expect(configuration.configure(CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY, 1, 0)).toBe(1);
    const shortened = database.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ?', prepared.packId);
    const frame = database.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM ct_context_selection_frames WHERE pack_id = ?', prepared.packId);
    const receipt = database.get<{ due_at_ms: number }>('SELECT due_at_ms FROM ct_work_receipts WHERE receipt_id = ?', `pack-expiry:${prepared.packId}`);
    expect(shortened!.expires_at_ms).toBeLessThan(before!.expires_at_ms);
    expect(frame!.expires_at_ms).toBe(shortened!.expires_at_ms);
    expect(receipt!.due_at_ms).toBe(shortened!.expires_at_ms);
    expect(
      database.get(
        'SELECT state, validity_generation AS generation, valid_until_ms AS validUntilMs FROM ev_evaluations WHERE evaluation_id = ?',
        'evaluation-1',
      ),
    ).toEqual({
      state: 'INVALIDATED',
      generation: 2,
      validUntilMs: shortened!.expires_at_ms,
    });
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(false);
    expect(database.get('SELECT state FROM ev_policy_state WHERE programme_id = ?', 'programme-1')).toEqual({ state: 'SUSPENDED' });
    expect(context.readFrozen(identity)).toBeNull();
    expect(context.explain({ packId: prepared.packId })).toBeNull();
    expect(configuration.configure(CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY, 30, 1)).toBe(2);
    expect(database.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ?', prepared.packId)).toEqual(shortened);
    expect(evolution.contextPolicyTokenValid('user-1', 'evaluation-1', 1, digest, Date.now())).toBe(false);
    expect(context.readFrozen(identity)).toBeNull();
  });
  it('rolls back a failed run write and invalidates the frozen pack by normalized Source identity', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('source-backed')]);
    const prepared = await context.prepare(request());
    expect(() =>
      context.commit(prepared, () => {
        throw new Error('run write failed');
      }),
    ).toThrow('run write failed');
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
    context.commit(prepared, () => undefined);
    expect(context.readFrozen({ runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity })).not.toBeNull();
    context.applySourceDeletion({ sourceId: 'source-1' });
    expect(context.readFrozen({ runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity })).toBeNull();
  });
});
