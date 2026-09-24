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
}

export class BehaviorApproval {
  constructor(private readonly repository: BehaviorApprovalRepository) {}

  findByCommand(commandId: string): BehaviorApprovalRecord | null {
    return this.repository.findByCommand(commandId);
  }

  record(record: BehaviorApprovalRecord): void {
    this.repository.insert(record);
  }

  authorizeManual(record: BehaviorApprovalRecord, authorizationId: string): void {
    this.repository.authorizeManual(record, authorizationId);
  }
}
