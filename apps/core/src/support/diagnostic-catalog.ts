import { z } from 'zod';
import { type DiagnosticCheck, type DiagnosticCheckResult, diagnosticResultSchema } from './diagnostic-check.js';
import { type OfflineReportFacts, OfflineReportFactsSchema, type OnlineSummaryFacts, OnlineSummaryFactsSchema } from './diagnostic-facts.js';
import { DiagnosticRegistry } from './diagnostic-registry.js';
import {
  DiagnosticForeignKeyFactsSchema,
  DiagnosticOwnerFactsSchema,
  DiagnosticQuickFactsSchema,
  type DiagnosticSqliteCheckId,
} from './diagnostic-sqlite-contract.js';

const lifecycleFactsSchema = z
  .object({
    storeVersion: z.number().int().min(3).max(3),
    operationActive: z.boolean(),
    repairRequired: z.boolean(),
    barrierClosed: z.boolean(),
    activePackageIdentityPresent: z.boolean(),
    trustHighwaterPresent: z.boolean(),
  })
  .strict();
const observedWatermark = z.number().int().nonnegative();
const sqliteFactsSchemas = {
  QUICK_CHECK: DiagnosticQuickFactsSchema.extend({ observedWatermark }).strict(),
  FOREIGN_KEY_CHECK: DiagnosticForeignKeyFactsSchema.extend({ observedWatermark }).strict(),
  OWNER_INVARIANTS: DiagnosticOwnerFactsSchema.extend({ observedWatermark }).strict(),
} as const;

export interface DiagnosticCatalogContext {
  readonly offline?: { readReport(): Promise<OfflineReportFacts> };
  readonly online?: {
    readSummary(): OnlineSummaryFacts;
    readLifecycle(): z.infer<typeof lifecycleFactsSchema>;
    runSqlite(checkId: DiagnosticSqliteCheckId, budget: DiagnosticCheck<unknown>['budget'], signal: AbortSignal): Promise<DiagnosticCheckResult>;
  };
}

function offline(context: DiagnosticCatalogContext): NonNullable<DiagnosticCatalogContext['offline']> {
  if (context.offline === undefined) throw new Error('DIAGNOSTIC_OFFLINE_CONTEXT_REQUIRED');
  return context.offline;
}

function online(context: DiagnosticCatalogContext): NonNullable<DiagnosticCatalogContext['online']> {
  if (context.online === undefined) throw new Error('DIAGNOSTIC_ONLINE_CONTEXT_REQUIRED');
  return context.online;
}

function sqliteCheck(checkId: DiagnosticSqliteCheckId): DiagnosticCheck<DiagnosticCatalogContext> {
  const budget = { deadlineMs: 30_000, maximumFactBytes: 16 * 1024, maximumRows: 10_000 } as const;
  return {
    checkId,
    area: checkId === 'OWNER_INVARIANTS' ? 'PROJECTIONS' : 'STORAGE',
    mode: 'ONLINE',
    cost: 'FULL',
    executionKind: 'SQLITE_CHILD',
    budget,
    resultSchema: diagnosticResultSchema(sqliteFactsSchemas[checkId]) as DiagnosticCheck<DiagnosticCatalogContext>['resultSchema'],
    run: (context, signal) => online(context).runSqlite(checkId, budget, signal),
  };
}

/** The sole immutable build-time list for every diagnostics mode and cost. */
export const diagnosticRegistry = new DiagnosticRegistry<DiagnosticCatalogContext>([
  {
    checkId: 'OFFLINE_STATE',
    area: 'INSTALLATION',
    mode: 'OFFLINE',
    cost: 'SUMMARY',
    executionKind: 'ASYNC_OWNER_BOUNDED',
    budget: { deadlineMs: 30_000, maximumFactBytes: 128 * 1024, maximumRows: 16 },
    resultSchema: diagnosticResultSchema(OfflineReportFactsSchema),
    run: async (context) => {
      const facts = await offline(context).readReport();
      if (facts.installation.storeStatus === 'INVALID' || facts.installation.identityStatus === 'INVALID') {
        return {
          status: 'FAIL' as const,
          reasonCode: 'INSTALLATION_STATE_INVALID',
          recoveryAction: 'CONTACT_SUPPORT' as const,
          facts,
        };
      }
      const attention =
        facts.service.definition === 'MISMATCH' ||
        facts.service.errorCode !== null ||
        facts.coreError !== null ||
        facts.gapMarkerError !== null ||
        (facts.installation.installationState === 'ACTIVE' && !facts.coreRunning);
      return {
        status: attention ? ('WARN' as const) : ('PASS' as const),
        reasonCode: attention ? 'OFFLINE_ATTENTION_REQUIRED' : 'OK',
        recoveryAction: attention ? ('OPEN_SYSTEM_DIAGNOSTICS' as const) : ('NONE' as const),
        facts,
      };
    },
  },
  {
    checkId: 'ONLINE_SUMMARY',
    area: 'RUNTIME',
    mode: 'ONLINE',
    cost: 'SUMMARY',
    executionKind: 'SYNC_BOUNDED',
    budget: { deadlineMs: 1_000, maximumFactBytes: 128 * 1024, maximumRows: 32 },
    resultSchema: diagnosticResultSchema(OnlineSummaryFactsSchema),
    run: (context) => ({
      status: 'PASS',
      reasonCode: 'OK',
      recoveryAction: 'NONE',
      facts: online(context).readSummary(),
    }),
  },
  {
    checkId: 'LIFECYCLE_STATE',
    area: 'INSTALLATION',
    mode: 'ONLINE',
    cost: 'FULL',
    executionKind: 'SYNC_BOUNDED',
    budget: { deadlineMs: 1_000, maximumFactBytes: 4 * 1024, maximumRows: 1 },
    resultSchema: diagnosticResultSchema(lifecycleFactsSchema),
    run: (context) => {
      const facts = online(context).readLifecycle();
      const attention =
        facts.operationActive || facts.repairRequired || facts.barrierClosed || facts.activePackageIdentityPresent !== facts.trustHighwaterPresent;
      return {
        status: attention ? ('WARN' as const) : ('PASS' as const),
        reasonCode: attention ? 'LIFECYCLE_ATTENTION_REQUIRED' : 'OK',
        recoveryAction: attention ? ('RETRY' as const) : ('NONE' as const),
        facts,
      };
    },
  },
  sqliteCheck('QUICK_CHECK'),
  sqliteCheck('FOREIGN_KEY_CHECK'),
  sqliteCheck('OWNER_INVARIANTS'),
]);
