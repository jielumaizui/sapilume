import { createHash, randomUUID } from 'node:crypto';
import type { ActionMethodPort } from '../../modules/action/action-method-port.js';
import { ProblemSourceRefSchema } from '../../modules/cognition/problem-thread.js';
import { capabilityCaseSourceIds, readCapabilityCaseInput, readCapabilityCaseLabel } from '../../modules/evolution/capability-case-evidence.js';
import { scoreChangeAnalysisReport } from '../../modules/evolution/change-analysis-cases.js';
import { canonicalJson } from '../../support/canonical-json.js';
import { actionStepComputeChargeSql } from './action-computation-sql.js';
import { SqliteEvolutionRepositoryDecisionSupport } from './evolution-repository-decision-support.js';

/** EV owns protected trial outputs, their independent scores and training-only feedback. */
export class SqliteEvolutionRepositoryCapabilityResults extends SqliteEvolutionRepositoryDecisionSupport {
  capabilityTrialOutput(executionId: string, nodeId: number): string | null {
    return (
      this.db.get<{ output_json: string }>(
        `SELECT output_json FROM ev_capability_trial_artifacts
      WHERE execution_id = ? AND node_id = ? AND failure_code IS NULL ORDER BY step_attempt DESC LIMIT 1`,
        executionId,
        nodeId,
      )?.output_json ?? null
    );
  }

  private capabilityTrialElapsedMs(executionId: string): number {
    return this.db.get<{ total: number }>(
      `SELECT COALESCE(SUM(${actionStepComputeChargeSql()}),0) AS total
      FROM ac_execution_steps WHERE execution_id = ?`,
      executionId,
    )!.total;
  }

