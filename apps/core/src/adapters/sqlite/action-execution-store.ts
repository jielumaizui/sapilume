import { randomUUID } from 'node:crypto';
import type { ActionExecution } from '../../modules/action/action-contract.js';
import { TASK_METHOD_MODEL_CALL_LIMIT } from '../../modules/action/action-method-port.js';
import type { ActionWorkStore, FrozenActionExecution, FrozenInputCut } from '../../modules/action/action-persistence-port.js';
import type { ActionModelSnapshot, ProblemAnalysisResult } from '../../modules/action/problem-analysis-model.js';
import type { ProblemSourceRef } from '../../modules/cognition/problem-thread.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SqliteActionComputationStore } from './action-computation-store.js';
import { decodeActionExecution, decodeFrozenActionExecution, type ExecutionRow, type FrozenExecutionRow } from './action-execution-read.js';
import { invalidateExperimentalAction } from './action-experimental-invalidation.js';
import type { SqliteDatabase } from './database.js';

/** Action owns frozen execution identity and CAS transitions. */
export class SqliteActionExecutionStore extends SqliteActionComputationStore implements ActionWorkStore {
  constructor(
    db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
    evaluationEnabled: () => boolean = () => false,
    private readonly onTaskRevision: (nowMs: number) => void = () => undefined,
    dailyComputeLimit: () => number | undefined = () => undefined,
    learningComputationRemaining: (executionId: string) => number | null = () => null,
  ) {
    super(db, evaluationEnabled, dailyComputeLimit, learningComputationRemaining);
  }

  private publish(executionId: string, nowMs: number): void {
    const execution = this.db.get<{ purpose: string; experiment_permit_id: string | null }>(
      'SELECT purpose,experiment_permit_id FROM ac_executions WHERE execution_id = ?',
      executionId,
    );
    if (execution?.experiment_permit_id != null) return;
    this.readModels.recordOwnerChange({
      space: 'workshop',
      ownerKind: 'CAPABILITY_EXECUTION',
      ownerObjectId: executionId,
      summaryDelta: 0,
      dueAtMs: nowMs,
      createdAtMs: nowMs,
    });
    if (execution?.purpose === 'TASK') this.onTaskRevision(nowMs);
  }

  find(executionId: string, userId: string, callerKey?: string): ActionExecution | null {
    const row = this.findRow(executionId, userId, callerKey);
    return row === undefined ? null : decodeActionExecution(this.db, row);
  }

  findForStatus(executionId: string, userId: string, callerKey?: string) {
    const row = this.findRow(executionId, userId, callerKey);
    if (row === undefined) return null;
    const execution = decodeActionExecution(this.db, row);
    return { execution, frozen: decodeFrozenActionExecution(this.db, row, execution) };
  }

  private findRow(executionId: string, userId: string, callerKey?: string): FrozenExecutionRow | undefined {
    return this.db.get<FrozenExecutionRow>(
      `SELECT * FROM ac_executions WHERE ${callerKey === undefined ? "purpose = 'TASK' AND " : ''}
       execution_id = ? AND user_id = ? ${callerKey === undefined ? '' : 'AND caller_key = ?'}`,
      executionId,
      userId,
      ...(callerKey === undefined ? [] : [callerKey]),
    );
  }

  findRequest(userId: string, callerKey: string, requestId: string): { execution: ActionExecution; payloadDigest: string } | null {
    const row = this.db.get<ExecutionRow & { payload_digest: string }>(
      'SELECT * FROM ac_executions WHERE user_id = ? AND caller_key = ? AND request_id = ?',
      userId,
      callerKey,
      requestId,
    );
    return row === undefined ? null : { execution: decodeActionExecution(this.db, row), payloadDigest: row.payload_digest };
  }

