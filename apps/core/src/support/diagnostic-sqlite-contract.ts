import { z } from 'zod';
import { RootIdentityV1Schema } from '../composition/root-identity-v1-schema.js';

const challenge = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]+$/u);

export const DiagnosticSqliteCheckIdSchema = z.enum(['QUICK_CHECK', 'FOREIGN_KEY_CHECK', 'OWNER_INVARIANTS']);
export type DiagnosticSqliteCheckId = z.infer<typeof DiagnosticSqliteCheckIdSchema>;

export const DiagnosticSqliteCheckRequestSchema = z
  .object({
    schema: z.literal('DIAGNOSTIC_SQLITE_CHECK_REQUEST_V1'),
    challenge,
    checkId: DiagnosticSqliteCheckIdSchema,
    dataRoot: z.string().min(1).max(4_096),
    dataRootIdentity: RootIdentityV1Schema,
    databaseRelative: z.literal('sapilume.db'),
    activePairBindingId: z.string().min(1).max(256),
    storeRevision: z.number().int().nonnegative(),
    activePairRevision: z.number().int().nonnegative(),
    ownerWatermark: z.number().int().nonnegative(),
    maxRows: z.number().int().min(1).max(10_000),
  })
  .strict();
export type DiagnosticSqliteCheckRequest = z.infer<typeof DiagnosticSqliteCheckRequestSchema>;

export const DiagnosticQuickFactsSchema = z.object({ resultRows: z.number().int().min(1).max(10_000), issueCount: z.number().int().nonnegative() }).strict();
export const DiagnosticForeignKeyFactsSchema = z
  .object({ resultRows: z.number().int().nonnegative().max(10_000), violationCount: z.number().int().nonnegative() })
  .strict();
export const DiagnosticOwnerFactsSchema = z
  .object({
    installationRows: z.number().int().nonnegative().max(2),
    bindingMismatchCount: z.number().int().nonnegative().max(1),
    watermarkRegressionCount: z.number().int().nonnegative().max(4),
    projectionRowCount: z.number().int().nonnegative().max(10_000),
    missingProjectionKindCount: z.number().int().nonnegative().max(4),
    readModelLagCount: z.number().int().nonnegative().max(4),
    failedProjectionCount: z.number().int().nonnegative().max(10_000),
    portableArchiveInconsistentCount: z.number().int().nonnegative().max(10_000),
    portablePinInconsistentCount: z.number().int().nonnegative().max(10_000),
    portableRestoreInconsistentCount: z.number().int().nonnegative().max(10_000),
  })
  .strict();

const responseBase = {
  schema: z.literal('DIAGNOSTIC_SQLITE_CHECK_RESPONSE_V1'),
  challenge,
  status: z.enum(['PASS', 'WARN', 'FAIL']),
  reasonCode: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Z0-9_]+$/u),
  observedWatermark: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
} as const;
export const DiagnosticSqliteCheckResponseSchema = z.discriminatedUnion('checkId', [
  z.object({ ...responseBase, checkId: z.literal('QUICK_CHECK'), facts: DiagnosticQuickFactsSchema }).strict(),
  z.object({ ...responseBase, checkId: z.literal('FOREIGN_KEY_CHECK'), facts: DiagnosticForeignKeyFactsSchema }).strict(),
  z.object({ ...responseBase, checkId: z.literal('OWNER_INVARIANTS'), facts: DiagnosticOwnerFactsSchema }).strict(),
]);
export type DiagnosticSqliteCheckResponse = z.infer<typeof DiagnosticSqliteCheckResponseSchema>;
