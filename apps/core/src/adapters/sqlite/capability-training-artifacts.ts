import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import type { ActionMethodPort } from '../../modules/action/action-method-port.js';

/** Training intermediates stay private in the original EV artifact table. */
export class SqliteCapabilityTrainingArtifacts {
  constructor(protected readonly db: SqliteDatabase) {}
  artifactOutput(executionId: string, nodeId: number): string | null {
    return (
      this.db.get<{ output_json: string }>(
        `SELECT artifact.output_json FROM ev_training_artifacts AS artifact JOIN ac_execution_steps AS step ON step.result_ref = artifact.artifact_id
      WHERE artifact.execution_id = ? AND artifact.node_id = ? AND step.execution_id = artifact.execution_id AND step.state = 'RESULT_COMMITTED'
      AND artifact.failure_code IS NULL ORDER BY artifact.step_attempt DESC LIMIT 1`,
        executionId,
        nodeId,
      )?.output_json ?? null
    );
  }
  computationElapsedMs(executionId: string): number {
    return (
      this.db.get<{ elapsed: number }>(
        `SELECT COALESCE(SUM(json_extract(measurements_json, '$.elapsedMs')),0) AS elapsed FROM ev_training_artifacts WHERE execution_id = ?`,
        executionId,
      )?.elapsed ?? 0
    );
  }
  recordArtifact(input: Parameters<ActionMethodPort['record']>[0]): string {
    const attempt = this.db.get<{ learning_attempt_id: string }>(
      'SELECT learning_attempt_id FROM ev_training_permits WHERE permit_id = ? AND execution_id = ?',
      input.execution.trainingPermitId,
      input.execution.executionId,
    );
    if (attempt === undefined) throw new Error('ACTION_TRAINING_PERMIT_INVALID');
    const artifactId = randomUUID();
    const result = input.result;
    const measurements =
      result.status === 'INPUT_READY'
        ? { kind: 'INPUT', elapsedMs: 0 }
        : { kind: 'COMPUTE', elapsedMs: result.elapsedMs, ...(result.resources === undefined ? {} : { resources: result.resources }) };
    this.db.run(
      'INSERT INTO ev_training_artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      artifactId,
      attempt.learning_attempt_id,
      input.execution.executionId,
      input.nodeId,
      input.stepAttempt,
      input.inputDigest,
      result.status === 'FAILED' ? null : result.outputJson,
      result.status === 'FAILED' ? result.code : null,
      JSON.stringify(measurements),
      Date.now(),
    );
    return artifactId;
  }
}