  accept(input: {
    purpose: 'TASK' | 'TRAIN' | 'EVALUATE';
    originKind?: 'WORKSHOP' | 'AGENT_TURN';
    capabilityRevisionId?: string;
    trainingPermitId?: string;
    experimentPermitId?: string;
    methodKind?: FrozenActionExecution['methodKind'];
    firstNodeId?: number;
    executionId: string;
    invocationId: string;
    userId: string;
    problemId: string;
    callerKey: string;
    requestId: string;
    payloadDigest: string;
    methodDigest: string;
    methodVersion: string;
    graphJson: string;
    budgetJson: string;
    inputCutJson: string;
    inputCutDigest: string;
    modelSnapshot: ActionModelSnapshot | null;
    restoreEpoch: number;
    permissionId: string;
    permissionGeneration: number;
    deletionGeneration: number;
    nowMs: number;
  }): ActionExecution {
    this.db.run(
      `INSERT INTO ac_executions (
         execution_id, invocation_id, user_id, problem_id, caller_key, request_id, payload_digest,
         origin_kind, method_kind, method_version, method_digest, graph_json, budget_json,
         input_cut_json, input_cut_digest, model_snapshot_json, restore_epoch, permission_id, permission_generation,
         deletion_generation, due_at_ms, revision, state, step_cursor, outcome_state, created_at_ms, updated_at_ms,
         purpose, capability_revision_id, training_permit_id, experiment_permit_id, change_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACCEPTED', ?, 'UNKNOWN', ?, ?, ?, ?, ?, ?, (SELECT
         COALESCE(MAX(change_seq),0)+1 FROM ac_executions))`,
      input.executionId,
      input.invocationId,
      input.userId,
      input.problemId,
      input.callerKey,
      input.requestId,
      input.payloadDigest,
      input.purpose === 'TASK' ? (input.originKind ?? 'WORKSHOP') : input.purpose === 'TRAIN' ? 'EV_TRAINING' : 'EV_EVALUATION',
      input.methodKind ?? (input.capabilityRevisionId === undefined ? 'BUILTIN_BASELINE' : 'LEARNED'),
      input.methodVersion,
      input.methodDigest,
      input.graphJson,
      input.budgetJson,
      input.inputCutJson,
      input.inputCutDigest,
      input.modelSnapshot === null ? null : JSON.stringify(input.modelSnapshot),
      input.restoreEpoch,
      input.permissionId,
      input.permissionGeneration,
      input.deletionGeneration,
      input.nowMs,
      input.firstNodeId ?? 1,
      input.nowMs,
      input.nowMs,
      input.purpose,
      input.capabilityRevisionId ?? null,
      input.trainingPermitId ?? null,
      input.experimentPermitId ?? null,
    );
    this.publish(input.executionId, input.nowMs);
    return this.find(input.executionId, input.userId, input.callerKey)!;
  }

