import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { NeedsAttentionCode } from './needs-attention-contract.js';
import type { CognitionQualityFinding } from '../modules/cognition/cognition-quality-contract.js';
import { parseQualityFindingOwnerObjectId } from '../modules/cognition/cognition-quality-contract.js';

export interface CognitionQualityIssueTarget {
  readonly kind: 'COGNITION_QUALITY_FINDING';
  readonly findingVersion: number;
  readonly findingKind: CognitionQualityFinding['kind'];
  readonly objectKind: CognitionQualityFinding['objectKind'];
  readonly objectId: string;
  readonly cognitionIds: readonly string[];
}

export interface NeedsAttentionIssue {
  readonly issueId: string;
  readonly code: string;
  readonly objectKey: string;
  readonly detail: string;
  readonly target?: CognitionQualityIssueTarget;
  readonly activeFromMs: number;
  readonly updatedAtMs: number;
}

export interface NeedsAttentionPage {
  readonly issues: readonly NeedsAttentionIssue[];
  readonly totalCount: number;
  readonly nextCursor: string | null;
}

interface NeedsAttentionCursor {
  readonly version: 1;
  readonly generation: number;
  readonly observedAtMs: number;
  readonly updatedAtMs: number;
  readonly issueId: string;
}

export const NEEDS_ATTENTION_PAGE_LIMIT = 20;
const NEEDS_ATTENTION_PAGE_LIMIT_MAX = 50;
const NEEDS_ATTENTION_CURSOR_MAX_BYTES = 4_096;
const NEEDS_ATTENTION_DETAIL_MAX_BYTES = 1_536;

export class NeedsAttentionCursorInvalid extends Error {
  constructor() {
    super('NEEDS_ATTENTION_CURSOR_INVALID');
    this.name = 'NeedsAttentionCursorInvalid';
  }
}

function boundedDetail(detail: string): string {
  if (Buffer.byteLength(detail, 'utf8') <= NEEDS_ATTENTION_DETAIL_MAX_BYTES) return detail;
  const digest = createHash('sha256').update(detail, 'utf8').digest('hex');
  const suffix = `\n… [detail sha256:${digest}]`;
  const available = NEEDS_ATTENTION_DETAIL_MAX_BYTES - Buffer.byteLength(suffix, 'utf8');
  let prefix = '';
  let bytes = 0;
  for (const scalar of detail) {
    const scalarBytes = Buffer.byteLength(scalar, 'utf8');
    if (bytes + scalarBytes > available) break;
    prefix += scalar;
    bytes += scalarBytes;
  }
  return `${prefix}${suffix}`;
}

function encodeCursor(cursor: NeedsAttentionCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(value: string | null | undefined): NeedsAttentionCursor | null {
  if (value === null || value === undefined) return null;
  if (Buffer.byteLength(value, 'utf8') > NEEDS_ATTENTION_CURSOR_MAX_BYTES) {
    throw new NeedsAttentionCursorInvalid();
  }
  try {
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.toString('base64url') !== value) throw new NeedsAttentionCursorInvalid();
    const parsed = JSON.parse(decoded.toString('utf8')) as Partial<NeedsAttentionCursor>;
    if (
      parsed.version !== 1 ||
      !Number.isSafeInteger(parsed.generation) ||
      (parsed.generation ?? -1) < 0 ||
      !Number.isSafeInteger(parsed.observedAtMs) ||
      (parsed.observedAtMs ?? -1) < 0 ||
      !Number.isSafeInteger(parsed.updatedAtMs) ||
      (parsed.updatedAtMs ?? -1) < 0 ||
      typeof parsed.issueId !== 'string' ||
      parsed.issueId.length === 0
    ) {
      throw new NeedsAttentionCursorInvalid();
    }
    return parsed as NeedsAttentionCursor;
  } catch (error) {
    if (error instanceof NeedsAttentionCursorInvalid) throw error;
    throw new NeedsAttentionCursorInvalid();
  }
}

/**
 * Needs Attention (support layer): persistent user-actionable issues derived
 * from authoritative state changes (e.g. projected GapMarkers). It is a
 * navigation view, never a second truth: issues are reopened when the
 * underlying state changes again.
 */
export class NeedsAttention {
  constructor(private readonly db: SqliteDatabase) {}

