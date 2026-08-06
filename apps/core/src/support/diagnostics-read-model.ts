import { readFileSync } from 'node:fs';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { ActivityLog } from './activity-log.js';

export interface DiagnosticsSummary {
  readonly coreVersion: string;
  readonly pendingJobs: number;
  readonly failedJobs: number;
  readonly recentActivity: Array<{
    entryId: string;
    kind: string;
    summary: string;
    createdAtMs: number;
  }>;
}

export class CoreVersionUnavailable extends Error {
  readonly code = 'CORE_VERSION_UNAVAILABLE';

  constructor(detail: string) {
    super(`the installed core package version is unavailable: ${detail}`);
    this.name = 'CoreVersionUnavailable';
  }
}

export function readInstalledCoreVersion(
  packageUrl: URL = new URL('../../package.json', import.meta.url),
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
  ) {
    this.coreVersion = readInstalledCoreVersion();
  }

  summary(): DiagnosticsSummary {
    return {
      coreVersion: this.coreVersion,
      pendingJobs:
        this.db.get<{ n: number }>(
          `SELECT
             (SELECT COUNT(*) FROM lag_connector_inbox
              WHERE status IN ('accepted', 'running', 'retry_wait')) +
             (SELECT COUNT(*) FROM dl_lifecycle_operations WHERE status = 'pending') AS n`,
        )?.n ?? 0,
      failedJobs:
        this.db.get<{ n: number }>(
          `SELECT
             (SELECT COUNT(*) FROM lag_connector_inbox WHERE status = 'failed') +
             (SELECT COUNT(*) FROM dl_lifecycle_operations WHERE status = 'failed') AS n`,
        )?.n ?? 0,
      recentActivity: this.activityLog.recent(5).map((entry) => ({
        entryId: entry.entryId,
        kind: entry.kind,
        summary: entry.summary,
        createdAtMs: entry.createdAtMs,
      })),
    };
  }
}
