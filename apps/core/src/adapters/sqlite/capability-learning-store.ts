import { createHash, randomUUID } from 'node:crypto';
import type { CapabilityLearningRepository, LearningAttempt } from '../../modules/evolution/capability-learning-contract.js';
import { capabilityLearningFailureCode } from '../../modules/evolution/capability-learning-contract.js';
import { evolutionBudgetWaitReason } from '../../modules/evolution/evolution-model-attempt-persistence-contract.js';
import { LearningMethodRefSchema } from '../../modules/evolution/learning-method-contract.js';
import { capabilityDigest } from '../../modules/evolution/capability-revision.js';
import { learningMethodSequence } from '../../modules/evolution/learning-method-protocol.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { SqliteActionExecutionStore } from './action-execution-store.js';
import { capabilityContentPinnedSql } from './capability-content-pins.js';
import { clearCapabilityEvaluationContent } from './capability-evaluation-content.js';
import { type CapabilityLearningRow, decodeCapabilityLearningRow } from './capability-learning-row.js';
import { SqliteCapabilityProductChanges } from './capability-product-changes.js';
import { SqliteCapabilityLearningFacts } from './capability-learning-facts.js';
import type { SqliteDatabase } from './database.js';
import type { SqliteEvolutionRepository } from './evolution-repository.js';