  cancel(executionId: string, userId: string, callerKey: string | undefined, expectedRevision: number, nowMs: number): ActionExecution | null {
    const current = this.find(executionId, userId, callerKey);
    if (current === null) return null;
    if (current.state === 'CANCELLED') return current;
    if (current.revision !== expectedRevision) throw new Error('CAPABILITY_EXECUTION_REVISION_CONFLICT');
    if (['SUCCEEDED', 'FAILED', 'INVALIDATED'].includes(current.state)) throw new Error('CAPABILITY_EXECUTION_TERMINAL');
    const result = this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'CANCELLED', revision = revision + 1,
         observation_request_ref = NULL, claim_token = NULL, lease_until_ms = NULL, terminal_at_ms = ?, updated_at_ms = ?
       WHERE execution_id = ? AND user_id = ? ${callerKey === undefined ? "AND purpose = 'TASK'" : 'AND caller_key = ?'} AND revision = ?
         AND state NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED')`,
      nowMs,
      nowMs,
      executionId,
      userId,
      ...(callerKey === undefined ? [] : [callerKey]),
      expectedRevision,
    );
    if (result.changes !== 1) throw new Error('CAPABILITY_EXECUTION_REVISION_CONFLICT');
    this.db.run(
      `UPDATE ac_execution_steps SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' ELSE 'FAILED' END,
      claim_token = NULL, updated_at_ms = ? WHERE execution_id = ? AND state IN ('RESERVED','SENT')`,
      nowMs,
      executionId,
    );
    this.db.run(
      `UPDATE ac_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN'
      WHEN state = 'RESERVED' THEN 'FAILED' ELSE state END, result_json = NULL WHERE execution_id = ?`,
      executionId,
    );
    this.db.run(
      `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
      error_code = 'ACTION_STOPPED', settled_at_ms = ? WHERE action_execution_id = ? AND state IN ('RESERVED','SENT')`,
      Date.now(),
      executionId,
    );
    this.clearComputationOutputs(executionId);
    this.publish(executionId, nowMs);
    return this.find(executionId, userId, callerKey)!;
  }
  invalidateExperimental(executionId: string, code: string): void {
    invalidateExperimentalAction(this.db, executionId, code);
    this.publish(executionId, Date.now());
  }

  readonly participantName = 'ACTION_EXECUTIONS';

  applySourceDeletion(operation: { readonly sourceId: string }): boolean {
    const nowMs = Date.now();
    return this.db.transaction(() => {
      const outcomes = this.db.all<{ execution_id: string }>(
        `SELECT execution_id FROM ac_executions WHERE outcome_evidence_source_revision_id IN
        (SELECT source_revision_id FROM se_source_revisions WHERE source_id = ?) ORDER BY execution_id LIMIT 25`,
        operation.sourceId,
      );
      for (const outcome of outcomes) {
        this.db.run(
          `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), outcome_state = 'UNKNOWN',
  outcome_evidence_source_revision_id = NULL,
          outcome_evidence_span_id = NULL, revision = revision + 1, updated_at_ms = ? WHERE execution_id = ?`,
          nowMs,
          outcome.execution_id,
        );
        this.publish(outcome.execution_id, nowMs);
      }
      const executions = this.db.all<{ execution_id: string }>(
        `SELECT execution_id FROM ac_executions AS execution
        WHERE execution.state <> 'INVALIDATED' AND (execution.output_source_id = ? OR EXISTS (
          SELECT 1 FROM json_each(execution.input_cut_json, '$.refs') WHERE json_extract(value, '$.sourceId') = ?
        ) OR EXISTS (SELECT 1 FROM json_each(execution.input_cut_json, '$.capabilityLineage') WHERE json_extract(value, '$.sourceId') = ?)
        OR EXISTS (SELECT 1 FROM ac_continuation_cuts AS cut, json_each(cut.source_refs_json) AS ref
          WHERE cut.execution_id = execution.execution_id AND json_extract(ref.value, '$.sourceId') = ?)
        OR EXISTS (SELECT 1 FROM se_capability_output_receipts AS output, json_each(output.input_refs_json) AS ref
          WHERE output.execution_id = execution.execution_id AND (output.source_id = ? OR json_extract(ref.value, '$.sourceId') = ?)))
        ORDER BY execution_id LIMIT 25`,
        operation.sourceId,
        operation.sourceId,
        operation.sourceId,
        operation.sourceId,
        operation.sourceId,
        operation.sourceId,
      );
      for (const { execution_id: id } of executions) {
        this.db.run(
          `UPDATE ac_execution_steps SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' ELSE 'FAILED' END,
          claim_token = NULL, updated_at_ms = ? WHERE execution_id = ? AND state IN ('RESERVED','SENT')`,
          nowMs,
          id,
        );
        this.db.run(
          `UPDATE ac_model_attempts SET result_json = NULL, state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN'
          WHEN state = 'RESERVED' THEN 'FAILED' ELSE state END WHERE execution_id = ?`,
          id,
        );
        this.db.run(
          `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'INVALIDATED',
  observation_request_ref = NULL,
          output_source_id = NULL, output_source_revision_id = NULL, claim_token = NULL, lease_until_ms = NULL,
          failure_code = 'SOURCE_DELETED', outcome_state = 'UNKNOWN', revision = revision + 1, terminal_at_ms = ?, updated_at_ms = ?
            WHERE execution_id = ?`,
          nowMs,
          nowMs,
          id,
        );
        this.clearComputationOutputs(id);
        this.publish(id, nowMs);
      }
      return executions.length < 25 && outcomes.length < 25;
    });
  }

  frozen(executionId: string): FrozenActionExecution | null {
    const row = this.db.get<FrozenExecutionRow>('SELECT * FROM ac_executions WHERE execution_id = ?', executionId);
    return row === undefined ? null : decodeFrozenActionExecution(this.db, row, decodeActionExecution(this.db, row));
  }

  recoverExpired(nowMs: number): number {
    return this.db.transaction(() => {
      // Cancellation or unconfirmed termination may have removed the claim first. Retire its fee once, without reopening the execution.
      const terminal = this.db.all<{ execution_id: string }>(
        `SELECT DISTINCT step.execution_id FROM ac_execution_steps AS step JOIN ac_executions AS execution USING(execution_id)
          WHERE step.guard_reservation_token IS NOT NULL AND execution.state NOT IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION')
          ORDER BY step.execution_id LIMIT 100`,
      );
      for (const row of terminal) this.recoverGuardComputation(row.execution_id, nowMs);
      const interrupted = this.db.all<{ execution_id: string }>(
        `SELECT execution_id FROM ac_executions WHERE claim_token IS NOT NULL AND lease_until_ms <= ? ORDER BY lease_until_ms,execution_id LIMIT 100`,
        nowMs,
      );
      for (const row of interrupted) {
        this.recoverGuardComputation(row.execution_id, nowMs);
        let sent = this.db.run(
          `UPDATE ac_model_attempts SET state = 'SENT_RESULT_UNKNOWN', result_json = NULL,
          failure_code = 'CORE_INTERRUPTED', settled_at_ms = ? WHERE execution_id = ? AND state = 'SENT'`,
          nowMs,
          row.execution_id,
        ).changes;
        sent += this.db.run(
          `UPDATE ev_model_attempts SET state = 'UNKNOWN', error_code = 'CORE_INTERRUPTED', settled_at_ms = ?
          WHERE action_execution_id = ? AND state = 'SENT'`,
          nowMs,
          row.execution_id,
        ).changes;
        this.db.run(
          `UPDATE ev_model_attempts SET state = 'FAILED', error_code = 'CORE_INTERRUPTED_BEFORE_SEND', settled_at_ms = ?
          WHERE action_execution_id = ? AND state = 'RESERVED'`,
          nowMs,
          row.execution_id,
        );
        this.db.run(
          `UPDATE ac_execution_steps SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN'
            WHEN guard_generation>0 AND json_extract(guard_receipt_json,'$.bodyStarted')=0 AND effect_ref IS NULL
              AND reserved_compute_ms IS NULL THEN 'READY' ELSE 'FAILED' END,
          claim_token = NULL, updated_at_ms = ? WHERE execution_id = ? AND state IN ('RESERVED', 'SENT')`,
          nowMs,
          row.execution_id,
        );
        this.db.run(
          `UPDATE ac_model_attempts SET state = 'FAILED', failure_code = 'CORE_INTERRUPTED_BEFORE_SEND', settled_at_ms = ?
          WHERE execution_id = ? AND state = 'RESERVED'`,
          nowMs,
          row.execution_id,
        );
        this.db.run(
          `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = ?, failure_code = ?,
  claim_token = NULL, lease_until_ms = NULL,
          revision = revision + 1, updated_at_ms = ? WHERE execution_id = ?`,
          sent > 0 ? 'INTERRUPTED_UNKNOWN' : 'RUNNING',
          sent > 0 ? 'SENT_RESULT_UNKNOWN' : null,
          nowMs,
          row.execution_id,
        );
        this.publish(row.execution_id, nowMs);
      }
      return interrupted.length + terminal.length;
    });
  }

  advance(claim: OwnerWorkClaim, next: number, resultRef: string | null): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    const nowMs = Date.now();
    this.db.run(
      `UPDATE ac_execution_steps SET state = 'RESULT_COMMITTED', claim_token = NULL,
      result_ref = ?, updated_at_ms = ? WHERE execution_id = ? AND claim_token = ?`,
      resultRef,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), step_cursor = ?, claim_token = NULL,
  lease_until_ms = NULL,
      revision = revision + 1, failure_code = NULL, due_at_ms = ?, updated_at_ms = ? WHERE execution_id = ? AND claim_token = ?`,
      next,
      nowMs,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.publish(claim.workId, nowMs);
  }

  settleTerminal(claim: OwnerWorkClaim, state: 'FAILED' | 'INVALIDATED' | 'INTERRUPTED_UNKNOWN', code: string): void {
    if (!this.owns(claim)) return;
    const nowMs = Date.now();
    this.db.run(
      `UPDATE ac_execution_steps SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' ELSE 'FAILED' END,
      claim_token = NULL, updated_at_ms = ? WHERE execution_id = ? AND claim_token = ?`,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.db.run(
      `UPDATE ac_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' ELSE 'FAILED' END,
      failure_code = ?, settled_at_ms = ?, result_json = NULL WHERE execution_id = ? AND state IN ('RESERVED', 'SENT')`,
      code,
      nowMs,
      claim.workId,
    );
    this.db.run(
      `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
      error_code = 'ACTION_STOPPED', settled_at_ms = ? WHERE action_execution_id = ? AND state IN ('RESERVED','SENT')`,
      Date.now(),
      claim.workId,
    );
    this.db.run('UPDATE ac_model_attempts SET result_json = NULL WHERE execution_id = ?', claim.workId);
    this.clearComputationOutputs(claim.workId);
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = ?, failure_code = ?,
  observation_request_ref = NULL,
      claim_token = NULL, lease_until_ms = NULL, revision = revision + 1, terminal_at_ms = ?, updated_at_ms = ?
      WHERE execution_id = ? AND claim_token = ?`,
      state,
      code,
      state === 'INTERRUPTED_UNKNOWN' ? null : nowMs,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.publish(claim.workId, nowMs);
  }

  continuation(executionId: string, requestId?: string) {
    return (
      this.db.get<{
        cut_id: string;
        request_id: string;
        request_ref: string;
        cut_digest: string;
        payload_digest: string;
        permission_id: string;
        permission_generation: number;
        source_refs_json: string;
      }>(
        `SELECT * FROM ac_continuation_cuts WHERE execution_id = ? ${requestId === undefined ? '' : 'AND request_id = ?'} ORDER BY sequence DESC LIMIT 1`,
        ...(requestId === undefined ? [executionId] : [executionId, requestId]),
      ) ?? null
    );
  }

  continue(input: {
    executionId: string;
    requestId: string;
    requestRef: string;
    expectedRevision: number;
    sourceRefs: FrozenInputCut['refs'];
    cutDigest: string;
    parentCutDigest: string;
    nativeRequest?: NonNullable<FrozenInputCut['nativeRequest']>;
    payloadDigest: string;
    permissionId: string;
    permissionGeneration: number;
    nowMs: number;
  }): void {
    this.db.run(
      `INSERT INTO ac_continuation_cuts (cut_id, execution_id, sequence, parent_cut_digest, payload_digest,
      permission_id, permission_generation, request_id, request_ref, source_refs_json, cut_digest, created_at_ms, native_request_json, parent_cut_id)
      VALUES (?, ?, (SELECT COALESCE(MAX(sequence),0)+1 FROM ac_continuation_cuts WHERE execution_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        (SELECT cut_id FROM ac_continuation_cuts WHERE execution_id = ? ORDER BY sequence DESC LIMIT 1))`,
      randomUUID(),
      input.executionId,
      input.executionId,
      input.parentCutDigest,
      input.payloadDigest,
      input.permissionId,
      input.permissionGeneration,
      input.requestId,
      input.requestRef,
      JSON.stringify(input.sourceRefs),
      input.cutDigest,
      input.nowMs,
      input.nativeRequest === undefined ? null : JSON.stringify(input.nativeRequest),
      input.executionId,
    );
    const changed = this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'RUNNING', observation_request_ref = NULL,
      revision = revision + 1, due_at_ms = ?, updated_at_ms = ? WHERE execution_id = ? AND state = 'WAITING_OBSERVATION'
      AND observation_request_ref = ? AND revision = ?`,
      input.nowMs,
      input.nowMs,
      input.executionId,
      input.requestRef,
      input.expectedRevision,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_CONTINUATION_CONFLICT');
    this.publish(input.executionId, input.nowMs);
  }

  recordOutcome(executionId: string, outcomeState: ActionExecution['outcomeState'], nowMs: number, evidence: ProblemSourceRef): void {
    const changed = this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), outcome_state = ?,
  outcome_evidence_source_revision_id = ?, outcome_evidence_span_id = ?,
      revision = revision + 1, updated_at_ms = ?
      WHERE execution_id = ? AND state = 'SUCCEEDED'`,
      outcomeState,
      evidence.sourceRevisionId,
      evidence.evidenceSpanId,
      nowMs,
      executionId,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_OUTCOME_BINDING_INVALID');
    this.publish(executionId, nowMs);
  }

  hasOpenProblem(problemId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ac_executions WHERE problem_id = ? AND purpose = 'TASK' AND state IN
        ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN') LIMIT 1`,
        problemId,
      ) !== undefined
    );
  }

  latestForProblem(problemId: string, userId: string, callerKey?: string): ActionExecution | null {
    const row = this.db.get<ExecutionRow>(
      `SELECT execution.* FROM cg_problem_threads AS problem
      JOIN cg_problem_episodes AS episode ON episode.episode_id = problem.latest_episode_id
      JOIN ac_executions AS execution ON execution.execution_id = episode.execution_id
      WHERE problem.problem_id = ? AND execution.user_id = ? ${callerKey === undefined ? '' : 'AND execution.caller_key = ?'}`,
      problemId,
      userId,
      ...(callerKey === undefined ? [] : [callerKey]),
    );
    return row === undefined ? null : decodeActionExecution(this.db, row);
  }

  reserveModel(
    claim: OwnerWorkClaim,
    input: {
      nodeId: number;
      inputDigest: string;
      profileId: string;
      profileGeneration: number;
      permissionId: string;
      permissionGeneration: number;
    },
  ): string {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    const used = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ac_model_attempts WHERE execution_id = ? AND sent_at_ms IS NOT NULL`,
      claim.workId,
    )!.count;
    const reserved = this.db.get<{ attempt_no: number }>(
      `SELECT attempt_no FROM ac_execution_steps WHERE execution_id = ? AND claim_token = ?`,
      claim.workId,
      claim.claimToken,
    );
    if (used >= TASK_METHOD_MODEL_CALL_LIMIT || reserved === undefined || reserved.attempt_no > 2) throw new Error('ACTION_MODEL_BUDGET_EXHAUSTED');
    const attemptId = randomUUID();
    this.db.run(
      `INSERT INTO ac_model_attempts (attempt_id, execution_id, node_id, attempt_no, input_digest,
      profile_id, profile_generation, permission_id, permission_generation, state, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?)`,
      attemptId,
      claim.workId,
      input.nodeId,
      reserved.attempt_no,
      input.inputDigest,
      input.profileId,
      input.profileGeneration,
      input.permissionId,
      input.permissionGeneration,
      Date.now(),
    );
    this.db.run(
      'UPDATE ac_execution_steps SET effect_ref = ?, input_digest = ? WHERE execution_id = ? AND claim_token = ?',
      attemptId,
      input.inputDigest,
      claim.workId,
      claim.claimToken,
    );
    return attemptId;
  }

  sent(claim: OwnerWorkClaim, attemptId: string): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    const nowMs = Date.now();
    const sent = this.db.run(
      `UPDATE ac_model_attempts SET state = 'SENT', sent_at_ms = ?
      WHERE attempt_id = ? AND execution_id = ? AND state = 'RESERVED'`,
      nowMs,
      attemptId,
      claim.workId,
    );
    if (sent.changes !== 1) throw new Error('ACTION_MODEL_SEND_CONFLICT');
    this.db.run(
      `UPDATE ac_execution_steps SET state = 'SENT', updated_at_ms = ?
      WHERE execution_id = ? AND claim_token = ?`,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.publish(claim.workId, nowMs);
  }

  recordUsage(attemptId: string, usage: unknown): void {
    this.db.run(
      'UPDATE ac_model_attempts SET usage_json = ?, settled_at_ms = ? WHERE attempt_id = ? AND sent_at_ms IS NOT NULL',
      JSON.stringify(usage),
      Date.now(),
      attemptId,
    );
  }

  commitModel(claim: OwnerWorkClaim, attemptId: string, result: ProblemAnalysisResult): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    const committed = this.db.run(
      `UPDATE ac_model_attempts SET state = 'RESULT_COMMITTED', result_json = ?, settled_at_ms = ?
      WHERE attempt_id = ? AND execution_id = ? AND state = 'SENT'`,
      JSON.stringify(result),
      Date.now(),
      attemptId,
      claim.workId,
    );
    if (committed.changes !== 1) throw new Error('ACTION_MODEL_RESULT_CONFLICT');
    this.advance(claim, result.kind === 'NEEDS_OBSERVATION' ? 4 : 6, attemptId);
  }

  commitTaskInference(claim: OwnerWorkClaim, attemptId: string, outputJson: string): void {
    if (!this.owns(claim) || Buffer.byteLength(outputJson) > 1024 * 1024) throw new Error('ACTION_CLAIM_STALE');
    if (
      this.db.run(
        "UPDATE ac_model_attempts SET state='RESULT_COMMITTED', result_json=?, settled_at_ms=? WHERE attempt_id=? AND execution_id=? AND state='SENT'",
        outputJson,
        Date.now(),
        attemptId,
        claim.workId,
      ).changes !== 1
    )
      throw new Error('ACTION_MODEL_RESULT_CONFLICT');
    this.db.run("UPDATE ac_execution_steps SET state='RESERVED' WHERE execution_id=? AND claim_token=? AND state='SENT'", claim.workId, claim.claimToken);
  }
  observationAnswered(executionId: string, nodeId: number): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ac_continuation_cuts AS cut JOIN se_capability_output_receipts AS receipt
      ON receipt.evidence_span_id=cut.request_ref AND receipt.execution_id=cut.execution_id
      WHERE cut.execution_id=? AND receipt.node_id=?`,
        executionId,
        nodeId,
      ) !== undefined
    );
  }
  enterDependency(claim: OwnerWorkClaim, next: number): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    this.db.run(
      `UPDATE ac_execution_steps SET state='READY',claim_token=NULL,
       guard_receipt_json=CASE WHEN guard_receipt_json IS NULL THEN NULL
         ELSE json_set(guard_receipt_json,'$.bodyStarted',json('false')) END
       WHERE execution_id=? AND claim_token=? AND state='RESERVED'`,
      claim.workId,
      claim.claimToken,
    );
    this.db.run(
      `UPDATE ac_executions SET change_seq=(SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions),step_cursor=?,
      claim_token=NULL,lease_until_ms=NULL,due_at_ms=?,revision=revision+1,updated_at_ms=?
      WHERE execution_id=? AND claim_token=?`,
      next,
      Date.now(),
      Date.now(),
      claim.workId,
      claim.claimToken,
    );
  }

  deferGuard(claim: OwnerWorkClaim, nowMs: number): void {
    this.db.transaction(() => {
      const execution = this.frozen(claim.workId);
      if (execution === null) throw new Error('ACTION_CLAIM_STALE');
      this.enterDependency(claim, execution.stepCursor);
      this.db.run('UPDATE ac_executions SET due_at_ms=? WHERE execution_id=?', nowMs + 50, claim.workId);
    });
  }

  waitForObservation(claim: OwnerWorkClaim, requestRef: string, next = 5): void {
    if (next === this.frozen(claim.workId)?.stepCursor) this.enterDependency(claim, next);
    else this.advance(claim, next, requestRef);
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'WAITING_OBSERVATION',
  observation_request_ref = ?,
      revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND state = 'RUNNING'`,
      requestRef,
      Date.now(),
      claim.workId,
    );
  }

  succeed(claim: OwnerWorkClaim, output: ProblemSourceRef): void {
    const current = this.frozen(claim.workId);
    if (current === null || current.purpose !== 'TASK') throw new Error('ACTION_TASK_MODE_INVALID');
    this.advance(claim, current.stepCursor, output.sourceRevisionId);
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'SUCCEEDED', output_source_id
  = ?, output_source_revision_id = ?,
      terminal_at_ms = ?, revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND state = 'RUNNING'`,
      output.sourceId,
      output.sourceRevisionId,
      Date.now(),
      Date.now(),
      claim.workId,
    );
    this.db.run('UPDATE ac_model_attempts SET result_json = NULL WHERE execution_id = ?', claim.workId);
    this.clearComputationOutputs(claim.workId);
  }

  succeedExperimental(claim: OwnerWorkClaim, artifactRef: string): void {
    const current = this.frozen(claim.workId);
    if (current === null || !['TRAIN', 'EVALUATE'].includes(current.purpose)) throw new Error('ACTION_TRAINING_MODE_INVALID');
    this.advance(claim, current.stepCursor, artifactRef);
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'SUCCEEDED',
  output_artifact_ref = ?, terminal_at_ms = ?,
      revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND state = 'RUNNING' AND purpose IN ('TRAIN','EVALUATE')`,
      artifactRef,
      Date.now(),
      Date.now(),
      claim.workId,
    );
  }

  retryPureComputation(claim: OwnerWorkClaim, failureCode: string, artifactRef: string): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    const nowMs = Date.now();
    this.db.run(
      `UPDATE ac_execution_steps SET state = 'FAILED', result_ref = ?, claim_token = NULL, updated_at_ms = ? WHERE execution_id = ? AND claim_token = ?`,
      artifactRef,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), claim_token = NULL, lease_until_ms =
  NULL, failure_code = ?, due_at_ms = ?,
        revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND claim_token = ?`,
      failureCode,
      nowMs,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.publish(claim.workId, nowMs);
  }
}
