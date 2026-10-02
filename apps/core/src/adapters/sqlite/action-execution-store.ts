import { SqliteActionStepStore } from './action-step-store.js';
import { invalidateExperimentalAction } from './action-experimental-invalidation.js';
import { decodeActionExecution, type ExecutionRow } from './action-execution-read.js';
import type { ActionWorkStore, FrozenActionExecution, FrozenInputCut } from '../../modules/action/action-persistence-port.js';
import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim, OwnerWorkLane } from '../../support/durable-work/owner-work-contract.js';
import type { ActionModelSnapshot, ProblemAnalysisResult } from '../../modules/action/problem-analysis-model.js';
import type { ProblemSourceRef } from '../../modules/cognition/problem-thread.js';
import type { ActionExecution } from '../../modules/action/action-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase } from './database.js';

/** Action owns frozen execution identity and CAS transitions. */
export class SqliteActionExecutionStore extends SqliteActionStepStore implements ActionWorkStore {
  constructor(
    db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
    private readonly evaluationEnabled: () => boolean = () => false,
    private readonly onTaskRevision: (nowMs: number) => void = () => undefined,
  ) {
    super(db);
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
    const row = this.db.get<ExecutionRow>(
      `SELECT * FROM ac_executions WHERE ${callerKey === undefined ? "purpose = 'TASK' AND " : ''}
       execution_id = ? AND user_id = ? ${callerKey === undefined ? '' : 'AND caller_key = ?'}`,
      executionId,
      userId,
      ...(callerKey === undefined ? [] : [callerKey]),
    );
    return row === undefined ? null : decodeActionExecution(this.db, row);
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
    const row = this.db.get<
      ExecutionRow & {
        input_cut_json: string;
        input_cut_digest: string;
        permission_id: string;
        permission_generation: number;
        restore_epoch: number;
        deletion_generation: number;
        method_version: string;
        method_digest: string;
        graph_json: string;
        budget_json: string;
        model_snapshot_json: string | null;
        claim_token: string | null;
        purpose: 'TASK' | 'TRAIN' | 'EVALUATE';
        method_kind: 'BUILTIN_BASELINE' | 'LEARNED' | 'TEMPORARY';
        capability_revision_id: string | null;
        training_permit_id: string | null;
        experiment_permit_id: string | null;
      }
    >('SELECT * FROM ac_executions WHERE execution_id = ?', executionId);
    if (row === undefined) return null;
    const initialCut = JSON.parse(row.input_cut_json) as FrozenInputCut;
    const continuation = this.db.get<{ source_refs_json: string; cut_digest: string; native_request_json: string | null }>(
      'SELECT source_refs_json, cut_digest, native_request_json FROM ac_continuation_cuts WHERE execution_id = ? ORDER BY sequence DESC LIMIT 1',
      executionId,
    );
    return {
      ...decodeActionExecution(this.db, row),
      purpose: row.purpose,
      methodKind: row.method_kind,
      capabilityRevisionId: row.capability_revision_id,
      trainingPermitId: row.training_permit_id,
      experimentPermitId: row.experiment_permit_id,
      initialCut,
      ...(continuation === undefined
        ? initialCut.nativeRequest === undefined
          ? {}
          : { nativeRequest: initialCut.nativeRequest }
        : continuation.native_request_json === null
          ? {}
          : { nativeRequest: JSON.parse(continuation.native_request_json) as NonNullable<FrozenInputCut['nativeRequest']> }),
      inputCutDigest: row.input_cut_digest,
      currentRefs:
        continuation === undefined ? initialCut.refs : [...initialCut.refs, ...(JSON.parse(continuation.source_refs_json) as FrozenInputCut['refs'])],
      currentCutDigest: continuation?.cut_digest ?? row.input_cut_digest,
      permissionId: row.permission_id,
      permissionGeneration: row.permission_generation,
      restoreEpoch: row.restore_epoch,
      deletionGeneration: row.deletion_generation,
      methodVersion: row.method_version,
      methodDigest: row.method_digest,
      graphJson: row.graph_json,
      budgetJson: row.budget_json,
      modelSnapshot: row.model_snapshot_json === null ? null : (JSON.parse(row.model_snapshot_json) as ActionModelSnapshot),
      claimToken: row.claim_token,
    };
  }

