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

/**
 * Small support-layer read model for the Diagnostics section: version and
 * Durable Job depth/failures. Read-only; never a business truth source.
 */
export class DiagnosticsReadModel {
  private readonly coreVersion: string;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly activityLog: ActivityLog,
  ) {
    this.coreVersion = (() => {
      try {
        const pkg = JSON.parse(
          readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
        ) as { version?: string };
        return pkg.version ?? '0.0.0';
      } catch {
        return '0.0.0';
      }
    })();
  }

  summary(): DiagnosticsSummary {
    return {
      coreVersion: this.coreVersion,
      pendingJobs:
        this.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM app_durable_jobs WHERE status = 'pending'",
        )?.n ?? 0,
      failedJobs:
        this.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM app_durable_jobs WHERE status = 'failed'",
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
