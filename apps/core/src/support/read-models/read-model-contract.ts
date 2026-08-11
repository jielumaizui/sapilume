import type {
  CognitionOperationState,
  ExplicitCommandResult,
} from '../../modules/cognition/cognition-contract.js';
import type {
  CognitionWorkshopOperationReasonCode,
} from '../../modules/cognition/cognition-workshop-contract.js';

/** Support-owned contracts for the three rebuildable global reading surfaces. */

export const READ_MODEL_SCHEMA_VERSION = 1;
export const READ_MODEL_SPACES = ['sources', 'workshop', 'hive'] as const;
export type ReadModelSpace = (typeof READ_MODEL_SPACES)[number];
export type ReadModelReadiness = 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED';

export interface ReadModelReceiptClaim {
  readonly receiptId: string;
  readonly space: ReadModelSpace;
  readonly ownerKind: string;
  readonly ownerObjectId: string;
  readonly ownerWatermark: number;
  readonly claimToken: string;
  readonly attemptCount: number;
}

export interface ReadModelStatus {
  readonly schemaVersion: number;
  readonly ownerWatermark: number;
  readonly readiness: ReadModelReadiness;
  readonly backlogCount: number;
  readonly lastErrorCode: string | null;
}

export interface SourceLibraryRow {
  readonly sourceId: string;
  readonly sourceKind: 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND';
  readonly latestRevisionId: string;
  readonly latestRevisionSeq: number;
  readonly latestRevisionKind: string;
  readonly displayName: string | null;
  readonly folderId: string | null;
  readonly folderPath: string | null;
  readonly organizationRevision: number;
  readonly receivedAtMs: number;
  readonly sourceGeneration: number;
  readonly lifecycleState: 'ACTIVE' | 'DELETE_PENDING' | 'CONTENT_REMOVED';
  readonly evidenceSpanCount: number;
  readonly referencedOperationCount: number;
  readonly coverageState: 'WAITING' | 'PROCESSED' | 'FAILED';
}

export interface WorkshopRow {
  readonly operationId: string;
  readonly state: CognitionOperationState;
  readonly finalResult: ExplicitCommandResult | null;
  readonly detailCode: CognitionWorkshopOperationReasonCode | null;
  readonly resultRevisionId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface HiveCell {
  readonly cognitionId: string;
  readonly cognitiveRevisionId: string;
  readonly title: string;
  readonly cognitionType: string;
  readonly axialQ: number;
  readonly axialR: number;
  readonly tileQ: number;
  readonly tileR: number;
  readonly layoutVersion: number;
}

export interface HiveEdge {
  readonly relationId: string;
  readonly cognitionId: string;
  readonly relatedCognitionId: string;
  readonly relation: string;
  readonly relatedAxialQ?: number;
  readonly relatedAxialR?: number;
  readonly path?: readonly { readonly axialQ: number; readonly axialR: number }[];
}

export interface HiveChange {
  readonly kind: 'upsert' | 'delete';
  readonly cognitionId: string;
  readonly cell: HiveCell | null;
}

export interface HiveTile {
  readonly layoutVersion: number;
  readonly cells: readonly HiveCell[];
  readonly edges: readonly HiveEdge[];
}
