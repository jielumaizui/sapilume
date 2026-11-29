import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { ConfigurationCatalog } from '../application/configuration-catalog.js';
import type { RootIdentityV1 } from '../composition/fs-target-discipline.js';
import { corePackageJsonUrl } from '../composition/paths.js';
import { COGNITION_AUTOMATIC_PROCESSOR_VERSION } from '../modules/cognition/cognition-contract.js';
import type { ActivityLog } from './activity-log.js';
import { type DiagnosticCatalogContext, diagnosticRegistry } from './diagnostic-catalog.js';
import { DIAGNOSTIC_REGISTRY_VERSION, type DiagnosticCheckReceipt, type DiagnosticRunReceipt } from './diagnostic-check.js';
import { type DiagnosticsSummaryFacts, type OnlineSummaryFacts, OnlineSummaryFactsSchema } from './diagnostic-facts.js';
import { runDiagnosticChecks, runDiagnosticChecksSync, runDiagnosticSqliteChild } from './diagnostic-runner.js';
import type { DiagnosticSqliteCheckId } from './diagnostic-sqlite-contract.js';
import { READ_MODEL_SCHEMA_VERSION } from './read-models/read-model-contract.js';
import type { ReadModelStatusReader } from './read-models/read-model-status.js';

export type DiagnosticsSummary = DiagnosticsSummaryFacts;
export type F1DiagnosticsSummary = OnlineSummaryFacts;

export interface OnlineDiagnosticCut {
  readonly storeRevision: number;
  readonly activePairRevision: number;
  readonly activePairBindingId: string;
  readonly dataRoot: string;
  readonly dataRootIdentity: RootIdentityV1;
  readonly lifecycle: {
    readonly storeVersion: number;
    readonly operationalHealth: 'HEALTHY' | 'REPAIR_REQUIRED';
    readonly applicationBarrierClosed: boolean;
    readonly currentOperationKind: string | null;
    readonly activePackageIdentityPresent: boolean;
    readonly trustHighwaterPresent: boolean;
  };
}

export interface OnlineDiagnosticLifecycle {
  readonly nodePath: string;
  readonly childEntrypoint: string;
  readonly executableRoot: string;
  readonly temporaryRoot: string;
  readCut(): OnlineDiagnosticCut;
}

export interface OnlineDiagnosticsFullReceipt extends DiagnosticRunReceipt {
  readonly cut: Omit<OnlineDiagnosticCut, 'dataRoot' | 'dataRootIdentity' | 'lifecycle'> & {
    readonly ownerWatermark: number;
  };
  readonly stale: boolean;
}

export interface StorageSummary {
  readonly measuredAtMs: number;
  readonly databaseBytes: number;
  readonly walBytes: number;
  readonly availableDiskBytes: number;
  readonly warningBudgetGiB: number;
  readonly warningActive: boolean;
  readonly counts: {
    readonly sources: number;
    readonly cognitions: number;
    readonly runs: number;
    readonly packs: number;
    readonly evaluations: number;
    readonly samples: number;
  };
  readonly expiredPackCount: number;
  readonly packRetentionDays: number;
  readonly lastCleanup: { readonly atMs: number; readonly expiredPacksRemoved: number; readonly evolutionHistory: 'SPACE' | 'PROGRESS' | 'BLOCKED' } | null;
}

export const DIAGNOSTIC_FULL_RUN_DEADLINE_MS = 50_000;
export const DIAGNOSTIC_FULL_RUN_MAXIMUM_CALLERS = 8;

export class DiagnosticsFullRunBusy extends Error {
  readonly code = 'DIAGNOSTIC_RUN_BUSY';

  constructor() {
    super('DIAGNOSTIC_RUN_BUSY');
    this.name = 'DiagnosticsFullRunBusy';
  }
}

export class DiagnosticsFullRunCancelled extends Error {
  readonly code = 'DIAGNOSTIC_RUN_CANCELLED';

  constructor() {
    super('DIAGNOSTIC_RUN_CANCELLED');
    this.name = 'DiagnosticsFullRunCancelled';
  }
}

