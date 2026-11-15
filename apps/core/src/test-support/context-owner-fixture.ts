import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { CurrentCognitionRevision } from '../modules/cognition/cognition-contract.js';
import type { JudgmentStandardView } from '../modules/cognition/judgment-standard-view.js';
import { Context } from '../modules/context/context.js';
import type { ContextCandidateSelection, ContextDependencies, ContextRequest } from '../modules/context/context-contract.js';
import { ContextIndexStale } from '../modules/context/context-errors.js';
import { RerankerStage } from '../modules/context/reranker-stage.js';
import { canonicalDataUseScopeJson, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { openMigratedFixtureDatabase } from './migrated-database-fixture.js';

export const noEvaluation = {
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

export const request = (overrides: Partial<ContextRequest> = {}): ContextRequest => ({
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

export function harness(evidenceAnswer?: ContextDependencies['evidenceAnswer']) {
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
             applicability_json, allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
             assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
           ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1)`,
          entry.revisionId,
          entry.cognitionId,
          entry.statement,
          entry.type,
          JSON.stringify(entry.applicability),
          JSON.stringify(entry.allowedInfluence),
          entry.temporalValidity.kind,
          'effectiveFromMs' in entry.temporalValidity ? entry.temporalValidity.effectiveFromMs : null,
          'expiresAtMs' in entry.temporalValidity ? entry.temporalValidity.expiresAtMs : null,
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

export function closeContextOwnerFixtures() {
  productionResourceCleanupPolicy.run('Context fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()?.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
}
