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
}

export class BehaviorApproval {
  constructor(private readonly repository: BehaviorApprovalRepository) {}

  findByCommand(commandId: string): BehaviorApprovalRecord | null {
    return this.repository.findByCommand(commandId);
  }

  record(record: BehaviorApprovalRecord): void {
    this.repository.insert(record);
  }
}
