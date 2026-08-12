import type {
  CognitionOperationState,
  ExplicitCommandResult,
} from '../../modules/cognition/cognition-contract.js';
import type {
  CognitionRelationType,
  CognitionType,
} from '../../modules/cognition/cognition-domain-contract.js';
import type {
  CognitionWorkshopOperationReasonCode,
} from '../../modules/cognition/cognition-workshop-contract.js';

/** Support-owned contracts for the rebuildable global reading surfaces. */

export const READ_MODEL_SCHEMA_VERSION = 1;
export const READ_MODEL_SPACES = ['sources', 'workshop', 'hive', 'garden'] as const;
export type ReadModelSpace = (typeof READ_MODEL_SPACES)[number];
export type ReadModelReadiness = 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED';

export interface ReadModelClaimedReceipt {
  readonly receiptId: string;
  readonly space: ReadModelSpace;
  readonly ownerKind: string;
  readonly ownerObjectId: string;
  readonly ownerWatermark: number;
  readonly attemptCount: number;
  readonly summaryDelta: number;
}

export interface ReadModelBatchClaim {
  readonly claimToken: string;
  readonly receipts: readonly ReadModelClaimedReceipt[];
}

export interface ReadModelProjectionStatus {
  readonly schemaVersion: typeof READ_MODEL_SCHEMA_VERSION;
  readonly ownerWatermark: number;
  readonly latestWrittenOwnerWatermark: number;
  readonly displayCacheGeneration: number;
  readonly readiness: ReadModelReadiness;
  readonly backlogCount: number;
  readonly lastErrorCode: string | null;
}

export interface ReadModelStatus extends ReadModelProjectionStatus {
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
}

export interface SourceLibraryRow {
  readonly sourceId: string;
  readonly sourceKind: 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND';
  readonly originAgentId: string | null;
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
  readonly cognitionType: CognitionType;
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
  readonly relation: CognitionRelationType;
  readonly axialQ: number;
  readonly axialR: number;
  readonly relatedAxialQ: number;
  readonly relatedAxialR: number;
  readonly path?: readonly { readonly axialQ: number; readonly axialR: number }[];
}

export const HIVE_EDGE_OMISSION_REASONS = [
  'EDGE_LIMIT',
  'HIGH_FANOUT_SUMMARY',
  'EXTERNAL_ENDPOINT_BUDGET',
  'PATH_POINT_BUDGET',
  'RESPONSE_BYTE_BUDGET',
] as const;
export type HiveEdgeOmissionReason = (typeof HIVE_EDGE_OMISSION_REASONS)[number];

export interface HiveEdgeWindow {
  readonly requestedLimit: number;
  readonly returnedCount: number;
  readonly hasMore: boolean;
  readonly pathsOmitted: boolean;
  readonly omissionReasons: readonly HiveEdgeOmissionReason[];
}

export interface HiveTile {
  readonly layoutVersion: number;
  readonly cells: readonly HiveCell[];
  readonly edges: readonly HiveEdge[];
  readonly edgeWindow: HiveEdgeWindow;
}
