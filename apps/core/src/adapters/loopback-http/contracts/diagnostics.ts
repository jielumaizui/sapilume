import { z } from 'zod';
import { OnlineSummaryFactsSchema } from '../../../support/diagnostic-facts.js';
export {
  DiagnosticsSummaryFactsSchema as DiagnosticsSummarySchema,
  type DiagnosticsSummaryFacts as DiagnosticsSummary,
} from '../../../support/diagnostic-facts.js';

export const F1DiagnosticsResponseSchema = OnlineSummaryFactsSchema;
export type F1DiagnosticsResponse = z.infer<typeof F1DiagnosticsResponseSchema>;

const DiagnosticCheckReceiptSchema = z
  .object({
    checkId: z.string().min(1).max(128),
    area: z.enum(['INSTALLATION', 'STORAGE', 'PROJECTIONS', 'PORTABLE', 'RUNTIME', 'BRIDGE', 'BUILD']),
    status: z.enum(['PASS', 'WARN', 'FAIL', 'SKIPPED']),
    reasonCode: z.string().min(1).max(128),
    recoveryAction: z.enum(['NONE', 'RETRY', 'OPEN_SYSTEM_DIAGNOSTICS', 'CONTACT_SUPPORT']),
    durationMs: z.number().int().nonnegative(),
    facts: z.record(z.string(), z.unknown()),
  })
  .strict();

export const DiagnosticsFullResponseSchema = z
  .object({
    schema: z.literal('DIAGNOSTIC_RUN_RECEIPT_V1'),
    registryVersion: z.literal('P2_06G_DIAGNOSTIC_REGISTRY_V1'),
    mode: z.literal('ONLINE'),
    cost: z.literal('FULL'),
    status: z.enum(['PASS', 'WARN', 'FAIL']),
    startedAtMs: z.number().int().nonnegative(),
    completedAtMs: z.number().int().nonnegative(),
    checks: z.array(DiagnosticCheckReceiptSchema).max(256),
    cut: z
      .object({
        storeRevision: z.number().int().nonnegative(),
        activePairRevision: z.number().int().nonnegative(),
        activePairBindingId: z.string().min(1).max(256),
        ownerWatermark: z.number().int().nonnegative(),
      })
      .strict(),
    stale: z.boolean(),
  })
  .strict();
export type DiagnosticsFullResponse = z.infer<typeof DiagnosticsFullResponseSchema>;

export const StorageSummaryResponseSchema = z
  .object({
    measuredAtMs: z.number().int().nonnegative(),
    databaseBytes: z.number().int().nonnegative(),
    walBytes: z.number().int().nonnegative(),
    availableDiskBytes: z.number().int().nonnegative(),
    warningBudgetGiB: z.number().int().min(0).max(1024),
    warningActive: z.boolean(),
    counts: z
      .object({
        sources: z.number().int().nonnegative(),
        cognitions: z.number().int().nonnegative(),
        runs: z.number().int().nonnegative(),
        packs: z.number().int().nonnegative(),
        evaluations: z.number().int().nonnegative(),
        samples: z.number().int().nonnegative(),
      })
      .strict(),
    expiredPackCount: z.number().int().nonnegative(),
    packRetentionDays: z.number().int().positive(),
    lastCleanup: z
      .object({
        atMs: z.number().int().nonnegative(),
        expiredPacksRemoved: z.number().int().nonnegative(),
        evolutionHistory: z.enum(['SPACE', 'PROGRESS', 'BLOCKED']),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type StorageSummaryResponse = z.infer<typeof StorageSummaryResponseSchema>;
export const StorageCleanupResponseSchema = z
  .object({ expiredPacksRemoved: z.number().int().nonnegative(), evolutionHistory: z.enum(['SPACE', 'PROGRESS', 'BLOCKED']) })
  .strict();

export const SupportBundlePreviewSchema = z
  .object({
    schema: z.literal('SUPPORT_BUNDLE_PREVIEW_V1'),
    previewId: z
      .string()
      .length(43)
      .regex(/^[A-Za-z0-9_-]+$/u),
    expiresAtMs: z.number().int().nonnegative(),
    categories: z.tuple([z.literal('BUILD'), z.literal('SUMMARY'), z.literal('CHECKS'), z.literal('FINDINGS'), z.literal('CONTENT_FREE_EVENTS')]),
    counts: z
      .object({
        checks: z.number().int().min(0).max(256),
        findings: z.number().int().min(0).max(100),
        events: z.number().int().min(0).max(200),
      })
      .strict(),
    estimatedBytes: z
      .number()
      .int()
      .nonnegative()
      .max(4 * 1024 * 1024),
    maximumBytes: z.literal(4 * 1024 * 1024),
  })
  .strict();
export type SupportBundlePreview = z.infer<typeof SupportBundlePreviewSchema>;

export const SupportBundleCreateCommandSchema = z
  .object({
    previewId: z
      .string()
      .length(43)
      .regex(/^[A-Za-z0-9_-]+$/u),
    destinationPath: z.string().min(1).max(4_096),
  })
  .strict();
export const SupportBundleCreateResponseSchema = z
  .object({
    path: z.string().min(1),
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(4 * 1024 * 1024),
    preview: SupportBundlePreviewSchema,
  })
  .strict();
export type SupportBundleCreateResponse = z.infer<typeof SupportBundleCreateResponseSchema>;
