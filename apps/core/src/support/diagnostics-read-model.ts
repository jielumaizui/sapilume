import { readFileSync } from 'node:fs';
import { corePackageJsonUrl } from '../composition/paths.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { COGNITION_AUTOMATIC_PROCESSOR_VERSION } from '../modules/cognition/cognition-contract.js';
import type { ActivityLog } from './activity-log.js';
import type { ReadModelStatusReader } from './read-models/read-model-status.js';
import {
  READ_MODEL_SCHEMA_VERSION,
  type ReadModelSpace,
  type ReadModelStatus,
} from './read-models/read-model-contract.js';

export interface DiagnosticsSummary {
  readonly coreVersion: string;
  readonly pendingJobs: number;
  readonly failedJobs: number;
  /**
   * F1-06: the cognition/coverage lane in plain counts (pending / processing
   * / failed / open tails); processor internals live only in `technical`.
   */
  readonly cognition: {
    readonly pendingOperations: number;
    readonly processingOperations: number;
    readonly failedOperations: number;
    readonly openTails: number;
    /** F1-07: operations in the explicit conflict state (rebase exhausted). */
    readonly conflictOperations: number;
    readonly technical: {
      readonly processorVersion: string;
      readonly coveredSegments: number;
      readonly holeSegments: number;
      readonly lexicalPendingReceipts: number;
      readonly lexicalFailedReceipts: number;
      readonly lexicalWatermarkSeq: number;
      /** F1-07: verified NARROWS/CONTRADICTS relation rows. */
      readonly semanticRelations: number;
    };
  };
  readonly recentActivity: Array<{
    entryId: string;
    kind: string;
    summary: string;
    createdAtMs: number;
  }>;
}

export interface F1DiagnosticsSummary extends DiagnosticsSummary {
  readonly readModels: Record<ReadModelSpace, ReadModelStatus>;
}

export interface DiagnosticsCheckReceipt {
  readonly checkedAtMs: number;
  readonly database: {
    readonly quickCheck: 'OK';
    readonly foreignKeyViolations: 0;
  };
  readonly diagnostics: DiagnosticsSummary;
}

export class DiagnosticsCheckFailed extends Error {
  constructor(readonly code: 'DIAGNOSTICS_QUICK_CHECK_FAILED' | 'DIAGNOSTICS_FOREIGN_KEY_CHECK_FAILED') {
    super(code);
    this.name = 'DiagnosticsCheckFailed';
  }
}

export class CoreVersionUnavailable extends Error {
  readonly code = 'CORE_VERSION_UNAVAILABLE';

  constructor(detail: string) {
    super(`the installed core package version is unavailable: ${detail}`);
    this.name = 'CoreVersionUnavailable';
  }
}

