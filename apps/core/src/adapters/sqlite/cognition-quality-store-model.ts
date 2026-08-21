import { createHash } from 'node:crypto';
import type { CognitionQualityFinding, CognitionQualityFindingKind, CognitionQualityObjectKind } from '../../modules/cognition/cognition-quality-contract.js';

// One claim stays below the interactive event-loop budget even when it opens
// findings and schedules both Workshop and Hive consumers for every owner.
export const QUALITY_EVALUATION_BATCH_SIZE = 200;
export const QUALITY_EVALUATION_INTERVAL_MS = 60_000;
export const STALE_OPEN_TAIL_AFTER_MS = 24 * 60 * 60 * 1_000;
export const FINDING_INSERT_BATCH_SIZE = 1_000;
export const QUALITY_EVALUATION_STAGES = [
  'COVERAGE_GAP',
  'STALE_OPEN_TAIL',
  'UNRESOLVED_CONFLICT',
  'REVISION_HEALTH',
  'TEMPORAL_REVIEW',
  'CONSOLIDATION_FAILURE',
  'RESOLVE',
] as const;

export type QualityEvaluationStage = 'IDLE' | (typeof QUALITY_EVALUATION_STAGES)[number];

export interface RevisionHealthRow {
  cognition_id: string;
  cognitive_revision_id: string;
  created_at_ms: number;
  drift_count: number;
  degraded_count: number;
}

export interface QualityEvaluationStateRow {
  last_evaluated_at_ms: number | null;
  sweep_token: string | null;
  sweep_stage: QualityEvaluationStage;
  scan_after_key: string | null;
  sweep_cognition_watermark: number | null;
  sweep_source_watermark: number | null;
  last_cognition_watermark: number | null;
  last_source_watermark: number | null;
}

export interface DesiredFinding {
  readonly kind: CognitionQualityFindingKind;
  readonly objectKind: CognitionQualityObjectKind;
  readonly objectId: string;
  readonly cognitionIds: readonly string[];
  readonly activeFromMs: number;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}

export interface FindingRow {
  finding_key: string;
  finding_version: number;
  finding_kind: CognitionQualityFindingKind;
  object_kind: CognitionQualityObjectKind;
  object_id: string;
  cognition_ids_json: string;
  status: 'OPEN' | 'RESOLVED';
  active_from_ms: number;
  condition_digest: string;
  detail_json: string;
  evaluated_at_ms: number;
}

export interface DesiredFindingBatch {
  readonly findings: readonly DesiredFinding[];
  readonly nextAfterKey: string | null;
  readonly finished: boolean;
}

export class CognitionQualityStateCorrupt extends Error {
  readonly code = 'COGNITION_QUALITY_STATE_CORRUPT';

  constructor() {
    super('the Cognition quality owner state is missing or invalid');
    this.name = 'CognitionQualityStateCorrupt';
  }
}

export function nextQualityStage(stage: Exclude<QualityEvaluationStage, 'IDLE' | 'RESOLVE'>): Exclude<QualityEvaluationStage, 'IDLE'> {
  const index = QUALITY_EVALUATION_STAGES.indexOf(stage);
  const next = QUALITY_EVALUATION_STAGES[index + 1];
  if (index < 0 || next === undefined) throw new CognitionQualityStateCorrupt();
  return next;
}

export function findingBatch<Row>(rows: readonly Row[], keyOf: (row: Row) => string, findingsOf: (row: Row) => readonly DesiredFinding[]): DesiredFindingBatch {
  const selected = rows.slice(0, QUALITY_EVALUATION_BATCH_SIZE);
  return {
    findings: selected.flatMap(findingsOf),
    nextAfterKey: selected.length === 0 ? null : keyOf(selected[selected.length - 1]!),
    finished: rows.length <= QUALITY_EVALUATION_BATCH_SIZE,
  };
}

export function findingIdentity(input: Pick<DesiredFinding, 'kind' | 'objectKind' | 'objectId'>): string {
  return digest(`${input.kind}\0${input.objectKind}\0${input.objectId}`);
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function findingFromRow(row: FindingRow): CognitionQualityFinding {
  return {
    findingKey: row.finding_key,
    version: row.finding_version,
    kind: row.finding_kind,
    objectKind: row.object_kind,
    objectId: row.object_id,
    cognitionIds: JSON.parse(row.cognition_ids_json) as string[],
    status: row.status,
    activeFromMs: row.active_from_ms,
    conditionDigest: row.condition_digest,
    detail: JSON.parse(row.detail_json) as Record<string, string | number | boolean | null>,
    evaluatedAtMs: row.evaluated_at_ms,
  };
}
