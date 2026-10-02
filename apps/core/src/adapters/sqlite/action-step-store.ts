import type { FrozenActionExecution } from '../../modules/action/action-persistence-port.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { ProblemAnalysisResult } from '../../modules/action/problem-analysis-model.js';
import type { ActionMethodPort } from '../../modules/action/action-method-port.js';
import type { SqliteDatabase } from './database.js';

/** Intermediate pure results belong to Action steps; the final production body belongs to SE. */
export abstract class SqliteActionStepStore {
  abstract owns(claim: OwnerWorkClaim): boolean;
  abstract frozen(executionId: string): FrozenActionExecution | null;
  constructor(protected readonly db: SqliteDatabase) {}

  computationOutput(executionId: string, nodeId: number): string | null {
    return (
      this.db.get<{ result_json: string | null }>(
        `SELECT result_json FROM ac_execution_steps
      WHERE execution_id = ? AND node_id = ? AND state = 'RESULT_COMMITTED' ORDER BY attempt_no DESC LIMIT 1`,
        executionId,
        nodeId,
      )?.result_json ?? null
    );
  }

  computationElapsedMs(executionId: string): number {
    return this.db.get<{ elapsed: number }>(
      `SELECT COALESCE(SUM(COALESCE(compute_elapsed_ms,reserved_compute_ms,0)),0) AS elapsed
      FROM ac_execution_steps WHERE execution_id IN (
        SELECT execution_id FROM ev_training_permits WHERE learning_attempt_id = (SELECT learning_attempt_id FROM ev_training_permits WHERE execution_id = ?)
        UNION SELECT ?)`,
      executionId,
      executionId,
    )!.elapsed;
  }

  clearComputationOutputs(executionId: string): void {
    this.db.run('UPDATE ac_execution_steps SET result_json = NULL WHERE execution_id = ?', executionId);
  }

  recordComputation(input: Parameters<ActionMethodPort['record']>[0]): string {
    const output = input.result.status === 'COMPLETED' || input.result.status === 'INPUT_READY' ? input.result.outputJson : null;
    if (output !== null && Buffer.byteLength(output) > 1024 * 1024) throw new Error('ACTION_METHOD_OUTPUT_INVALID');
    const changed = this.db.run(
      `UPDATE ac_execution_steps SET result_json = ?, input_digest = ?, measurements_json = ?
      WHERE execution_id = ? AND node_id = ? AND attempt_no = ? AND claim_token = ? AND state = 'RESERVED'
        AND EXISTS (SELECT 1 FROM ac_executions AS execution WHERE execution.execution_id = ac_execution_steps.execution_id
          AND execution.purpose = 'TASK' AND execution.method_kind = 'LEARNED' AND execution.claim_token = ? AND execution.state = 'RUNNING')`,
      output,
      input.inputDigest,
      JSON.stringify(
        input.result.status === 'INPUT_READY' ? { elapsedMs: 0 } : { elapsedMs: input.result.elapsedMs, resources: input.result.resources ?? null },
      ),
      input.execution.executionId,
      input.nodeId,
      input.stepAttempt,
      input.execution.claimToken,
      input.execution.claimToken,
    ).changes;
    if (changed !== 1) throw new Error('ACTION_CLAIM_STALE');
    return `${input.execution.executionId}:${input.nodeId}:${input.stepAttempt}`;
  }

  reserveNestedStep(claim: OwnerWorkClaim, nodeId: number): number {
    if (!this.owns(claim) || !Number.isInteger(nodeId) || nodeId < 13 || nodeId > 156) throw new Error('ACTION_NESTED_STEP_INVALID');
    const ready = this.db.get<{ attempt_no: number }>(
      `SELECT attempt_no FROM ac_execution_steps WHERE execution_id = ? AND node_id = ? AND state = 'READY' AND effect_ref IS NULL
       AND reserved_compute_ms IS NULL ORDER BY attempt_no DESC LIMIT 1`,
      claim.workId,
      nodeId,
    );
    if (ready !== undefined) {
      this.db.run(
        `UPDATE ac_execution_steps SET state = 'RESERVED', claim_token = ?, updated_at_ms = ?
        WHERE execution_id = ? AND node_id = ? AND attempt_no = ? AND state = 'READY'`,
        claim.claimToken,
        Date.now(),
        claim.workId,
        nodeId,
        ready.attempt_no,
      );
      return ready.attempt_no;
    }
    const attemptNo = this.db.get<{ count: number }>(
      'SELECT COALESCE(MAX(attempt_no),0)+1 AS count FROM ac_execution_steps WHERE execution_id = ? AND node_id = ?',
      claim.workId,
      nodeId,
    )!.count;
    if (attemptNo > 2) throw new Error('ACTION_COMPUTATION_ATTEMPTS_EXHAUSTED');
    this.db.run(
      `INSERT INTO ac_execution_steps (execution_id,node_id,attempt_no,state,claim_token,created_at_ms,updated_at_ms)
      VALUES (?,?,?,'RESERVED',?,?,?)`,
      claim.workId,
      nodeId,
      attemptNo,
      claim.claimToken,
      Date.now(),
      Date.now(),
    );
    return attemptNo;
  }

  commitNestedStep(claim: OwnerWorkClaim, nodeId: number, attemptNo: number, resultRef: string, success: boolean): void {
    if (
      !this.owns(claim) ||
      this.db.run(
        `UPDATE ac_execution_steps SET state = ?,result_ref = ?,claim_token = NULL,updated_at_ms = ?
      WHERE execution_id = ? AND node_id = ? AND attempt_no = ? AND claim_token = ? AND state = 'RESERVED'`,
        success ? 'RESULT_COMMITTED' : 'FAILED',
        resultRef,
        Date.now(),
        claim.workId,
        nodeId,
        attemptNo,
        claim.claimToken,
      ).changes !== 1
    )
      throw new Error('ACTION_CLAIM_STALE');
  }

