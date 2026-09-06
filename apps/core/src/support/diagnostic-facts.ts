import { z } from 'zod';
import { DiagnosticsSummaryFactsSchema } from './diagnostics-summary-facts.js';

export { type DiagnosticsSummaryFacts, DiagnosticsSummaryFactsSchema } from './diagnostics-summary-facts.js';

const ReadModelFactsSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerWatermark: z.number().int().nonnegative(),
    latestWrittenOwnerWatermark: z.number().int().nonnegative(),
    displayCacheGeneration: z.number().int().nonnegative(),
    permissionGeneration: z.number().int().nonnegative(),
    deletionGeneration: z.number().int().nonnegative(),
    readiness: z.enum(['CURRENT', 'UPDATING', 'DEGRADED', 'FAILED']),
    backlogCount: z.number().int().nonnegative(),
    lastErrorCode: z.string().nullable(),
  })
  .strict();

export const OnlineSummaryFactsSchema = z
  .object({
    ...DiagnosticsSummaryFactsSchema.shape,
    readModels: z
      .object({
        sources: ReadModelFactsSchema,
        workshop: ReadModelFactsSchema,
        hive: ReadModelFactsSchema,
        garden: ReadModelFactsSchema,
      })
      .strict(),
  })
  .strict();

export type OnlineSummaryFacts = z.infer<typeof OnlineSummaryFactsSchema>;

const nullableNonnegative = z.number().int().nonnegative().nullable();
export const MAXIMUM_RENDERABLE_UTC_EPOCH_MS = 8_640_000_000_000_000;
export const RenderableUtcEpochMillisecondsSchema = z.number().int().nonnegative().max(MAXIMUM_RENDERABLE_UTC_EPOCH_MS);
export const OfflineReportFactsSchema = z
  .object({
    build: z
      .object({
        coreVersion: z.string().min(1).max(128).nullable(),
        nodeVersion: z.string().min(1).max(64),
        platform: z.string().min(1).max(32),
        architecture: z.string().min(1).max(32),
      })
      .strict(),
    installation: z
      .object({
        storeStatus: z.enum(['ABSENT', 'VALID', 'INVALID']),
        storeVersion: nullableNonnegative,
        storeRevision: nullableNonnegative,
        activePairRevision: nullableNonnegative,
        operationalHealth: z.enum(['HEALTHY', 'REPAIR_REQUIRED']).nullable(),
        applicationBarrier: z.enum(['OPEN', 'CLOSED', 'DRAINING']).nullable(),
        installationState: z.enum(['ACTIVE', 'UNINSTALLED_DATA_RETAINED', 'UNINSTALLED_DATA_DELETED', 'LIFECYCLE_PREPARING']).nullable(),
        currentOperationKind: z.string().max(128).nullable(),
        activeExecutable: z.literal('ACTIVE_EXECUTABLE').nullable(),
        activeData: z.literal('ACTIVE_DATA').nullable(),
        stableRuntimeInventoryDigest: z.string().max(256).nullable(),
        activePackageBuildIdentity: z.string().max(256).nullable(),
        trustPolicyFingerprint: z.string().max(256).nullable(),
        identityStatus: z.enum(['VALID', 'INVALID', 'NOT_APPLICABLE']),
        errorCode: z.string().max(128).nullable(),
      })
      .strict(),
    service: z
      .object({
        definition: z.enum(['ABSENT', 'MATCH', 'MISMATCH', 'UNKNOWN']),
        loaded: z.boolean().nullable(),
        pid: nullableNonnegative,
        errorCode: z.string().max(128).nullable(),
      })
      .strict(),
    coreRunning: z.boolean(),
    corePid: nullableNonnegative,
    port: nullableNonnegative,
    coreError: z.string().max(2_048).nullable(),
    gapMarkerCount: z.number().int().nonnegative(),
    gapMarkerError: z.string().max(2_048).nullable(),
    recentGapMarkers: z
      .array(
        z
          .object({
            atMs: RenderableUtcEpochMillisecondsSchema,
            eventKind: z.string().min(1).max(128),
            errorCode: z.string().min(1).max(128),
          })
          .strict(),
      )
      .max(5),
  })
  .strict();
export type OfflineReportFacts = z.infer<typeof OfflineReportFactsSchema>;
