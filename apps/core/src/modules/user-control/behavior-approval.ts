import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { AutonomyPolicy } from './autonomy-policy.js';

export interface AutonomyActivationAuthorization {
  readonly target?: 'TASK_CAPABILITY_V1' | 'LEARNING_METHOD_V1';
  readonly authorizationId: string;
  readonly candidateId: string;
  readonly evaluationId: string;
  readonly payloadDigest: string;
  readonly expectedAutonomyRevision: number;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly nowMs: number;
}

export interface BehaviorApprovalRecord {
  readonly approvalId: string;
  readonly commandId: string;
  readonly userId: string;
  readonly candidateId: string;
  readonly evaluationId: string;
  readonly payloadDigest: string;
  readonly expectedRevisionsJson: string;
  readonly previousRefJson: string;
  readonly approvedAtMs: number;
}

export interface BehaviorApprovalRepository {
  findByCommand(commandId: string): BehaviorApprovalRecord | null;
  insert(record: BehaviorApprovalRecord): void;
  authorizeManual(record: BehaviorApprovalRecord, authorizationId: string): void;
  authorizeAutonomy(record: AutonomyActivationAuthorization, envelopeDigest: string): void;
}

export class BehaviorApproval {
  constructor(
    private readonly repository: BehaviorApprovalRepository,
    private readonly autonomy: AutonomyPolicy,
  ) {}

  findByCommand(commandId: string): BehaviorApprovalRecord | null {
    return this.repository.findByCommand(commandId);
  }

  record(record: BehaviorApprovalRecord): void {
    this.repository.insert(record);
  }

  authorizeManual(record: BehaviorApprovalRecord, authorizationId: string): void {
    this.repository.authorizeManual(record, authorizationId);
  }
  authorizeAutonomy(record: AutonomyActivationAuthorization): void {
    const policy = this.autonomy.readEffective();
    if (
      policy.revision !== record.expectedAutonomyRevision ||
      !policy.canLearn ||
      !policy.envelope?.automaticActivation ||
      !policy.envelope.capabilityLearning ||
      !policy.envelope.useQualifiedCapabilities
    )
      throw new Error('AUTONOMY_ACTIVATION_SCOPE_CHANGED');
    this.repository.authorizeAutonomy(record, createHash('sha256').update(canonicalJsonScj1(policy.envelope)).digest('hex'));
  }
}