  recoverExpired(nowMs: number): number {
    return this.db.transaction(() => {
      const interrupted = this.db.all<{ execution_id: string }>(
        `SELECT execution_id FROM ac_executions WHERE claim_token IS NOT NULL AND lease_until_ms <= ?`,
        nowMs,
      );
      for (const row of interrupted) {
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
          `UPDATE ac_execution_steps SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' ELSE 'FAILED' END,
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
      return interrupted.length;
    });
  }

  claimDue(lane: OwnerWorkLane, nowMs: number, limit: number, leaseMs: number): readonly OwnerWorkClaim[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('ACTION_CLAIM_LIMIT_INVALID');
    return this.db.transaction(() => {
      const rows = this.db.all<{ execution_id: string; step_cursor: number; input_cut_digest: string }>(
        `SELECT execution_id, step_cursor, input_cut_digest FROM ac_executions
         WHERE state IN ('ACCEPTED', 'RUNNING') AND claim_token IS NULL AND due_at_ms <= ?
           AND (purpose = 'TASK' OR ? = 1)
           AND (${
             lane === 'MODEL'
               ? "(method_kind = 'BUILTIN_BASELINE' AND step_cursor IN (3, 5)) OR (method_kind = 'TEMPORARY' AND step_cursor = 0)"
               : "(method_kind IN ('LEARNED','TEMPORARY') AND step_cursor > 0) OR (method_kind = 'BUILTIN_BASELINE' AND step_cursor IN (1, 2, 4, 6))"
})
         ORDER BY due_at_ms, execution_id LIMIT ?`,
        nowMs,
        this.evaluationEnabled() ? 1 : 0,
        limit,
      );
      return rows.map((row) => {
        const token = randomUUID();
        const deadlineMs = nowMs + leaseMs;
        this.db.run(
          `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'RUNNING', claim_token = ?,
  lease_until_ms = ?,
          revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND claim_token IS NULL`,
          token,
          deadlineMs,
          nowMs,
          row.execution_id,
        );
        const attemptNo =
          (this.db.get<{ count: number }>(
            'SELECT MAX(attempt_no) AS count FROM ac_execution_steps WHERE execution_id = ? AND node_id = ?',
            row.execution_id,
            row.step_cursor,
          )?.count ?? 0) + 1;
        this.db.run(
          `INSERT INTO ac_execution_steps (execution_id, node_id, attempt_no, state, input_digest, claim_token, created_at_ms, updated_at_ms)
          VALUES (?, ?, ?, 'RESERVED', ?, ?, ?, ?)`,
          row.execution_id,
          row.step_cursor,
          attemptNo,
          row.input_cut_digest,
          token,
          nowMs,
          nowMs,
        );
        return {
          ownerId: lane === 'MODEL' ? 'action-model' : 'action-maintenance',
          workId: row.execution_id,
          claimToken: token,
          leaseUntilMs: deadlineMs,
          deadlineMs,
        };
      });
    });
  }

  renew(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE ac_executions SET lease_until_ms = ? WHERE execution_id = ? AND claim_token = ?
      AND state = 'RUNNING' AND lease_until_ms > ?`,
        leaseUntilMs,
        claim.workId,
        claim.claimToken,
        Date.now(),
      ).changes === 1
    );
  }

  owns(claim: OwnerWorkClaim): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ac_executions WHERE execution_id = ? AND claim_token = ?
      AND state = 'RUNNING' AND lease_until_ms > ?`,
        claim.workId,
        claim.claimToken,
        Date.now(),
      ) !== undefined
    );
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

  parkModel(claim: OwnerWorkClaim, reasonCode: string, nowMs: number): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    const day = this.db.get<{ budget_day: string | null }>(
      `SELECT programme.budget_day FROM ev_programme AS programme
      JOIN ev_evaluations AS evaluation ON evaluation.programme_id = programme.programme_id
      JOIN ev_capability_trial_results AS trial ON trial.evaluation_id = evaluation.evaluation_id WHERE trial.execution_id = ?`,
      claim.workId,
    )?.budget_day;
    const nextDue = reasonCode === 'WAIT_NEXT_DAY' && day != null ? Math.max(Date.parse(`${day}T00:00:00Z`) + 86400000, nowMs + 1) : nowMs + 60000;
    this.db.run(
      `UPDATE ac_execution_steps SET state = 'FAILED', claim_token = NULL, updated_at_ms = ?
      WHERE execution_id = ? AND claim_token = ? AND state = 'RESERVED' AND effect_ref IS NULL`,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), claim_token = NULL, lease_until_ms =
  NULL, due_at_ms = ?, failure_code = ?,
      revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND claim_token = ?`,
      nextDue,
      reasonCode,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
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
      permission_id, permission_generation, request_id, request_ref, source_refs_json, cut_digest, created_at_ms, native_request_json)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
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
      nodeId: 3 | 5;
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
    if (used >= 2 || reserved === undefined || reserved.attempt_no > 2) throw new Error('ACTION_MODEL_BUDGET_EXHAUSTED');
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

  waitForObservation(claim: OwnerWorkClaim, requestRef: string): void {
    this.advance(claim, 5, requestRef);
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