  /** Opens (or reopens with new detail) an issue for (code, objectKey). */
  open(code: NeedsAttentionCode, objectKey: string, detail: string): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO app_needs_attention (
         issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms, active_from_ms
       ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?)
       ON CONFLICT (code, object_key) DO UPDATE SET
         state = 'open', detail = excluded.detail, active_from_ms = excluded.active_from_ms,
         updated_at_ms = excluded.updated_at_ms`,
      randomUUID(),
      code,
      objectKey,
      boundedDetail(detail),
      now,
      now,
      0,
    );
  }

  dismiss(issueId: string): boolean {
    const result = this.db.run(
      `UPDATE app_needs_attention SET state = 'dismissed', updated_at_ms = ?
       WHERE issue_id = ? AND state = 'open'`,
      Date.now(),
      issueId,
    );
    return result.changes === 1;
  }

  resolveFor(code: NeedsAttentionCode, objectKey: string): void {
    this.db.run(
      `UPDATE app_needs_attention SET state = 'resolved', updated_at_ms = ?
       WHERE code = ? AND object_key = ? AND state != 'resolved'`,
      Date.now(),
      code,
      objectKey,
    );
  }

  /** Reconciles a derived issue family before its current authoritative rows are reopened. */
  resolveAllForCode(code: NeedsAttentionCode): void {
    this.db.run(
      `UPDATE app_needs_attention SET state = 'resolved', updated_at_ms = ?
       WHERE code = ? AND state != 'resolved'`,
      Date.now(),
      code,
    );
  }

  countOpen(code: NeedsAttentionCode, objectKeys: readonly string[]): number {
    const uniqueKeys = [...new Set(objectKeys)];
    if (uniqueKeys.length === 0) return 0;
    return (
      this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM app_needs_attention AS issue
       JOIN json_each(?) AS selected ON selected.value=issue.object_key
       WHERE issue.code=? AND issue.state='open' AND issue.active_from_ms <= ?`,
        JSON.stringify(uniqueKeys),
        code,
        Date.now(),
      )?.n ?? 0
    );
  }

  /**
   * Reconciles one aggregate issue with its current owner-state summary.
   * Dismissal remains respected while the detail is unchanged; a changed or
   * newly recurring failure reopens the issue.
   */
  synchronize(code: NeedsAttentionCode, objectKey: string, detail: string | null, activeFromMs = 0): void {
    if (detail === null) {
      this.resolveFor(code, objectKey);
      return;
    }
    const now = Date.now();
    const bounded = boundedDetail(detail);
    this.db.run(
      `INSERT INTO app_needs_attention
         (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms, active_from_ms)
       VALUES (?, ?, ?, 'open', ?, ?, ?, ?)
       ON CONFLICT (code, object_key) DO UPDATE SET
         state = CASE
           WHEN app_needs_attention.state = 'resolved'
             OR app_needs_attention.detail != excluded.detail
             OR app_needs_attention.active_from_ms != excluded.active_from_ms THEN 'open'
           ELSE app_needs_attention.state
         END,
         detail = excluded.detail,
         active_from_ms = excluded.active_from_ms,
         updated_at_ms = CASE
           WHEN app_needs_attention.state = 'resolved'
             OR app_needs_attention.detail != excluded.detail
             OR app_needs_attention.active_from_ms != excluded.active_from_ms
             THEN excluded.updated_at_ms
           ELSE app_needs_attention.updated_at_ms
         END
       WHERE app_needs_attention.state = 'resolved'
          OR app_needs_attention.detail != excluded.detail
          OR app_needs_attention.active_from_ms != excluded.active_from_ms`,
      randomUUID(),
      code,
      objectKey,
      bounded,
      now,
      now,
      activeFromMs,
    );
  }

  applyQualityFindingVersions(ownerObjectIds: readonly string[]): void {
    const versions = [...new Set(ownerObjectIds)].map(parseQualityFindingOwnerObjectId);
    if (versions.some((version) => version === null)) {
      throw new Error('NEEDS_ATTENTION_QUALITY_FINDING_INVALID');
    }
    if (versions.length === 0) return;
    const findings = this.db
      .all<{
        finding_key: string;
        finding_version: number;
        finding_kind: CognitionQualityFinding['kind'];
        object_kind: CognitionQualityFinding['objectKind'];
        object_id: string;
        cognition_ids_json: string;
        status: CognitionQualityFinding['status'];
        active_from_ms: number;
        condition_digest: string;
        detail_json: string;
        evaluated_at_ms: number;
      }>(
        `SELECT finding.* FROM json_each(?) AS selected
       JOIN cg_quality_finding_versions AS finding
         ON finding.finding_key=selected.value ->> '$.findingKey'
        AND finding.finding_version=CAST(selected.value ->> '$.findingVersion' AS INTEGER)`,
        JSON.stringify(versions),
      )
      .map((row) => ({
        findingKey: row.finding_key,
        version: row.finding_version,
        kind: row.finding_kind,
        objectKind: row.object_kind,
        objectId: row.object_id,
        cognitionIds: JSON.parse(row.cognition_ids_json) as string[],
        status: row.status,
        activeFromMs: row.active_from_ms,
        conditionDigest: row.condition_digest,
        detail: JSON.parse(row.detail_json) as CognitionQualityFinding['detail'],
        evaluatedAtMs: row.evaluated_at_ms,
      }));
    if (findings.length !== versions.length) throw new Error('NEEDS_ATTENTION_QUALITY_FINDING_MISSING');
    const now = Date.now();
    for (let offset = 0; offset < findings.length; offset += 1_000) {
      const rows = findings.slice(offset, offset + 1_000).map((finding) => ({
        issueId: randomUUID(),
        findingKey: finding.findingKey,
        findingVersion: finding.version,
        state: finding.status === 'OPEN' ? 'open' : 'resolved',
        detail: `${finding.version}:${finding.conditionDigest}`,
        activeFromMs: finding.activeFromMs,
      }));
      this.db.run(
        `INSERT INTO app_needs_attention
           (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms,
            active_from_ms, quality_finding_version)
         SELECT value ->> '$.issueId', 'COGNITION_QUALITY_FINDING',
                value ->> '$.findingKey', value ->> '$.state', value ->> '$.detail', ?, ?,
                CAST(value ->> '$.activeFromMs' AS INTEGER),
                CAST(value ->> '$.findingVersion' AS INTEGER)
         FROM json_each(?) WHERE 1
         ON CONFLICT (code, object_key) DO UPDATE SET
           state = excluded.state,
           detail = excluded.detail,
           active_from_ms = excluded.active_from_ms,
           quality_finding_version = excluded.quality_finding_version,
           updated_at_ms = excluded.updated_at_ms
         WHERE excluded.quality_finding_version > app_needs_attention.quality_finding_version`,
        now,
        now,
        JSON.stringify(rows),
      );
    }
  }

  pageOpen(input: { readonly cursor?: string | null; readonly limit?: number } = {}): NeedsAttentionPage {
    const limit = input.limit ?? NEEDS_ATTENTION_PAGE_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > NEEDS_ATTENTION_PAGE_LIMIT_MAX) {
      throw new NeedsAttentionCursorInvalid();
    }
    const cursor = decodeCursor(input.cursor);
    const observedAtMs = cursor?.observedAtMs ?? Date.now();
    const generation = this.db.get<{ generation: number }>('SELECT generation FROM app_needs_attention_generation WHERE generation_id=1')?.generation;
    if (
      generation === undefined ||
      (cursor !== null && (cursor.generation !== generation || cursor.observedAtMs > Date.now() || cursor.updatedAtMs > observedAtMs))
    ) {
      throw new NeedsAttentionCursorInvalid();
    }
    const rows = this.db.all<{
      issue_id: string;
      code: string;
      object_key: string;
      detail: string;
      active_from_ms: number;
      updated_at_ms: number;
      finding_version: number | null;
      finding_kind: CognitionQualityFinding['kind'] | null;
      object_kind: CognitionQualityFinding['objectKind'] | null;
      quality_object_id: string | null;
      cognition_ids_json: string | null;
    }>(
      `SELECT issue.issue_id, issue.code, issue.object_key, issue.detail,
              issue.active_from_ms, issue.updated_at_ms,
              finding.finding_version, finding.finding_kind, finding.object_kind,
              finding.object_id AS quality_object_id, finding.cognition_ids_json
         FROM app_needs_attention AS issue INDEXED BY app_needs_attention_page
         LEFT JOIN cg_quality_finding_versions AS finding
           ON issue.code='COGNITION_QUALITY_FINDING'
          AND finding.finding_key=issue.object_key
          AND finding.finding_version=issue.quality_finding_version
         WHERE issue.state = 'open' AND issue.active_from_ms <= ? AND issue.updated_at_ms <= ?
           AND (? IS NULL OR issue.updated_at_ms < ?
             OR (issue.updated_at_ms = ? AND issue.issue_id < ?))
         ORDER BY issue.updated_at_ms DESC, issue.issue_id DESC
         LIMIT ?`,
      observedAtMs,
      observedAtMs,
      cursor?.issueId ?? null,
      cursor?.updatedAtMs ?? 0,
      cursor?.updatedAtMs ?? 0,
      cursor?.issueId ?? '',
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const issues = pageRows.map((row): NeedsAttentionIssue => {
      if (row.code !== 'COGNITION_QUALITY_FINDING') {
        return {
          issueId: row.issue_id,
          code: row.code,
          objectKey: row.object_key,
          detail: boundedDetail(row.detail),
          activeFromMs: row.active_from_ms,
          updatedAtMs: row.updated_at_ms,
        };
      }
      if (
        row.finding_version === null ||
        row.finding_kind === null ||
        row.object_kind === null ||
        row.quality_object_id === null ||
        row.cognition_ids_json === null
      ) {
        throw new Error('NEEDS_ATTENTION_QUALITY_TARGET_MISSING');
      }
      return {
        issueId: row.issue_id,
        code: row.code,
        objectKey: row.object_key,
        detail: row.finding_kind,
        target: {
          kind: 'COGNITION_QUALITY_FINDING',
          findingVersion: row.finding_version,
          findingKind: row.finding_kind,
          objectKind: row.object_kind,
          objectId: row.quality_object_id,
          cognitionIds: JSON.parse(row.cognition_ids_json) as string[],
        },
        activeFromMs: row.active_from_ms,
        updatedAtMs: row.updated_at_ms,
      };
    });
    const totalCount =
      this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM app_needs_attention
         WHERE state = 'open' AND active_from_ms <= ? AND updated_at_ms <= ?`,
        observedAtMs,
        observedAtMs,
      )?.n ?? 0;
    const last = pageRows.at(-1);
    return {
      issues,
      totalCount,
      nextCursor:
        hasMore && last !== undefined
          ? encodeCursor({
              version: 1,
              generation,
              observedAtMs,
              updatedAtMs: last.updated_at_ms,
              issueId: last.issue_id,
            })
          : null,
    };
  }
}