export function readInstalledCoreVersion(
  packageUrl: URL = corePackageJsonUrl,
): string {
  try {
    const pkg = JSON.parse(readFileSync(packageUrl, 'utf8')) as { version?: unknown };
    if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
      throw new CoreVersionUnavailable('package.json has no non-empty version');
    }
    return pkg.version;
  } catch (error) {
    if (error instanceof CoreVersionUnavailable) {
      throw error;
    }
    throw new CoreVersionUnavailable(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Small support-layer read model for the Diagnostics section: version and
 * Owner-state work depth/failures. Read-only; never a business truth source.
 */
export class DiagnosticsReadModel {
  private readonly coreVersion: string;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly activityLog: ActivityLog,
    private readonly readModelStatus?: ReadModelStatusReader,
  ) {
    this.coreVersion = readInstalledCoreVersion();
  }

  summary(): DiagnosticsSummary {
    // These four values are shown together and all come from cg_operations.
    // Aggregate them in one owner-table scan so a large completed history
    // cannot make every Control Center session reload re-scan the same rows.
    const operationCounts = this.db.get<{
      pending: number;
      processing: number;
      failed: number;
      conflict: number;
    }>(
      `SELECT
         COALESCE(SUM(CASE
           WHEN state IN ('received', 'waiting_for_evidence', 'retry_pending', 'applying')
             AND claim_token IS NULL THEN 1 ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE
           WHEN state IN ('received', 'waiting_for_evidence', 'target_resolved',
                          'interpreting', 'retry_pending', 'applying')
             AND claim_token IS NOT NULL THEN 1 ELSE 0 END), 0) AS processing,
         COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
         COALESCE(SUM(CASE WHEN state = 'conflict' THEN 1 ELSE 0 END), 0) AS conflict
      FROM cg_operations`,
    ) ?? { pending: 0, processing: 0, failed: 0, conflict: 0 };
    const lexicalStatus = this.db.get<{
      pending_count: number;
      failed_count: number;
      owner_watermark: number;
    }>(
      `SELECT pending_count, failed_count, owner_watermark
       FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
    ) ?? { pending_count: 0, failed_count: 0, owner_watermark: 0 };
    return {
      coreVersion: this.coreVersion,
      pendingJobs:
        this.db.get<{ n: number }>(
          `SELECT
             (SELECT COUNT(*) FROM se_connector_inbox
              WHERE status IN ('accepted', 'running', 'retry_wait')) +
             (SELECT COUNT(*) FROM dl_lifecycle_operations
              WHERE status IN ('WAITING', 'PARTIAL')) AS n`,
        )?.n ?? 0,
      failedJobs:
        this.db.get<{ n: number }>(
          `SELECT
             (SELECT COUNT(*) FROM se_connector_inbox WHERE status = 'failed') +
             (SELECT COUNT(*) FROM dl_lifecycle_operations WHERE status = 'FAILED') AS n`,
        )?.n ?? 0,
      cognition: {
        pendingOperations: operationCounts.pending,
        processingOperations: operationCounts.processing,
        failedOperations: operationCounts.failed,
        openTails:
          this.db.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM cg_distillation_states WHERE open_tail_revision_id IS NOT NULL',
          )?.n ?? 0,
        conflictOperations: operationCounts.conflict,
        technical: {
          processorVersion: COGNITION_AUTOMATIC_PROCESSOR_VERSION,
          coveredSegments:
            this.db.get<{ n: number }>(
              "SELECT COUNT(*) AS n FROM cg_coverage_segments WHERE kind = 'COVERED'",
            )?.n ?? 0,
          holeSegments:
            this.db.get<{ n: number }>(
              "SELECT COUNT(*) AS n FROM cg_coverage_segments WHERE kind = 'HOLE'",
            )?.n ?? 0,
          lexicalPendingReceipts: lexicalStatus.pending_count,
          lexicalFailedReceipts: lexicalStatus.failed_count,
          lexicalWatermarkSeq: lexicalStatus.owner_watermark,
          semanticRelations:
            this.db.get<{ n: number }>(
              'SELECT COUNT(*) AS n FROM cg_relations',
            )?.n ?? 0,
        },
      },
      recentActivity: this.activityLog.recent(5).map((entry) => ({
        entryId: entry.entryId,
        kind: entry.kind,
        summary: entry.summary,
        createdAtMs: entry.createdAtMs,
      })),
    };
  }

  /** Explicit, potentially expensive user check. A session GET only reads the
   * cached/owner summaries; this command additionally asks SQLite to verify
   * page/index consistency and the complete foreign-key graph. */
  recheck(): DiagnosticsCheckReceipt {
    const quickCheck = this.db.all<Record<string, unknown>>('PRAGMA quick_check');
    if (
      quickCheck.length !== 1 ||
      Object.values(quickCheck[0] ?? {}).length !== 1 ||
      Object.values(quickCheck[0] ?? {})[0] !== 'ok'
    ) {
      throw new DiagnosticsCheckFailed('DIAGNOSTICS_QUICK_CHECK_FAILED');
    }
    const foreignKeyViolations = this.db.all<Record<string, unknown>>('PRAGMA foreign_key_check');
    if (foreignKeyViolations.length !== 0) {
      throw new DiagnosticsCheckFailed('DIAGNOSTICS_FOREIGN_KEY_CHECK_FAILED');
    }
    return {
      checkedAtMs: Date.now(),
      database: { quickCheck: 'OK', foreignKeyViolations: 0 },
      diagnostics: this.summary(),
    };
  }

  /** F1-09's opt-in diagnostics detail; bootstrap keeps its original bounded shape. */
  f1Summary(): F1DiagnosticsSummary {
    return {
      ...this.summary(),
      readModels: this.readModelStatus === undefined
        ? {
            sources: { schemaVersion: READ_MODEL_SCHEMA_VERSION, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 0, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
            workshop: { schemaVersion: READ_MODEL_SCHEMA_VERSION, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 0, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
            hive: { schemaVersion: READ_MODEL_SCHEMA_VERSION, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 0, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
            garden: { schemaVersion: READ_MODEL_SCHEMA_VERSION, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 0, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
          }
        : this.readModelStatus.all(),
    };
  }
}
