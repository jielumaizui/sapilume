import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';

export const COGNITION_QUALITY_FINDING_KINDS = [
  'COVERAGE_GAP',
  'STALE_OPEN_TAIL',
  'UNRESOLVED_CONFLICT',
  'SOURCE_REVISION_DRIFT',
  'EVIDENCE_DEGRADATION',
  'TEMPORAL_REVIEW',
  'CONSOLIDATION_FAILURE',
] as const;
export type CognitionQualityFindingKind = (typeof COGNITION_QUALITY_FINDING_KINDS)[number];
export const COGNITION_QUALITY_OBJECT_KINDS = [
  'COVERAGE_SEGMENT',
  'RELATION',
  'COGNITION_REVISION',
  'COGNITION_OPERATION',
] as const;
export type CognitionQualityObjectKind = (typeof COGNITION_QUALITY_OBJECT_KINDS)[number];
export type CognitionFreshnessStatus =
  | 'FRESH'
  | 'REVIEW_SCHEDULED'
  | 'NEEDS_ATTENTION'
  | 'EXPIRED';

export interface CognitionQualityFinding {
  readonly findingKey: string;
  readonly version: number;
  readonly kind: CognitionQualityFindingKind;
  readonly objectKind: CognitionQualityObjectKind;
  readonly objectId: string;
  readonly cognitionIds: readonly string[];
  readonly status: 'OPEN' | 'RESOLVED';
  readonly activeFromMs: number;
  readonly conditionDigest: string;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
  readonly evaluatedAtMs: number;
}

const QUALITY_FINDING_OWNER_OBJECT_ID = /^([0-9a-f]{64}):(0|[1-9][0-9]*)$/u;

export function qualityFindingOwnerObjectId(
  finding: Pick<CognitionQualityFinding, 'findingKey' | 'version'>,
): string {
  return `${finding.findingKey}:${finding.version}`;
}

export function parseQualityFindingOwnerObjectId(value: string): {
  readonly findingKey: string;
  readonly findingVersion: number;
} | null {
  const match = QUALITY_FINDING_OWNER_OBJECT_ID.exec(value);
  if (match === null) return null;
  const findingVersion = Number(match[2]);
  return Number.isSafeInteger(findingVersion) && findingVersion >= 1
    ? { findingKey: match[1]!, findingVersion }
    : null;
}

export interface CognitionQualityView {
  readonly freshness: CognitionFreshnessStatus;
  readonly findings: readonly CognitionQualityFinding[];
  readonly findingCount: number;
  readonly findingsTruncated: boolean;
  readonly evaluatedAtMs: number;
}

export interface CognitionQualitySummary {
  readonly findings: readonly CognitionQualityFinding[];
  readonly openFindingCount: number;
  readonly firstActiveFromMs: number | null;
  readonly firstTemporalReviewAtMs: number | null;
}

export function cognitionFreshness(
  summary: Pick<
    CognitionQualitySummary,
    'openFindingCount' | 'firstActiveFromMs' | 'firstTemporalReviewAtMs'
  >,
  evaluatedAtMs: number,
): CognitionFreshnessStatus {
  if (summary.firstTemporalReviewAtMs !== null && summary.firstTemporalReviewAtMs <= evaluatedAtMs) {
    return 'EXPIRED';
  }
  if (summary.firstActiveFromMs !== null && summary.firstActiveFromMs <= evaluatedAtMs) {
    return 'NEEDS_ATTENTION';
  }
  return summary.openFindingCount > 0 ? 'REVIEW_SCHEDULED' : 'FRESH';
}

export interface CognitionQualityClaim extends OwnerWorkClaim {
  readonly workId: 'cognition-quality-evaluation';
}

export interface CognitionQualityRepository {
  recoverExpired(nowMs: number): number;
  claimDue(nowMs: number, leaseMs: number): CognitionQualityClaim | null;
  renew(claimToken: string, leaseUntilMs: number): boolean;
  /** Reconciles owner truth and returns only newly versioned OPEN/RESOLVED facts. */
  reconcile(claimToken: string, nowMs: number): readonly CognitionQualityFinding[];
  fail(claimToken: string, failedAtMs: number, errorCode: string): boolean;
  inspectCognition(cognitionId: string, findingLimit: number): CognitionQualitySummary;
}