/** EV's capability content and learning subject use its existing programme, work and billing owners. */
export class SqliteCapabilityLearningStore extends SqliteCapabilityLearningFacts implements CapabilityLearningRepository {
  readonly modelAttempts;
  readonly productChanges;
  constructor(db: SqliteDatabase, evolution: SqliteEvolutionRepository, actions: SqliteActionExecutionStore) {
    super(db, evolution, actions);
    this.modelAttempts = evolution;
    this.productChanges = new SqliteCapabilityProductChanges(db, evolution);
  }
  transact<T>(work: () => T): T {
    return this.db.transaction(work);
  }
  restoreEpoch(): number {
    const epoch = this.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
    if (epoch === undefined) throw new Error('CAPABILITY_RESTORE_EPOCH_UNAVAILABLE');
    return epoch;
  }
  programme(userId: string): string {
    return this.evolution.findProgramme(userId)?.programmeId ?? this.evolution.createProgramme(userId, randomUUID(), Date.now()).programmeId;
  }
  hasActiveLearning(userId: string, outerId: string | null = null): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ev_learning_attempts AS learning
      LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
      WHERE learning.user_id = ? AND (? IS NULL OR learning.output_role <> 'LEARNING_METHOD' OR learning.evaluation_id <> ?)
        AND (learning.state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN')
        OR (learning.state = 'PREVIEW_READY' AND evaluation.state IN ('PROPOSING','QUEUED','RUNNING'))) LIMIT 1`,
        userId,
        outerId,
        outerId,
      ) !== undefined
    );
  }
  findRequest(userId: string, callerKey: string, requestId: string): LearningAttempt | null {
    const row = this.db.get<CapabilityLearningRow>(
      'SELECT * FROM ev_learning_attempts WHERE user_id = ? AND caller_key = ? AND request_id = ?',
      userId,
      callerKey,
      requestId,
    );
    return row === undefined ? null : decodeCapabilityLearningRow(row);
  }
  find(learningAttemptId: string): LearningAttempt | null {
    const row = this.db.get<CapabilityLearningRow>('SELECT * FROM ev_learning_attempts WHERE learning_attempt_id = ?', learningAttemptId);
    return row === undefined ? null : decodeCapabilityLearningRow(row);
  }
  findLatest(learningAttemptId: string): LearningAttempt | null {
    const origin = this.find(learningAttemptId);
    if (origin === null) return null;
    const row = this.db.get<CapabilityLearningRow>(
      `SELECT learning.* FROM ev_learning_attempts AS learning
      LEFT JOIN ev_capability_protocols AS protocol ON protocol.evaluation_id = learning.evaluation_id
      WHERE learning.root_learning_attempt_id = ? AND learning.gap_generation = ? AND learning.user_id = ? AND learning.caller_key = ?
      ORDER BY COALESCE(protocol.candidate_ordinal,0) DESC, learning.created_at_ms DESC, learning.learning_attempt_id DESC LIMIT 1`,
      origin.rootLearningAttemptId,
      origin.gapGeneration,
      origin.userId,
      origin.callerKey,
    );
    return row === undefined ? null : decodeCapabilityLearningRow(row);
  }
  findForEvaluation(evaluationId: string): LearningAttempt | null {
    const row = this.db.get<CapabilityLearningRow>('SELECT * FROM ev_learning_attempts WHERE evaluation_id = ?', evaluationId);
    return row === undefined ? null : decodeCapabilityLearningRow(row);
  }
  buildUsageKnown(learningAttemptId: string): boolean {
    const rows = this.db.all<{ state: string; input_tokens: number | null; output_tokens: number | null }>(
      `SELECT model.state,model.input_tokens,model.output_tokens FROM ev_model_attempts AS model
       WHERE model.work_id IN (SELECT work_id FROM ev_work WHERE learning_attempt_id = ?)
         OR model.action_execution_id IN (SELECT execution_id FROM ev_training_permits
           WHERE learning_attempt_id = ? AND permit_kind = 'LEARNER')`,
      learningAttemptId,
      learningAttemptId,
    );
    return rows.length > 0 && rows.every((row) => row.state === 'COMPLETED' && row.input_tokens !== null && row.output_tokens !== null);
  }
  accept(input: Parameters<CapabilityLearningRepository['accept']>[0]): LearningAttempt {
    const methodRef = LearningMethodRefSchema.parse(input.methodRef);
    const previous = input.retryOfLearningAttemptId === null ? null : this.find(input.retryOfLearningAttemptId);
    const outerId = input.orchestratorEvaluationId ?? null;
    if (
      (outerId === null) !== (input.comparison == null) ||
      (outerId !== null &&
        ((input.outputRole ?? 'TASK_METHOD') !== 'TASK_METHOD' ||
          input.callerKey !== 'L3_EVALUATOR' ||
          this.evolution.capabilityProtocol(input.evaluationId!)?.comparison?.outerEvaluationId !== outerId ||
          this.evolution.learningMethodProtocol(outerId) === null))
    )
      throw new Error('LEARNING_METHOD_COMPARISON_SCOPE_INVALID');
    if (outerId !== null) {
      const protocol = this.evolution.learningMethodProtocol(outerId)!,
        outer = this.find(protocol.learningAttemptId),
        comparison = this.evolution.capabilityProtocol(input.evaluationId!)?.comparison,
        step = learningMethodSequence(protocol, input.comparison!.phase)[input.comparison!.ordinal],
        method = outer?.candidateId == null ? null : this.storedRevision(outer.candidateId),
        expected =
          step?.arm === 'OLD'
            ? protocol.oldMethod
            : method === null
              ? null
              : { kind: 'LEARNED', capabilityRevisionId: method.revisionId, digest: capabilityDigest(method) };
      if (
        outer?.state !== 'TRAINING' ||
        outer.userId !== input.userId ||
        outer.programmeId !== input.programmeId ||
        !this.protocolCurrent(outerId, Date.now()) ||
        step === undefined ||
        method?.role !== 'LEARNING_METHOD' ||
        comparison?.phase !== input.comparison!.phase ||
        comparison.ordinal !== input.comparison!.ordinal ||
        comparison.family !== step.family ||
        canonicalJsonScj1(expected) !== canonicalJsonScj1(methodRef) ||
        canonicalJsonScj1(protocol.model) !== canonicalJsonScj1(input.modelSnapshot) ||
        canonicalJsonScj1(outer.inputCut) !== canonicalJsonScj1(input.inputCut) ||
        canonicalJsonScj1(outer.lineageRefs) !== canonicalJsonScj1(input.lineageRefs)
      )
        throw new Error('LEARNING_METHOD_COMPARISON_SCOPE_INVALID');
    }

    if (
      previous === null
        ? input.retryOfLearningAttemptId !== null ||
          input.rootLearningAttemptId !== input.learningAttemptId ||
          input.authorizationOperationId !== input.learningAttemptId
        : previous.state !== 'FAILED' ||
          this.findLatest(previous.learningAttemptId)?.learningAttemptId !== previous.learningAttemptId ||
          previous.rootLearningAttemptId !== input.rootLearningAttemptId ||
          previous.authorizationOperationId !== input.authorizationOperationId ||
          previous.userId !== input.userId ||
          previous.callerKey !== input.callerKey ||
          previous.gapId !== input.gapId ||
          previous.gapGeneration !== input.gapGeneration ||
          previous.outputRole !== (input.outputRole ?? 'TASK_METHOD') ||
          previous.orchestratorEvaluationId !== outerId ||
          canonicalJsonScj1(previous.comparison) !== canonicalJsonScj1(input.comparison ?? null) ||
          previous.permissionId !== input.permissionId ||
          previous.permissionGeneration !== input.permissionGeneration ||
          previous.inputCutDigest !== input.inputCutDigest ||
          canonicalJsonScj1(previous.modelSnapshot) !== canonicalJsonScj1(input.modelSnapshot) ||
          canonicalJsonScj1(previous.methodRef) !== canonicalJsonScj1(input.methodRef) ||
          canonicalJsonScj1(previous.inputCut) !== canonicalJsonScj1(input.inputCut) ||
          canonicalJsonScj1(previous.lineageRefs) !== canonicalJsonScj1(input.lineageRefs)
    )
      throw new Error('CAPABILITY_LEARNING_ROOT_INVALID');
    if (this.hasActiveLearning(input.userId, input.orchestratorEvaluationId ?? null)) throw new Error('CAPABILITY_LEARNING_BUSY');
    this.db.run(
      `INSERT INTO ev_learning_attempts (learning_attempt_id, programme_id, user_id, problem_id, caller_key, request_id,
      payload_digest, input_cut_json, input_cut_digest, lineage_refs_json, model_snapshot_json, permission_id, permission_generation,
      restore_epoch, gap_id, evaluation_id, root_learning_attempt_id, authorization_operation_id, gap_generation, retry_of_learning_attempt_id,
      method_ref_json, output_role, orchestrator_evaluation_id, comparison_phase, comparison_ordinal, state, revision, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'BUILDING', 1, ?, ?)`,
      input.learningAttemptId,
      input.programmeId,
      input.userId,
      input.problemId,
      input.callerKey,
      input.requestId,
      input.payloadDigest,
      canonicalJsonScj1(input.inputCut),
      input.inputCutDigest,
      canonicalJsonScj1(input.lineageRefs),
      canonicalJsonScj1(input.modelSnapshot),
      input.permissionId,
      input.permissionGeneration,
      input.inputCut.restoreEpoch,
      input.gapId,
      input.evaluationId,
      input.rootLearningAttemptId,
      input.authorizationOperationId,
      input.gapGeneration,
      input.retryOfLearningAttemptId,
      canonicalJsonScj1(methodRef),
      input.outputRole ?? 'TASK_METHOD',
      input.orchestratorEvaluationId ?? null,
      input.comparison?.phase ?? null,
      input.comparison?.ordinal ?? null,
      input.createdAtMs,
      input.createdAtMs,
    );
    for (const [ordinal, ref] of input.lineageRefs.entries())
      this.db.run(
        `INSERT INTO ev_learning_source_refs VALUES (?, ?, ?, ?, ?, ?)`,
        input.learningAttemptId,
        ref.sourceId,
        ref.sourceRevisionId,
        ref.evidenceSpanId,
        ref.sourceGeneration,
        ordinal,
      );
    if (input.evaluationId !== null) {
      for (const ref of input.lineageRefs)
        this.db.run(
          `INSERT OR IGNORE INTO ev_dependencies
        (evaluation_id, owner, ref_kind, ref_id, ref_generation) VALUES (?, 'SE', 'SOURCE', ?, ?)`,
          input.evaluationId,
          ref.sourceId,
          ref.sourceRevisionId,
        );
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
        VALUES (?, 'DL', 'GRANT', ?, ?)`,
        input.evaluationId,
        input.permissionId,
        String(input.permissionGeneration),
      );
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
        VALUES (?, 'UC', 'MODEL_PROFILE', ?, ?)`,
        input.evaluationId,
        input.modelSnapshot.profileId,
        String(input.modelSnapshot.profileGeneration),
      );
    }
    this.db.run(
      `INSERT INTO ev_work (work_id, evaluation_id, learning_attempt_id, kind, state, next_due_at_ms, created_at_ms, next_step)
      VALUES (?, NULL, ?, 'CAPABILITY_BUILD', 'PENDING', ?, ?, 'CAPABILITY_BUILD')`,
      randomUUID(),
      input.learningAttemptId,
      input.createdAtMs,
      input.createdAtMs,
    );
    return this.find(input.learningAttemptId)!;
  }
  protocolCurrent(evaluationId: string | null, nowMs: number): boolean {
    if (evaluationId === null) return true;
    const outer = this.evolution.capabilityProtocol(evaluationId)?.comparison?.outerEvaluationId;
    if (
      outer !== undefined &&
      this.db.get(
        `SELECT 1 FROM ev_evaluations WHERE evaluation_id = ?
      AND target = 'LEARNING_METHOD_V1' AND state IN ('QUEUED','RUNNING') AND valid_until_ms > ? AND restore_epoch = ?`,
        outer,
        nowMs,
        this.restoreEpoch(),
      ) === undefined
    )
      return false;
    const meta = this.evolution.learningMethodProtocol(evaluationId);
    if ((meta === null ? this.evolution.capabilityProtocol(evaluationId)?.schemaVersion : meta.schemaVersion) !== this.evolution.capabilitySchemaVersion())
      return false;
    return (
      this.db.get(
        `SELECT 1 FROM ev_evaluations WHERE evaluation_id = ? AND valid_until_ms > ?
      AND restore_epoch = ? AND state IN ('PROPOSING','QUEUED','RUNNING') AND NOT EXISTS (
        SELECT 1 FROM ev_dependencies AS dependency LEFT JOIN cg_problem_episodes AS episode ON episode.episode_id = dependency.ref_id
        WHERE dependency.evaluation_id = ev_evaluations.evaluation_id AND dependency.owner = 'CG' AND dependency.ref_kind = 'EPISODE'
          AND (episode.episode_id IS NULL OR CAST(dependency.ref_generation AS INTEGER) <> episode.revision))`,
        evaluationId,
        nowMs,
        this.restoreEpoch(),
      ) !== undefined
    );
  }
  protocolModelBudget(evaluationId: string | null, timeoutMs: number): boolean {
    if (evaluationId === null) return true;
    if (this.evolution.learningMethodProtocol(evaluationId) !== null) return this.evolution.learningMethodBudget(evaluationId, timeoutMs);
    return this.evolution.capabilityModelBudget(evaluationId, timeoutMs);
  }
  learningMethodProtocol(evaluationId: string) {
    return this.evolution.learningMethodProtocol(evaluationId);
  }
  protocolCapabilityId(evaluationId: string | null): string | null {
    return evaluationId === null ? null : (this.evolution.capabilityProtocol(evaluationId)?.capabilityId ?? null);
  }
  protocolProblemClass(evaluationId: string | null): string | null {
    return evaluationId === null ? null : (this.evolution.capabilityProtocol(evaluationId)?.problemClass ?? null);
  }
  nextBuildOrdinal(workId: string): number {
    return this.db.get<{ ordinal: number }>(
      `SELECT COALESCE(MAX(ordinal),0) + 1 AS ordinal FROM ev_model_attempts WHERE work_id = ? AND call_kind = 'CAPABILITY_BUILD'`,
      workId,
    )!.ordinal;
  }
  recoverExpired(nowMs: number): number {
    return this.transact(() => {
      const rows = this.db.all<{ work_id: string; learning_attempt_id: string }>(
        `SELECT work_id, learning_attempt_id FROM ev_work WHERE kind = 'CAPABILITY_BUILD' AND state = 'CLAIMED' AND lease_until_ms <= ?`,
        nowMs,
      );
      for (const row of rows) {
        const sent = this.db.run(
          `UPDATE ev_model_attempts SET state = 'UNKNOWN', settled_at_ms = ?, error_code = 'SENT_RESULT_UNKNOWN' WHERE work_id = ? AND state = 'SENT'`,
          nowMs,
          row.work_id,
        ).changes;
        this.db.run(
          `UPDATE ev_model_attempts SET state = 'FAILED', settled_at_ms = ?, error_code = 'INTERRUPTED_BEFORE_SEND' WHERE work_id = ? AND state = 'RESERVED'`,
          nowMs,
          row.work_id,
        );
        this.db.run(`UPDATE ev_work SET state = ?, claim_token = NULL, lease_until_ms = NULL WHERE work_id = ?`, sent > 0 ? 'FAILED' : 'PENDING', row.work_id);
        if (sent > 0)
          this.db.run(
            `UPDATE ev_learning_attempts SET state = 'INTERRUPTED_UNKNOWN', reason_code = 'SENT_RESULT_UNKNOWN', revision = revision + 1,
            updated_at_ms = ? WHERE learning_attempt_id = ?`,
            nowMs,
            row.learning_attempt_id,
          );
      }
      for (const row of rows) {
        const attempt = this.find(row.learning_attempt_id);
        if (attempt?.state === 'INTERRUPTED_UNKNOWN') this.evolution.endCapabilityEvaluation(attempt.evaluationId, 'INSUFFICIENT', 'SENT_RESULT_UNKNOWN');
      }
      return rows.length;
    });
  }
  reclaimExpiredHistory(nowMs: number): number {
    return this.transact(() => {
      const retiredProductChanges = this.productChanges.retire(nowMs);
      const retired = this.db.get<{ evaluation_id: string; reason_code: string }>(
        `SELECT learning.evaluation_id,
        CASE WHEN learning.state = 'CANCELLED' THEN 'USER_CANCELLED' WHEN evaluation.valid_until_ms <= ?
          THEN 'CAPABILITY_PROTOCOL_EXPIRED' ELSE 'TRAINING_PREVIEW_EXPIRED' END AS reason_code FROM ev_learning_attempts AS learning
        JOIN ev_capability_protocols AS protocol ON protocol.evaluation_id = learning.evaluation_id
        JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
        LEFT JOIN ev_candidates AS candidate ON candidate.candidate_id = learning.candidate_id
        WHERE protocol.content_state = 'AVAILABLE' AND (learning.state = 'CANCELLED' OR evaluation.valid_until_ms <= ?
          OR (candidate.proposal_expires_at_ms <= ? AND learning.state NOT IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN')
            AND NOT (${capabilityContentPinnedSql('candidate.candidate_id', 'learning.evaluation_id')})))
        ORDER BY learning.learning_attempt_id LIMIT 1`,
        nowMs,
        nowMs,
        nowMs,
      );
      if (retired !== undefined) {
        this.evolution.endCapabilityEvaluation(retired.evaluation_id, 'INVALIDATED', retired.reason_code);
        this.db.run(
          `UPDATE ev_learning_attempts SET state = 'INVALIDATED', reason_code = ?, revision = revision + 1, updated_at_ms = ?
          WHERE evaluation_id = ? AND state NOT IN ('INVALIDATED','CANCELLED')`,
          retired.reason_code,
          nowMs,
          retired.evaluation_id,
        );
        const cleanup = clearCapabilityEvaluationContent(this.db, retired.evaluation_id, retired.reason_code, 25);
        if (cleanup.done) {
          this.db.run(
            `UPDATE ev_capability_bodies SET manifest_json = NULL, content_state = 'CLEARED' WHERE candidate_id IN
            (SELECT candidate_id FROM ev_learning_attempts WHERE evaluation_id = ?) AND content_state = 'AVAILABLE'
            AND NOT (${capabilityContentPinnedSql('ev_capability_bodies.candidate_id')})`,
            retired.evaluation_id,
          );
          this.db.run('UPDATE ev_learning_attempts SET explanation = NULL WHERE evaluation_id = ?', retired.evaluation_id);
        }
      }
      const rows = this.db.all<{ candidate_id: string; learning_attempt_id: string; execution_id: string | null }>(
        `SELECT candidate.candidate_id, learning.learning_attempt_id, learning.execution_id FROM ev_candidates AS candidate
        JOIN ev_capability_bodies AS body ON body.candidate_id = candidate.candidate_id
        JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = candidate.learning_attempt_id
        WHERE candidate.target = 'TASK_CAPABILITY_V1' AND body.content_state = 'AVAILABLE' AND candidate.proposal_expires_at_ms <= ?
        AND learning.state NOT IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN')
        AND NOT (${capabilityContentPinnedSql('candidate.candidate_id', 'learning.evaluation_id')})
        ORDER BY candidate.proposal_expires_at_ms, candidate.candidate_id LIMIT 25`,
        nowMs,
      );
      for (const row of rows) {
        if (row.execution_id !== null) this.actions.invalidateExperimental(row.execution_id, 'TRAINING_PREVIEW_EXPIRED');
        this.db.run('DELETE FROM ev_training_artifacts WHERE learning_attempt_id = ?', row.learning_attempt_id);
        this.db.run(`UPDATE ev_capability_bodies SET manifest_json = NULL, content_state = 'CLEARED' WHERE candidate_id = ?`, row.candidate_id);
        this.db.run(
          `UPDATE ev_learning_attempts SET state = 'INVALIDATED', reason_code = 'TRAINING_PREVIEW_EXPIRED', explanation = NULL,
          revision = revision + 1, updated_at_ms = ? WHERE learning_attempt_id = ?`,
          nowMs,
          row.learning_attempt_id,
        );
      }
      return rows.length + retiredProductChanges;
    });
  }
  claim(nowMs: number): OwnerWorkClaim | null {
    return this.transact(() => {
      const expired = this.db.all<{ learning_attempt_id: string; evaluation_id: string; reason_code: string }>(
        `SELECT learning.learning_attempt_id, learning.evaluation_id,
        CASE WHEN evaluation.valid_until_ms <= ? THEN 'CAPABILITY_PROTOCOL_EXPIRED'
          WHEN CASE WHEN learning.output_role = 'LEARNING_METHOD' THEN json_extract(evaluation.execution_binding_json,'$.learningMethodProtocol.schemaVersion')
            ELSE json_extract(protocol.protocol_json,'$.schemaVersion') END IS NOT
            (SELECT schema_version FROM sl_schema_metadata WHERE metadata_id = 1) THEN 'CAPABILITY_SCHEMA_CHANGED'
          ELSE COALESCE(json_extract(evaluation.result_json,'$.reasonCode'),'CAPABILITY_EPISODE_CHANGED') END AS reason_code
        FROM ev_learning_attempts AS learning JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
        LEFT JOIN ev_capability_protocols AS protocol ON protocol.evaluation_id = evaluation.evaluation_id
        WHERE learning.state = 'BUILDING' AND NOT EXISTS (SELECT 1 FROM ev_work WHERE learning_attempt_id =
          learning.learning_attempt_id AND state = 'CLAIMED')
          AND (evaluation.valid_until_ms <= ? OR evaluation.state = 'INVALIDATED' OR
            CASE WHEN learning.output_role = 'LEARNING_METHOD' THEN json_extract(evaluation.execution_binding_json,'$.learningMethodProtocol.schemaVersion')
              ELSE json_extract(protocol.protocol_json,'$.schemaVersion') END IS NOT (SELECT schema_version FROM sl_schema_metadata
        WHERE metadata_id = 1) OR EXISTS (
            SELECT 1 FROM ev_dependencies AS dependency LEFT JOIN cg_problem_episodes AS episode ON episode.episode_id =
              dependency.ref_id
            WHERE dependency.evaluation_id = evaluation.evaluation_id AND dependency.owner = 'CG' AND dependency.ref_kind = 'EPISODE'
              AND (episode.episode_id IS NULL OR episode.revision <> CAST(dependency.ref_generation AS INTEGER))))
        ORDER BY learning.learning_attempt_id LIMIT 25`,
        nowMs,
        nowMs,
      );
      for (const attempt of expired) {
        this.db.run(
          `UPDATE ev_learning_attempts SET state = 'INVALIDATED', reason_code = ?,
          revision = revision + 1, updated_at_ms = ? WHERE learning_attempt_id = ?`,
          attempt.reason_code,
          nowMs,
          attempt.learning_attempt_id,
        );
        this.db.run(
          `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
          error_code = ?, settled_at_ms = ? WHERE work_id IN
          (SELECT work_id FROM ev_work WHERE learning_attempt_id = ?) AND state IN ('RESERVED','SENT')`,
          attempt.reason_code,
          nowMs,
          attempt.learning_attempt_id,
        );
        this.db.run(
          `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL WHERE learning_attempt_id = ?`,
          attempt.learning_attempt_id,
        );
        this.evolution.endCapabilityEvaluation(attempt.evaluation_id, 'INVALIDATED', attempt.reason_code);
      }
      const row = this.db.get<{ work_id: string }>(
        `SELECT work.work_id FROM ev_work AS work JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
        WHERE work.kind = 'CAPABILITY_BUILD' AND work.state = 'PENDING' AND work.next_due_at_ms <= ? AND learning.state = 'BUILDING'
        AND learning.restore_epoch = ? ORDER BY work.next_due_at_ms, work.work_id LIMIT 1`,
        nowMs,
        this.restoreEpoch(),
      );
      if (row === undefined) return null;
      const claimToken = randomUUID();
      const leaseUntilMs = nowMs + 120_000;
      this.db.run(
        `UPDATE ev_work SET state = 'CLAIMED', claim_token = ?, lease_until_ms = ?, attempts = attempts + 1 WHERE work_id = ? AND state = 'PENDING'`,
        claimToken,
        leaseUntilMs,
        row.work_id,
      );
      const budget = this.evolution.modelCallBudget(row.work_id, claimToken, 1, nowMs);
      if (budget !== 'READY') {
        const programme = this.db.get<{ budget_day: string | null }>(
          `SELECT programme.budget_day FROM ev_programme AS programme
          JOIN ev_learning_attempts AS learning ON learning.programme_id = programme.programme_id
          JOIN ev_work AS work ON work.learning_attempt_id = learning.learning_attempt_id WHERE work.work_id = ?`,
          row.work_id,
        )!;
        const nextDue = budget === 'WAIT_NEXT_DAY' ? Math.max(Date.parse(`${programme.budget_day}T00:00:00Z`) + 86_400_000, nowMs + 1) : nowMs + 60_000;
        this.db.run(
          `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
          next_due_at_ms = ?, wait_reason = ? WHERE work_id = ?`,
          nextDue,
          budget === 'WAIT_NEXT_DAY' ? budget : 'BUDGET_CONFIGURATION_REQUIRED',
          row.work_id,
        );
        return null;
      }
      this.db.run('UPDATE ev_work SET wait_reason = NULL WHERE work_id = ?', row.work_id);
      return { ownerId: 'evolution-capability-build', workId: row.work_id, claimToken, leaseUntilMs, deadlineMs: leaseUntilMs };
    });
  }
  renew(claim: OwnerWorkClaim, untilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE ev_work SET lease_until_ms = ? WHERE work_id = ? AND kind = 'CAPABILITY_BUILD' AND state = 'CLAIMED' AND claim_token = ? AND
        lease_until_ms > ?`,
        untilMs,
        claim.workId,
        claim.claimToken,
        Date.now(),
      ).changes === 1
    );
  }
  forClaim(claim: OwnerWorkClaim): LearningAttempt | null {
    const row = this.db.get<CapabilityLearningRow>(
      `SELECT learning.* FROM ev_learning_attempts AS learning JOIN ev_work AS work ON work.learning_attempt_id = learning.learning_attempt_id
      WHERE work.work_id = ? AND work.kind = 'CAPABILITY_BUILD' AND work.state = 'CLAIMED' AND work.claim_token = ? AND work.lease_until_ms > ?
      AND learning.state = 'BUILDING'`,
      claim.workId,
      claim.claimToken,
      Date.now(),
    );
    return row === undefined ? null : decodeCapabilityLearningRow(row);
  }
  settleBuild(claim: OwnerWorkClaim, state: 'REJECTED' | 'FAILED', rawCode: string, explanation: string | null): void {
    const code = capabilityLearningFailureCode(rawCode);
    const attempt = this.forClaim(claim);
    if (attempt === null) return;
    this.db.run(
      `UPDATE ev_learning_attempts SET state = ?, reason_code = ?, explanation = ?, revision = revision + 1, updated_at_ms = ? WHERE
  learning_attempt_id = ?`,
      state,
      code,
      explanation,
      Date.now(),
      attempt.learningAttemptId,
    );
    this.evolution.endCapabilityEvaluation(attempt.evaluationId, state === 'REJECTED' && code === 'NO_NEW_CAPABILITY' ? 'NO_CANDIDATE' : 'INSUFFICIENT', code);
    if (code === 'REQUIRES_PRODUCT_CHANGE')
      this.db.run(
        `UPDATE ev_evaluations SET
      result_json = json_set(result_json,'$.learningAttemptId',?) WHERE evaluation_id = ?`,
        attempt.learningAttemptId,
        attempt.evaluationId,
      );
    this.db.run(
      `UPDATE ev_work SET state = ?, claim_token = NULL, lease_until_ms = NULL WHERE work_id = ?`,
      state === 'REJECTED' ? 'COMPLETED' : 'FAILED',
      claim.workId,
    );
  }
  failClaim(claim: OwnerWorkClaim, rawCode: string): void {
    const code = capabilityLearningFailureCode(rawCode);
    this.transact(() => {
      const attempt = this.forClaim(claim);
      if (attempt === null) return;
      const wait = evolutionBudgetWaitReason(code);
      if (wait !== null) {
        this.evolution.deferModelStep(claim.workId, claim.claimToken, wait, Date.now());
        return;
      }
      this.db.run(
        `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END, error_code = ?, settled_at_ms = ? WHERE
        work_id = ? AND state IN ('RESERVED','SENT')`,
        code,
        Date.now(),
        claim.workId,
      );
      const unknown = this.db.get("SELECT 1 FROM ev_model_attempts WHERE work_id = ? AND state = 'UNKNOWN'", claim.workId) !== undefined;
      this.settleBuild(claim, 'FAILED', unknown ? 'SENT_RESULT_UNKNOWN' : code, null);
      if (unknown) this.db.run("UPDATE ev_learning_attempts SET state = 'INTERRUPTED_UNKNOWN' WHERE learning_attempt_id = ?", attempt.learningAttemptId);
    });
  }
  cancel(learningAttemptId: string, userId: string, expectedRevision: number): { attempt: LearningAttempt; executionIds: readonly string[] } | null {
    return this.transact(() => {
      const attempt = this.find(learningAttemptId);
      if (attempt === null || attempt.userId !== userId || attempt.callerKey !== 'WORKSHOP') return null;
      if (attempt.state === 'CANCELLED') return { attempt, executionIds: [] };
      if (attempt.revision !== expectedRevision) throw new Error('CAPABILITY_LEARNING_REVISION_CONFLICT');
      if (
        !['BUILDING', 'TRAINING', 'INTERRUPTED_UNKNOWN'].includes(attempt.state) &&
        !(attempt.state === 'PREVIEW_READY' && attempt.evaluationId !== null && this.protocolCurrent(attempt.evaluationId, Date.now()))
      )
        throw new Error('CAPABILITY_LEARNING_TERMINAL');
      const children = attempt.outputRole === 'LEARNING_METHOD' ? this.comparisonChildren(attempt.evaluationId!) : [];
      const executionIds = children.flatMap((child) => this.terminateAttempt(child, 'CANCELLED', 'USER_CANCELLED'));
      executionIds.push(...this.terminateAttempt(attempt, 'CANCELLED', 'USER_CANCELLED'));
      return { attempt: this.find(learningAttemptId)!, executionIds };
    });
  }

  private comparisonChildren(evaluationId: string): readonly LearningAttempt[] {
    const rows = this.db.all<{ learning_attempt_id: string }>(
      `SELECT learning.learning_attempt_id FROM ev_learning_attempts AS learning
      LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
      WHERE learning.orchestrator_evaluation_id = ? AND (learning.state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN')
        OR evaluation.state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT')) LIMIT 91`,
      evaluationId,
    );
    if (rows.length > 90) throw new Error('LEARNING_METHOD_CHILD_SCOPE_EXCEEDED');
    return rows.map((row) => this.find(row.learning_attempt_id)!);
  }

  invalidateComparison(evaluationId: string, reasonCode: string): readonly string[] {
    return this.transact(() => this.comparisonChildren(evaluationId).flatMap((child) => this.terminateAttempt(child, 'INVALIDATED', reasonCode)));
  }

  private terminateAttempt(attempt: LearningAttempt, state: 'CANCELLED' | 'INVALIDATED', reasonCode: string): readonly string[] {
    const { learningAttemptId, userId } = attempt;
    const trainingIds = this.trainingExecutionIds(learningAttemptId);
    for (const executionId of trainingIds) {
      const execution = this.actions.frozen(executionId);
      if (state === 'INVALIDATED') this.actions.invalidateExperimental(executionId, reasonCode);
      else if (execution !== null && !['SUCCEEDED', 'FAILED', 'INVALIDATED', 'CANCELLED'].includes(execution.state))
        this.actions.cancel(executionId, userId, `evolution:${attempt.learningAttemptId}`, execution.revision, Date.now());
    }
    this.db.run(`UPDATE ev_work SET state = 'FAILED', claim_token = NULL, lease_until_ms = NULL WHERE learning_attempt_id = ?`, learningAttemptId);
    this.db.run(
      `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
        settled_at_ms = ?, error_code = ? WHERE work_id IN (SELECT work_id FROM ev_work WHERE learning_attempt_id = ?) AND state
        IN ('RESERVED','SENT')`,
      Date.now(),
      reasonCode,
      learningAttemptId,
    );
    this.db.run(
      `UPDATE ev_learning_attempts SET state = ?, reason_code = ?, revision = revision + 1, updated_at_ms = ? WHERE
        learning_attempt_id = ?`,
      state,
      reasonCode,
      Date.now(),
      learningAttemptId,
    );
    this.evolution.endCapabilityEvaluation(attempt.evaluationId, state, reasonCode);
    const executionIds = this.trialExecutionIds(attempt.evaluationId);
    for (const id of executionIds) this.actions.invalidateExperimental(id, reasonCode);
    return [...trainingIds, ...executionIds];
  }

  private trainingExecutionIds(learningAttemptId: string): readonly string[] {
    const rows = this.db.all<{ execution_id: string }>(
      'SELECT execution_id FROM ev_training_permits WHERE learning_attempt_id = ? ORDER BY execution_id LIMIT 26',
      learningAttemptId,
    );
    if (rows.length > 25) throw new Error('CAPABILITY_LEARNER_CHILD_SCOPE_EXCEEDED');
    return rows.map((row) => row.execution_id);
  }

  private trialExecutionIds(evaluationId: string | null): readonly string[] {
    if (evaluationId === null) return [];
    const rows = this.db.all<{ execution_id: string }>(
      `SELECT execution_id FROM ev_capability_trial_results
      WHERE evaluation_id = ? AND execution_id IS NOT NULL ORDER BY execution_id LIMIT 279`,
      evaluationId,
    );
    if (rows.length > 278) throw new Error('CAPABILITY_TRIAL_SCOPE_EXCEEDED');
    return rows.map((row) => row.execution_id);
  }

  applySourceDeletion(operation: { readonly sourceId: string }) {
    return this.transact(() => {
      const sourceHash = createHash('sha256').update(operation.sourceId).digest('hex');
      const affected = `SELECT learning.learning_attempt_id, learning.candidate_id, learning.execution_id FROM ev_learning_attempts AS learning
        WHERE EXISTS (SELECT 1 FROM ev_learning_source_refs AS dependency
          WHERE dependency.learning_attempt_id = learning.learning_attempt_id AND dependency.source_id = ?)
          OR (learning.lineage_refs_json != '[]' AND EXISTS (SELECT 1 FROM ev_capability_cases AS cases,
            json_each(cases.root_lineage_hashes_json) AS root WHERE cases.evaluation_id = learning.evaluation_id AND root.value = ?))`;
      const attempts = this.db.all<{ learning_attempt_id: string; candidate_id: string | null; execution_id: string | null }>(
        `${affected} ORDER BY learning.learning_attempt_id LIMIT 1`,
        operation.sourceId,
        sourceHash,
      );
      const executionIds: string[] = [];
      for (const attempt of attempts) {
        this.productChanges.clear(attempt.candidate_id);
        executionIds.push(...this.trialExecutionIds(this.find(attempt.learning_attempt_id)?.evaluationId ?? null));
        executionIds.push(...this.trainingExecutionIds(attempt.learning_attempt_id));
        this.evolution.endCapabilityEvaluation(this.find(attempt.learning_attempt_id)?.evaluationId ?? null, 'INVALIDATED', 'SOURCE_DELETED');
        for (const executionId of this.trainingExecutionIds(attempt.learning_attempt_id)) this.actions.invalidateExperimental(executionId, 'SOURCE_DELETED');
        this.db.run('UPDATE ev_training_permits SET input_json = NULL WHERE learning_attempt_id = ? AND input_json IS NOT NULL', attempt.learning_attempt_id);
        this.db.run('DELETE FROM ev_training_artifacts WHERE learning_attempt_id = ?', attempt.learning_attempt_id);
        this.db.run(
          `UPDATE ev_capability_bodies SET manifest_json = NULL, content_state = 'CLEARED' WHERE candidate_id IN
            (SELECT candidate_id FROM ev_candidates WHERE learning_attempt_id = ?) AND content_state = 'AVAILABLE'`,
          attempt.learning_attempt_id,
        );
        this.db.run(
          `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END, settled_at_ms = ?, error_code = 'SOURCE_DELETED'
          WHERE work_id IN (SELECT work_id FROM ev_work WHERE learning_attempt_id = ?) AND state IN ('RESERVED','SENT')`,
          Date.now(),
          attempt.learning_attempt_id,
        );
        this.db.run(
          `UPDATE ev_work SET state = 'FAILED', claim_token = NULL, lease_until_ms = NULL WHERE learning_attempt_id = ?`,
          attempt.learning_attempt_id,
        );
        this.db.run(
          `UPDATE ev_learning_attempts SET state = 'INVALIDATED', reason_code = 'SOURCE_DELETED', explanation = NULL, lineage_refs_json = '[]',
            revision = revision + 1, updated_at_ms = ? WHERE learning_attempt_id = ?`,
          Date.now(),
          attempt.learning_attempt_id,
        );
        if (attempt.execution_id !== null) executionIds.push(attempt.execution_id);
        const evaluationId = this.find(attempt.learning_attempt_id)?.evaluationId;
        if (evaluationId != null) {
          const cleanup = clearCapabilityEvaluationContent(this.db, evaluationId, 'SOURCE_DELETED', 25);
          executionIds.push(...cleanup.executionIds);
          if (!cleanup.done) continue;
        }
        this.db.run('DELETE FROM ev_learning_source_refs WHERE learning_attempt_id = ?', attempt.learning_attempt_id);
      }
      return {
        done: this.db.get(`${affected} LIMIT 1`, operation.sourceId, sourceHash) === undefined,
        executionIds,
      };
    });
  }

  preview(learningAttemptId: string) {
    const attempt = this.find(learningAttemptId);
    if (attempt?.state !== 'PREVIEW_READY' || attempt.executionId === null) return null;
    const row = this.db.get<{ permit_id: string; output_json: string }>(
      `SELECT permit.permit_id, artifact.output_json FROM ev_training_permits AS permit
      JOIN ac_executions AS execution ON execution.execution_id = permit.execution_id
      JOIN ev_training_artifacts AS artifact ON artifact.artifact_id = execution.output_artifact_ref
      JOIN ev_candidates AS candidate ON candidate.candidate_id = permit.capability_revision_id
      WHERE permit.learning_attempt_id = ? AND execution.state = 'SUCCEEDED' AND execution.purpose = 'TRAIN' AND artifact.failure_code IS NULL
        AND permit.permit_kind = 'CANDIDATE' AND permit.capability_revision_id = ? AND candidate.proposal_expires_at_ms > ?
      ORDER BY COALESCE(permit.case_ordinal,0),execution.execution_id LIMIT 1`,
      learningAttemptId,
      attempt.candidateId,
      Date.now(),
    );
    if (row === undefined) return null;
    const revision = this.permit(row.permit_id)?.revision;
    return revision == null ? null : { revision, outputJson: row.output_json };
  }
}