interface ActiveFullRecheck {
  readonly controller: AbortController;
  readonly callers: Set<symbol>;
  readonly promise: Promise<OnlineDiagnosticsFullReceipt>;
}

function signalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

interface OnlineFullCheckContext {
  readonly lifecycle: OnlineDiagnosticLifecycle;
  readonly cut: OnlineDiagnosticCut;
  readonly ownerWatermark: number;
  readonly temporaryRoot: string;
}

export class CoreVersionUnavailable extends Error {
  readonly code = 'CORE_VERSION_UNAVAILABLE';

  constructor(detail: string) {
    super(`the installed core package version is unavailable: ${detail}`);
    this.name = 'CoreVersionUnavailable';
  }
}

export const DIAGNOSTIC_OPERATION_COUNTS_SQL = `SELECT
  COALESCE(SUM(CASE
    WHEN state IN ('received', 'waiting_for_evidence', 'retry_pending', 'applying')
      AND claim_token IS NULL THEN 1 ELSE 0 END), 0) AS pending,
  COALESCE(SUM(CASE
    WHEN state IN ('received', 'waiting_for_evidence', 'target_resolved',
                   'interpreting', 'retry_pending', 'applying')
      AND claim_token IS NOT NULL THEN 1 ELSE 0 END), 0) AS processing,
  COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
  COALESCE(SUM(CASE WHEN state = 'conflict' THEN 1 ELSE 0 END), 0) AS conflict
FROM cg_operations
WHERE state IN (
  'received', 'waiting_for_evidence', 'target_resolved', 'interpreting',
  'retry_pending', 'applying', 'failed', 'conflict'
)`;