  reserveExperimentalEffect(claim: OwnerWorkClaim, attemptId: string, inputDigest: string): void {
    if (
      !this.owns(claim) ||
      !this.protectedModelExecution(claim.workId) ||
      this.db.get("SELECT 1 FROM ev_model_attempts WHERE attempt_id = ? AND action_execution_id = ? AND state = 'RESERVED'", attemptId, claim.workId) ===
        undefined
    )
      throw new Error('ACTION_EXPERIMENT_EFFECT_CONFLICT');
    this.db.run(
      'UPDATE ac_execution_steps SET effect_ref = ?, input_digest = ? WHERE execution_id = ? AND claim_token = ?',
      attemptId,
      inputDigest,
      claim.workId,
      claim.claimToken,
    );
  }

  sentExperimentalEffect(claim: OwnerWorkClaim, attemptId: string): void {
    if (
      !this.owns(claim) ||
      !this.protectedModelExecution(claim.workId) ||
      this.db.get("SELECT 1 FROM ev_model_attempts WHERE attempt_id = ? AND action_execution_id = ? AND state = 'SENT'", attemptId, claim.workId) === undefined
    )
      throw new Error('ACTION_EXPERIMENT_EFFECT_CONFLICT');
    if (
      this.db.run(
        `UPDATE ac_execution_steps SET state = 'SENT', updated_at_ms = ?
      WHERE execution_id = ? AND claim_token = ? AND state = 'RESERVED' AND effect_ref = ?`,
        Date.now(),
        claim.workId,
        claim.claimToken,
        attemptId,
      ).changes !== 1
    )
      throw new Error('ACTION_MODEL_SEND_CONFLICT');
  }

  private protectedModelExecution(executionId: string): boolean {
    const execution = this.frozen(executionId);
    return (
      execution?.purpose === 'EVALUATE' ||
      (execution?.purpose === 'TRAIN' &&
        this.db.get(
          `SELECT 1 FROM ev_training_permits AS permit
        JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
        JOIN ev_capability_bodies AS method ON method.revision_id = permit.capability_revision_id
        WHERE permit.permit_id = ? AND permit.execution_id = ? AND permit.permit_kind = 'LEARNER'
          AND learning.execution_id = permit.execution_id AND learning.state = 'TRAINING'
          AND method.role = 'LEARNING_METHOD' AND method.manifest_digest = ?`,
          execution.trainingPermitId,
          executionId,
          execution.methodDigest,
        ) !== undefined)
    );
  }

  presentation(executionId: string) {
    const output = (nodeId: number) => {
      const row = this.db.get<{ source_id: string; source_revision_id: string; evidence_span_id: string }>(
        'SELECT source_id, source_revision_id, evidence_span_id FROM se_capability_output_receipts WHERE execution_id = ? AND node_id = ?',
        executionId,
        nodeId,
      );
      return row === undefined ? null : { sourceId: row.source_id, sourceRevisionId: row.source_revision_id, evidenceSpanId: row.evidence_span_id };
    };
    const steps = this.db
      .all<{ node_id: number; attempt_no: number; state: 'READY' | 'RESERVED' | 'SENT' | 'RESULT_COMMITTED' | 'FAILED' | 'SENT_RESULT_UNKNOWN' | 'SKIPPED' }>(
        `SELECT node_id, attempt_no, state FROM ac_execution_steps WHERE execution_id = ?
        ORDER BY CASE WHEN node_id <= 12 THEN node_id*13 ELSE (1+(node_id-13)/12)*13+(node_id-13)%12+1 END DESC,
          attempt_no DESC LIMIT 312`,
        executionId,
      )
      .reverse()
      .map((row) => ({ nodeId: row.node_id, attemptNo: row.attempt_no, state: row.state }));
    return { output: output(6), observation: output(4), steps };
  }

  stepAttempt(claim: OwnerWorkClaim): number {
    return (
      this.db.get<{ attempt_no: number }>(
        `SELECT step.attempt_no FROM ac_execution_steps AS step JOIN ac_executions AS execution ON execution.execution_id = step.execution_id
        WHERE step.execution_id = ? AND step.claim_token = ? AND step.node_id = execution.step_cursor`,
        claim.workId,
        claim.claimToken,
      )?.attempt_no ?? 0
    );
  }

  sentForClaim(claim: OwnerWorkClaim): boolean {
    return (
      this.db.get('SELECT 1 FROM ac_execution_steps WHERE execution_id = ? AND claim_token = ? AND state = ?', claim.workId, claim.claimToken, 'SENT') !==
      undefined
    );
  }

  modelResult(executionId: string, nodeId: 3 | 5): ProblemAnalysisResult | null {
    const row = this.db.get<{ result_json: string }>(
      `SELECT result_json FROM ac_model_attempts
      WHERE execution_id = ? AND node_id = ? AND state = 'RESULT_COMMITTED' AND result_json IS NOT NULL
      ORDER BY attempt_no DESC LIMIT 1`,
      executionId,
      nodeId,
    );
    return row === undefined ? null : (JSON.parse(row.result_json) as ProblemAnalysisResult);
  }

  stepRef(executionId: string, nodeId: number): string | null {
    return (
      this.db.get<{ result_ref: string | null }>(
        `SELECT result_ref FROM ac_execution_steps WHERE execution_id = ? AND node_id = ?
      AND state = 'RESULT_COMMITTED' ORDER BY attempt_no DESC LIMIT 1`,
        executionId,
        nodeId,
      )?.result_ref ?? null
    );
  }
}
