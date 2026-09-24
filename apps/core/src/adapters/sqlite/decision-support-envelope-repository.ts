import type { DecisionSupportAutomationEnvelope } from '../../modules/user-control/decision-support-envelope-contract.js';
import type { SqliteDatabase } from './database.js';

export class SqliteDecisionSupportEnvelopeRepository {
  constructor(private readonly db: SqliteDatabase) {}

  current(userId: string): DecisionSupportAutomationEnvelope | null {
    const row = this.db.get<{
      envelope_id: string;
      user_id: string;
      generation: number;
      max_cadence: DecisionSupportAutomationEnvelope['maxCadence'];
      max_expression_depth: DecisionSupportAutomationEnvelope['maxExpressionDepth'];
      allow_auto_activation: number;
      intervention_budget_revision: 1;
      approved_payload_digest: string;
      approval_evidence_span_id: string;
      approval_command_id: string;
      approved_at_ms: number;
      revoked_at_ms: number | null;
    }>('SELECT * FROM uc_decision_support_envelopes WHERE user_id = ? ORDER BY generation DESC LIMIT 1', userId);
    return row === undefined
      ? null
      : {
          envelopeId: row.envelope_id,
          userId: row.user_id,
          generation: row.generation,
          maxCadence: row.max_cadence,
          maxExpressionDepth: row.max_expression_depth,
          allowAutoActivationWithinEnvelope: row.allow_auto_activation === 1,
          interventionBudgetRevisionRef: row.intervention_budget_revision,
          approvedPayloadDigest: row.approved_payload_digest,
          explicitUserApprovalEvidenceRef: row.approval_evidence_span_id,
          approvalCommandId: row.approval_command_id,
          approvedAtMs: row.approved_at_ms,
          revokedAtMs: row.revoked_at_ms,
        };
  }

  insert(envelope: DecisionSupportAutomationEnvelope): void {
    this.db.run(
      `INSERT INTO uc_decision_support_envelopes (
         envelope_id, user_id, generation, max_cadence, max_expression_depth, allow_auto_activation,
         intervention_budget_revision, approved_payload_digest, approval_evidence_span_id,
         approval_command_id, approved_at_ms, revoked_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      envelope.envelopeId,
      envelope.userId,
      envelope.generation,
      envelope.maxCadence,
      envelope.maxExpressionDepth,
      envelope.allowAutoActivationWithinEnvelope ? 1 : 0,
      envelope.interventionBudgetRevisionRef,
      envelope.approvedPayloadDigest,
      envelope.explicitUserApprovalEvidenceRef,
      envelope.approvalCommandId,
      envelope.approvedAtMs,
    );
  }

  revoke(envelopeId: string, nowMs: number): boolean {
    return (
      this.db.run('UPDATE uc_decision_support_envelopes SET revoked_at_ms = ? WHERE envelope_id = ? AND revoked_at_ms IS NULL', nowMs, envelopeId).changes === 1
    );
  }
}