export function readInstalledCoreVersion(packageUrl: URL = corePackageJsonUrl): string {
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
  private activeFullRecheck: ActiveFullRecheck | null = null;
  constructor(
    private readonly db: SqliteDatabase,
    private readonly activityLog: ActivityLog,
    private readonly readModelStatus?: ReadModelStatusReader,
    private readonly lifecycle?: OnlineDiagnosticLifecycle,
    private readonly storage?: { readonly databasePath: string; readonly dataDir: string; readonly configuration: ConfigurationCatalog },
  ) {
    this.coreVersion = readInstalledCoreVersion();
  }

  storageSummary(): StorageSummary {
    if (this.storage === undefined) throw new Error('STORAGE_DIAGNOSTICS_UNAVAILABLE');
    const measuredAtMs = Date.now();
    const size = (path: string) => {
      try {
        return statSync(path).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
    };
    const databaseBytes = size(this.storage.databasePath);
    const walBytes = size(`${this.storage.databasePath}-wal`);
    const volume = statfsSync(this.storage.dataDir);
    const count = (table: string) => this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;
    const warningBudgetGiB = this.storage.configuration.storageWarningBudgetGiB();
    const cleanup = this.db.get<{ atMs: number; summary: string }>(
      `SELECT created_at_ms AS atMs, summary FROM app_activity_log
       WHERE kind = 'STORAGE_CLEANUP' ORDER BY created_at_ms DESC, entry_id DESC LIMIT 1`,
    );
    const cleanupResult = /^expiredPacks=(\d+); evolutionHistory=(SPACE|PROGRESS|BLOCKED)$/u.exec(cleanup?.summary ?? '');
    return {
      measuredAtMs,
      databaseBytes,
      walBytes,
      availableDiskBytes: volume.bavail * volume.bsize,
      warningBudgetGiB,
      warningActive: warningBudgetGiB > 0 && databaseBytes + walBytes >= warningBudgetGiB * 1024 ** 3,
      counts: {
        sources: count('se_sources'),
        cognitions: count('cg_cognitions'),
        runs: count('ar_run_coordination_records'),
        packs: count('ct_context_packs'),
        evaluations: count('ev_evaluations'),
        samples: count('ev_evaluation_units'),
      },
      expiredPackCount: this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs WHERE expires_at_ms <= ?', measuredAtMs)?.n ?? 0,
      packRetentionDays: this.storage.configuration.effectiveContextPackReceiptRetentionDays(),
      lastCleanup:
        cleanup && cleanupResult
          ? { atMs: cleanup.atMs, expiredPacksRemoved: Number(cleanupResult[1]), evolutionHistory: cleanupResult[2] as 'SPACE' | 'PROGRESS' | 'BLOCKED' }
          : null,
    };
  }

  private readSummaryFacts(): DiagnosticsSummary {
    // These four values are shown together and all come from cg_operations.
    // Aggregate them in one owner-table attention-index scan so completed history
    // cannot make every Control Center session reload re-scan the same rows.
    const operationCounts = this.db.get<{
      pending: number;
      processing: number;
      failed: number;
      conflict: number;
    }>(DIAGNOSTIC_OPERATION_COUNTS_SQL) ?? { pending: 0, processing: 0, failed: 0, conflict: 0 };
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
        openTails: this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_distillation_states WHERE open_tail_revision_id IS NOT NULL')?.n ?? 0,
        conflictOperations: operationCounts.conflict,
        technical: {
          processorVersion: COGNITION_AUTOMATIC_PROCESSOR_VERSION,
          coveredSegments: this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM cg_coverage_segments WHERE kind = 'COVERED'")?.n ?? 0,
          holeSegments: this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM cg_coverage_segments WHERE kind = 'HOLE'")?.n ?? 0,
          lexicalPendingReceipts: lexicalStatus.pending_count,
          lexicalFailedReceipts: lexicalStatus.failed_count,
          lexicalWatermarkSeq: lexicalStatus.owner_watermark,
          semanticRelations: this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_relations')?.n ?? 0,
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

  private ownerWatermark(): number {
    return (
      this.db.get<{ watermark: number }>('SELECT COALESCE(MAX(latest_written_owner_watermark), 0) AS watermark FROM app_projection_watermarks')?.watermark ?? 0
    );
  }

  private catalogContext(full?: OnlineFullCheckContext): DiagnosticCatalogContext {
    return {
      online: {
        readSummary: () => this.readF1SummaryFacts(),
        readLifecycle: () => {
          if (full === undefined) throw new Error('DIAGNOSTIC_FULL_CONTEXT_REQUIRED');
          const lifecycle = full.cut.lifecycle;
          return {
            storeVersion: lifecycle.storeVersion,
            operationActive: lifecycle.currentOperationKind !== null,
            repairRequired: lifecycle.operationalHealth === 'REPAIR_REQUIRED',
            barrierClosed: lifecycle.applicationBarrierClosed,
            activePackageIdentityPresent: lifecycle.activePackageIdentityPresent,
            trustHighwaterPresent: lifecycle.trustHighwaterPresent,
          };
        },
        runSqlite: async (checkId: DiagnosticSqliteCheckId, budget, signal) => {
          if (full === undefined) throw new Error('DIAGNOSTIC_FULL_CONTEXT_REQUIRED');
          const response = await runDiagnosticSqliteChild({
            request: {
              schema: 'DIAGNOSTIC_SQLITE_CHECK_REQUEST_V1',
              challenge: randomBytes(32).toString('base64url'),
              checkId,
              dataRoot: full.cut.dataRoot,
              dataRootIdentity: full.cut.dataRootIdentity,
              databaseRelative: 'sapilume.db',
              activePairBindingId: full.cut.activePairBindingId,
              storeRevision: full.cut.storeRevision,
              activePairRevision: full.cut.activePairRevision,
              ownerWatermark: full.ownerWatermark,
              maxRows: budget.maximumRows,
            },
            nodePath: full.lifecycle.nodePath,
            childEntrypoint: full.lifecycle.childEntrypoint,
            executableRoot: full.lifecycle.executableRoot,
            isolatedTempRoot: full.temporaryRoot,
            deadlineMs: budget.deadlineMs,
            signal,
          });
          return {
            status: response.status,
            reasonCode: response.reasonCode,
            recoveryAction: response.status === 'PASS' ? ('NONE' as const) : ('CONTACT_SUPPORT' as const),
            facts: { observedWatermark: response.observedWatermark, ...response.facts },
          };
        },
      },
    };
  }

  private onlineSummary(): F1DiagnosticsSummary {
    const receipt = runDiagnosticChecksSync({
      registry: diagnosticRegistry,
      context: this.catalogContext(),
      mode: 'ONLINE',
      cost: 'SUMMARY',
    });
    const check = receipt.checks.find((item) => item.checkId === 'ONLINE_SUMMARY');
    if (check === undefined || check.status !== 'PASS') throw new Error('DIAGNOSTIC_ONLINE_SUMMARY_FAILED');
    return OnlineSummaryFactsSchema.parse(check.facts);
  }

  summary(): DiagnosticsSummary {
    const { readModels: _readModels, ...summary } = this.onlineSummary();
    return summary;
  }

  private unavailableFullReceipt(): OnlineDiagnosticsFullReceipt {
    const now = Date.now();
    const summary = runDiagnosticChecksSync({
      registry: diagnosticRegistry,
      context: this.catalogContext(),
      mode: 'ONLINE',
      cost: 'SUMMARY',
      nowMs: () => now,
    });
    const unavailable: DiagnosticCheckReceipt = Object.freeze({
      checkId: 'ACTIVE_PAIR_REQUIRED',
      area: 'INSTALLATION',
      status: 'SKIPPED',
      reasonCode: 'ACTIVE_PAIR_REQUIRED',
      recoveryAction: 'NONE',
      durationMs: 0,
      facts: Object.freeze({}),
    });
    return Object.freeze({
      schema: 'DIAGNOSTIC_RUN_RECEIPT_V1',
      registryVersion: DIAGNOSTIC_REGISTRY_VERSION,
      mode: 'ONLINE',
      cost: 'FULL',
      status: 'WARN',
      startedAtMs: now,
      completedAtMs: now,
      checks: Object.freeze([...summary.checks, unavailable]),
      cut: {
        storeRevision: 0,
        activePairRevision: 0,
        activePairBindingId: 'UNAVAILABLE',
        ownerWatermark: this.ownerWatermark(),
      },
      stale: false,
    });
  }

  private async executeInstalledFullRecheck(lifecycle: OnlineDiagnosticLifecycle, signal: AbortSignal): Promise<OnlineDiagnosticsFullReceipt> {
    const before = lifecycle.readCut();
    const ownerWatermark = this.ownerWatermark();
    mkdirSync(lifecycle.temporaryRoot, { recursive: true, mode: 0o700 });
    const temporary = realpathSync.native(mkdtempSync(join(lifecycle.temporaryRoot, 'run-')));
    try {
      const full = { lifecycle, cut: before, ownerWatermark, temporaryRoot: temporary };
      const run = await runDiagnosticChecks({
        registry: diagnosticRegistry,
        context: this.catalogContext(full),
        mode: 'ONLINE',
        cost: 'FULL',
        signal,
      });
      const after = lifecycle.readCut();
      const stale =
        after.storeRevision !== before.storeRevision ||
        after.activePairRevision !== before.activePairRevision ||
        after.activePairBindingId !== before.activePairBindingId ||
        this.ownerWatermark() !== ownerWatermark;
      const checks = stale
        ? [
            ...run.checks,
            Object.freeze({
              checkId: 'DIAGNOSTIC_CUT_STALE',
              area: 'INSTALLATION' as const,
              status: 'FAIL' as const,
              reasonCode: 'STALE_RETRY_REQUIRED',
              recoveryAction: 'RETRY' as const,
              durationMs: 0,
              facts: Object.freeze({}),
            }),
          ]
        : run.checks;
      return {
        ...run,
        status: stale ? 'FAIL' : run.status,
        checks: Object.freeze(checks),
        cut: {
          storeRevision: before.storeRevision,
          activePairRevision: before.activePairRevision,
          activePairBindingId: before.activePairBindingId,
          ownerWatermark,
        },
        stale,
      };
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }

  private startFullRecheck(lifecycle: OnlineDiagnosticLifecycle): ActiveFullRecheck {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(new Error('DIAGNOSTIC_RUN_DEADLINE_EXCEEDED')), DIAGNOSTIC_FULL_RUN_DEADLINE_MS);
    const active: ActiveFullRecheck = {
      controller,
      callers: new Set(),
      promise: this.executeInstalledFullRecheck(lifecycle, controller.signal).finally(() => {
        clearTimeout(deadline);
        if (this.activeFullRecheck === active) this.activeFullRecheck = null;
      }),
    };
    this.activeFullRecheck = active;
    return active;
  }

  /** Explicit full checks share one bounded installed run across every caller. */
  async fullRecheck(signal?: AbortSignal): Promise<OnlineDiagnosticsFullReceipt> {
    if (signalAborted(signal)) throw new DiagnosticsFullRunCancelled();
    const lifecycle = this.lifecycle;
    if (lifecycle === undefined) return this.unavailableFullReceipt();
    const active = this.activeFullRecheck ?? this.startFullRecheck(lifecycle);
    if (active.callers.size >= DIAGNOSTIC_FULL_RUN_MAXIMUM_CALLERS) throw new DiagnosticsFullRunBusy();
    const caller = Symbol('diagnostic-full-run-caller');
    let cancelled = false;
    let rejectDetached!: (error: DiagnosticsFullRunCancelled) => void;
    const detached = new Promise<never>((_resolve, reject) => {
      rejectDetached = reject;
    });
    const cancel = (): void => {
      if (cancelled) return;
      cancelled = true;
      active.callers.delete(caller);
      if (active.callers.size === 0 && this.activeFullRecheck === active && !active.controller.signal.aborted) {
        active.controller.abort(new DiagnosticsFullRunCancelled());
      } else {
        rejectDetached(new DiagnosticsFullRunCancelled());
      }
    };
    active.callers.add(caller);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signalAborted(signal)) cancel();
    try {
      const receipt = await Promise.race([active.promise, detached]);
      if (cancelled) throw new DiagnosticsFullRunCancelled();
      return receipt;
    } finally {
      signal?.removeEventListener('abort', cancel);
      active.callers.delete(caller);
    }
  }

  /** F1-09's opt-in diagnostics detail; bootstrap keeps its original bounded shape. */
  private readF1SummaryFacts(): F1DiagnosticsSummary {
    return {
      ...this.readSummaryFacts(),
      readModels:
        this.readModelStatus === undefined
          ? {
              sources: {
                schemaVersion: READ_MODEL_SCHEMA_VERSION,
                ownerWatermark: 0,
                latestWrittenOwnerWatermark: 0,
                displayCacheGeneration: 0,
                permissionGeneration: 0,
                deletionGeneration: 0,
                readiness: 'CURRENT',
                backlogCount: 0,
                lastErrorCode: null,
              },
              workshop: {
                schemaVersion: READ_MODEL_SCHEMA_VERSION,
                ownerWatermark: 0,
                latestWrittenOwnerWatermark: 0,
                displayCacheGeneration: 0,
                permissionGeneration: 0,
                deletionGeneration: 0,
                readiness: 'CURRENT',
                backlogCount: 0,
                lastErrorCode: null,
              },
              hive: {
                schemaVersion: READ_MODEL_SCHEMA_VERSION,
                ownerWatermark: 0,
                latestWrittenOwnerWatermark: 0,
                displayCacheGeneration: 0,
                permissionGeneration: 0,
                deletionGeneration: 0,
                readiness: 'CURRENT',
                backlogCount: 0,
                lastErrorCode: null,
              },
              garden: {
                schemaVersion: READ_MODEL_SCHEMA_VERSION,
                ownerWatermark: 0,
                latestWrittenOwnerWatermark: 0,
                displayCacheGeneration: 0,
                permissionGeneration: 0,
                deletionGeneration: 0,
                readiness: 'CURRENT',
                backlogCount: 0,
                lastErrorCode: null,
              },
            }
          : this.readModelStatus.all(),
    };
  }

  /** F1-09's page-scoped summary is validated by the same build-time registry. */
  f1Summary(): F1DiagnosticsSummary {
    return this.onlineSummary();
  }
}
