import { createHash, randomUUID } from 'node:crypto';
import { CAPABILITY_COMPUTATION_BUDGET } from '../../modules/action/action-method-port.js';
import type { CapabilityLearningRepository, LearningAttempt, LearningPermit } from '../../modules/evolution/capability-learning-contract.js';
import { type CapabilityRevision, CapabilityRevisionSchema, capabilityDigest } from '../../modules/evolution/capability-revision.js';
import { evolutionBudgetWaitReason } from '../../modules/evolution/evolution-model-attempt-persistence-contract.js';
import { canonicalJson, canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { SqliteActionExecutionStore } from './action-execution-store.js';
import { capabilityContentPinnedSql } from './capability-content-pins.js';
import { clearCapabilityEvaluationContent } from './capability-evaluation-content.js';
import { type CapabilityLearningRow, decodeCapabilityLearningRow } from './capability-learning-row.js';
import { SqliteCapabilityProductChanges } from './capability-product-changes.js';
import { SqliteCapabilityTrainingArtifacts } from './capability-training-artifacts.js';
import type { SqliteDatabase } from './database.js';
import type { SqliteEvolutionRepository } from './evolution-repository.js';

/** EV's capability content and learning subject use its existing programme, work and billing owners. */
export class SqliteCapabilityLearningStore extends SqliteCapabilityTrainingArtifacts implements CapabilityLearningRepository {
  readonly modelAttempts;
  readonly productChanges;
  constructor(
    db: SqliteDatabase,
    private readonly evolution: SqliteEvolutionRepository,
    private readonly actions: SqliteActionExecutionStore,
  ) {
    super(db);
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
  hasActiveLearning(userId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ev_learning_attempts AS learning
      LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
      WHERE learning.user_id = ? AND (learning.state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN')
        OR (learning.state = 'PREVIEW_READY' AND evaluation.state IN ('PROPOSING','QUEUED','RUNNING'))) LIMIT 1`,
        userId,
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
  storedRevision(candidateId: string | null): CapabilityRevision | null {
    if (candidateId === null) return null;
    const body = this.db.get<{ manifest_json: string; manifest_digest: string }>(
      "SELECT manifest_json, manifest_digest FROM ev_capability_bodies WHERE candidate_id = ? AND content_state = 'AVAILABLE'",
      candidateId,
    );
    if (body === undefined) return null;
    const revision = CapabilityRevisionSchema.parse(JSON.parse(body.manifest_json));
    return capabilityDigest(revision) === body.manifest_digest ? revision : null;
  }
  buildUsageKnown(learningAttemptId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ev_model_attempts AS attempt JOIN ev_work AS work ON work.work_id = attempt.work_id
      WHERE work.learning_attempt_id = ? AND attempt.state = 'COMPLETED' AND attempt.input_tokens IS NOT NULL AND attempt.output_tokens IS NOT NULL`,
        learningAttemptId,
      ) !== undefined &&
      this.db.get(
        `SELECT 1 FROM ev_model_attempts AS attempt JOIN ev_work AS work ON work.work_id = attempt.work_id
        WHERE work.learning_attempt_id = ? AND (attempt.state != 'COMPLETED' OR attempt.input_tokens IS NULL OR attempt.output_tokens IS NULL)`,
        learningAttemptId,
      ) === undefined
    );
  }
  accept(input: Parameters<CapabilityLearningRepository['accept']>[0]): LearningAttempt {
    const previous = input.retryOfLearningAttemptId === null ? null : this.find(input.retryOfLearningAttemptId);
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
          previous.permissionId !== input.permissionId ||
          previous.permissionGeneration !== input.permissionGeneration ||
          previous.inputCutDigest !== input.inputCutDigest ||
          canonicalJsonScj1(previous.modelSnapshot) !== canonicalJsonScj1(input.modelSnapshot) ||
          canonicalJsonScj1(previous.inputCut) !== canonicalJsonScj1(input.inputCut) ||
          canonicalJsonScj1(previous.lineageRefs) !== canonicalJsonScj1(input.lineageRefs)
    )
      throw new Error('CAPABILITY_LEARNING_ROOT_INVALID');
    if (this.hasActiveLearning(input.userId)) throw new Error('CAPABILITY_LEARNING_BUSY');
    this.db.run(
      `INSERT INTO ev_learning_attempts (learning_attempt_id, programme_id, user_id, problem_id, caller_key, request_id,
      payload_digest, input_cut_json, input_cut_digest, lineage_refs_json, model_snapshot_json, permission_id, permission_generation,
      restore_epoch, gap_id, evaluation_id, root_learning_attempt_id, authorization_operation_id, gap_generation, retry_of_learning_attempt_id,
      state, revision, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'BUILDING', 1, ?, ?)`,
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
    if (this.evolution.capabilityProtocol(evaluationId)?.schemaVersion !== this.evolution.capabilitySchemaVersion()) return false;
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
    return evaluationId === null || this.evolution.capabilityModelBudget(evaluationId, timeoutMs);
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
          WHEN json_extract(protocol.protocol_json,'$.schemaVersion') IS NOT
            (SELECT schema_version FROM sl_schema_metadata WHERE metadata_id = 1) THEN 'CAPABILITY_SCHEMA_CHANGED'
          ELSE COALESCE(json_extract(evaluation.result_json,'$.reasonCode'),'CAPABILITY_EPISODE_CHANGED') END AS reason_code
        FROM ev_learning_attempts AS learning JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
        LEFT JOIN ev_capability_protocols AS protocol ON protocol.evaluation_id = evaluation.evaluation_id
        WHERE learning.state = 'BUILDING' AND NOT EXISTS (SELECT 1 FROM ev_work WHERE learning_attempt_id =
          learning.learning_attempt_id AND state = 'CLAIMED')
          AND (evaluation.valid_until_ms <= ? OR evaluation.state = 'INVALIDATED' OR
            json_extract(protocol.protocol_json,'$.schemaVersion') IS NOT (SELECT schema_version FROM sl_schema_metadata WHERE metadata_id = 1) OR EXISTS (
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
  settleBuild(claim: OwnerWorkClaim, state: 'REJECTED' | 'FAILED', code: string, explanation: string | null): void {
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
  failClaim(claim: OwnerWorkClaim, code: string): void {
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
  publishRevision(claim: OwnerWorkClaim, revision: CapabilityRevision): void {
    const attempt = this.forClaim(claim);
    if (attempt === null || revision.learningAttemptId !== attempt.learningAttemptId || revision.producerCutRef !== attempt.inputCutDigest)
      throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
    const protocol = attempt.evaluationId === null ? null : this.evolution.capabilityProtocol(attempt.evaluationId);
    if (attempt.evaluationId !== null && (protocol === null || protocol.validUntilMs <= Date.now())) throw new Error('CAPABILITY_PROTOCOL_UNAVAILABLE');
    const digest = capabilityDigest(revision);
    this.evolution.reserveCandidateSlot();
    this.db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
      training_evaluation_id, learning_attempt_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms,
        proposal_expires_at_ms)
      VALUES (?, ?, ?, 'TASK_CAPABILITY_V1', ?, ?, NULL, ?, '{}', 'GENERATED_UNQUALIFIED', ?, 'CAPABILITY_BUILD_V3', ?, ?)`,
      revision.revisionId,
      attempt.programmeId,
      revision.parentRevisionId,
      canonicalJsonScj1({ capabilityRevisionId: revision.revisionId }),
      digest,
      attempt.learningAttemptId,
      canonicalJsonScj1(attempt.modelSnapshot),
      revision.createdAtMs,
      protocol?.validUntilMs ?? revision.createdAtMs + 7 * 86_400_000,
    );
    this.db.run(
      `INSERT INTO ev_capability_bodies (candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_json, manifest_digest,
      content_state, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', ?)`,
      revision.revisionId,
      revision.capabilityId,
      revision.revisionId,
      revision.parentRevisionId,
      revision.role,
      canonicalJson(revision),
      digest,
      revision.createdAtMs,
    );
    for (const dependency of revision.specification.dependencies ?? []) {
      for (const source of this.evolution.capabilitySourceRefs(dependency.revisionId)) {
        if (attempt.evaluationId !== null)
          this.db.run(
            `INSERT OR IGNORE INTO ev_dependencies (evaluation_id,owner,ref_kind,ref_id,ref_generation)
          VALUES (?,'SE','SOURCE',?,?)`,
            attempt.evaluationId,
            source.sourceId,
            source.sourceRevisionId,
          );
        if (
          this.db.get(
            'SELECT 1 FROM ev_learning_source_refs WHERE learning_attempt_id = ? AND evidence_span_id = ?',
            attempt.learningAttemptId,
            source.evidenceSpanId,
          ) !== undefined
        )
          continue;
        const ordinal = this.db.get<{ ordinal: number }>(
          'SELECT COALESCE(MAX(ordinal),-1)+1 AS ordinal FROM ev_learning_source_refs WHERE learning_attempt_id = ?',
          attempt.learningAttemptId,
        )!.ordinal;
        const generation = this.db.get<{ source_generation: number }>(
          'SELECT source_generation FROM se_sources WHERE source_id = ?',
          source.sourceId,
        )?.source_generation;
        if (ordinal > 63 || generation === undefined) throw new Error('CAPABILITY_DEPENDENCY_LINEAGE_CAPACITY');
        this.db.run(
          `INSERT INTO ev_learning_source_refs (learning_attempt_id,source_id,source_revision_id,evidence_span_id,source_generation,ordinal)
          VALUES (?,?,?,?,?,?)`,
          attempt.learningAttemptId,
          source.sourceId,
          source.sourceRevisionId,
          source.evidenceSpanId,
          generation,
          ordinal,
        );
      }
    }
    this.db.run('UPDATE ev_learning_attempts SET candidate_id = ? WHERE learning_attempt_id = ?', revision.revisionId, attempt.learningAttemptId);
    if (attempt.evaluationId !== null) this.evolution.bindCapabilityCandidate(attempt.evaluationId, revision.revisionId, Date.now());
  }
  issueTraining(input: Parameters<CapabilityLearningRepository['issueTraining']>[0]): void {
    const { learningAttempt: attempt, revision, executionId, permitId } = input;
    const nowMs = Date.now();
    this.db.run(
      `INSERT INTO ev_training_permits VALUES (?, ?, ?, ?, 'TRAIN', ?, ?, ?)`,
      permitId,
      attempt.learningAttemptId,
      revision.revisionId,
      attempt.inputCutDigest,
      executionId,
      attempt.inputCut.restoreEpoch,
      nowMs,
    );
    this.actions.accept({
      purpose: 'TRAIN',
      capabilityRevisionId: revision.revisionId,
      trainingPermitId: permitId,
      executionId,
      invocationId: randomUUID(),
      userId: attempt.userId,
      problemId: attempt.problemId,
      callerKey: `evolution:${attempt.learningAttemptId}`,
      requestId: attempt.learningAttemptId,
      payloadDigest: attempt.payloadDigest,
      methodVersion: revision.revisionId,
      methodDigest: capabilityDigest(revision),
      graphJson: '[]',
      budgetJson: canonicalJsonScj1(CAPABILITY_COMPUTATION_BUDGET),
      inputCutJson: canonicalJsonScj1(attempt.inputCut),
      inputCutDigest: attempt.inputCutDigest,
      modelSnapshot: null,
      restoreEpoch: attempt.inputCut.restoreEpoch,
      permissionId: input.permissionId,
      permissionGeneration: input.permissionGeneration,
      deletionGeneration: attempt.inputCut.deletionGeneration,
      nowMs,
    });
    this.db.run(
      `UPDATE ev_learning_attempts SET candidate_id = ?, execution_id = ?, state = 'TRAINING', revision = revision + 1, updated_at_ms = ? WHERE
      learning_attempt_id = ? AND state = 'BUILDING'`,
      revision.revisionId,
      executionId,
      nowMs,
      attempt.learningAttemptId,
    );
    this.db.run(
      `UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL WHERE learning_attempt_id = ? AND kind = 'CAPABILITY_BUILD'`,
      attempt.learningAttemptId,
    );
  }
  permit(permitId: string): LearningPermit | null {
    const row = this.db.get<{
      permit_id: string;
      execution_id: string;
      capability_revision_id: string;
      input_cut_digest: string;
      restore_epoch: number;
      learning_attempt_id: string;
      manifest_json: string | null;
      manifest_digest: string;
    }>(
      `SELECT permit.*, body.manifest_json, body.manifest_digest FROM ev_training_permits AS permit
      JOIN ev_capability_bodies AS body ON body.revision_id = permit.capability_revision_id WHERE permit.permit_id = ?`,
      permitId,
    );
    if (row === undefined) return null;
    const attempt = this.find(row.learning_attempt_id);
    if (attempt === null) return null;
    let revision: CapabilityRevision | null = null;
    if (row.manifest_json !== null) {
      const parsed = CapabilityRevisionSchema.safeParse(JSON.parse(row.manifest_json));
      if (parsed.success && capabilityDigest(parsed.data) === row.manifest_digest) revision = parsed.data;
    }
    return {
      permitId: row.permit_id,
      executionId: row.execution_id,
      capabilityRevisionId: row.capability_revision_id,
      inputCutDigest: row.input_cut_digest,
      restoreEpoch: row.restore_epoch,
      learningAttempt: attempt,
      revision,
      digest: row.manifest_digest,
    };
  }
  finishTraining(executionId: string): void {
    if (
      this.db.run(
        `UPDATE ev_learning_attempts SET state = 'PREVIEW_READY', reason_code = NULL, revision = revision + 1, updated_at_ms = ? WHERE
        execution_id = ? AND state = 'TRAINING'`,
        Date.now(),
        executionId,
      ).changes !== 1
    )
      throw new Error('ACTION_TRAINING_RESULT_CONFLICT');
    const evaluationId = this.db.get<{ evaluation_id: string | null }>(
      'SELECT evaluation_id FROM ev_learning_attempts WHERE execution_id = ?',
      executionId,
    )?.evaluation_id;
    if (evaluationId != null) this.evolution.queueCapabilityEvaluation(evaluationId);
  }
  failTraining(executionId: string, code: string): void {
    const attempt = this.db.get<{ evaluation_id: string | null }>('SELECT evaluation_id FROM ev_learning_attempts WHERE execution_id = ?', executionId);
    this.evolution.endCapabilityEvaluation(attempt?.evaluation_id ?? null, 'INSUFFICIENT', code);
    this.db.run(
      `UPDATE ev_learning_attempts SET state = 'FAILED', reason_code = ?, revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND
      state = 'TRAINING'`,
      code,
      Date.now(),
      executionId,
    );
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
      if (attempt.executionId !== null) {
        const execution = this.actions.frozen(attempt.executionId);
        if (execution !== null && !['SUCCEEDED', 'FAILED', 'INVALIDATED', 'CANCELLED'].includes(execution.state))
          this.actions.cancel(attempt.executionId, userId, `evolution:${attempt.learningAttemptId}`, execution.revision, Date.now());
      }
      this.db.run(`UPDATE ev_work SET state = 'FAILED', claim_token = NULL, lease_until_ms = NULL WHERE learning_attempt_id = ?`, learningAttemptId);
      this.db.run(
        `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
        settled_at_ms = ?, error_code = 'USER_CANCELLED' WHERE work_id IN (SELECT work_id FROM ev_work WHERE learning_attempt_id = ?) AND state
        IN ('RESERVED','SENT')`,
        Date.now(),
        learningAttemptId,
      );
      this.db.run(
        `UPDATE ev_learning_attempts SET state = 'CANCELLED', reason_code = 'USER_CANCELLED', revision = revision + 1, updated_at_ms = ? WHERE
        learning_attempt_id = ?`,
        Date.now(),
        learningAttemptId,
      );
      this.evolution.endCapabilityEvaluation(attempt.evaluationId, 'CANCELLED', 'USER_CANCELLED');
      const executionIds = this.trialExecutionIds(attempt.evaluationId);
      for (const id of executionIds) this.actions.invalidateExperimental(id, 'USER_CANCELLED');
      return { attempt: this.find(learningAttemptId)!, executionIds: attempt.executionId === null ? executionIds : [attempt.executionId, ...executionIds] };
    });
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
        this.evolution.endCapabilityEvaluation(this.find(attempt.learning_attempt_id)?.evaluationId ?? null, 'INVALIDATED', 'SOURCE_DELETED');
        if (attempt.execution_id !== null) this.actions.invalidateExperimental(attempt.execution_id, 'SOURCE_DELETED');
        this.db.run('DELETE FROM ev_training_artifacts WHERE learning_attempt_id = ?', attempt.learning_attempt_id);
        this.db.run(
          `UPDATE ev_capability_bodies SET manifest_json = NULL, content_state = 'CLEARED' WHERE candidate_id = ? AND content_state = 'AVAILABLE'`,
          attempt.candidate_id,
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
        AND candidate.proposal_expires_at_ms > ?`,
      learningAttemptId,
      Date.now(),
    );
    if (row === undefined) return null;
    const revision = this.permit(row.permit_id)?.revision;
    return revision == null ? null : { revision, outputJson: row.output_json };
  }
}
