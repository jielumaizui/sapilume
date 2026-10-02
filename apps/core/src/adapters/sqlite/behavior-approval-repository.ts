import type { BehaviorApprovalRecord, BehaviorApprovalRepository, AutonomyActivationAuthorization } from '../../modules/user-control/behavior-approval.js';
import type { SqliteDatabase } from './database.js';

export class SqliteBehaviorApprovalRepository implements BehaviorApprovalRepository {
  constructor(private readonly db: SqliteDatabase) {}

  findByCommand(commandId: string): BehaviorApprovalRecord | null {
    const row = this.db.get<{
      approval_id: string;
      command_id: string;
      user_id: string;
      candidate_id: string;
      evaluation_id: string;
      payload_digest: string;
      expected_revisions_json: string;
      previous_ref_json: string;
      approved_at_ms: number;
    }>('SELECT * FROM uc_behavior_approvals WHERE command_id = ?', commandId);
    return row === undefined
      ? null
      : {
          approvalId: row.approval_id,
          commandId: row.command_id,
          userId: row.user_id,
          candidateId: row.candidate_id,
          evaluationId: row.evaluation_id,
          payloadDigest: row.payload_digest,
          expectedRevisionsJson: row.expected_revisions_json,
          previousRefJson: row.previous_ref_json,
          approvedAtMs: row.approved_at_ms,
        };
  }

  insert(record: BehaviorApprovalRecord): void {
    if ((this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM uc_behavior_approvals')?.count ?? 0) >= 1_000)
      throw new Error('BEHAVIOR_APPROVAL_CAPACITY');
    this.db.run(
      `INSERT INTO uc_behavior_approvals (
         approval_id, command_id, user_id, candidate_id, evaluation_id, payload_digest,
         expected_revisions_json, previous_ref_json, approved_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.approvalId,
      record.commandId,
      record.userId,
      record.candidateId,
      record.evaluationId,
      record.payloadDigest,
      record.expectedRevisionsJson,
      record.previousRefJson,
      record.approvedAtMs,
    );
  }

  authorizeManual(record: BehaviorApprovalRecord, authorizationId: string): void {
    this.db.run(
      `INSERT INTO uc_behavior_activation_authorizations (
         authorization_id, kind, approval_id, envelope_id, envelope_generation, target,
         candidate_id, evaluation_id, payload_digest, old_bundle_digest,
         one_field_delta_digest, owner_watermarks_json, created_at_ms
       ) VALUES (?, 'USER_APPROVAL', ?, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, '{}', ?)`,
      authorizationId,
      record.approvalId,
      record.candidateId,
      record.evaluationId,
      record.payloadDigest,
      record.approvedAtMs,
    );
  }
  authorizeAutonomy(record: AutonomyActivationAuthorization, envelopeDigest: string): void {
    this.db.run(
      `INSERT INTO uc_behavior_activation_authorizations (
      authorization_id,kind,approval_id,envelope_id,envelope_generation,target,candidate_id,evaluation_id,payload_digest,
      old_bundle_digest,one_field_delta_digest,owner_watermarks_json,created_at_ms,autonomy_revision,autonomy_envelope_digest
    ) VALUES (?,'AUTONOMY_ENVELOPE_DERIVATION',NULL,NULL,NULL,?,?,?,?,NULL,NULL,?,?,?,?)`,
      record.authorizationId,
      record.target ?? 'TASK_CAPABILITY_V1',
      record.candidateId,
      record.evaluationId,
      record.payloadDigest,
      JSON.stringify({ permissionId: record.permissionId, permissionGeneration: record.permissionGeneration }),
      record.nowMs,
      record.expectedAutonomyRevision,
      envelopeDigest,
    );
  }
}
