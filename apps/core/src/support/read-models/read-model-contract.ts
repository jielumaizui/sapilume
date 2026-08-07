/** Support-owned contracts for the three rebuildable Control Center projections. */

// v2 adds authoritative display-cache eligibility and a visible-Project Hive
// identity. A schema bump makes every v1 IndexedDB record fail closed.
export const READ_MODEL_SCHEMA_VERSION = 2;
export const READ_MODEL_SPACES = ['sources', 'workshop', 'hive'] as const;
export type ReadModelSpace = (typeof READ_MODEL_SPACES)[number];

export type ReadModelEntityKind = 'SOURCE' | 'OPERATION' | 'COGNITION' | 'RELATION';

export interface ReadModelReceiptClaim {
  readonly receiptSeq: number;
  readonly space: ReadModelSpace;
  readonly entityKind: ReadModelEntityKind;
  readonly entityId: string;
  readonly claimToken: string;
  readonly attemptCount: number;
}

export interface ReadModelStatus {
  readonly schemaVersion: number;
  readonly watermark: number;
  readonly pendingReceipts: number;
  readonly failedReceipts: number;
}

export interface SourceLibraryRow {
  readonly sourceId: string;
  readonly projectId: string;
  readonly sourceKind: 'AGENT_CONVERSATION' | 'MANUAL_FILE';
  readonly latestRevisionId: string;
  readonly latestRevisionSeq: number;
  readonly latestRevisionKind: string;
  readonly receivedAtMs: number;
  readonly evidenceSpanCount: number;
  readonly referencedOperationCount: number;
  readonly coverageState: 'WAITING' | 'PROCESSED' | 'FAILED';
}

export interface WorkshopRow {
  readonly operationId: string;
  readonly projectId: string;
  readonly state: string;
  readonly finalResult: string | null;
  readonly detailCode: string | null;
  readonly resultRevisionId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface HiveCell {
  readonly cognitionId: string;
  readonly cognitiveRevisionId: string;
  readonly projectId: string;
  readonly title: string;
  readonly cognitionType: string;
  readonly effectiveScope: string;
  readonly axialQ: number;
  readonly axialR: number;
  readonly tileQ: number;
  readonly tileR: number;
  readonly layoutVersion: number;
}

export interface HiveEdge {
  readonly cognitionId: string;
  readonly relatedCognitionId: string;
  readonly relation: 'NARROWS' | 'CONTRADICTS';
  /** Present on tile reads so Canvas can draw an existing remote relation to its boundary. */
  readonly relatedAxialQ?: number;
  readonly relatedAxialR?: number;
  /** Stable shortest path through the axial honeycomb, including both ends. */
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