  recordCapabilityTrialArtifact(trialId: string, input: Parameters<ActionMethodPort['record']>[0]): string {
    const artifactId = randomUUID();
    const result = input.result;
    this.db.run(
      `INSERT INTO ev_capability_trial_artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      artifactId,
      trialId,
      input.execution.executionId,
      input.nodeId,
      input.stepAttempt,
      input.inputDigest,
      result.status === 'FAILED' ? null : result.outputJson,
      result.status === 'FAILED' ? result.code : null,
      canonicalJson(result.status === 'INPUT_READY' ? { elapsedMs: 0 } : { elapsedMs: result.elapsedMs, resources: result.resources ?? null }),
      Date.now(),
    );
    return artifactId;
  }

  finishCapabilityTrial(executionId: string, artifactRef: string): void {
    const row = this.db.get<{
      trial_id: string;
      oracle_json: string | null;
      oracle_digest: string | null;
      output_json: string;
      input_kind: string;
      label_ref_json: string | null;
      user_id: string;
      created_at_ms: number;
    }>(
      `SELECT trial.trial_id, cases.oracle_json, cases.oracle_digest, artifact.output_json, cases.input_kind, cases.label_ref_json,
          programme.user_id, evaluation.created_at_ms
       FROM ev_capability_trial_results AS trial JOIN ev_capability_cases AS cases ON cases.case_id = trial.case_id
       JOIN ev_capability_trial_artifacts AS artifact ON artifact.trial_id = trial.trial_id
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE trial.execution_id = ? AND artifact.artifact_id = ? AND artifact.execution_id = trial.execution_id
         AND artifact.failure_code IS NULL AND trial.score_json IS NULL`,
      executionId,
      artifactRef,
    );
    if (row === undefined) throw new Error('CAPABILITY_TRIAL_RESULT_CONFLICT');
    const oracle =
      row.input_kind === 'SOURCE_EVIDENCE_REF' && row.label_ref_json !== null && this.capabilityEvidence !== null
        ? readCapabilityCaseLabel(this.capabilityEvidence, row.user_id, row.label_ref_json, row.created_at_ms)
        : row.oracle_json !== null && createHash('sha256').update(row.oracle_json).digest('hex') === row.oracle_digest
          ? row.oracle_json
          : null;
    const score = oracle === null ? { score: null, criticalFailure: false } : scoreChangeAnalysisReport(JSON.parse(row.output_json) as unknown, oracle);
    this.db.run(
      'UPDATE ev_capability_trial_results SET result_json = ?, score_json = ? WHERE trial_id = ? AND score_json IS NULL',
      row.output_json,
      canonicalJson({
        ...score,
        tokens: this.capabilityTrialTokens(executionId),
        elapsedMs: this.capabilityTrialElapsedMs(executionId) + this.capabilityTrialModelElapsedMs(executionId),
      }),
      row.trial_id,
    );
  }

  nextCapabilityModelOrdinal(executionId: string): number {
    return this.db.get<{ ordinal: number }>('SELECT COALESCE(MAX(ordinal),0)+1 AS ordinal FROM ev_model_attempts WHERE action_execution_id = ?', executionId)!
      .ordinal;
  }

  private capabilityTrialModelElapsedMs(executionId: string): number {
    return this.db.get<{ total: number }>('SELECT COALESCE(SUM(latency_ms),0) AS total FROM ev_model_attempts WHERE action_execution_id = ?', executionId)!
      .total;
  }

  private capabilityTrialTokens(executionId: string): number | null {
    const attempts = this.db.all<{ state: string; input_tokens: number | null; output_tokens: number | null }>(
      'SELECT state, input_tokens, output_tokens FROM ev_model_attempts WHERE action_execution_id = ?',
      executionId,
    );
    if (attempts.some((item) => item.state !== 'COMPLETED' || item.input_tokens === null || item.output_tokens === null)) return null;
    return attempts.reduce((total, item) => total + item.input_tokens! + item.output_tokens!, 0);
  }

  failCapabilityTrial(executionId: string, code: string): void {
    this.db.run(
      `UPDATE ev_capability_trial_results SET score_json = ? WHERE execution_id = ? AND score_json IS NULL`,
      canonicalJson({
        score: [
          'SENT_RESULT_UNKNOWN',
          'CAPABILITY_PROTOCOL_BUDGET_EXHAUSTED',
          'CAPABILITY_TRIAL_BINDING_INVALID',
          'SOURCE_DELETED',
          'USER_CANCELLED',
          'CANCELLED',
          'INVALIDATED',
          'RESTORED_EPOCH_CHANGED',
        ].includes(code)
          ? null
          : 0,
        criticalFailure: false,
        tokens: this.capabilityTrialTokens(executionId),
        elapsedMs: this.capabilityTrialElapsedMs(executionId) + this.capabilityTrialModelElapsedMs(executionId),
        reasonCode: code,
      }),
      executionId,
    );
  }

  capabilityTrainingMaterials(evaluationId: string) {
    return this.trainingMaterials(evaluationId, false);
  }
  capabilityTrainingSourceIds(evaluationId: string): readonly string[] {
    return [...new Set(this.trainingMaterials(evaluationId, true).flatMap((item) => item.sourceIds))];
  }

  capabilityTrainingFeedback(evaluationId: string) {
    const results = this.db.all<{ case_id: string; result_json: string | null; score_json: string | null }>(
      `SELECT trial.case_id, trial.result_json, trial.score_json FROM ev_capability_trial_results AS trial
       JOIN ev_capability_cases AS cases ON cases.case_id = trial.case_id
       WHERE trial.evaluation_id = ? AND cases.split = 'TRAINING' AND trial.arm = 'C'
       ORDER BY trial.case_id, trial.repeat_index`,
      evaluationId,
    );
    if (results.length === 0) return [];
    const materials = new Map(this.trainingMaterials(evaluationId, true).map((item) => [item.caseId, item]));
    return results.flatMap((result) => {
      const item = materials.get(result.case_id);
      if (item === undefined || item.inputJson === null || item.oracleJson === null) return [];
      const score = result.score_json === null ? null : (JSON.parse(result.score_json) as { score: number | null; reasonCode?: string });
      return [
        {
          inputJson: item.inputJson,
          expectedJson: item.oracleJson,
          actualJson: result.result_json,
          failureCode: score?.reasonCode ?? (score?.score === 1 ? null : 'TRAINING_RESULT_MISMATCH'),
        },
      ];
    });
  }

  private trainingMaterials(evaluationId: string, completed: boolean) {
    const rows = this.db.all<{
      caseId: string;
      inputKind: string;
      inputJson: string | null;
      inputRefsJson: string | null;
      lineageRefsJson: string | null;
      cutAtMs: number | null;
      oracleJson: string | null;
      labelRefJson: string | null;
      userId: string;
      createdAtMs: number;
    }>(
      `SELECT cases.case_id AS caseId, cases.input_kind AS inputKind, cases.input_json AS inputJson,
         cases.input_refs_json AS inputRefsJson, cases.lineage_refs_json AS lineageRefsJson, cases.cut_at_ms AS cutAtMs,
         cases.oracle_json AS oracleJson, cases.label_ref_json AS labelRefJson, programme.user_id AS userId, evaluation.created_at_ms AS createdAtMs
       FROM ev_capability_cases AS cases JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = cases.evaluation_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE cases.evaluation_id = ? AND cases.split = 'TRAINING' AND cases.content_state = 'AVAILABLE'
         AND evaluation.retention_class = 'MATERIALIZED' AND (evaluation.state IN ('PROPOSING','QUEUED','RUNNING')
           OR (? = 1 AND evaluation.state IN ('FAIL','INSUFFICIENT')))
       ORDER BY cases.case_id LIMIT 8`,
      evaluationId,
      completed ? 1 : 0,
    );
    return rows.map((row) => {
      if (row.inputKind === 'SYNTHETIC_PAYLOAD') return { caseId: row.caseId, inputJson: row.inputJson, oracleJson: row.oracleJson, sourceIds: [] };
      if (this.capabilityEvidence === null || row.inputRefsJson === null || row.lineageRefsJson === null || row.cutAtMs === null || row.labelRefJson === null)
        throw new Error('CAPABILITY_TRAINING_MATERIAL_UNAVAILABLE');
      return {
        caseId: row.caseId,
        inputJson: readCapabilityCaseInput(this.capabilityEvidence, row.userId, row.inputRefsJson, row.lineageRefsJson, row.cutAtMs),
        oracleJson: readCapabilityCaseLabel(this.capabilityEvidence, row.userId, row.labelRefJson, row.createdAtMs),
        sourceIds: [...capabilityCaseSourceIds(row.inputRefsJson, row.lineageRefsJson), ProblemSourceRefSchema.parse(JSON.parse(row.labelRefJson)).sourceId],
      };
    });
  }
}
