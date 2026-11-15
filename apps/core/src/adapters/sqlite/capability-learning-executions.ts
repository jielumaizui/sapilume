import { randomUUID } from 'node:crypto';
import { CAPABILITY_COMPUTATION_BUDGET } from '../../modules/action/action-method-port.js';
import type { FrozenActionExecution } from '../../modules/action/action-persistence-port.js';
import { PROBLEM_ANALYSIS_PROMPT_VERSION } from '../../modules/action/problem-analysis-model.js';
import { CAPABILITY_BUILD_PROMPT_VERSION } from '../../modules/evolution/capability-build-model.js';
import type {
  CapabilityLearningRepository,
  LearningAttempt,
  LearningPermit,
  LearningTrainingChild,
} from '../../modules/evolution/capability-learning-contract.js';
import {
  type CapabilityRevision,
  CapabilityRevisionSchema,
  capabilityDigest,
  decodeExecutableCapabilityRevision,
  HistoricalCapabilityRevisionSchema,
} from '../../modules/evolution/capability-revision.js';
import { LEARNING_METHOD_BUILD_VERSION } from '../../modules/evolution/learning-method-model.js';
import { canonicalJson, canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { actionStepComputeChargeSql } from './action-computation-sql.js';
import type { SqliteActionExecutionStore } from './action-execution-store.js';
import { SqliteCapabilityTrainingArtifacts } from './capability-training-artifacts.js';
import type { SqliteDatabase } from './database.js';
import type { SqliteEvolutionRepository } from './evolution-repository.js';

/** EV signs internal executions; Action retains its single claim and effect owner. */
export abstract class SqliteCapabilityLearningExecutions extends SqliteCapabilityTrainingArtifacts {
  constructor(
    db: SqliteDatabase,
    protected readonly evolution: SqliteEvolutionRepository,
    protected readonly actions: SqliteActionExecutionStore,
  ) {
    super(db);
  }
  abstract find(id: string): LearningAttempt | null;
  abstract forClaim(claim: OwnerWorkClaim): LearningAttempt | null;
  storedRevision(candidateId: string | null): CapabilityRevision | null {
    const body = this.storedBody(candidateId);
    if (body === null) return null;
    const revision = decodeExecutableCapabilityRevision(JSON.parse(body.manifest_json));
    return revision !== null && capabilityDigest(revision) === body.manifest_digest ? revision : null;
  }
  historicalRevision(candidateId: string | null): ReturnType<CapabilityLearningRepository['historicalRevision']> {
    const body = this.storedBody(candidateId);
    if (body === null) return null;
    const revision = HistoricalCapabilityRevisionSchema.parse(JSON.parse(body.manifest_json));
    const digest = capabilityDigest(revision);
    return digest === body.manifest_digest ? { revision, digest } : null;
  }
  private storedBody(candidateId: string | null) {
    if (candidateId === null) return null;
    return (
      this.db.get<{ manifest_json: string; manifest_digest: string }>(
        "SELECT manifest_json, manifest_digest FROM ev_capability_bodies WHERE candidate_id = ? AND content_state = 'AVAILABLE'",
        candidateId,
      ) ?? null
    );
  }
  publishRevision(claim: OwnerWorkClaim, revision: CapabilityRevision): void {
    const attempt = this.forClaim(claim);
    if (attempt === null || revision.learningAttemptId !== attempt.learningAttemptId || revision.producerCutRef !== attempt.inputCutDigest)
      throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
    this.persistRevision(attempt, revision, true);
  }
  queueLearningMethod(claim: OwnerWorkClaim, candidateId: string): void {
    const attempt = this.forClaim(claim);
    if (attempt?.outputRole !== 'LEARNING_METHOD' || attempt.evaluationId === null || attempt.candidateId !== candidateId)
      throw new Error('LEARNING_METHOD_BUILD_CLAIM_INVALID');
    this.db.run(
      "UPDATE ev_learning_attempts SET state = 'TRAINING',revision = revision+1,updated_at_ms = ? WHERE learning_attempt_id = ?",
      Date.now(),
      attempt.learningAttemptId,
    );
    this.releaseBuild(attempt.learningAttemptId);
    this.evolution.queueLearningMethodEvaluation(attempt.evaluationId);
  }
  publishLearnerCandidate(execution: FrozenActionExecution, revision: Extract<CapabilityRevision, { role: 'TASK_METHOD' }>): void {
    const permit = this.permit(execution.trainingPermitId!);
    if (
      permit?.kind !== 'LEARNER' ||
      permit.executionId !== execution.executionId ||
      permit.learningAttempt.state !== 'TRAINING' ||
      revision.learningAttemptId !== permit.learningAttempt.learningAttemptId ||
      revision.producerCutRef !== permit.inputCutDigest ||
      this.db.get<{ count: number }>(
        "SELECT count(*) AS count FROM ev_candidates WHERE learning_attempt_id = ? AND target = 'TASK_CAPABILITY_V1'",
        revision.learningAttemptId,
      )!.count >= 3
    )
      throw new Error('CAPABILITY_LEARNER_SUBMISSION_INVALID');
    this.persistRevision(permit.learningAttempt, revision, false);
  }
  private persistRevision(attempt: LearningAttempt, revision: CapabilityRevision, selected: boolean): void {
    const protocol =
      attempt.evaluationId === null
        ? null
        : revision.role === 'LEARNING_METHOD'
          ? this.evolution.learningMethodProtocol(attempt.evaluationId)
          : this.evolution.capabilityProtocol(attempt.evaluationId);
    if (attempt.evaluationId !== null && (protocol === null || protocol.validUntilMs <= Date.now())) throw new Error('CAPABILITY_PROTOCOL_UNAVAILABLE');
    const digest = capabilityDigest(revision);
    this.evolution.reserveCandidateSlot();
    this.db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
      training_evaluation_id, learning_attempt_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms,
        proposal_expires_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, '{}', 'GENERATED_UNQUALIFIED', ?, ?, ?, ?)`,
      revision.revisionId,
      attempt.programmeId,
      revision.parentRevisionId,
      revision.role === 'LEARNING_METHOD' ? 'LEARNING_METHOD_V1' : 'TASK_CAPABILITY_V1',
      canonicalJsonScj1({ capabilityRevisionId: revision.revisionId }),
      digest,
      attempt.learningAttemptId,
      canonicalJsonScj1(attempt.modelSnapshot),
      revision.role === 'LEARNING_METHOD' ? LEARNING_METHOD_BUILD_VERSION : CAPABILITY_BUILD_PROMPT_VERSION,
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
    if (selected) {
      this.db.run('UPDATE ev_learning_attempts SET candidate_id = ? WHERE learning_attempt_id = ?', revision.revisionId, attempt.learningAttemptId);
      if (attempt.evaluationId !== null) this.evolution.bindCapabilityCandidate(attempt.evaluationId, revision.revisionId, Date.now());
    }
  }
  issueTraining(input: Parameters<CapabilityLearningRepository['issueTraining']>[0]): void {
    this.issueExecution(input, 'CANDIDATE');
    const { learningAttempt: attempt, revision, executionId } = input;
    const nowMs = Date.now();
    this.db.run(
      `UPDATE ev_learning_attempts SET candidate_id = ?, execution_id = ?, state = 'TRAINING', revision = revision + 1, updated_at_ms = ? WHERE
      learning_attempt_id = ? AND state = 'BUILDING'`,
      revision.revisionId,
      executionId,
      nowMs,
      attempt.learningAttemptId,
    );
    this.releaseBuild(attempt.learningAttemptId);
  }
  startLearner(
    claim: OwnerWorkClaim,
    revision: Extract<CapabilityRevision, { role: 'LEARNING_METHOD' }>,
    grant: { permissionId: string; generation: number },
    executionId: string,
  ): void {
    const attempt = this.forClaim(claim);
    if (
      attempt?.methodRef?.kind !== 'LEARNED' ||
      attempt.methodRef.capabilityRevisionId !== revision.revisionId ||
      attempt.methodRef.digest !== capabilityDigest(revision)
    )
      throw new Error('CAPABILITY_LEARNER_BINDING_INVALID');
    this.issueExecution(
      { learningAttempt: attempt, revision, executionId, permitId: randomUUID(), permissionId: grant.permissionId, permissionGeneration: grant.generation },
      'LEARNER',
    );
    this.db.run(
      `UPDATE ev_learning_attempts SET execution_id = ?, state = 'TRAINING', revision = revision+1, updated_at_ms = ?
        WHERE learning_attempt_id = ? AND state = 'BUILDING'`,
      executionId,
      Date.now(),
      attempt.learningAttemptId,
    );
    this.releaseBuild(attempt.learningAttemptId);
  }
  private releaseBuild(learningAttemptId: string): void {
    this.db.run(
      "UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL WHERE learning_attempt_id = ? AND kind = 'CAPABILITY_BUILD'",
      learningAttemptId,
    );
  }
  issueLearnerTrial(input: Parameters<CapabilityLearningRepository['issueLearnerTrial']>[0]): void {
    const parent = this.permit(this.actions.frozen(input.parentExecutionId)?.trainingPermitId ?? '');
    const candidate = this.storedRevision(input.revision.revisionId);
    if (
      parent?.kind !== 'LEARNER' ||
      parent.learningAttempt.learningAttemptId !== input.learningAttempt.learningAttemptId ||
      parent.learningAttempt.state !== 'TRAINING' ||
      candidate?.role !== 'TASK_METHOD' ||
      candidate.learningAttemptId !== parent.learningAttempt.learningAttemptId ||
      capabilityDigest(candidate) !== capabilityDigest(input.revision) ||
      (input.caseId !== null &&
        this.db.get(
          "SELECT 1 FROM ev_capability_cases WHERE case_id = ? AND evaluation_id = ? AND split = 'TRAINING' AND content_state = 'AVAILABLE'",
          input.caseId,
          parent.learningAttempt.evaluationId,
        ) === undefined)
    )
      throw new Error('CAPABILITY_LEARNER_TRAINING_SCOPE_INVALID');
    this.issueExecution(input, 'CANDIDATE', input);
  }
  private issueExecution(
    input: Parameters<CapabilityLearningRepository['issueTraining']>[0],
    kind: LearningPermit['kind'],
    child?: Parameters<CapabilityLearningRepository['issueLearnerTrial']>[0],
  ): void {
    const { learningAttempt: attempt, revision, executionId, permitId } = input;
    const nowMs = Date.now();
    this.db.run(
      `INSERT INTO ev_training_permits (permit_id,learning_attempt_id,capability_revision_id,input_cut_digest,purpose,execution_id,restore_epoch,created_at_ms,
        permit_kind,parent_execution_id,parent_node_id,case_id,case_ordinal,input_json)
       VALUES (?, ?, ?, ?, 'TRAIN', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      permitId,
      attempt.learningAttemptId,
      revision.revisionId,
      attempt.inputCutDigest,
      executionId,
      attempt.inputCut.restoreEpoch,
      nowMs,
      kind,
      child?.parentExecutionId ?? null,
      child?.parentNodeId ?? null,
      child?.caseId ?? null,
      child?.ordinal ?? null,
      child?.inputJson ?? null,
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
      requestId: executionId,
      payloadDigest: attempt.payloadDigest,
      methodVersion: revision.revisionId,
      methodDigest: capabilityDigest(revision),
      graphJson: '[]',
      budgetJson: canonicalJsonScj1(CAPABILITY_COMPUTATION_BUDGET),
      inputCutJson: canonicalJsonScj1(attempt.inputCut),
      inputCutDigest: attempt.inputCutDigest,
      modelSnapshot: { ...attempt.modelSnapshot, promptVersion: PROBLEM_ANALYSIS_PROMPT_VERSION },
      restoreEpoch: attempt.inputCut.restoreEpoch,
      permissionId: input.permissionId,
      permissionGeneration: input.permissionGeneration,
      deletionGeneration: attempt.inputCut.deletionGeneration,
      nowMs,
    });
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
      permit_kind: LearningPermit['kind'];
      parent_execution_id: string | null;
      case_id: string | null;
      input_json: string | null;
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
      kind: row.permit_kind,
      parentExecutionId: row.parent_execution_id,
      caseId: row.case_id,
      inputJson: row.input_json,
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
    if (this.wakeLearner(executionId)) return;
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
  failTraining(executionId: string, code: string): readonly string[] {
    if (this.wakeLearner(executionId)) return [];
    const attempt = this.db.get<{ evaluation_id: string | null }>('SELECT evaluation_id FROM ev_learning_attempts WHERE execution_id = ?', executionId);
    this.evolution.endCapabilityEvaluation(attempt?.evaluation_id ?? null, 'INSUFFICIENT', code);
    this.db.run(
      `UPDATE ev_learning_attempts SET state = 'FAILED', reason_code = ?, revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND
      state = 'TRAINING'`,
      code,
      Date.now(),
      executionId,
    );
    const children = this.db.all<{ execution_id: string }>(
      'SELECT execution_id FROM ev_training_permits WHERE parent_execution_id = ? ORDER BY execution_id LIMIT 25',
      executionId,
    );
    for (const child of children) this.actions.invalidateExperimental(child.execution_id, code);
    return children.map((child) => child.execution_id);
  }
  private wakeLearner(executionId: string): boolean {
    const parent = this.db.get<{ parent_execution_id: string | null }>(
      'SELECT parent_execution_id FROM ev_training_permits WHERE execution_id = ?',
      executionId,
    )?.parent_execution_id;
    if (parent == null) return false;
    this.db.run(
      "UPDATE ac_executions SET due_at_ms = ?, failure_code = NULL WHERE execution_id = ? AND state IN ('ACCEPTED','RUNNING') AND claim_token IS NULL",
      Date.now(),
      parent,
    );
    return true;
  }
  learnerChildren(executionId: string, nodeId: number): readonly LearningTrainingChild[] {
    return this.db
      .all<{
        execution_id: string;
        capability_revision_id: string;
        case_id: string | null;
        case_ordinal: number;
        state: LearningTrainingChild['state'];
        output_json: string | null;
        failure_code: string | null;
        elapsed_ms: number | null;
      }>(
        `SELECT execution.execution_id, permit.capability_revision_id, permit.case_id, permit.case_ordinal, execution.state, artifact.output_json,
        execution.failure_code, (SELECT SUM(${actionStepComputeChargeSql()}) FROM ac_execution_steps WHERE execution_id = execution.execution_id) AS elapsed_ms
       FROM ev_training_permits AS permit JOIN ac_executions AS execution ON execution.execution_id = permit.execution_id
       LEFT JOIN ev_training_artifacts AS artifact ON artifact.artifact_id = execution.output_artifact_ref
       WHERE permit.parent_execution_id = ? AND permit.parent_node_id = ? AND permit.permit_kind = 'CANDIDATE' ORDER BY permit.case_ordinal LIMIT 8`,
        executionId,
        nodeId,
      )
      .map((row) => ({
        executionId: row.execution_id,
        candidateId: row.capability_revision_id,
        caseId: row.case_id,
        ordinal: row.case_ordinal,
        state: row.state,
        outputJson: row.output_json,
        failureCode: row.failure_code,
        elapsedMs: row.elapsed_ms,
      }));
  }
  parkLearner(claim: OwnerWorkClaim): void {
    this.actions.parkModel(claim, 'WAIT_LEARNING_CHILD', Date.now());
  }
  learnerClaimCurrent(claim: OwnerWorkClaim, learningAttemptId: string): boolean {
    return (
      this.actions.owns(claim) &&
      this.db.get(
        `SELECT 1 FROM ev_training_permits AS permit
      JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
      WHERE permit.execution_id = ? AND permit.permit_kind = 'LEARNER' AND learning.learning_attempt_id = ?
        AND learning.execution_id = permit.execution_id AND learning.state = 'TRAINING'`,
        claim.workId,
        learningAttemptId,
      ) !== undefined
    );
  }
  reserveLearnerEffect(claim: OwnerWorkClaim, attemptId: string, inputDigest: string): void {
    this.actions.reserveExperimentalEffect(claim, attemptId, inputDigest);
  }
  sendLearnerEffect(claim: OwnerWorkClaim, attemptId: string): void {
    this.actions.sentExperimentalEffect(claim, attemptId);
  }
  finishLearner(execution: FrozenActionExecution, candidateId: string): void {
    const permit = this.permit(execution.trainingPermitId!),
      candidate = this.storedRevision(candidateId);
    if (
      permit?.kind !== 'LEARNER' ||
      candidate?.role !== 'TASK_METHOD' ||
      candidate.learningAttemptId !== permit.learningAttempt.learningAttemptId ||
      this.db.get(
        `SELECT 1 FROM ev_training_permits AS permit JOIN ac_executions AS child ON child.execution_id = permit.execution_id
         JOIN ev_capability_cases AS cases ON cases.case_id = permit.case_id
         WHERE permit.parent_execution_id = ? AND permit.capability_revision_id = ? AND cases.split = 'TRAINING'
           AND cases.evaluation_id = ? AND cases.content_state = 'AVAILABLE'
         GROUP BY permit.parent_node_id HAVING count(DISTINCT permit.case_id) = 8
           AND SUM(CASE WHEN child.state IN ('SUCCEEDED','FAILED') THEN 1 ELSE 0 END) = 8`,
        execution.executionId,
        candidateId,
        permit.learningAttempt.evaluationId,
      ) === undefined
    )
      throw new Error('CAPABILITY_LEARNER_SELECTION_INVALID');
    this.db.run(
      "UPDATE ev_learning_attempts SET candidate_id = ? WHERE learning_attempt_id = ? AND state = 'TRAINING'",
      candidateId,
      permit.learningAttempt.learningAttemptId,
    );
    if (permit.learningAttempt.evaluationId !== null) this.evolution.bindCapabilityCandidate(permit.learningAttempt.evaluationId, candidateId, Date.now());
    this.finishTraining(execution.executionId);
  }
}
